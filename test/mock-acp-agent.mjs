#!/usr/bin/env node
// Minimal mock ACP agent speaking JSON-RPC 2.0 over stdio for deterministic tests.
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCounter = 0;
let serverReqCounter = 0;
const pendingServerRequests = new Map();
let lastClientCapabilities = null;
const sessionState = new Map();
const pendingSlowTurns = new Map();
const pendingSteerWaiters = new Map();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function callClient(method, params) {
  const id = `srv-${++serverReqCounter}`;
  return new Promise((resolve, reject) => {
    pendingServerRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to a server->client JSON-RPC request
  if (!msg.method && msg.id !== undefined && pendingServerRequests.has(msg.id)) {
    const pending = pendingServerRequests.get(msg.id);
    pendingServerRequests.delete(msg.id);
    if (msg.error) {
      pending.reject(new Error(msg.error.message || "RPC error"));
    } else {
      pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    lastClientCapabilities = params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock Antigravity ACP", version: "1.6.4" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: { close: {}, fork: {}, resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
      },
    });
    return;
  }

  if (method === "session/new") {
    const sid = `mock-sess-${++sessionCounter}`;
    sessionState.set(sid, {
      cwd: params?.cwd,
      mcpServers: params?.mcpServers ?? [],
      meta: params?._meta ?? null,
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
            { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
          ],
          currentModelId: "gemini-4-neon-high",
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini Neon" }],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/resume") {
    const sid = params?.sessionId;
    if (!sid || sid === "invalid-session") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Session not found" },
      });
      return;
    }
    sessionState.set(sid, {
      cwd: params?.cwd,
      mcpServers: params?.mcpServers ?? [],
      meta: params?._meta ?? null,
      resumed: true,
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini Neon" }],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/cancel") {
    const sid = params?.sessionId;
    const slow = pendingSlowTurns.get(sid);
    if (slow) {
      pendingSlowTurns.delete(sid);
      clearTimeout(slow.timer);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "gracefully-cancelled" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: slow.id,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }

  if (method === "session/set_config_option" || method === "session/set_model" || method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const text = (params.prompt || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(" ");

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } },
      },
    });

    if (text.includes("TRIGGER_SLOW_TURN")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "working..." },
          },
        },
      });
      const timer = setTimeout(() => {
        pendingSlowTurns.delete(sid);
        send({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
      }, 10_000);
      pendingSlowTurns.set(sid, { id, timer });
      return;
    }

    if (text.includes("TRIGGER_STEER_BASE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "base-started" },
          },
        },
      });
      const timer = setTimeout(() => {
        pendingSteerWaiters.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 5_000);
      pendingSteerWaiters.set(sid, { id, timer });
      return;
    }

    if (text.includes("TRIGGER_STEER_FOLLOWUP")) {
      const base = pendingSteerWaiters.get(sid);
      if (base) {
        pendingSteerWaiters.delete(sid);
        clearTimeout(base.timer);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "steered-ok" },
            },
          },
        });
        send({ jsonrpc: "2.0", id: base.id, result: { stopReason: "end_turn" } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
    }

    if (text.includes("TRIGGER_MULTISTEP_USAGE")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 13761,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 13640,
                  outputTokens: 121,
                  cachedReadTokens: 0,
                  cachedWriteTokens: 0,
                  thoughtTokens: 83,
                  totalTokens: 13761,
                },
              },
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 14102,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 16257,
                  outputTokens: 172,
                  cachedReadTokens: 11434,
                  cachedWriteTokens: 0,
                  thoughtTokens: 125,
                  totalTokens: 27863,
                },
              },
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "multistep-ok" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 16257,
            outputTokens: 172,
            cachedReadTokens: 11434,
            cachedWriteTokens: 0,
            thoughtTokens: 125,
            totalTokens: 27863,
          },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_META_INSPECT")) {
      const state = sessionState.get(sid);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify({
                sessionId: sid,
                pid: process.pid,
                resumed: Boolean(state?.resumed),
                eagerMcpServers: state?.meta?.antigravity?.eagerMcpServers ?? null,
                promptText: text,
              }),
            },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("TRIGGER_QUOTED_MCP_QUESTION")) {
      const state = sessionState.get(sid);
      const bridge = (state?.mcpServers ?? []).find((s) => s.name === "opencode");
      if (!bridge || bridge.type !== "http") {
        throw new Error("Missing opencode HTTP MCP bridge");
      }
      const headers = { "Content-Type": "application/json" };
      for (const h of bridge.headers ?? []) {
        headers[h.name] = h.value;
      }
      const resp = await fetch(bridge.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "ask_user_question",
            arguments: {
              '"title"': "Quoted target",
              '"fields"': [
                {
                  '"key"': "target",
                  '"type"': "string",
                  '"title"': "Pick target",
                },
              ],
            },
          },
        }),
      });
      const callResp = await resp.json();
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: callResp?.result?.content?.[0]?.text ?? "" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("TRIGGER_TOOL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-mock-1",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: "echo mock" },
          },
        },
      });

      const permRes = await callClient("session/request_permission", {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc-mock-1",
          name: "run_command",
          kind: "execute",
          rawInput: { CommandLine: "echo mock" },
        },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      });
      const allowed = permRes?.outcome?.optionId === "allow";

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-mock-1",
            name: "run_command",
            status: allowed ? "completed" : "failed",
            rawOutput: allowed ? { output: "mock-ok", exit_code: 0 } : { error: "Denied by user" },
          },
        },
      });
    }

    if (text.includes("TRIGGER_DELEGATION")) {
      const state = sessionState.get(sid);
      const targetFile = text.split("FILE=")[1]?.split(" ")[0] || "delegated-test.txt";
      await callClient("fs/write_text_file", {
        sessionId: sid,
        path: targetFile,
        content: "line1\nline2\nline3\n",
      });
      const readRes = await callClient("fs/read_text_file", {
        sessionId: sid,
        path: targetFile,
        line: 2,
        limit: 1,
      });
      const createdTerm = await callClient("terminal/create", {
        sessionId: sid,
        command: "echo delegated-shell",
      });
      const exitStatus = await callClient("terminal/wait_for_exit", {
        sessionId: sid,
        terminalId: createdTerm.terminalId,
      });
      const termOutput = await callClient("terminal/output", {
        sessionId: sid,
        terminalId: createdTerm.terminalId,
      });
      await callClient("terminal/release", {
        sessionId: sid,
        terminalId: createdTerm.terminalId,
      });

      const summary = JSON.stringify({
        clientCapabilities: lastClientCapabilities,
        mcpServerNames: (state?.mcpServers ?? []).map((s) => s.name),
        systemPromptAppend: state?.meta?.antigravity?.systemPrompt?.append ?? null,
        readContent: readRes.content,
        termOutput: termOutput.output.trim(),
        termExitCode: exitStatus.exitCode,
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: summary },
          },
        },
      });

      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 1 },
        },
      });
      return;
    }

    if (text.includes("TRIGGER_MCP_QUESTION")) {
      const state = sessionState.get(sid);
      const bridge = (state?.mcpServers ?? []).find((s) => s.name === "opencode");
      if (!bridge || bridge.type !== "http") {
        throw new Error("Missing opencode HTTP MCP bridge");
      }
      const headers = { "Content-Type": "application/json" };
      for (const h of bridge.headers ?? []) {
        headers[h.name] = h.value;
      }

      const callMcp = async (rpcMethod, rpcParams, rpcId) => {
        const resp = await fetch(bridge.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            ...(rpcId !== undefined ? { id: rpcId } : {}),
            method: rpcMethod,
            params: rpcParams,
          }),
        });
        if (resp.status === 202) return null;
        return resp.json();
      };

      await callMcp("initialize", { protocolVersion: "2025-03-26", capabilities: {} }, 1);
      await callMcp("notifications/initialized", {});
      const toolsResp = await callMcp("tools/list", {}, 2);
      const callResp = await callMcp(
        "tools/call",
        {
          name: "ask_user_question",
          arguments: {
            title: "Choose deployment target",
            fields: [
              {
                key: "target",
                type: "string",
                title: "Where should we deploy?",
                options: [
                  { value: "staging", label: "Staging" },
                  { value: "prod", label: "Production" },
                ],
              },
            ],
          },
        },
        3,
      );

      const summary = JSON.stringify({
        toolNames: (toolsResp?.result?.tools ?? []).map((t) => t.name),
        toolResultText: callResp?.result?.content?.[0]?.text ?? "",
      });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: summary },
          },
        },
      });

      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 12, outputTokens: 6, thoughtTokens: 1 },
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `echo:${text}` },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 42, outputTokens: 12, thoughtTokens: 4 },
      },
    });
  }
});
