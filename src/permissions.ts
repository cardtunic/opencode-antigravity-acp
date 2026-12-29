import type { Context } from "@opencode/plugin/promise/plugin";
import {
  isUserInputRequest,
  normalizeToolName,
  type AcpPermissionOption,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpToolCallPayload,
} from "./acp/protocol.js";

export type FormBridgeContext = Pick<Context, "session"> & Partial<Pick<Context, "event">>;

export interface PermissionBridgeContext {
  readonly ctx: Pick<Context, "permission" | "session"> & Partial<Pick<Context, "event">>;
  readonly opencodeSessionID?: string;
  readonly agent?: string;
  readonly kind: "primary" | "compaction" | "title" | "generate";
  readonly bridgePermissions: boolean;
  /** Auto-approve permission prompts for our own `opencode` question MCP bridge (default: true). */
  readonly autoAllowQuestionBridge?: boolean;
}

export interface OpenCodeFormOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export type OpenCodeFormField =
  | {
      readonly key: string;
      readonly type: "string";
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly placeholder?: string;
      readonly default?: string;
      readonly options?: readonly OpenCodeFormOption[];
      readonly custom?: boolean;
    }
  | {
      readonly key: string;
      readonly type: "multiselect";
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly options: readonly OpenCodeFormOption[];
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly custom?: boolean;
      readonly default?: readonly string[];
    }
  | {
      readonly key: string;
      readonly type: "boolean";
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly default?: boolean;
    }
  | {
      readonly key: string;
      readonly type: "number" | "integer";
      readonly title?: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly minimum?: number;
      readonly maximum?: number;
      readonly default?: number;
    };

export type OpenCodeFormResult =
  | { readonly status: "answered"; readonly answer: Record<string, unknown> }
  | { readonly status: "cancelled"; readonly message?: string };

const DEFAULT_FORM_TIMEOUT_MS = 10 * 60 * 1000;
const FALLBACK_POLL_INTERVAL_MS = 500;

function readFormDetailState(detail: unknown): OpenCodeFormResult | undefined {
  if (!detail || typeof detail !== "object") return undefined;
  const record = detail as Record<string, unknown>;
  const state =
    record.state && typeof record.state === "object"
      ? (record.state as Record<string, unknown>)
      : record;
  const status = state.status;
  if (status === "answered") {
    const answer =
      state.answer && typeof state.answer === "object"
        ? (state.answer as Record<string, unknown>)
        : {};
    return { status: "answered", answer };
  }
  if (status === "cancelled" || status === "expired") {
    return {
      status: "cancelled",
      ...(typeof state.message === "string" ? { message: state.message } : {}),
    };
  }
  return undefined;
}

/**
 * Creates a native OpenCode v2 interactive form and awaits its completion via OpenCode's
 * `form.replied` / `form.cancelled` event stream (with a safe fallback poll and abort handling).
 */
export async function askOpenCodeForm(params: {
  readonly ctx: FormBridgeContext;
  readonly sessionID: string;
  readonly title: string;
  readonly fields: readonly [OpenCodeFormField, ...OpenCodeFormField[]];
  readonly metadata?: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<OpenCodeFormResult> {
  const { ctx, sessionID, title, fields, metadata, signal } = params;
  const timeoutMs = params.timeoutMs ?? DEFAULT_FORM_TIMEOUT_MS;

  if (signal?.aborted) {
    return { status: "cancelled", message: "Request aborted" };
  }

  const form = await ctx.session.form.create({
    sessionID: sessionID as never,
    title,
    fields: fields as never,
    ...(metadata ? { metadata: metadata as never } : {}),
  });

  const formID = form.id;
  const waitAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([waitAbort.signal, signal])
    : waitAbort.signal;

  const cancelBestEffort = async (message?: string) => {
    try {
      await ctx.session.form.cancel?.({
        sessionID: sessionID as never,
        formID: formID as never,
        ...(message ? { message } : {}),
      });
    } catch {
      // Form may already be settled
    }
  };

  const deadline = Date.now() + timeoutMs;

  return new Promise<OpenCodeFormResult>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: OpenCodeFormResult) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearTimeout(pollTimer);
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onExternalAbort);
      waitAbort.abort();
      resolve(result);
    };

    const onExternalAbort = () => {
      void cancelBestEffort("Request aborted");
      finish({ status: "cancelled", message: "Request aborted" });
    };

    signal?.addEventListener("abort", onExternalAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      void cancelBestEffort("Timed out waiting for response");
      finish({ status: "cancelled", message: "Timed out waiting for response" });
    }, timeoutMs);
    timeoutTimer.unref?.();

    const checkOnce = async (): Promise<boolean> => {
      if (settled) return true;
      try {
        const detail = await ctx.session.form.get({
          sessionID: sessionID as never,
          formID: formID as never,
        });
        const parsed = readFormDetailState(detail);
        if (parsed) {
          finish(parsed);
          return true;
        }
      } catch {
        // Ignore transient lookup errors
      }
      return false;
    };

    // Primary path: react instantly to OpenCode's `form.replied` / `form.cancelled` events.
    if (ctx.event && typeof ctx.event.subscribe === "function") {
      void (async () => {
        try {
          for await (const event of ctx.event!.subscribe({
            types: ["form.replied", "form.cancelled"],
            signal: combinedSignal,
          })) {
            if (settled) break;
            const data = (event as { data?: Record<string, unknown> }).data;
            if (!data || String(data.id) !== String(formID)) continue;
            if (event.type === "form.replied") {
              const answer =
                data.answer && typeof data.answer === "object"
                  ? (data.answer as Record<string, unknown>)
                  : {};
              finish({ status: "answered", answer });
              return;
            }
            if (event.type === "form.cancelled") {
              finish({ status: "cancelled" });
              return;
            }
          }
        } catch {
          // Expected when waitAbort aborts or if event subscription is unavailable
        }
      })();
    }

    // Immediate check + fallback poll in case the form settled before subscribe attached
    // or event streaming is unavailable.
    const poll = async () => {
      if (settled) return;
      if (await checkOnce()) return;
      if (settled || Date.now() >= deadline) return;
      pollTimer = setTimeout(() => {
        void poll();
      }, FALLBACK_POLL_INTERVAL_MS);
      pollTimer.unref?.();
    };

    void poll();
  });
}

function findOptionByKind(
  options: readonly AcpPermissionOption[],
  kinds: readonly string[],
): AcpPermissionOption | undefined {
  for (const kind of kinds) {
    const match = options.find((opt) => opt.kind === kind && opt.optionId.trim().length > 0);
    if (match) return match;
  }
  return undefined;
}

function extractResources(toolCall: AcpToolCallPayload): string[] {
  const resources = new Set<string>();

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc.path === "string" && loc.path.trim().length > 0) {
        resources.add(loc.path.trim());
      }
    }
  }

  const input =
    (toolCall.rawInput && typeof toolCall.rawInput === "object"
      ? toolCall.rawInput
      : toolCall.args && typeof toolCall.args === "object"
        ? toolCall.args
        : undefined) as Record<string, unknown> | undefined;

  if (input) {
    for (const key of [
      "CommandLine",
      "command",
      "command_line",
      "commandLine",
      "Path",
      "path",
      "TargetFile",
      "file_path",
      "filePath",
      "url",
      "Url",
      "query",
      "Query",
    ]) {
      const value = input[key];
      if (typeof value === "string" && value.trim().length > 0) {
        resources.add(value.trim());
      }
    }
  }

  if (resources.size === 0 && typeof toolCall.title === "string" && toolCall.title.trim().length > 0) {
    resources.add(toolCall.title.trim());
  }

  if (resources.size === 0) {
    resources.add(normalizeToolName(toolCall as unknown as Record<string, unknown>));
  }

  return [...resources];
}

export function inferOpenCodePermissionAction(toolCall: AcpToolCallPayload): string {
  const kind = (toolCall.kind ?? "").toLowerCase();
  const name = (toolCall.name ?? "").toLowerCase();

  if (kind === "execute" || name === "run_command" || name === "bash") return "bash";
  if (
    kind === "edit" ||
    kind === "write" ||
    kind === "delete" ||
    name.includes("edit") ||
    name.includes("write") ||
    name.includes("delete") ||
    name.includes("patch")
  ) {
    return "edit";
  }
  if (kind === "read" || name.includes("read") || name.includes("view") || name.includes("list")) {
    return "read";
  }
  if (kind === "fetch" || name.includes("web") || name.includes("search") || name.includes("fetch")) {
    return "webfetch";
  }
  return "antigravity";
}

function rejectResult(options: readonly AcpPermissionOption[]): AcpRequestPermissionResult {
  const reject = findOptionByKind(options, ["reject_once", "reject_always"]);
  if (reject) {
    return { outcome: { outcome: "selected", optionId: reject.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function allowResult(options: readonly AcpPermissionOption[]): AcpRequestPermissionResult {
  const allow = findOptionByKind(options, ["allow_once", "allow_always"]) ?? options[0];
  if (allow) {
    return { outcome: { outcome: "selected", optionId: allow.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function extractInteractionDescription(toolCall: AcpToolCallPayload): string | undefined {
  const raw =
    toolCall.rawInput && typeof toolCall.rawInput === "object"
      ? (toolCall.rawInput as Record<string, unknown>)
      : undefined;
  if (raw) {
    for (const key of ["question", "Question", "description", "Description", "prompt", "message"]) {
      const value = raw[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return undefined;
}

async function handleUserInputForm(
  bridge: PermissionBridgeContext,
  params: AcpRequestPermissionParams,
): Promise<AcpRequestPermissionResult> {
  if (!bridge.opencodeSessionID || params.options.length === 0) {
    return { outcome: { outcome: "cancelled" } };
  }

  const title = params.toolCall.title?.trim() || "Antigravity Question";
  const description = extractInteractionDescription(params.toolCall);
  const choices: OpenCodeFormOption[] = params.options.map((opt) => {
    const metaDesc =
      opt._meta && typeof opt._meta.description === "string" && opt._meta.description.trim().length > 0
        ? opt._meta.description.trim()
        : undefined;
    return {
      label: opt.name?.trim() || opt.optionId,
      value: opt.optionId,
      ...(metaDesc ? { description: metaDesc } : {}),
    };
  });

  try {
    const result = await askOpenCodeForm({
      ctx: bridge.ctx,
      sessionID: bridge.opencodeSessionID,
      title,
      fields: [
        {
          key: "choice",
          type: "string",
          title,
          ...(description ? { description } : {}),
          required: true,
          options: choices,
        },
      ],
      metadata: {
        provider: "antigravity-acp",
        toolCallId: params.toolCall.toolCallId,
      },
    });

    if (result.status === "answered") {
      const selected = result.answer.choice;
      if (typeof selected === "string" && params.options.some((o) => o.optionId === selected)) {
        return { outcome: { outcome: "selected", optionId: selected } };
      }
    }
    return { outcome: { outcome: "cancelled" } };
  } catch {
    return { outcome: { outcome: "cancelled" } };
  }
}

const OPENCODE_MCP_DIRECT_TITLE = /^Run mcp_opencode_ask_user_question\??$/;
const OPENCODE_MCP_PROXIED_TITLE = /^MCP Tool ask_user_question\??$/;

/**
 * Recognizes Antigravity permission prompts for our own local `opencode` MCP bridge's
 * `ask_user_question` tool so the OpenCode interactive form can open immediately without
 * a redundant tool-approval prompt (matching T3 Code's `isAntigravityT3McpRequest` guard).
 */
export function isOpenCodeBridgePermissionRequest(params: AcpRequestPermissionParams): boolean {
  const title = params.toolCall.title?.trim() ?? "";
  const name = params.toolCall.name?.trim() ?? "";
  const rawInput =
    params.toolCall.rawInput && typeof params.toolCall.rawInput === "object"
      ? (params.toolCall.rawInput as Record<string, unknown>)
      : undefined;

  if (typeof rawInput?.CommandLine === "string") return false;

  if (OPENCODE_MCP_PROXIED_TITLE.test(title) || name === "call_mcp_tool") {
    return (
      rawInput?.ServerName === "opencode" &&
      rawInput?.ToolName === "ask_user_question"
    );
  }

  return (
    OPENCODE_MCP_DIRECT_TITLE.test(title) ||
    name === "mcp_opencode_ask_user_question"
  );
}

/**
 * Bridges ACP `session/request_permission` calls from `agy acp` into OpenCode's native
 * permission & form UI so the user stays in full interactive control.
 */
export async function handleAcpPermissionRequest(
  bridge: PermissionBridgeContext,
  params: AcpRequestPermissionParams,
): Promise<AcpRequestPermissionResult> {
  // Auxiliary calls (title, compaction, transient generate) must never run tools or modify workspace.
  if (bridge.kind !== "primary") {
    return rejectResult(params.options);
  }

  if (isUserInputRequest(params)) {
    return handleUserInputForm(bridge, params);
  }

  if (
    bridge.autoAllowQuestionBridge !== false &&
    bridge.opencodeSessionID &&
    isOpenCodeBridgePermissionRequest(params)
  ) {
    return allowResult(params.options);
  }

  if (!bridge.bridgePermissions || !bridge.opencodeSessionID) {
    return rejectResult(params.options);
  }

  const action = inferOpenCodePermissionAction(params.toolCall);
  const resources = extractResources(params.toolCall);
  const toolName = normalizeToolName(params.toolCall as unknown as Record<string, unknown>);

  try {
    await bridge.ctx.permission.assert({
      sessionID: bridge.opencodeSessionID as never,
      ...(bridge.agent ? { agent: bridge.agent as never } : {}),
      action,
      resources,
      save: resources,
      metadata: {
        provider: "antigravity-acp",
        tool: toolName,
        title: params.toolCall.title ?? toolName,
        kind: params.toolCall.kind ?? "other",
      },
    });
    return allowResult(params.options);
  } catch {
    return rejectResult(params.options);
  }
}
