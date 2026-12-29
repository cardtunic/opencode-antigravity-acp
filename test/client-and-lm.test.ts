import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeAntigravityCatalog } from "../src/catalog.js";
import { resolvePluginConfig } from "../src/config.js";
import {
  AntigravityAcpLanguageModel,
  HEADER_KIND,
  HEADER_SESSION_ID,
} from "../src/language-model.js";
import {
  OPENCODE_MCP_BRIDGE_NAME,
  OPENCODE_QUESTION_TOOL_NAME,
  OPENCODE_QUESTION_TOOL_PROMPT,
  OpenCodeMcpBridge,
} from "../src/mcp-bridge.js";
import { AntigravitySessionManager } from "../src/sessions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = path.join(__dirname, "mock-acp-agent.mjs");

// Helper: invoke `node test/mock-acp-agent.mjs` by passing `node` as command and script as first arg?
// Wait: AcpClient runs `[command, "acp", "--stdio", ...args]`, so we create a tiny executable wrapper
// or use a mock script directly (it has `#!/usr/bin/env node` and ignores `acp --stdio`).
describe("AcpClient + AntigravitySessionManager + LanguageModelV3 (mock ACP agent)", () => {
  test("probes catalog, streams reasoning + hosted tool calls + permissions + text, and reuses session", async () => {
    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      mode: "default",
      idleTimeoutMs: 60_000,
    });

    const probe = await probeAntigravityCatalog(config, process.cwd());
    expect(probe.status).toBe("ready");
    if (probe.status !== "ready") return;
    expect(probe.catalog.models.map((m) => m.id)).toEqual(["gemini-4-neon"]);
    expect(probe.catalog.models[0]?.thoughtLevels).toEqual(["low", "high"]);

    const assertedPermissions: string[] = [];
    const manager = new AntigravitySessionManager(config, process.cwd(), {
      permission: {
        assert: async (input: { action: string }) => {
          assertedPermissions.push(input.action);
        },
      } as never,
      session: {} as never,
    });

    const lm = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager);

    try {
      // Turn 1: triggers hosted tool call + permission bridge
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_TOOL hello" }] }],
        headers: {
          [HEADER_KIND]: "primary",
          [HEADER_SESSION_ID]: "oc-sess-1",
        },
      });

      const parts = [];
      const reader = stream.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) parts.push(value);
      }

      expect(assertedPermissions).toEqual(["bash"]);
      expect(parts.some((p) => p.type === "reasoning-delta" && p.delta === "planning")).toBe(true);
      expect(
        parts.some(
          (p) =>
            p.type === "tool-call" &&
            p.toolName === "shell" &&
            p.input === '{"command":"echo mock"}' &&
            p.providerExecuted === true,
        ),
      ).toBe(true);
      expect(
        parts.some(
          (p) =>
            p.type === "tool-result" &&
            p.toolName === "shell" &&
            JSON.stringify(p.result) === JSON.stringify({ type: "text", value: "mock-ok" }),
        ),
      ).toBe(true);
      expect(parts.some((p) => p.type === "text-delta" && p.delta === "echo:TRIGGER_TOOL hello")).toBe(
        true,
      );
      expect(parts.at(-1)?.type).toBe("finish");
      expect(manager.hasSession("oc-sess-1")).toBe(true);

      // Turn 2: reuses warm ACP session and only sends the newest user message
      const gen = await lm.doGenerate({
        prompt: [
          { role: "user", content: [{ type: "text", text: "TRIGGER_TOOL hello" }] },
          { role: "assistant", content: [{ type: "text", text: "echo:TRIGGER_TOOL hello" }] },
          { role: "user", content: [{ type: "text", text: "follow-up" }] },
        ],
        headers: {
          [HEADER_KIND]: "primary",
          [HEADER_SESSION_ID]: "oc-sess-1",
        },
      });
      expect(gen.content).toContainEqual({ type: "text", text: "echo:follow-up" });
      expect(gen.usage.inputTokens.total).toBe(42);
      expect(gen.usage.outputTokens.reasoning).toBe(4);
    } finally {
      await manager.closeAll();
    }
  });

  test("delegates fs/* and terminal/*, forwards OpenCode MCP servers, and serves live ask_user_question MCP calls", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-e2e-"));
    const assertedActions: string[] = [];
    const formCtx = {
      permission: {
        assert: async (input: { action: string }) => {
          assertedActions.push(input.action);
        },
      } as never,
      session: {
        form: {
          create: async (input: { title: string; fields: unknown[] }) => ({
            id: "e2e-form-1",
            title: input.title,
            fields: input.fields,
          }),
          get: async () => ({
            id: "e2e-form-1",
            state: { status: "answered", answer: { target: "staging" } },
          }),
          cancel: async () => {},
        },
      } as never,
    };

    const config = resolvePluginConfig({
      command: MOCK_AGENT,
      mode: "default",
      delegateFs: true,
      delegateTerminal: true,
      bridgeMcp: true,
      bridgeQuestionTool: true,
    });

    const mcpBridge = new OpenCodeMcpBridge(formCtx);
    const manager = new AntigravitySessionManager(config, tmpDir, formCtx, {
      getMcpServers: () => [
        ["custom-docs", { type: "remote", url: "https://docs.example.com/mcp" }],
      ],
      mcpBridge,
    });

    const lm = new AntigravityAcpLanguageModel("antigravity-acp", "gemini-4-neon", manager);

    try {
      const res1 = await lm.doGenerate({
        prompt: [
          {
            role: "user",
            content: [{ type: "text", text: "TRIGGER_DELEGATION FILE=sub/delegated.txt" }],
          },
        ],
        headers: {
          [HEADER_KIND]: "primary",
          [HEADER_SESSION_ID]: "oc-e2e-1",
        },
      });

      const text1 = res1.content.find((p) => p.type === "text")?.text ?? "";
      const summary1 = JSON.parse(text1) as {
        clientCapabilities: { fs: { readTextFile: boolean; writeTextFile: boolean }; terminal: boolean };
        mcpServerNames: string[];
        systemPromptAppend: string | null;
        readContent: string;
        termOutput: string;
        termExitCode: number;
      };

      expect(summary1.clientCapabilities).toEqual({
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      });
      expect(summary1.mcpServerNames).toEqual([OPENCODE_MCP_BRIDGE_NAME, "custom-docs"]);
      expect(summary1.systemPromptAppend).toContain(OPENCODE_QUESTION_TOOL_PROMPT);
      expect(summary1.readContent).toBe("line2");
      expect(summary1.termOutput).toBe("delegated-shell");
      expect(summary1.termExitCode).toBe(0);
      expect(assertedActions).toEqual(["edit", "read", "bash"]);

      const res2 = await lm.doGenerate({
        prompt: [
          { role: "user", content: [{ type: "text", text: "TRIGGER_MCP_QUESTION" }] },
        ],
        headers: {
          [HEADER_KIND]: "primary",
          [HEADER_SESSION_ID]: "oc-e2e-1",
        },
      });
      const text2 = res2.content.find((p) => p.type === "text")?.text ?? "";
      const summary2 = JSON.parse(text2) as {
        toolNames: string[];
        toolResultText: string;
      };
      expect(summary2.toolNames).toEqual([OPENCODE_QUESTION_TOOL_NAME]);
      expect(JSON.parse(summary2.toolResultText)).toEqual({
        status: "answered",
        answers: { target: "staging" },
      });

      // Simulate plugin cleanup/reload while OpenCode holds a cached LanguageModelV3 instance:
      // closing all sessions & the MCP bridge must not permanently poison future turns.
      await manager.closeAll();
      await mcpBridge.close();

      const res3 = await lm.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "TRIGGER_MCP_QUESTION" }] }],
        headers: {
          [HEADER_KIND]: "primary",
          [HEADER_SESSION_ID]: "oc-e2e-1",
        },
      });
      const text3 = res3.content.find((p) => p.type === "text")?.text ?? "";
      const summary3 = JSON.parse(text3) as { toolNames: string[]; toolResultText: string };
      expect(summary3.toolNames).toEqual([OPENCODE_QUESTION_TOOL_NAME]);
      expect(JSON.parse(summary3.toolResultText)).toEqual({
        status: "answered",
        answers: { target: "staging" },
      });
    } finally {
      await manager.closeAll();
      await mcpBridge.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
