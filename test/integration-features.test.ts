import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatToolOutput,
  normalizeToolInputJson,
  type AcpInitializeResult,
} from "../src/acp/protocol.js";
import { resolvePluginConfig } from "../src/config.js";
import { AcpHostCapabilities } from "../src/host-capabilities.js";
import { AcpStreamTranslator } from "../src/language-model.js";
import {
  convertOpenCodeMcpServers,
  OPENCODE_MCP_BRIDGE_NAME,
  OPENCODE_QUESTION_TOOL_NAME,
  OpenCodeMcpBridge,
  parseAskUserQuestionInput,
} from "../src/mcp-bridge.js";
import { askOpenCodeForm, handleAcpPermissionRequest } from "../src/permissions.js";

describe("AcpHostCapabilities (fs/* and terminal/*)", () => {
  test("reads and writes files with line/limit slicing and OpenCode permission checks", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-host-fs-"));
    const asserted: Array<{ action: string; resources: readonly string[] }> = [];

    try {
      const host = new AcpHostCapabilities({
        ctx: {
          permission: {
            assert: async (input: { action: string; resources: readonly string[] }) => {
              asserted.push({ action: input.action, resources: input.resources });
            },
          } as never,
        },
        directory: tmpDir,
        opencodeSessionID: "oc-1",
        agent: "build",
        bridgePermissions: true,
      });

      await host.writeTextFile({
        sessionId: "acp-1",
        path: "nested/hello.txt",
        content: "alpha\nbeta\ngamma\ndelta\n",
      });

      const full = await host.readTextFile({
        sessionId: "acp-1",
        path: "nested/hello.txt",
      });
      expect(full.content).toBe("alpha\nbeta\ngamma\ndelta\n");

      const sliced = await host.readTextFile({
        sessionId: "acp-1",
        path: "nested/hello.txt",
        line: 2,
        limit: 2,
      });
      expect(sliced.content).toBe("beta\ngamma");

      expect(asserted.map((a) => a.action)).toEqual(["edit", "read", "read"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejects fs/write_text_file when OpenCode permission denies", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "acp-host-deny-"));
    try {
      const host = new AcpHostCapabilities({
        ctx: {
          permission: {
            assert: async () => {
              throw new Error("Denied by user");
            },
          } as never,
        },
        directory: tmpDir,
        opencodeSessionID: "oc-1",
        bridgePermissions: true,
      });

      await expect(
        host.writeTextFile({
          sessionId: "acp-1",
          path: "blocked.txt",
          content: "nope",
        }),
      ).rejects.toThrow("Denied by user");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("runs terminal commands, enforces outputByteLimit truncation, and releases cleanly", async () => {
    const asserted: string[] = [];
    const host = new AcpHostCapabilities({
      ctx: {
        permission: {
          assert: async (input: { action: string }) => {
            asserted.push(input.action);
          },
        } as never,
      },
      directory: process.cwd(),
      opencodeSessionID: "oc-1",
      bridgePermissions: true,
    });

    try {
      const { terminalId } = await host.createTerminal({
        sessionId: "acp-1",
        command: "printf '0123456789abcdef'",
        outputByteLimit: 6,
      });
      const exitStatus = await host.waitForTerminalExit({ sessionId: "acp-1", terminalId });
      expect(exitStatus.exitCode).toBe(0);

      const out = await host.getTerminalOutput({ sessionId: "acp-1", terminalId });
      expect(out.truncated).toBe(true);
      expect(out.output).toBe("abcdef");
      expect(out.exitStatus?.exitCode).toBe(0);
      expect(asserted).toEqual(["bash"]);

      await host.releaseTerminal({ sessionId: "acp-1", terminalId });
      await expect(host.getTerminalOutput({ sessionId: "acp-1", terminalId })).rejects.toThrow(
        "Unknown ACP terminal ID",
      );
    } finally {
      await host.disposeAll();
    }
  });
});

describe("MCP server forwarding & OpenCodeMcpBridge", () => {
  test("converts local and remote OpenCode MCP servers respecting capabilities and disabled flags", () => {
    const entries = [
      [
        "filesystem",
        {
          type: "local",
          command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "."],
          environment: { DEBUG: "1" },
        },
      ],
      [
        "disabled-one",
        {
          type: "local",
          command: ["node", "noop.js"],
          disabled: true,
        },
      ],
      [
        "remote-docs",
        {
          type: "remote",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer secret" },
        },
      ],
      [
        OPENCODE_MCP_BRIDGE_NAME,
        {
          type: "local",
          command: ["echo", "collide"],
        },
      ],
    ] as const;

    const initHttp: AcpInitializeResult = {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true } },
    };

    const convertedHttp = convertOpenCodeMcpServers(entries, initHttp, {
      excludeNames: new Set([OPENCODE_MCP_BRIDGE_NAME]),
    });
    expect(convertedHttp).toEqual([
      {
        name: "filesystem",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
        env: [{ name: "DEBUG", value: "1" }],
      },
      {
        type: "http",
        name: "remote-docs",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    ]);

    const initStdioOnly: AcpInitializeResult = {
      protocolVersion: 1,
      agentCapabilities: {},
    };
    const convertedStdio = convertOpenCodeMcpServers(entries, initStdioOnly);
    expect(convertedStdio.map((s) => s.name)).toEqual(["filesystem", OPENCODE_MCP_BRIDGE_NAME]);
  });

  test("parses structured fields and shorthand question inputs cleanly", () => {
    const shorthand = parseAskUserQuestionInput({
      question: "Pick a framework",
      options: ["React", { value: "svelte", label: "Svelte", description: "Compiled" }],
      allowCustom: true,
    });
    expect("error" in shorthand).toBe(false);
    if (!("error" in shorthand)) {
      expect(shorthand.title).toBe("Pick a framework");
      expect(shorthand.fields[0]?.type).toBe("string");
      expect(shorthand.fields[0]?.type === "string" && shorthand.fields[0].custom).toBe(true);
    }

    const invalid = parseAskUserQuestionInput({ title: "Empty", fields: [] });
    expect("error" in invalid).toBe(true);
  });

  test("serves Streamable HTTP MCP requests, enforces auth, and bridges ask_user_question to OpenCode forms via events", async () => {
    let createdFormInput: Record<string, unknown> | undefined;
    let emitEvent: ((ev: { type: string; data: Record<string, unknown> }) => void) | undefined;

    const bridge = new OpenCodeMcpBridge({
      session: {
        form: {
          create: async (input: Record<string, unknown>) => {
            createdFormInput = input;
            setTimeout(() => {
              emitEvent?.({
                type: "form.replied",
                data: { id: "form-42", sessionID: "oc-sess-1", answer: { env: "prod" } },
              });
            }, 15);
            return { id: "form-42", sessionID: "oc-sess-1", title: input.title, fields: input.fields };
          },
          get: async () => ({
            id: "form-42",
            sessionID: "oc-sess-1",
            title: "Deploy",
            fields: [],
            state: { status: "pending" },
          }),
          cancel: async () => {},
        },
      } as never,
      event: {
        subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
          async *[Symbol.asyncIterator]() {
            const event = await new Promise<{ type: string; data: Record<string, unknown> } | undefined>(
              (resolve) => {
                emitEvent = resolve;
                signal?.addEventListener("abort", () => resolve(undefined), { once: true });
              },
            );
            if (event) yield event;
          },
        }),
      } as never,
    });

    try {
      const serverCfg = await bridge.getServerConfigForSession("oc-sess-1");
      expect(serverCfg.type === "http").toBe(true);
      if (serverCfg.type !== "http") return;

      // Unauthorized request rejected with 401
      const unauth = await fetch(serverCfg.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(unauth.status).toBe(401);

      const authHeader = serverCfg.headers[0]!;
      const headers = {
        "Content-Type": "application/json",
        [authHeader.name]: authHeader.value,
      };

      // tools/list exposes ask_user_question
      const listResp = await fetch(serverCfg.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(listResp.status).toBe(200);
      const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.map((t) => t.name)).toEqual([OPENCODE_QUESTION_TOOL_NAME]);

      // tools/call creates OpenCode form and resolves via form.replied event
      const callResp = await fetch(serverCfg.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: OPENCODE_QUESTION_TOOL_NAME,
            arguments: {
              title: "Deploy target",
              fields: [
                {
                  key: "env",
                  type: "string",
                  title: "Environment",
                  options: [
                    { value: "dev", label: "Dev" },
                    { value: "prod", label: "Prod" },
                  ],
                },
              ],
            },
          },
        }),
      });
      expect(callResp.status).toBe(200);
      const callJson = (await callResp.json()) as {
        result: { content: Array<{ type: string; text: string }> };
      };
      expect(JSON.parse(callJson.result.content[0]!.text)).toEqual({
        status: "answered",
        answers: { env: "prod" },
      });
      expect(createdFormInput?.sessionID).toBe("oc-sess-1");
    } finally {
      await bridge.close();
    }
  });
});

describe("OpenCode v2 form bridge & improved tool formatting", () => {
  test("handleAcpPermissionRequest maps interaction_* to valid OpenCode v2 StringField and reads detail.state", async () => {
    let capturedFields: unknown;
    const res = await handleAcpPermissionRequest(
      {
        ctx: {
          permission: {} as never,
          session: {
            form: {
              create: async (input: { fields: unknown }) => {
                capturedFields = input.fields;
                return { id: "form-9" };
              },
              get: async () => ({
                id: "form-9",
                state: { status: "answered", answer: { choice: "opt-b" } },
              }),
            },
          } as never,
        },
        opencodeSessionID: "oc-1",
        kind: "primary",
        bridgePermissions: true,
      },
      {
        sessionId: "acp-1",
        toolCall: {
          toolCallId: "interaction_1",
          title: "Continue?",
          rawInput: { question: "Pick one option" },
        },
        options: [
          { optionId: "opt-a", name: "Option A" },
          { optionId: "opt-b", name: "Option B", _meta: { description: "Recommended" } },
        ],
      },
    );

    expect(res).toEqual({ outcome: { outcome: "selected", optionId: "opt-b" } });
    expect(capturedFields).toEqual([
      {
        key: "choice",
        type: "string",
        title: "Continue?",
        description: "Pick one option",
        required: true,
        options: [
          { label: "Option A", value: "opt-a" },
          { label: "Option B", value: "opt-b", description: "Recommended" },
        ],
      },
    ]);
  });

  test("askOpenCodeForm handles cancellation via form.cancelled state", async () => {
    const res = await askOpenCodeForm({
      ctx: {
        session: {
          form: {
            create: async () => ({ id: "form-cancel" }),
            get: async () => ({ id: "form-cancel", state: { status: "cancelled", message: "User dismissed" } }),
          },
        } as never,
      },
      sessionID: "oc-1",
      title: "Confirm",
      fields: [{ key: "ok", type: "boolean", title: "Proceed?" }],
    });
    expect(res).toEqual({ status: "cancelled", message: "User dismissed" });
  });

  test("formats diff/terminal/cancelled tool updates and enriches sparse tool inputs with locations", () => {
    expect(
      formatToolOutput({
        status: "completed",
        content: [{ type: "diff", path: "src/app.ts", oldText: "a\nb", newText: "a\nb\nc" }],
      }),
    ).toEqual({ output: "Edited src/app.ts (2 -> 3 lines)", isError: false });

    expect(formatToolOutput({ status: "cancelled" })).toEqual({ output: "Cancelled", isError: true });

    expect(
      normalizeToolInputJson({
        title: "Read config",
        locations: [{ path: "src/config.ts", line: 10 }],
      }),
    ).toBe('{"title":"Read config","path":"src/config.ts:10"}');

    const translator = new AcpStreamTranslator();
    translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "tool_call", toolCallId: "tc-cancel", name: "run_command", status: "in_progress" },
    });
    const cancelledParts = translator.handleUpdate({
      sessionId: "s1",
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc-cancel", status: "cancelled" },
    });
    expect(cancelledParts).toEqual([
      {
        type: "tool-result",
        toolCallId: "tc-cancel",
        toolName: "shell",
        result: "Cancelled",
        isError: true,
      },
    ]);

    const cfg = resolvePluginConfig({
      delegateFs: false,
      delegateTerminal: false,
      bridgeMcp: false,
      bridgeQuestionTool: false,
    });
    expect(cfg.delegateFs).toBe(false);
    expect(cfg.delegateTerminal).toBe(false);
    expect(cfg.bridgeMcp).toBe(false);
    expect(cfg.bridgeQuestionTool).toBe(false);
  });
});
