import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  supportsEagerMcpServers,
  supportsPromptSteering,
  supportsSessionResume,
} from "../src/acp/protocol.js";
import { resolvePluginConfig } from "../src/config.js";
import {
  AntigravityAcpLanguageModel,
  HEADER_KIND,
  HEADER_SESSION_ID,
} from "../src/language-model.js";
import {
  OPENCODE_MCP_BRIDGE_NAME,
  OpenCodeMcpBridge,
  unwrapQuotedArgumentKeys,
} from "../src/mcp-bridge.js";
import {
  handleAcpPermissionRequest,
  isOpenCodeBridgePermissionRequest,
} from "../src/permissions.js";
import { AntigravitySessionManager, type SessionIdStore } from "../src/sessions.js";
import {
  antigravityManagedPath,
  decodeInvokeRecord,
  formatSessionSubagentsMarkdown,
  formatSubagentToolResultSupplement,
  INVOKE_SUBAGENT_STEP_TYPE,
  parseChildTranscript,
  parseSubagentLaunches,
  protoFields,
  readAllSessionSubagentWork,
  readSubagentWorkForToolCall,
} from "../src/subagents.js";
import {
  formatAntigravityUsageMarkdown,
  parseAntigravityUsageOutput,
  probeAntigravityUsage,
} from "../src/usage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = path.join(__dirname, "mock-acp-agent.mjs");

// Minimal protobuf encoder for building realistic `exa.cortex_pb` test fixtures.
function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let n = value >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}

function encodeBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodeStringField(fieldNumber: number, value: string): Uint8Array {
  return encodeBytesField(fieldNumber, new TextEncoder().encode(value));
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

describe("T3 Code feature 1: eagerMcpServers, quoted-key unwrapping & bridge auto-allow", () => {
  test("detects version-gated capabilities accurately", () => {
    expect(supportsEagerMcpServers({ protocolVersion: 1, agentInfo: { version: "1.5.26" } })).toBe(true);
    expect(supportsEagerMcpServers({ protocolVersion: 1, agentInfo: { version: "1.6.4" } })).toBe(true);
    expect(supportsEagerMcpServers({ protocolVersion: 1, agentInfo: { version: "1.5.25" } })).toBe(false);

    expect(supportsPromptSteering({ protocolVersion: 1, agentInfo: { version: "1.5.0" } })).toBe(true);
    expect(supportsPromptSteering({ protocolVersion: 1, agentInfo: { version: "1.4.9" } })).toBe(false);

    expect(
      supportsSessionResume({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      }),
    ).toBe(true);
    expect(supportsSessionResume({ protocolVersion: 1 })).toBe(false);
  });

  test("unwrapQuotedArgumentKeys decodes nested JSON-quoted keys and avoids collisions", () => {
    expect(
      unwrapQuotedArgumentKeys({
        '"title"': "Hello",
        '"a@b"': 1,
        '"nested"': [{ '"key"': "x" }],
      }),
    ).toEqual({
      title: "Hello",
      "a@b": 1,
      nested: [{ key: "x" }],
    });

    // Collision safety: if both `"a"` and `a` exist, keep original keys intact.
    expect(
      unwrapQuotedArgumentKeys({
        a: 1,
        '"a"': 2,
      }),
    ).toEqual({
      a: 1,
      '"a"': 2,
    });
  });

  test("auto-allows our opencode ask_user_question MCP bridge permission prompt without nagging", async () => {
    let assertCalled = false;
    const ctx = {
      permission: {
        assert: async () => {
          assertCalled = true;
        },
      } as never,
      session: {} as never,
    };

    const proxiedParams = {
      sessionId: "acp-1",
      toolCall: {
        toolCallId: "tc-mcp-1",
        name: "call_mcp_tool",
        title: "MCP Tool ask_user_question?",
        rawInput: { ServerName: "opencode", ToolName: "ask_user_question", Arguments: {} },
      },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "deny", kind: "reject_once" },
      ],
    };

    expect(isOpenCodeBridgePermissionRequest(proxiedParams)).toBe(true);
    const res = await handleAcpPermissionRequest(
      {
        ctx,
        opencodeSessionID: "oc-1",
        kind: "primary",
        bridgePermissions: true,
        autoAllowQuestionBridge: true,
      },
      proxiedParams,
    );
    expect(res).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(assertCalled).toBe(false);

    // Spoofed command with CommandLine must NOT be auto-allowed
    expect(
      isOpenCodeBridgePermissionRequest({
        ...proxiedParams,
        toolCall: {
          toolCallId: "tc-spoof",
          title: "Run mcp_opencode_ask_user_question?",
          rawInput: { CommandLine: "rm -rf /" },
        },
      }),
    ).toBe(false);
  });

  test("sends _meta.antigravity.eagerMcpServers and handles quoted keys end-to-end", async () => {
    const formCtx = {
      permission: { assert: async () => {} } as never,
      session: {
        form: {
          create: async (input: { title: string; fields: unknown[] }) => ({
            id: "quoted-form-1",
            title: input.title,
            fields: input.fields,
          }),
          get: async () => ({
            id: "quoted-form-1",
            state: { status: "answered", answer: { target: "canary" } },
          }),
          cancel: async () => {},
        },
      } as never,
    };

    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      bridgeMcp: true,
      bridgeQuestionTool: true,
      eagerMcpServers: true,
    });
    const mcpBridge = new OpenCodeMcpBridge(formCtx);
    const manager = new AntigravitySessionManager(config, process.cwd(), formCtx, {
      getMcpServers: () => [["docs", { type: "remote", url: "https://docs.example.com/mcp" }]],
      mcpBridge,
    });
    const lm = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager);

    try {
      const inspectRes = await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_META_INSPECT" }] }],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-eager-1" },
      });
      const inspectText = inspectRes.content.find((p) => p.type === "text")?.text ?? "";
      const parsed = JSON.parse(inspectText) as { eagerMcpServers: string[] | null };
      expect(parsed.eagerMcpServers).toEqual([OPENCODE_MCP_BRIDGE_NAME, "docs"]);

      const quotedRes = await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_QUOTED_MCP_QUESTION" }] }],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-eager-1" },
      });
      const quotedText = quotedRes.content.find((p) => p.type === "text")?.text ?? "";
      expect(JSON.parse(quotedText)).toEqual({
        status: "answered",
        answers: { target: "canary" },
      });
    } finally {
      await manager.closeAll();
      await mcpBridge.close();
    }
  });
});

describe("T3 Code feature 2: session/resume, wait-for-prompt cancel & prompt steering", () => {
  test("persists ACP session ID and restores via session/resume with incremental prompt after reload", async () => {
    const backing = new Map<string, string>();
    const sessionStore: SessionIdStore = {
      get: async (id) => backing.get(id),
      set: async (id, acpId) => {
        backing.set(id, acpId);
      },
      delete: async (id) => {
        backing.delete(id);
      },
    };

    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      resumeSessions: true,
      bridgeQuestionTool: false,
      bridgeMcp: false,
    });
    const ctx = { permission: { assert: async () => {} } as never, session: {} as never };

    const manager1 = new AntigravitySessionManager(config, process.cwd(), ctx, { sessionStore });
    const lm1 = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager1);

    let firstAcpId = "";
    try {
      const res1 = await lm1.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_META_INSPECT turn1" }] }],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-resume-1" },
      });
      const data1 = JSON.parse(res1.content.find((p) => p.type === "text")?.text ?? "") as {
        sessionId: string;
        resumed: boolean;
      };
      firstAcpId = data1.sessionId;
      expect(data1.resumed).toBe(false);
      expect(backing.get("oc-resume-1")).toBe(firstAcpId);
    } finally {
      // Simulate process close / OpenCode restart (without deleting session)
      await manager1.closeAll();
    }

    const manager2 = new AntigravitySessionManager(config, process.cwd(), ctx, { sessionStore });
    const lm2 = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager2);
    try {
      const res2 = await lm2.doGenerate({
        prompt: [
          { role: "user", content: [{ type: "text", text: "old message should not be re-dumped" }] },
          { role: "assistant", content: [{ type: "text", text: "old reply" }] },
          { role: "user", content: [{ type: "text", text: "TRIGGER_META_INSPECT turn2" }] },
        ],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-resume-1" },
      });
      const data2 = JSON.parse(res2.content.find((p) => p.type === "text")?.text ?? "") as {
        sessionId: string;
        resumed: boolean;
        promptText: string;
      };
      expect(data2.resumed).toBe(true);
      expect(data2.sessionId).toBe(firstAcpId);
      // Because session/resume succeeded, prior history was NOT flattened into the prompt!
      expect(data2.promptText).toBe("TRIGGER_META_INSPECT turn2");

      // Deleting the session with forget: true clears the persisted mapping
      await manager2.closeSession("oc-resume-1", { forget: true });
      expect(backing.has("oc-resume-1")).toBe(false);
    } finally {
      await manager2.closeAll();
    }
  });

  test("reports final step context usage on multi-step ACP turns and resets ACP session after compaction", async () => {
    const backing = new Map<string, string>();
    const sessionStore: SessionIdStore = {
      get: async (id) => backing.get(id),
      set: async (id, acpId) => {
        backing.set(id, acpId);
      },
      delete: async (id) => {
        backing.delete(id);
      },
    };

    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      resumeSessions: true,
      bridgeQuestionTool: false,
      bridgeMcp: false,
    });
    const ctx = { permission: { assert: async () => {} } as never, session: {} as never };
    const manager = new AntigravitySessionManager(config, process.cwd(), ctx, { sessionStore });
    const lm = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager);

    try {
      // 1. Multi-step turn reports single-step context occupancy (14,102), not cumulative 27,863
      const multiRes = await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_MULTISTEP_USAGE" }] }],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-compact-1" },
      });
      expect(multiRes.usage).toEqual({
        inputTokens: { total: 14_051, noCache: 2_617, cacheRead: 11_434, cacheWrite: 0 },
        outputTokens: { total: 51, text: 9, reasoning: 42 },
      });

      const firstInspect = await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_META_INSPECT before" }] }],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-compact-1" },
      });
      const firstData = JSON.parse(firstInspect.content.find((p) => p.type === "text")?.text ?? "") as {
        sessionId: string;
        pid: number;
      };
      expect(backing.get("oc-compact-1")).toBe(firstData.sessionId);
      expect(manager.hasSession("oc-compact-1")).toBe(true);

      // 2. Completing a compaction request resets & forgets the old persistent ACP session
      await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "Summarize session" }] }],
        headers: { [HEADER_KIND]: "compaction", [HEADER_SESSION_ID]: "oc-compact-1" },
      });
      expect(manager.hasSession("oc-compact-1")).toBe(false);
      expect(backing.has("oc-compact-1")).toBe(false);

      // 3. Next primary turn starts a brand-new ACP session (not resumed) and forwards checkpoint context
      const postCompact = await lm.doGenerate({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "<conversation-checkpoint>summary</conversation-checkpoint>" }],
          },
          {
            role: "user",
            content: [{ type: "text", text: "TRIGGER_META_INSPECT follow-up" }],
          },
        ],
        headers: { [HEADER_KIND]: "primary", [HEADER_SESSION_ID]: "oc-compact-1" },
      });
      const postData = JSON.parse(postCompact.content.find((p) => p.type === "text")?.text ?? "") as {
        sessionId: string;
        pid: number;
        resumed: boolean;
        promptText: string;
      };
      expect(postData.resumed).toBe(false);
      expect(postData.pid).not.toBe(firstData.pid);
      expect(postData.promptText).toContain("<conversation-checkpoint>summary</conversation-checkpoint>");
      expect(postData.promptText).toContain("TRIGGER_META_INSPECT follow-up");
    } finally {
      await manager.closeAll();
    }
  });

  test("wait-for-prompt cancel sends session/cancel and settles with final output cleanly", async () => {
    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      bridgeQuestionTool: false,
      bridgeMcp: false,
      cancelTimeoutMs: 5_000,
    });
    const ctx = { permission: { assert: async () => {} } as never, session: {} as never };
    const manager = new AntigravitySessionManager(config, process.cwd(), ctx);

    try {
      const abort = new AbortController();
      const chunks: string[] = [];

      const turnPromise = manager.runTurn({
        kind: "primary",
        opencodeSessionID: "oc-cancel-1",
        modelId: "gemini-4-neon",
        content: [{ type: "text", text: "TRIGGER_SLOW_TURN" }],
        signal: abort.signal,
        onUpdate: ({ update }) => {
          if (update.sessionUpdate !== "agent_message_chunk") return;
          const text = (update.content as { text?: string } | undefined)?.text;
          if (text) {
            chunks.push(text);
            if (text === "working...") {
              abort.abort();
            }
          }
        },
      });

      const result = await turnPromise;
      expect(result.stopReason).toBe("cancelled");
      expect(chunks).toEqual(["working...", "gracefully-cancelled"]);
    } finally {
      await manager.closeAll();
    }
  });

  test("prompt steering dispatches concurrent follow-up prompt without deadlocking behind active turn", async () => {
    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      bridgeQuestionTool: false,
      bridgeMcp: false,
      promptSteering: true,
    });
    const ctx = { permission: { assert: async () => {} } as never, session: {} as never };
    const manager = new AntigravitySessionManager(config, process.cwd(), ctx);

    try {
      let onStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        onStarted = resolve;
      });
      const seenChunks: string[] = [];

      const baseTurn = manager.runTurn({
        kind: "primary",
        opencodeSessionID: "oc-steer-1",
        modelId: "gemini-4-neon",
        content: [{ type: "text", text: "TRIGGER_STEER_BASE" }],
        onUpdate: ({ update }) => {
          const text = (update.content as { text?: string } | undefined)?.text;
          if (text) {
            seenChunks.push(text);
            if (text === "base-started") onStarted();
          }
        },
      });

      await started;

      // Send a concurrent steering prompt on the SAME session while baseTurn is still active!
      const steerTurn = manager.runTurn({
        kind: "primary",
        opencodeSessionID: "oc-steer-1",
        modelId: "gemini-4-neon",
        content: [{ type: "text", text: "TRIGGER_STEER_FOLLOWUP" }],
        onUpdate: ({ update }) => {
          const text = (update.content as { text?: string } | undefined)?.text;
          if (text) seenChunks.push(text);
        },
      });

      const [r1, r2] = await Promise.all([baseTurn, steerTurn]);
      expect(r1.stopReason).toBe("end_turn");
      expect(r2.stopReason).toBe("end_turn");
      expect(seenChunks).toContain("steered-ok");
    } finally {
      await manager.closeAll();
    }
  });
});

describe("T3 Code feature 3: read-only subagent child-work tracking", () => {
  test("parses invoke_subagent single/batch and swarm add launches with safety cap", () => {
    expect(
      parseSubagentLaunches("invoke_subagent", {
        Role: "Codebase Researcher",
        Prompt: "Find all routes",
      }),
    ).toEqual([{ role: "Codebase Researcher", prompt: "Find all routes" }]);

    expect(
      parseSubagentLaunches("invoke_subagent", {
        Subagents: [
          { Role: "A", Prompt: "Task A" },
          { Role: "B", Prompt: "Task B" },
        ],
      }),
    ).toEqual([
      { role: "A", prompt: "Task A" },
      { role: "B", prompt: "Task B" },
    ]);

    const swarmLaunches = parseSubagentLaunches("swarm", {
      action: "add",
      name: "worker",
      brief: "Audit files",
      n: 999,
    });
    expect(swarmLaunches).toHaveLength(64);
    expect(swarmLaunches[0]?.role).toBe("worker-1");
  });

  test("reads protobuf invoke_subagent steps from SQLite DB + child transcript.jsonl and blocks symlinks", async () => {
    const tmpProfile = await mkdtemp(path.join(os.tmpdir(), "acp-subagent-profile-"));
    try {
      const rootSessionId = "root-session-123";
      const childConvId = "child-conv-456";
      const convDir = path.join(tmpProfile, "antigravity-cli", "conversations");
      const childLogsDir = path.join(
        tmpProfile,
        "antigravity-cli",
        "brain",
        childConvId,
        ".system_generated",
        "logs",
      );
      await mkdir(convDir, { recursive: true });
      await mkdir(childLogsDir, { recursive: true });

      const transcriptPath = path.join(childLogsDir, "transcript.jsonl");
      const transcriptLines = [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          content: "Launch prompt: Inspect auth module",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: "gemini-helium",
          tool_calls: [
            { name: "read_file", args: { Path: JSON.stringify("src/auth.ts") } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "VIEW_FILE",
          status: "DONE",
          content: "Created At: 2026-01-01\nexport const ok = true;",
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          model: "gemini-helium",
          content: "Auth module looks clean.",
        }),
      ].join("\n");
      await writeFile(transcriptPath, transcriptLines, "utf8");

      // Build synthetic protobuf payloads matching `exa.cortex_pb` field numbers:
      // Planner step (idx=4): STEP_PLANNER_RESPONSE(20) -> PLANNER_TOOL_CALLS(7) -> { id(1), name(2) }
      const plannerCall = concatBytes(
        encodeStringField(1, "call-sub-99"),
        encodeStringField(2, "invoke_subagent"),
      );
      const plannerPayload = encodeBytesField(20, encodeBytesField(7, plannerCall));

      // Invoke step (idx=5, step_type=127):
      // STEP_METADATA(5) -> METADATA_TOOL_CALL(4) -> id(1)
      // STEP_INVOKE_SUBAGENT(143) -> INVOKE_SPECS(9) { role(2), prompt(3) }, INVOKE_RESULTS(10) { id(1) }
      const metaPayload = encodeBytesField(
        5,
        encodeBytesField(4, encodeStringField(1, "call-sub-99")),
      );
      const specPayload = concatBytes(
        encodeStringField(2, "Auth Auditor"),
        encodeStringField(3, "Inspect auth module"),
      );
      const resultPayload = encodeStringField(1, childConvId);
      const invokePayload = concatBytes(
        metaPayload,
        encodeBytesField(
          143,
          concatBytes(encodeBytesField(9, specPayload), encodeBytesField(10, resultPayload)),
        ),
      );

      // Verify low-level protobuf decoders directly
      expect(protoFields(invokePayload).length).toBe(2);
      const decodedRecord = decodeInvokeRecord(invokePayload);
      expect(decodedRecord?.toolCallId).toBe("call-sub-99");
      expect(decodedRecord?.children[0]?.conversationId).toBe(childConvId);

      // Write real SQLite DB
      const dbPath = path.join(convDir, `${rootSessionId}.db`);
      const db = new Database(dbPath);
      db.run(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)",
      );
      db.prepare("INSERT INTO steps (idx, step_type, step_payload, step_format) VALUES (?, ?, ?, 0)").run(
        4,
        15,
        plannerPayload,
      );
      db.prepare("INSERT INTO steps (idx, step_type, step_payload, step_format) VALUES (?, ?, ?, 0)").run(
        5,
        INVOKE_SUBAGENT_STEP_TYPE,
        invokePayload,
      );
      db.close();

      // Lookup by auto-approved toolCallId format `<rootSessionId>:<plannerIdx>`
      const work = await readSubagentWorkForToolCall({
        profileDirectory: tmpProfile,
        rootSessionId,
        toolCallId: `${rootSessionId}:4`,
        toolName: "invoke_subagent",
        rawInput: { Role: "Auth Auditor", Prompt: "Inspect auth module" },
      });

      expect(work).toBeDefined();
      expect(work?.children).toHaveLength(1);
      const child = work!.children[0]!;
      expect(child.role).toBe("Auth Auditor");
      expect(child.model).toBe("gemini-helium");
      expect(child.status).toBe("completed");
      expect(child.toolCalls).toEqual([
        { name: "read_file", status: "completed", summary: "src/auth.ts" },
      ]);
      expect(child.lastMessage).toBe("Auth module looks clean.");

      const supplement = formatSubagentToolResultSupplement(work!);
      expect(supplement).toContain("[Antigravity Subagent Activity]");
      expect(supplement).toContain("Auth Auditor (completed, gemini-helium, 1 tool call(s))");
      expect(supplement).toContain("read_file(src/auth.ts)");

      const allBatches = await readAllSessionSubagentWork({
        profileDirectory: tmpProfile,
        rootSessionId,
      });
      expect(allBatches).toHaveLength(1);
      const md = formatSessionSubagentsMarkdown(rootSessionId, allBatches);
      expect(md).toContain("## Antigravity Subagent Work");
      expect(md).toContain("**Auth Auditor**");

      // Symlink defense check: symlinked component must be rejected
      const linkPath = path.join(convDir, "symlinked.db");
      await symlink(dbPath, linkPath);
      const blocked = await antigravityManagedPath(
        tmpProfile,
        ["antigravity-cli", "conversations", "symlinked.db"],
        "file",
      );
      expect(blocked).toBeUndefined();

      // Standalone transcript parser check
      const parsed = parseChildTranscript(transcriptLines, {
        conversationId: childConvId,
        role: "Tester",
        prompt: "Test",
      });
      expect(parsed.stepCount).toBe(4);
    } finally {
      await rm(tmpProfile, { recursive: true, force: true });
    }
  });
});

describe("T3 Code feature 4: agy usage quota parsing & command probe", () => {
  test("parses standard agy usage --json output and formats Markdown table", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini Neon, Gemini Helium",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.9327,
                  reset_time: "2027-01-04T15:43:05Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.6,
                  reset_time: "2026-12-28T17:48:48Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityUsageOutput(sample, "2026-12-28T14:00:00Z");
    expect(parsed.status).toBe("ready");
    if (parsed.status !== "ready") return;
    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0]?.buckets[0]?.remainingPercent).toBe(93);
    expect(parsed.groups[0]?.buckets[1]?.remainingPercent).toBe(60);
    expect(parsed.groups[1]?.buckets[0]?.remainingPercent).toBe(100);

    const md = formatAntigravityUsageMarkdown(parsed);
    expect(md).toContain("## Antigravity Quota Usage");
    expect(md).toContain("### Gemini Models");
    expect(md).toContain("**93%**");
    expect(md).toContain("`2027-01-04T15:43:05Z`");
  });

  test("handles enterprise managed accounts and CLI error responses cleanly", async () => {
    const enterprisePayload = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Please contact your administrator for usage details.",
              buckets: [],
            },
          ],
        },
      },
    });
    const enterprise = parseAntigravityUsageOutput(enterprisePayload);
    expect(enterprise.status).toBe("unsupported");

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-usage-bin-"));
    try {
      const outdatedBin = path.join(tmpDir, "fake-agy-old");
      await writeFile(
        outdatedBin,
        `#!/bin/sh\necho 'error: unexpected argument "usage"' >&2\nexit 2\n`,
        "utf8",
      );
      await chmod(outdatedBin, 0o755);

      const outdatedRes = await probeAntigravityUsage({
        command: outdatedBin,
        probeTimeoutMs: 5_000,
      });
      expect(outdatedRes.status).toBe("outdated");

      const unauthBin = path.join(tmpDir, "fake-agy-unauth");
      await writeFile(unauthBin, `#!/bin/sh\necho 'Please sign in first' >&2\nexit 1\n`, "utf8");
      await chmod(unauthBin, 0o755);

      const unauthRes = await probeAntigravityUsage({
        command: unauthBin,
        probeTimeoutMs: 5_000,
      });
      expect(unauthRes.status).toBe("needs_auth");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
