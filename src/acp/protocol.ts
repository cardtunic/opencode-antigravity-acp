export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface AcpAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpPromptCapabilities {
  readonly image?: boolean;
  readonly audio?: boolean;
  readonly embeddedContext?: boolean;
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean;
  readonly promptCapabilities?: AcpPromptCapabilities;
  readonly mcpCapabilities?: {
    readonly http?: boolean;
    readonly sse?: boolean;
  };
  readonly sessionCapabilities?: {
    readonly list?: Record<string, unknown>;
    readonly resume?: Record<string, unknown>;
    readonly load?: Record<string, unknown>;
    readonly close?: Record<string, unknown>;
    readonly fork?: Record<string, unknown>;
    readonly additionalDirectories?: Record<string, unknown>;
  };
  readonly _meta?: Record<string, unknown>;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities?: AcpAgentCapabilities;
  readonly agentInfo?: {
    readonly name?: string;
    readonly title?: string;
    readonly version?: string;
  };
  readonly authMethods?: readonly AcpAuthMethod[];
}

export interface AcpSelectOptionValue {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSelectOptionGroup {
  readonly group?: string;
  readonly name?: string;
  readonly options: readonly AcpSelectOptionValue[];
}

export interface AcpSessionConfigOption {
  readonly id: string;
  readonly name?: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue?: string;
  readonly options?: readonly (AcpSelectOptionValue | AcpSelectOptionGroup)[];
}

export interface AcpAvailableModel {
  readonly modelId: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpModeInfo {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSessionNewResult {
  readonly sessionId: string;
  readonly models?: {
    readonly availableModels?: readonly AcpAvailableModel[];
    readonly currentModelId?: string;
  };
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes?: readonly AcpModeInfo[];
  };
  readonly configOptions?: readonly AcpSessionConfigOption[];
  readonly _meta?: Record<string, unknown>;
}

export interface AcpSessionForkResult {
  readonly sessionId: string;
  readonly configOptions?: readonly AcpSessionConfigOption[];
}

export interface AcpSessionResumeResult {
  readonly sessionId?: string;
  readonly models?: {
    readonly availableModels?: readonly AcpAvailableModel[];
    readonly currentModelId?: string;
  };
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes?: readonly AcpModeInfo[];
  };
  readonly configOptions?: readonly AcpSessionConfigOption[];
  readonly _meta?: Record<string, unknown>;
}

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }
  | { readonly type: "audio"; readonly mimeType: string; readonly data: string }
  | {
      readonly type: "resource";
      readonly resource:
        | { readonly uri: string; readonly mimeType?: string; readonly text: string }
        | { readonly uri: string; readonly mimeType?: string; readonly blob: string };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly mimeType?: string;
    };

export interface AcpUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
}

export interface AcpPromptResult {
  readonly stopReason?: string;
  readonly usage?: AcpUsage;
  readonly _meta?: Record<string, unknown>;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
  readonly _meta?: Record<string, unknown>;
}

export interface AcpToolCallPayload {
  readonly toolCallId: string;
  readonly name?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly args?: unknown;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly locations?: readonly { readonly path?: string; readonly line?: number }[];
  readonly content?: readonly unknown[];
  readonly _meta?: Record<string, unknown>;
}

export interface AcpRequestPermissionParams {
  readonly sessionId: string;
  readonly toolCall: AcpToolCallPayload;
  readonly options: readonly AcpPermissionOption[];
}

export type AcpRequestPermissionResult =
  | { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } }
  | { readonly outcome: { readonly outcome: "cancelled" } };

export type AcpMcpEnvVar = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpHeader = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpServer =
  | {
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly AcpMcpEnvVar[];
    }
  | {
      readonly type: "http";
      readonly name: string;
      readonly url: string;
      readonly headers: readonly AcpMcpHeader[];
    }
  | {
      readonly type: "sse";
      readonly name: string;
      readonly url: string;
      readonly headers: readonly AcpMcpHeader[];
    };

export interface AcpClientCapabilities {
  readonly fs?: {
    readonly readTextFile?: boolean;
    readonly writeTextFile?: boolean;
  };
  readonly terminal?: boolean;
}

export interface AcpFsReadTextFileParams {
  readonly sessionId: string;
  readonly path: string;
  readonly line?: number;
  readonly limit?: number;
}

export interface AcpFsReadTextFileResult {
  readonly content: string;
}

export interface AcpFsWriteTextFileParams {
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
}

export interface AcpTerminalCreateParams {
  readonly sessionId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: readonly AcpMcpEnvVar[];
  readonly cwd?: string;
  readonly outputByteLimit?: number;
}

export interface AcpTerminalCreateResult {
  readonly terminalId: string;
}

export interface AcpTerminalIdParams {
  readonly sessionId: string;
  readonly terminalId: string;
}

export interface AcpTerminalExitStatus {
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export interface AcpTerminalOutputResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly exitStatus?: AcpTerminalExitStatus;
}

export interface AcpSessionUpdateParams {
  readonly sessionId: string;
  readonly update: Record<string, unknown> & { readonly sessionUpdate: string };
}

export type SemverTuple = readonly [number, number, number];

/** Minimum Antigravity CLI version that steers an active turn when a new prompt arrives. */
export const PROMPT_STEERING_VERSION: SemverTuple = [1, 5, 0];

/** Minimum Antigravity CLI version that serves every model to all ACP clients. */
export const MIN_OPEN_MODEL_ACCESS_VERSION: SemverTuple = [1, 5, 1];

/** Minimum Antigravity CLI version with `agy usage` and unadvertised HTTP MCP acceptance. */
export const MIN_USAGE_VERSION: SemverTuple = [1, 5, 22];

/** Minimum Antigravity CLI version that supports `_meta.antigravity.eagerMcpServers`. */
export const EAGER_MCP_SERVERS_VERSION: SemverTuple = [1, 5, 26];

export function parseAntigravityVersion(version: string | null | undefined): SemverTuple | undefined {
  if (!version) return undefined;
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: SemverTuple, right: SemverTuple): number {
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function supportsSystemPromptAppend(init: AcpInitializeResult | undefined): boolean {
  const antigravity = init?.agentCapabilities?._meta?.antigravity;
  if (!antigravity || typeof antigravity !== "object") return false;
  const systemPrompt = (antigravity as Record<string, unknown>).systemPrompt;
  return Boolean(
    systemPrompt &&
      typeof systemPrompt === "object" &&
      (systemPrompt as Record<string, unknown>).append === true,
  );
}

export function supportsEagerMcpServers(init: AcpInitializeResult | undefined): boolean {
  const version = parseAntigravityVersion(init?.agentInfo?.version);
  return version !== undefined && compareVersions(version, EAGER_MCP_SERVERS_VERSION) >= 0;
}

export function supportsPromptSteering(init: AcpInitializeResult | undefined): boolean {
  const version = parseAntigravityVersion(init?.agentInfo?.version);
  return version !== undefined && compareVersions(version, PROMPT_STEERING_VERSION) >= 0;
}

export function supportsSessionResume(init: AcpInitializeResult | undefined): boolean {
  return Boolean(init?.agentCapabilities?.sessionCapabilities?.resume);
}

export function supportsSessionFork(init: AcpInitializeResult | undefined): boolean {
  return Boolean(init?.agentCapabilities?.sessionCapabilities?.fork);
}

export function supportsSessionClose(init: AcpInitializeResult | undefined): boolean {
  return Boolean(init?.agentCapabilities?.sessionCapabilities?.close);
}

export function supportsMcpHttp(init: AcpInitializeResult | undefined): boolean {
  if (init?.agentCapabilities?.mcpCapabilities?.http === true) return true;
  if (init?.agentCapabilities?.mcpCapabilities === undefined) {
    const version = parseAntigravityVersion(init?.agentInfo?.version);
    if (version !== undefined && compareVersions(version, MIN_USAGE_VERSION) >= 0) {
      return true;
    }
  }
  return false;
}

export function supportsMcpSse(init: AcpInitializeResult | undefined): boolean {
  return init?.agentCapabilities?.mcpCapabilities?.sse === true;
}

export function flattenSelectOptions(
  option: AcpSessionConfigOption | undefined,
): readonly AcpSelectOptionValue[] {
  if (!option || option.type !== "select" || !Array.isArray(option.options)) return [];
  const flattened: AcpSelectOptionValue[] = [];
  for (const entry of option.options) {
    if ("value" in entry && typeof entry.value === "string") {
      flattened.push(entry);
    } else if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (typeof nested.value === "string") flattened.push(nested);
      }
    }
  }
  return flattened;
}

export function findModelConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find((opt) => opt.id === "model" || opt.category === "model");
}

export function findThoughtLevelConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find(
    (opt) => opt.category === "thought_level" || opt.id === "thought_level",
  );
}

export function findModeConfigOption(
  configOptions: readonly AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  return configOptions?.find((opt) => opt.category === "mode" || opt.id === "mode");
}

export function isUserInputRequest(params: AcpRequestPermissionParams): boolean {
  return params.toolCall.toolCallId.startsWith("interaction_");
}

export interface AcpUsageUpdate {
  readonly used?: number;
  readonly size?: number;
  readonly turnUsage?: AcpUsage;
}

export function extractTurnUsageFromUpdate(
  update: Record<string, unknown>,
): AcpUsage | undefined {
  const meta = update._meta;
  if (!meta || typeof meta !== "object") return undefined;
  const antigravity = (meta as Record<string, unknown>).antigravity;
  if (!antigravity || typeof antigravity !== "object") return undefined;
  const turnUsage = (antigravity as Record<string, unknown>).turnUsage;
  if (!turnUsage || typeof turnUsage !== "object") return undefined;
  return turnUsage as AcpUsage;
}

export function extractUsageUpdate(
  update: Record<string, unknown>,
): AcpUsageUpdate | undefined {
  const used =
    typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0
      ? update.used
      : undefined;
  const size =
    typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0
      ? update.size
      : undefined;
  const turnUsage = extractTurnUsageFromUpdate(update);
  if (used === undefined && size === undefined && !turnUsage) return undefined;
  return {
    ...(used !== undefined ? { used } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(turnUsage ? { turnUsage } : {}),
  };
}

export function formatToolOutput(payload: Record<string, unknown>): {
  readonly output: string;
  readonly isError: boolean;
} {
  const status = typeof payload.status === "string" ? payload.status : "";
  const isError = status === "failed" || status === "error" || status === "cancelled";

  const content = payload.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (record.type === "content" && record.content && typeof record.content === "object") {
        const inner = record.content as Record<string, unknown>;
        if (inner.type === "text" && typeof inner.text === "string") {
          parts.push(inner.text);
        }
      } else if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
      } else if (record.type === "diff" && typeof record.path === "string") {
        const hasOld = typeof record.oldText === "string";
        const hasNew = typeof record.newText === "string";
        if (hasOld || hasNew) {
          const oldLines = hasOld ? (record.oldText as string).split("\n").length : 0;
          const newLines = hasNew ? (record.newText as string).split("\n").length : 0;
          parts.push(`Edited ${record.path} (${oldLines} -> ${newLines} lines)`);
        } else {
          parts.push(`Edited ${record.path}`);
        }
      } else if (record.type === "terminal" && typeof record.terminalId === "string") {
        parts.push(`[terminal ${record.terminalId}]`);
      }
    }
    if (parts.length > 0) {
      return { output: parts.join("\n"), isError };
    }
  }

  const rawOutput = payload.rawOutput;
  if (typeof rawOutput === "string") {
    return { output: rawOutput, isError };
  }
  if (rawOutput && typeof rawOutput === "object") {
    const record = rawOutput as Record<string, unknown>;
    if (typeof record.output === "string") return { output: record.output, isError };
    if (typeof record.combinedOutput === "string") return { output: record.combinedOutput, isError };
    if (typeof record.combined_output === "string") return { output: record.combined_output, isError };
    if (typeof record.error === "string") return { output: record.error, isError: true };
    try {
      return { output: JSON.stringify(rawOutput), isError };
    } catch {
      return { output: String(rawOutput), isError };
    }
  }

  if (status === "cancelled") {
    return { output: "Cancelled", isError: true };
  }
  return { output: isError ? "Tool execution failed" : "Completed", isError };
}

export function normalizeToolInputJson(payload: Record<string, unknown>): string {
  const candidate = payload.rawInput ?? payload.args;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    const obj = candidate as Record<string, unknown>;
    if (Object.keys(obj).length > 0) {
      try {
        return JSON.stringify(obj);
      } catch {
        // fall through
      }
    }
  }
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return JSON.stringify(parsed);
      }
      return JSON.stringify({ value: candidate });
    } catch {
      return JSON.stringify({ input: candidate });
    }
  }

  const fallback: Record<string, unknown> = {};
  if (typeof payload.title === "string" && payload.title.trim().length > 0) {
    fallback.title = payload.title.trim();
  }
  if (Array.isArray(payload.locations)) {
    const paths = payload.locations
      .filter((loc): loc is { path: string; line?: number } =>
        Boolean(loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string"),
      )
      .map((loc) => (typeof loc.line === "number" ? `${loc.path}:${loc.line}` : loc.path));
    if (paths.length === 1) {
      fallback.path = paths[0];
    } else if (paths.length > 1) {
      fallback.paths = paths;
    }
  }
  if (Object.keys(fallback).length > 0) {
    return JSON.stringify(fallback);
  }
  return "{}";
}

export function normalizeToolName(payload: Record<string, unknown>): string {
  if (typeof payload.name === "string" && payload.name.trim().length > 0) {
    return payload.name.trim();
  }
  if (typeof payload.kind === "string" && payload.kind.trim().length > 0) {
    return `antigravity_${payload.kind.trim()}`;
  }
  return "antigravity_tool";
}
