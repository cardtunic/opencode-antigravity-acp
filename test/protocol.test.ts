import { describe, expect, test } from "bun:test";
import {
  compareVersions,
  formatToolOutput,
  normalizeToolInputJson,
  normalizeToolName,
  parseAntigravityVersion,
  supportsSystemPromptAppend,
} from "../src/acp/protocol.js";
import { buildOpenCodeModels, extractCatalogFromSession, isAuthError } from "../src/catalog.js";
import { resolvePluginConfig } from "../src/config.js";
import {
  AcpStreamTranslator,
  buildAcpPromptBlocks,
  mapAcpUsageToV3,
  mapStopReasonToV3,
  reconcileUsageWithContextUsed,
} from "../src/language-model.js";
import { handleAcpPermissionRequest, inferOpenCodePermissionAction } from "../src/permissions.js";
import { AcpRpcError } from "../src/acp/client.js";

describe("protocol & config helpers", () => {
  test("parses and compares Antigravity versions", () => {
    expect(parseAntigravityVersion("1.6.4")).toEqual([1, 6, 4]);
    expect(parseAntigravityVersion("agy_acp_server_1.5.1")).toEqual([1, 5, 1]);
    expect(parseAntigravityVersion("v2.0.0")).toEqual([2, 0, 0]);
    expect(compareVersions([1, 6, 4], [1, 5, 1])).toBeGreaterThan(0);
    expect(compareVersions([1, 4, 9], [1, 5, 1])).toBeLessThan(0);
  });

  test("resolves plugin config with defaults and overrides", () => {
    const defaults = resolvePluginConfig(undefined, {});
    expect(defaults.command).toBe("agy");
    expect(defaults.mode).toBe("default");
    expect(defaults.authMethod).toBe("oauth-personal");
    expect(defaults.appendSystemPrompt).toBe(true);
    expect(defaults.bridgePermissions).toBe(true);

    const custom = resolvePluginConfig(
      {
        command: "/custom/agy",
        args: ["--sandbox"],
        mode: "accept-edits",
        idleTimeoutMs: 5000,
      },
      {},
    );
    expect(custom.command).toBe("/custom/agy");
    expect(custom.args).toEqual(["--sandbox"]);
    expect(custom.mode).toBe("accept-edits");
    expect(custom.idleTimeoutMs).toBe(5000);
  });

  test("detects systemPrompt.append capability", () => {
    expect(
      supportsSystemPromptAppend({
        protocolVersion: 1,
        agentCapabilities: {
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      }),
    ).toBe(true);
    expect(supportsSystemPromptAppend({ protocolVersion: 1 })).toBe(false);
  });

  test("normalizes tool names, inputs, and outputs", () => {
    expect(normalizeToolName({ name: "run_command", kind: "execute" })).toBe("run_command");
    expect(normalizeToolName({ kind: "read" })).toBe("antigravity_read");
    expect(normalizeToolInputJson({ rawInput: { CommandLine: "ls" } })).toBe(
      '{"CommandLine":"ls"}',
    );
    expect(
      formatToolOutput({
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "ok" } }],
      }),
    ).toEqual({ output: "ok", isError: false });
    expect(
      formatToolOutput({
        status: "failed",
        rawOutput: { error: "permission denied" },
      }),
    ).toEqual({ output: "permission denied", isError: true });
  });
});

describe("catalog extraction & OpenCode model building", () => {
  test("extracts per-model thought levels from configOptions + availableModels", () => {
    const catalog = extractCatalogFromSession(
      {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
        agentCapabilities: {
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        },
      },
      {
        sessionId: "sess-1",
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
            { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
          currentModelId: "gemini-4-neon-high",
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini Neon" },
              { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
        ],
      },
      1_048_576,
    );

    expect(catalog.models).toHaveLength(2);
    expect(catalog.models[0]?.thoughtLevels).toEqual(["low", "high", "xhigh"]);
    expect(catalog.models[0]?.defaultThoughtLevel).toBe("high");
    expect(catalog.models[1]?.thoughtLevels).toEqual([]);

    const ocModels = buildOpenCodeModels("antigravity-acp", catalog);
    expect(String(ocModels[0]?.id)).toBe("gemini-4-neon");
    expect(ocModels[0]?.variants.map((v) => String(v.id))).toEqual(["low", "high", "xhigh"]);
    expect(ocModels[0]?.capabilities.input).toContain("image");
    expect(ocModels[0]?.capabilities.input).toContain("audio");
    expect(ocModels[0]?.cost).toEqual([]);
  });

  test("classifies ACP auth errors accurately", () => {
    expect(isAuthError(new AcpRpcError({ code: -32000, message: "Unauthenticated: please login" }))).toBe(true);
    expect(isAuthError(new Error("SUBSCRIPTION_REQUIRED"))).toBe(true);
    expect(isAuthError(new Error("network timeout"))).toBe(false);
  });
});

describe("AcpStreamTranslator", () => {
  test("translates reasoning, hosted tool calls, tool results, text, and usage cleanly", () => {
    const translator = new AcpStreamTranslator();

    const p1 = translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } },
    });
    expect(p1.map((p) => p.type)).toEqual(["reasoning-start", "reasoning-delta"]);

    const p2 = translator.handleUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "run_command",
        status: "in_progress",
        rawInput: { CommandLine: "echo hi" },
      },
    });
    expect(p2.map((p) => p.type)).toEqual(["reasoning-end", "tool-call"]);
    const toolCallPart = p2[1];
    expect(toolCallPart?.type === "tool-call" && toolCallPart.providerExecuted).toBe(true);
    expect(toolCallPart?.type === "tool-call" && toolCallPart.toolName).toBe("shell");
    expect(toolCallPart?.type === "tool-call" && toolCallPart.input).toBe('{"command":"echo hi"}');

    const p3 = translator.handleUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        name: "run_command",
        status: "completed",
        rawOutput: { output: "hi\n", exit_code: 0 },
      },
    });
    expect(p3).toEqual([
      {
        type: "tool-result",
        toolCallId: "tc-1",
        toolName: "shell",
        result: { type: "text", value: "hi\n" },
      },
    ]);

    const p4 = translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done!" } },
    });
    expect(p4.map((p) => p.type)).toEqual(["text-start", "text-delta"]);

    const p5 = translator.finalize({
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, thoughtTokens: 5 },
    });
    expect(p5.map((p) => p.type)).toEqual(["text-end", "finish"]);
    expect(mapStopReasonToV3("max_tokens").unified).toBe("length");
    expect(mapAcpUsageToV3({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, thoughtTokens: 5 })).toEqual({
      inputTokens: { total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined },
      outputTokens: { total: 20, text: 15, reasoning: 5 },
    });
  });

  test("handles Antigravity disjoint inputTokens + cachedReadTokens accurately", () => {
    // Live `agy acp` format where `inputTokens` is uncached-only and
    // `inputTokens + cachedReadTokens + outputTokens === totalTokens`.
    expect(
      mapAcpUsageToV3({
        inputTokens: 2294,
        cachedReadTokens: 11419,
        cachedWriteTokens: 0,
        outputTokens: 14,
        thoughtTokens: 12,
        totalTokens: 13727,
      }),
    ).toEqual({
      inputTokens: { total: 13713, noCache: 2294, cacheRead: 11419, cacheWrite: 0 },
      outputTokens: { total: 14, text: 2, reasoning: 12 },
    });

    // Also disjoint when uncached input exceeds cache read, disambiguated via totalTokens.
    expect(
      mapAcpUsageToV3({
        inputTokens: 10000,
        cachedReadTokens: 2000,
        cachedWriteTokens: 0,
        outputTokens: 100,
        thoughtTokens: 20,
        totalTokens: 12100,
      }),
    ).toEqual({
      inputTokens: { total: 12000, noCache: 10000, cacheRead: 2000, cacheWrite: 0 },
      outputTokens: { total: 100, text: 80, reasoning: 20 },
    });
  });

  test("reports final single-step context occupancy instead of cumulative multi-step turnUsage", () => {
    const translator = new AcpStreamTranslator();

    // Initial zero usage_update on fresh session should not poison later usage
    translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 },
    });

    // Simulate 20 internal tool-call steps accumulating >3.5M cumulative cache reads
    // while real context occupancy only grows from 100k to 216k.
    let cumIn = 0;
    let cumCr = 0;
    let cumOut = 0;
    let cumThought = 0;
    for (let step = 0; step < 20; step++) {
      const stepIn = 2_500;
      const stepCr = 100_000 + step * 6_000;
      const stepOut = 500;
      const stepThought = 150;
      cumIn += stepIn;
      cumCr += stepCr;
      cumOut += stepOut;
      cumThought += stepThought;
      const stepUsed = stepIn + stepCr + stepOut;
      translator.handleUpdate({
        sessionId: "s1",
        update: {
          sessionUpdate: "usage_update",
          used: stepUsed,
          size: 1_048_576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: cumIn,
                cachedReadTokens: cumCr,
                cachedWriteTokens: 0,
                outputTokens: cumOut,
                thoughtTokens: cumThought,
                totalTokens: cumIn + cumCr + cumOut,
              },
            },
          },
        },
      });
    }

    // Duplicate final usage_update must not zero out the last step
    translator.handleUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500 + 214_000 + 500,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: cumIn,
              cachedReadTokens: cumCr,
              cachedWriteTokens: 0,
              outputTokens: cumOut,
              thoughtTokens: cumThought,
              totalTokens: cumIn + cumCr + cumOut,
            },
          },
        },
      },
    });

    const parts = translator.finalize({
      stopReason: "end_turn",
      usage: {
        inputTokens: cumIn,
        cachedReadTokens: cumCr,
        cachedWriteTokens: 0,
        outputTokens: cumOut,
        thoughtTokens: cumThought,
        totalTokens: cumIn + cumCr + cumOut,
      },
    });

    const finish = parts.find((p) => p.type === "finish");
    expect(finish?.type).toBe("finish");
    if (finish?.type !== "finish") return;

    // Must report ONLY the final step's real context occupancy (217,000), NOT the 3.2M+ sum!
    expect(finish.usage).toEqual({
      inputTokens: { total: 216_500, noCache: 2_500, cacheRead: 214_000, cacheWrite: 0 },
      outputTokens: { total: 500, text: 350, reasoning: 150 },
    });
  });

  test("reconciles cumulative result.usage against usage_update.used when turnUsage is absent", () => {
    const translator = new AcpStreamTranslator();
    translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "usage_update", used: 216_315, size: 1_048_576 },
    });

    const parts = translator.finalize({
      stopReason: "end_turn",
      usage: {
        inputTokens: 114_753,
        cachedReadTokens: 4_074_640,
        cachedWriteTokens: 0,
        outputTokens: 57_719,
        thoughtTokens: 10_143,
        totalTokens: 4_247_112,
      },
    });

    const finish = parts.find((p) => p.type === "finish");
    expect(finish?.type).toBe("finish");
    if (finish?.type !== "finish") return;

    const totalReported =
      (finish.usage.inputTokens.total ?? 0) + (finish.usage.outputTokens.total ?? 0);
    expect(totalReported).toBe(216_315);
    expect(finish.usage.inputTokens.total).toBeDefined();
    expect(
      (finish.usage.inputTokens.noCache ?? 0) +
        (finish.usage.inputTokens.cacheRead ?? 0) +
        (finish.usage.inputTokens.cacheWrite ?? 0),
    ).toBe(finish.usage.inputTokens.total ?? -1);

    // Also synthesizes usage from `used` alone when result.usage is omitted.
    expect(reconcileUsageWithContextUsed(undefined, 15_000)).toEqual({
      inputTokens: { total: 15_000, noCache: 15_000, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    });
  });

  test("builds incremental prompts for existing sessions and full context for new ones", () => {
    const prompt = [
      { role: "system" as const, content: "Be concise" },
      { role: "user" as const, content: [{ type: "text" as const, text: "First question" }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "First answer" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "Second question" }] },
    ];

    const warm = buildAcpPromptBlocks(prompt, { isExistingSession: true, kind: "primary" });
    expect(warm).toEqual([{ type: "text", text: "Second question" }]);

    const cold = buildAcpPromptBlocks(prompt, { isExistingSession: false, kind: "primary" });
    expect(cold).toHaveLength(2);
    expect(cold[0]?.type === "text" && cold[0].text).toContain("First question");
    expect(cold[1]).toEqual({ type: "text", text: "Second question" });
  });
});

describe("permission bridge", () => {
  test("infers OpenCode permission actions from ACP tool calls", () => {
    expect(inferOpenCodePermissionAction({ toolCallId: "1", kind: "execute", name: "run_command" })).toBe("bash");
    expect(inferOpenCodePermissionAction({ toolCallId: "2", kind: "edit", name: "edit_file" })).toBe("edit");
    expect(inferOpenCodePermissionAction({ toolCallId: "3", kind: "read", name: "read_file" })).toBe("read");
    expect(inferOpenCodePermissionAction({ toolCallId: "4", kind: "fetch", name: "web_search" })).toBe("webfetch");
  });

  test("auto-rejects permissions on auxiliary requests (title/compaction/generate)", async () => {
    const called: string[] = [];
    const res = await handleAcpPermissionRequest(
      {
        ctx: {
          permission: {
            assert: async () => {
              called.push("assert");
            },
          } as never,
          session: {} as never,
        },
        opencodeSessionID: "sess-1",
        kind: "title",
        bridgePermissions: true,
      },
      {
        sessionId: "acp-1",
        toolCall: { toolCallId: "tc-1", kind: "execute", name: "run_command" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      },
    );
    expect(called).toEqual([]);
    expect(res).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  });

  test("forwards primary permission requests to ctx.permission.assert", async () => {
    let seenAction: string | undefined;
    const res = await handleAcpPermissionRequest(
      {
        ctx: {
          permission: {
            assert: async (input: { action: string }) => {
              seenAction = input.action;
            },
          } as never,
          session: {} as never,
        },
        opencodeSessionID: "sess-1",
        kind: "primary",
        bridgePermissions: true,
      },
      {
        sessionId: "acp-1",
        toolCall: {
          toolCallId: "tc-1",
          kind: "execute",
          name: "run_command",
          rawInput: { CommandLine: "echo test" },
        },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      },
    );
    expect(seenAction).toBe("bash");
    expect(res).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  });
});
