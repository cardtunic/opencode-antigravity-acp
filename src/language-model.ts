import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import {
  extractUsageUpdate,
  type AcpContentBlock,
  type AcpPromptResult,
  type AcpSessionUpdateParams,
  type AcpUsage,
} from "./acp/protocol.js";
import type { AntigravitySessionManager, RequestKind } from "./sessions.js";
import {
  formatSubagentToolResultSupplement,
  isSubagentToolCall,
  readSubagentWorkForToolCall,
} from "./subagents.js";
import {
  formatMappedToolOutput,
  mapAcpToolCall,
  type ToolMappingOptions,
} from "./tool-mapping.js";

export const HEADER_KIND = "x-opencode-antigravity-kind";
export const HEADER_SESSION_ID = "x-opencode-antigravity-session-id";
export const HEADER_AGENT = "x-opencode-antigravity-agent";
export const HEADER_FORK_SOURCE = "x-opencode-antigravity-fork-source";
export const OPTION_INSTRUCTIONS = "antigravityInstructions";
export const OPTION_THOUGHT_LEVEL = "thoughtLevel";

function toBase64(data: Uint8Array | string | URL): string | undefined {
  if (typeof data === "string") {
    const match = /^data:[^;,]+(?:;[^,]*)*;base64,(.*)$/s.exec(data);
    return match ? match[1] : data;
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64");
  }
  return undefined;
}

function userMessageToBlocks(
  message: Extract<LanguageModelV3Message, { role: "user" }>,
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text.length > 0) {
        blocks.push({ type: "text", text: part.text });
      }
      continue;
    }
    if (part.type === "file") {
      const mime = part.mediaType.toLowerCase();
      if (part.data instanceof URL) {
        blocks.push({
          type: "resource_link",
          uri: part.data.toString(),
          name: part.filename ?? "attachment",
          mimeType: part.mediaType,
        });
        continue;
      }
      const b64 = toBase64(part.data);
      if (!b64) continue;
      if (mime.startsWith("image/")) {
        blocks.push({ type: "image", mimeType: part.mediaType, data: b64 });
      } else if (mime.startsWith("audio/")) {
        blocks.push({ type: "audio", mimeType: part.mediaType, data: b64 });
      } else if (mime.startsWith("text/") || mime === "application/json") {
        const text = Buffer.from(b64, "base64").toString("utf8");
        blocks.push({
          type: "resource",
          resource: {
            uri: `file:///${part.filename ?? "attachment.txt"}`,
            mimeType: part.mediaType,
            text,
          },
        });
      } else {
        blocks.push({
          type: "resource",
          resource: {
            uri: `file:///${part.filename ?? "attachment"}`,
            mimeType: part.mediaType,
            blob: b64,
          },
        });
      }
    }
  }
  return blocks;
}

function summarizeMessageForTranscript(message: LanguageModelV3Message): string | undefined {
  if (message.role === "system") {
    return message.content.trim() || undefined;
  }
  if (message.role === "user") {
    const texts = message.content
      .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .filter((t) => t.trim().length > 0);
    return texts.length > 0 ? `User:\n${texts.join("\n")}` : undefined;
  }
  if (message.role === "assistant") {
    const texts = message.content
      .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .filter((t) => t.trim().length > 0);
    return texts.length > 0 ? `Assistant:\n${texts.join("\n")}` : undefined;
  }
  return undefined;
}

/**
 * Converts OpenCode's `LanguageModelV3Prompt` into ACP `ContentBlock[]`.
 * - When continuing a warm persistent ACP session, sends ONLY the newest user message
 *   (because `agy acp` already holds prior conversation history).
 * - When starting a new ACP session or running an auxiliary request (`title`/`compaction`/`generate`),
 *   preserves system/history context cleanly.
 */
export function buildAcpPromptBlocks(
  prompt: LanguageModelV3Prompt,
  options: {
    readonly isExistingSession: boolean;
    readonly kind: RequestKind;
  },
): AcpContentBlock[] {
  const lastUserIndex = prompt.findLastIndex((m) => m.role === "user");

  if (options.kind === "primary" && options.isExistingSession) {
    if (lastUserIndex >= 0) {
      const msg = prompt[lastUserIndex] as Extract<LanguageModelV3Message, { role: "user" }>;
      const blocks = userMessageToBlocks(msg);
      if (blocks.length > 0) return blocks;
    }
    return [{ type: "text", text: "Continue." }];
  }

  if (options.kind === "primary") {
    // Fresh primary session: check if there's prior conversation history (e.g. resumed after restart
    // or switched from another provider mid-chat).
    const priorMessages =
      lastUserIndex > 0
        ? prompt
            .slice(0, lastUserIndex)
            .filter((m) => m.role === "user" || m.role === "assistant")
        : [];

    const blocks: AcpContentBlock[] = [];
    if (priorMessages.length > 0) {
      const lines = priorMessages
        .map(summarizeMessageForTranscript)
        .filter((line): line is string => Boolean(line));
      if (lines.length > 0) {
        blocks.push({
          type: "text",
          text: `Previous conversation context:\n\n${lines.join("\n\n")}\n\n---\nLatest user message:`,
        });
      }
    }

    if (lastUserIndex >= 0) {
      const msg = prompt[lastUserIndex] as Extract<LanguageModelV3Message, { role: "user" }>;
      blocks.push(...userMessageToBlocks(msg));
    }

    return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
  }

  // Auxiliary requests (`title`, `compaction`, `generate`): include system instructions + transcript.
  const blocks: AcpContentBlock[] = [];
  const systemTexts = prompt
    .filter((m): m is Extract<LanguageModelV3Message, { role: "system" }> => m.role === "system")
    .map((m) => m.content.trim())
    .filter((t) => t.length > 0);

  if (systemTexts.length > 0) {
    blocks.push({
      type: "text",
      text: `Instructions:\n${systemTexts.join("\n\n")}\n\nRespond directly in plain text without calling tools.`,
    });
  }

  for (let i = 0; i < prompt.length; i++) {
    const msg = prompt[i]!;
    if (msg.role === "system") continue;
    if (msg.role === "user" && i === lastUserIndex) {
      blocks.push(...userMessageToBlocks(msg));
      continue;
    }
    const summary = summarizeMessageForTranscript(msg);
    if (summary) {
      blocks.push({ type: "text", text: summary });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

export function mapAcpUsageToV3(usage: AcpUsage | undefined): LanguageModelV3Usage {
  const rawInput = usage?.inputTokens;
  const cacheRead = usage?.cachedReadTokens;
  const cacheWrite = usage?.cachedWriteTokens;
  const cacheSum = (cacheRead ?? 0) + (cacheWrite ?? 0);

  const outputTotal = usage?.outputTokens;
  const reasoning = usage?.thoughtTokens;
  const text =
    outputTotal !== undefined
      ? Math.max(0, outputTotal - (reasoning ?? 0))
      : undefined;

  let inputTotal: number | undefined;
  let noCache: number | undefined;

  if (rawInput !== undefined) {
    const outForCheck = outputTotal ?? 0;
    const totalTokens = usage?.totalTokens;
    // Antigravity ACP reports `inputTokens` as uncached input only (disjoint from
    // `cachedReadTokens` / `cachedWriteTokens`, so `inputTokens + cacheSum + outputTokens === totalTokens`),
    // whereas generic ACP agents may report `inputTokens` inclusively.
    const isDisjoint =
      cacheSum > 0 &&
      (rawInput < cacheSum ||
        (totalTokens !== undefined &&
          rawInput + cacheSum + outForCheck === totalTokens &&
          rawInput + outForCheck !== totalTokens));

    if (isDisjoint) {
      noCache = rawInput;
      inputTotal = rawInput + cacheSum;
    } else {
      inputTotal = rawInput;
      noCache = Math.max(0, rawInput - cacheSum);
    }
  } else if (cacheSum > 0) {
    inputTotal = cacheSum;
    noCache = 0;
  }

  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  };
}

function subtractAcpUsage(
  previous: AcpUsage | undefined,
  current: AcpUsage,
): AcpUsage | undefined {
  if (!previous) return current;

  const delta = (curr: number | undefined, prev: number | undefined): number | undefined => {
    if (curr === undefined) return undefined;
    if (prev === undefined) return curr;
    return curr - prev;
  };

  const inputTokens = delta(current.inputTokens, previous.inputTokens);
  const outputTokens = delta(current.outputTokens, previous.outputTokens);
  const cachedReadTokens = delta(current.cachedReadTokens, previous.cachedReadTokens);
  const cachedWriteTokens = delta(current.cachedWriteTokens, previous.cachedWriteTokens);
  const thoughtTokens = delta(current.thoughtTokens, previous.thoughtTokens);
  const totalTokens = delta(current.totalTokens, previous.totalTokens);

  const values = [
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
  ];
  if (values.some((v) => v !== undefined && v < 0)) {
    // Counter reset mid-turn (e.g. internal compaction/restart): treat current snapshot as a fresh step.
    return current;
  }

  const deltaSum =
    (inputTokens ?? 0) +
    (cachedReadTokens ?? 0) +
    (cachedWriteTokens ?? 0) +
    (outputTokens ?? 0);
  if (deltaSum === 0 && (totalTokens ?? 0) === 0) {
    // Identical accumulator snapshot re-emitted with no new model call.
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * Ensures reported step usage never exceeds `usage_update.used` (the actual single-call
 * context occupancy reported by ACP). This guards OpenCode's context meter and auto-compaction
 * trigger against cumulative multi-step turn sums.
 */
export function reconcileUsageWithContextUsed(
  usage: AcpUsage | undefined,
  contextUsed: number | undefined,
): LanguageModelV3Usage {
  const mapped = mapAcpUsageToV3(usage);
  if (contextUsed === undefined || !Number.isFinite(contextUsed) || contextUsed <= 0) {
    return mapped;
  }

  const inputTotal = mapped.inputTokens.total;
  const outputTotal = mapped.outputTokens.total;
  if (inputTotal === undefined && outputTotal === undefined) {
    return {
      inputTokens: {
        total: contextUsed,
        noCache: contextUsed,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: {
        total: 0,
        text: 0,
        reasoning: 0,
      },
    };
  }

  const reportedTotal = (inputTotal ?? 0) + (outputTotal ?? 0);
  if (reportedTotal <= contextUsed) {
    return mapped;
  }

  const clampedOutput = Math.min(outputTotal ?? 0, contextUsed);
  const clampedReasoning = Math.min(mapped.outputTokens.reasoning ?? 0, clampedOutput);
  const clampedText = Math.max(0, clampedOutput - clampedReasoning);
  const targetInput = Math.max(0, contextUsed - clampedOutput);

  const rawInputTotal = inputTotal ?? 0;
  const scale = rawInputTotal > 0 ? targetInput / rawInputTotal : 0;
  const scaledCacheRead = Math.min(
    Math.round((mapped.inputTokens.cacheRead ?? 0) * scale),
    targetInput,
  );
  const scaledCacheWrite = Math.min(
    Math.round((mapped.inputTokens.cacheWrite ?? 0) * scale),
    targetInput - scaledCacheRead,
  );
  const scaledNoCache = Math.max(0, targetInput - scaledCacheRead - scaledCacheWrite);

  return {
    inputTokens: {
      total: targetInput,
      noCache: scaledNoCache,
      cacheRead: mapped.inputTokens.cacheRead !== undefined ? scaledCacheRead : undefined,
      cacheWrite: mapped.inputTokens.cacheWrite !== undefined ? scaledCacheWrite : undefined,
    },
    outputTokens: {
      total: outputTotal !== undefined ? clampedOutput : undefined,
      text: mapped.outputTokens.text !== undefined ? clampedText : undefined,
      reasoning: mapped.outputTokens.reasoning !== undefined ? clampedReasoning : undefined,
    },
  };
}

export function mapStopReasonToV3(stopReason: string | undefined): LanguageModelV3FinishReason {
  switch (stopReason) {
    case "end_turn":
      return { unified: "stop", raw: stopReason };
    case "max_tokens":
      return { unified: "length", raw: stopReason };
    case "refusal":
    case "content_filter":
      return { unified: "content-filter", raw: stopReason };
    case "cancelled":
      return { unified: "stop", raw: stopReason };
    default:
      return { unified: "stop", raw: stopReason };
  }
}

/**
 * Translates ACP `session/update` notifications into strictly valid `LanguageModelV3StreamPart`
 * events that satisfy OpenCode's stream publisher invariants (matching tool names, no duplicate
 * calls/results, properly closed text/reasoning fragments, and hosted `providerExecuted: true`).
 */
/**
 * Formats a provider-executed `tool-result` payload for OpenCode's AI SDK bridge.
 * Passing `{ type: "text", value }` bypasses `ToolResultValue.make(..., "json")` wrapping
 * in OpenCode versions prior to anomalyco/opencode#76104 (which otherwise JSON-stringified
 * plain strings with surrounding quotes and escaped `\n`), while remaining identically valid
 * after #76104. Error results stay plain strings so OpenCode tags them as `type: "error"`.
 */
function toHostedToolResult(
  output: string,
  isError: boolean,
): string | { readonly type: "text"; readonly value: string } {
  return isError ? output : { type: "text", value: output };
}

function appendHostedToolResultText(
  result: unknown,
  supplement: string,
): unknown {
  if (typeof result === "string") {
    return `${result}${supplement}`;
  }
  if (
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    (result as Record<string, unknown>).type === "text" &&
    typeof (result as Record<string, unknown>).value === "string"
  ) {
    return {
      ...(result as Record<string, unknown>),
      value: `${(result as { value: string }).value}${supplement}`,
    };
  }
  return result;
}

export class AcpStreamTranslator {
  private fragmentCounter = 0;
  private openTextId: string | undefined;
  private openReasoningId: string | undefined;
  private readonly emittedTools = new Map<string, string>();
  private readonly rawToolNames = new Map<string, string>();
  private readonly toolRawInputs = new Map<string, unknown>();
  private readonly settledTools = new Set<string>();
  private previousTurnUsage: AcpUsage | undefined;
  private latestStepUsage: AcpUsage | undefined;
  private latestContextUsed: number | undefined;
  private mappingOptions: ToolMappingOptions;

  constructor(options: ToolMappingOptions = {}) {
    this.mappingOptions = options;
  }

  setMappingOptions(options: ToolMappingOptions): void {
    this.mappingOptions = {
      ...this.mappingOptions,
      ...options,
    };
  }

  getToolRawInput(toolCallId: string): unknown {
    return this.toolRawInputs.get(toolCallId);
  }

  getRawToolName(toolCallId: string): string | undefined {
    return this.rawToolNames.get(toolCallId);
  }

  handleUpdate(params: AcpSessionUpdateParams): LanguageModelV3StreamPart[] {
    const update = params.update;
    const kind = update.sessionUpdate;
    const parts: LanguageModelV3StreamPart[] = [];

    if (kind === "agent_thought_chunk") {
      const text = this.extractChunkText(update);
      if (text) {
        this.closeText(parts);
        if (!this.openReasoningId) {
          this.openReasoningId = `r-${++this.fragmentCounter}`;
          parts.push({ type: "reasoning-start", id: this.openReasoningId });
        }
        parts.push({ type: "reasoning-delta", id: this.openReasoningId, delta: text });
      }
      return parts;
    }

    if (kind === "agent_message_chunk") {
      const text = this.extractChunkText(update);
      if (text) {
        this.closeReasoning(parts);
        if (!this.openTextId) {
          this.openTextId = `t-${++this.fragmentCounter}`;
          parts.push({ type: "text-start", id: this.openTextId });
        }
        parts.push({ type: "text-delta", id: this.openTextId, delta: text });
      }
      return parts;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      if (!toolCallId) return parts;

      this.closeReasoning(parts);
      this.closeText(parts);

      const rawInput = update.rawInput ?? update.args;
      if (rawInput !== undefined && !this.toolRawInputs.has(toolCallId)) {
        this.toolRawInputs.set(toolCallId, rawInput);
      }

      let toolName = this.emittedTools.get(toolCallId);
      if (!toolName) {
        const mapped = mapAcpToolCall(update, this.mappingOptions);
        toolName = mapped.toolName;
        this.emittedTools.set(toolCallId, toolName);
        this.rawToolNames.set(toolCallId, mapped.rawToolName);
        parts.push({
          type: "tool-call",
          toolCallId,
          toolName,
          input: mapped.inputJson,
          providerExecuted: true,
        });
      }

      const status = typeof update.status === "string" ? update.status : "";
      if (
        (status === "completed" ||
          status === "failed" ||
          status === "error" ||
          status === "cancelled") &&
        !this.settledTools.has(toolCallId)
      ) {
        this.settledTools.add(toolCallId);
        const formatted = formatMappedToolOutput(update, toolName, this.mappingOptions);
        parts.push({
          type: "tool-result",
          toolCallId,
          toolName,
          result: toHostedToolResult(formatted.output, formatted.isError),
          ...(formatted.isError ? { isError: true } : {}),
        });
      }

      return parts;
    }

    if (kind === "usage_update") {
      const info = extractUsageUpdate(update);
      if (info) {
        if (info.used !== undefined && (info.used > 0 || info.turnUsage !== undefined)) {
          this.latestContextUsed = info.used;
        }
        if (info.turnUsage) {
          const stepDelta = subtractAcpUsage(this.previousTurnUsage, info.turnUsage);
          if (stepDelta) {
            this.latestStepUsage = stepDelta;
          }
          this.previousTurnUsage = info.turnUsage;
        }
      }
      return parts;
    }

    return parts;
  }

  finalize(result: AcpPromptResult): LanguageModelV3StreamPart[] {
    const parts: LanguageModelV3StreamPart[] = [];
    this.closeReasoning(parts);
    this.closeText(parts);

    // Ensure every provider-executed tool call is settled before finishing the step
    for (const [toolCallId, toolName] of this.emittedTools) {
      if (this.settledTools.has(toolCallId)) continue;
      this.settledTools.add(toolCallId);
      parts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        result: toHostedToolResult("Running in Antigravity background", false),
      });
    }

    // `result.usage` from `agy acp` is a cumulative sum across every internal tool-call LLM step
    // in the turn. Prefer the final single-step delta computed from `usage_update` (and reconcile
    // against `usage_update.used`) so OpenCode's context meter & auto-compaction see actual
    // context window occupancy rather than N× multiplied cached reads.
    let stepUsage = this.latestStepUsage;
    if (result.usage) {
      if (this.previousTurnUsage) {
        const tailDelta = subtractAcpUsage(this.previousTurnUsage, result.usage);
        if (tailDelta) {
          stepUsage = tailDelta;
        }
      } else if (!stepUsage) {
        stepUsage = result.usage;
      }
    }

    parts.push({
      type: "finish",
      finishReason: mapStopReasonToV3(result.stopReason),
      usage: reconcileUsageWithContextUsed(stepUsage, this.latestContextUsed),
    });
    return parts;
  }

  private extractChunkText(update: Record<string, unknown>): string | undefined {
    const content = update.content;
    if (content && typeof content === "object") {
      const record = content as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string" && record.text.length > 0) {
        return record.text;
      }
    }
    if (typeof update.text === "string" && update.text.length > 0) {
      return update.text;
    }
    return undefined;
  }

  private closeText(parts: LanguageModelV3StreamPart[]): void {
    if (!this.openTextId) return;
    parts.push({ type: "text-end", id: this.openTextId });
    this.openTextId = undefined;
  }

  private closeReasoning(parts: LanguageModelV3StreamPart[]): void {
    if (!this.openReasoningId) return;
    parts.push({ type: "reasoning-end", id: this.openReasoningId });
    this.openReasoningId = undefined;
  }
}

export class AntigravityAcpLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly supportedUrls = {};
  private readonly getSessions: () => AntigravitySessionManager;

  constructor(
    readonly provider: string,
    readonly modelId: string,
    sessions: AntigravitySessionManager | (() => AntigravitySessionManager),
  ) {
    this.getSessions = typeof sessions === "function" ? sessions : () => sessions;
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    const reader = stream.getReader();

    const content: LanguageModelV3Content[] = [];
    const textBuffers = new Map<string, string>();
    const reasoningBuffers = new Map<string, string>();
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: undefined };
    let usage: LanguageModelV3Usage = mapAcpUsageToV3(undefined);

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      switch (value.type) {
        case "text-start":
          textBuffers.set(value.id, "");
          break;
        case "text-delta":
          textBuffers.set(value.id, (textBuffers.get(value.id) ?? "") + value.delta);
          break;
        case "text-end": {
          const text = textBuffers.get(value.id) ?? "";
          textBuffers.delete(value.id);
          if (text.length > 0) content.push({ type: "text", text });
          break;
        }
        case "reasoning-start":
          reasoningBuffers.set(value.id, "");
          break;
        case "reasoning-delta":
          reasoningBuffers.set(value.id, (reasoningBuffers.get(value.id) ?? "") + value.delta);
          break;
        case "reasoning-end": {
          const text = reasoningBuffers.get(value.id) ?? "";
          reasoningBuffers.delete(value.id);
          if (text.length > 0) content.push({ type: "reasoning", text });
          break;
        }
        case "finish":
          finishReason = value.finishReason;
          usage = value.usage;
          break;
        case "error":
          throw value.error instanceof Error ? value.error : new Error(String(value.error));
      }
    }

    return {
      content,
      finishReason,
      usage,
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController();
    const signal = options.abortSignal
      ? AbortSignal.any([abort.signal, options.abortSignal])
      : abort.signal;

    const headers = options.headers ?? {};
    const rawKind = headers[HEADER_KIND];
    const kind: RequestKind =
      rawKind === "compaction" || rawKind === "title" || rawKind === "generate"
        ? rawKind
        : "primary";

    const opencodeSessionID =
      headers[HEADER_SESSION_ID] ?? headers["x-opencode-session-id"] ?? undefined;
    const agent = headers[HEADER_AGENT];
    const forkSourceSessionID = headers[HEADER_FORK_SOURCE];

    const providerOpts = (options.providerOptions?.[this.provider] ?? {}) as Record<string, unknown>;
    const thoughtLevel =
      typeof providerOpts[OPTION_THOUGHT_LEVEL] === "string"
        ? providerOpts[OPTION_THOUGHT_LEVEL]
        : undefined;
    const systemPromptAppend =
      typeof providerOpts[OPTION_INSTRUCTIONS] === "string"
        ? providerOpts[OPTION_INSTRUCTIONS]
        : undefined;

    const sessions = this.getSessions();
    const translator = new AcpStreamTranslator();
    let cancelled = false;
    let activeAcpSessionId: string | undefined;
    let task: Promise<void> | undefined;
    let emitChain: Promise<void> = Promise.resolve();

    const enqueuePart = (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, part: LanguageModelV3StreamPart) => {
      if (cancelled) return;
      if (
        part.type === "tool-result" &&
        sessions.trackSubagents &&
        activeAcpSessionId &&
        isSubagentToolCall(
          translator.getRawToolName(part.toolCallId) ?? part.toolName,
          translator.getToolRawInput(part.toolCallId),
        )
      ) {
        const rootSessionId = activeAcpSessionId;
        const rawToolName = translator.getRawToolName(part.toolCallId) ?? part.toolName;
        const rawInput = translator.getToolRawInput(part.toolCallId);
        emitChain = emitChain.then(async () => {
          if (cancelled) return;
          let enriched = part;
          try {
            const work = await readSubagentWorkForToolCall({
              profileDirectory: sessions.profileDirectory,
              rootSessionId,
              toolCallId: part.toolCallId,
              toolName: rawToolName,
              rawInput,
            });
            const supplement = work ? formatSubagentToolResultSupplement(work) : undefined;
            if (supplement) {
              const updated = appendHostedToolResultText(part.result, supplement);
              if (updated !== part.result) {
                enriched = { ...part, result: updated as typeof part.result };
              }
            }
          } catch {
            // Fail closed to original tool result
          }
          if (!cancelled) {
            controller.enqueue(enriched);
          }
        });
        return;
      }

      emitChain = emitChain.then(() => {
        if (!cancelled) {
          controller.enqueue(part);
        }
      });
    };

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });

        task = sessions
          .runTurn({
            kind,
            opencodeSessionID,
            forkSourceSessionID,
            agent,
            modelId: this.modelId,
            thoughtLevel,
            systemPromptAppend,
            resolveContent: ({ isExistingSession }) =>
              buildAcpPromptBlocks(options.prompt, {
                isExistingSession,
                kind,
              }),
            onSessionReady: ({ acpSessionId, mcpServerNames, resolveTerminalOutput }) => {
              activeAcpSessionId = acpSessionId;
              translator.setMappingOptions({
                ...(mcpServerNames ? { knownMcpServers: mcpServerNames } : {}),
                ...(resolveTerminalOutput ? { resolveTerminalOutput } : {}),
              });
            },
            signal,
            onUpdate: (update) => {
              if (cancelled) return;
              for (const part of translator.handleUpdate(update)) {
                enqueuePart(controller, part);
              }
            },
          })
          .then(
            async (result) => {
              await emitChain;
              if (cancelled) return;
              for (const part of translator.finalize(result)) {
                controller.enqueue(part);
              }
              controller.close();
            },
            async (error) => {
              await emitChain;
              if (cancelled) return;
              controller.error(error);
            },
          );
      },
      cancel: () => {
        cancelled = true;
        abort.abort();
        return task;
      },
    });

    return { stream };
  }
}
