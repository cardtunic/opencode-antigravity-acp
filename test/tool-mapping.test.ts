import { describe, expect, test } from "bun:test";
import { AcpHostCapabilities } from "../src/host-capabilities.js";
import { AcpStreamTranslator } from "../src/language-model.js";
import {
  cleanAntigravityShellOutput,
  formatMappedToolOutput,
  mapAcpToolCall,
} from "../src/tool-mapping.js";

describe("OpenCode native tool mapping (src/tool-mapping.ts)", () => {
  test("maps run_command -> shell with command, description, workdir and cleaned shell output", () => {
    const mapped = mapAcpToolCall({
      name: "run_command",
      kind: "execute",
      title: "echo hello",
      rawInput: {
        CommandLine: 'echo hello_from_shell && printf stderr_line >&2',
        WaitMsBeforeAsync: 5000,
        toolSummary: "Echo stdout and stderr",
        Cwd: "/tmp/work",
      },
    });

    expect(mapped.rawToolName).toBe("run_command");
    expect(mapped.toolName).toBe("shell");
    expect(JSON.parse(mapped.inputJson)).toEqual({
      command: "echo hello_from_shell && printf stderr_line >&2",
      description: "Echo stdout and stderr",
      workdir: "/tmp/work",
    });

    expect(
      cleanAntigravityShellOutput(
        "Command exited with code 0.\n\nCommand output:\nhello_from_shell\r\nstderr_line",
        { exit_code: 0 },
      ),
    ).toBe("hello_from_shell\nstderr_line");

    expect(
      cleanAntigravityShellOutput(
        "Command exited with code 2.\n\nCommand output:\nfatal: bad ref\r\n",
        { exit_code: 2 },
      ),
    ).toBe("fatal: bad ref\n\n[exit code 2]");

    expect(cleanAntigravityShellOutput("Command exited with code 0.", { exit_code: 0 })).toBe("");
    expect(cleanAntigravityShellOutput("Command exited with code 1.", { exit_code: 1 })).toBe(
      "Command exited with code 1.",
    );
  });

  test("maps read_file -> read with path, 1-based offset, and computed line limit", () => {
    const sliced = mapAcpToolCall({
      name: "read_file",
      kind: "read",
      rawInput: {
        Path: "/home/kaleb/code/app.ts",
        StartLine: 11,
        EndLine: 130,
      },
    });
    expect(sliced.toolName).toBe("read");
    expect(JSON.parse(sliced.inputJson)).toEqual({
      path: "/home/kaleb/code/app.ts",
      offset: 11,
      limit: 120,
    });

    const endOnly = mapAcpToolCall({
      name: "read_file",
      rawInput: { Path: "/tmp/carto.png" },
    });
    expect(endOnly.toolName).toBe("read");
    expect(JSON.parse(endOnly.inputJson)).toEqual({ path: "/tmp/carto.png" });

    const fromLocations = mapAcpToolCall({
      name: "view_file",
      locations: [{ path: "src/index.ts", line: 42 }],
    });
    expect(fromLocations.toolName).toBe("read");
    expect(JSON.parse(fromLocations.inputJson)).toEqual({
      path: "src/index.ts",
      offset: 42,
    });
  });

  test("maps edit_file (single & multi-edit) and legacy replace tools -> edit with path/oldString/newString", () => {
    const single = mapAcpToolCall({
      name: "edit_file",
      kind: "edit",
      rawInput: {
        Path: "/tmp/sample.txt",
        Target: "line2",
        Replacement: "line2_edited",
      },
    });
    expect(single.toolName).toBe("edit");
    expect(JSON.parse(single.inputJson)).toEqual({
      path: "/tmp/sample.txt",
      oldString: "line2",
      newString: "line2_edited",
    });

    // Empty Replacement (deletion) must preserve empty string rather than dropping newString
    const deletion = mapAcpToolCall({
      name: "edit_file",
      rawInput: {
        Path: "/tmp/sample.txt",
        Target: "remove me",
        Replacement: "",
      },
    });
    expect(JSON.parse(deletion.inputJson)).toEqual({
      path: "/tmp/sample.txt",
      oldString: "remove me",
      newString: "",
    });

    // Multi-edit joins hunks with identical blank separator for clean Myers diff counts
    const multi = mapAcpToolCall({
      name: "edit_file",
      rawInput: {
        Path: "/tmp/multi.ts",
        Edits: [
          { Target: "const a = 1;", Replacement: "const a = 2;" },
          { Target: "const b = 3;", Replacement: "const b = 4;" },
        ],
      },
    });
    expect(multi.toolName).toBe("edit");
    expect(JSON.parse(multi.inputJson)).toEqual({
      path: "/tmp/multi.ts",
      oldString: "const a = 1;\n\nconst b = 3;",
      newString: "const a = 2;\n\nconst b = 4;",
    });

    // Legacy replace_file_content
    const legacy = mapAcpToolCall({
      name: "replace_file_content",
      rawInput: {
        TargetFile: "src/foo.ts",
        TargetContent: "old",
        ReplacementContent: "new",
      },
    });
    expect(legacy.toolName).toBe("edit");
    expect(JSON.parse(legacy.inputJson)).toEqual({
      path: "src/foo.ts",
      oldString: "old",
      newString: "new",
    });
  });

  test("maps write_file and write_to_file -> write with path and content", () => {
    const created = mapAcpToolCall({
      name: "write_file",
      kind: "edit",
      rawInput: {
        Path: "/tmp/new.txt",
        Content: "alpha\nbeta\n",
        Overwrite: true,
      },
    });
    expect(created.toolName).toBe("write");
    expect(JSON.parse(created.inputJson)).toEqual({
      path: "/tmp/new.txt",
      content: "alpha\nbeta\n",
    });

    expect(
      formatMappedToolOutput(
        {
          status: "completed",
          content: [{ type: "diff", path: "/tmp/new.txt", newText: "alpha\nbeta\n" }],
        },
        "write",
      ),
    ).toEqual({
      output: "Wrote /tmp/new.txt (3 lines)",
      isError: false,
    });
  });

  test("maps grep_search, find_by_name, list_dir, search_web, and read_url_content", () => {
    expect(
      mapAcpToolCall({
        name: "grep_search",
        rawInput: { Query: "geocode", SearchPath: "src/", Includes: ["*.ts", "*.tsx"] },
      }),
    ).toEqual({
      rawToolName: "grep_search",
      toolName: "grep",
      inputJson: '{"pattern":"geocode","path":"src/","include":"*.ts,*.tsx"}',
    });

    expect(
      mapAcpToolCall({
        name: "find_by_name",
        rawInput: { Pattern: "*.ts", SearchDirectory: "src" },
      }),
    ).toEqual({
      rawToolName: "find_by_name",
      toolName: "glob",
      inputJson: '{"pattern":"*.ts","path":"src"}',
    });

    expect(
      mapAcpToolCall({
        name: "list_dir",
        rawInput: { DirectoryPath: "/home/kaleb/code" },
      }),
    ).toEqual({
      rawToolName: "list_dir",
      toolName: "list",
      inputJson: '{"path":"/home/kaleb/code"}',
    });

    expect(
      mapAcpToolCall({
        name: "search_web",
        rawInput: { query: "opencode v2 plugin api" },
      }),
    ).toEqual({
      rawToolName: "search_web",
      toolName: "websearch",
      inputJson: '{"query":"opencode v2 plugin api"}',
    });

    expect(
      mapAcpToolCall({
        name: "read_url_content",
        rawInput: { Url: "https://opencode.ai/docs" },
      }),
    ).toEqual({
      rawToolName: "read_url_content",
      toolName: "webfetch",
      inputJson: '{"url":"https://opencode.ai/docs"}',
    });
  });

  test("maps call_mcp_tool and eager mcp_<server>_<tool> -> <server>.<tool> for OpenCode MCP cards", () => {
    const proxied = mapAcpToolCall({
      name: "call_mcp_tool",
      rawInput: {
        ServerName: "opencode",
        ToolName: "ask_user_question",
        Arguments: { '"title"': "Deploy target" },
      },
    });
    expect(proxied.toolName).toBe("opencode.ask_user_question");
    expect(JSON.parse(proxied.inputJson)).toEqual({ title: "Deploy target" });

    const eagerKnown = mapAcpToolCall(
      {
        name: "mcp_browse_7edd43eb_status",
        rawInput: { toolSummary: "Check browser status" },
      },
      { knownMcpServers: ["browse_7edd43eb", "opencode"] },
    );
    expect(eagerKnown.toolName).toBe("browse_7edd43eb.status");

    const eagerDefault = mapAcpToolCall({
      name: "mcp_chrome-devtools_click",
      rawInput: { pageId: 1, uid: "btn-1" },
    });
    expect(eagerDefault.toolName).toBe("chrome-devtools.click");
  });

  test("resolves delegated ACP terminal output in tool_call_update even after terminal release", async () => {
    const host = new AcpHostCapabilities({
      ctx: { permission: { assert: async () => {} } as never },
      directory: process.cwd(),
      bridgePermissions: false,
    });

    try {
      const { terminalId } = await host.createTerminal({
        sessionId: "acp-1",
        command: "printf 'from-delegated-terminal\\n'",
      });
      await host.waitForTerminalExit({ sessionId: "acp-1", terminalId });
      await host.releaseTerminal({ sessionId: "acp-1", terminalId });

      const translator = new AcpStreamTranslator({
        resolveTerminalOutput: (id) => host.getCapturedTerminalOutput(id),
      });

      const callParts = translator.handleUpdate({
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-term-1",
          name: "run_command",
          status: "in_progress",
          rawInput: { CommandLine: "printf 'from-delegated-terminal\\n'" },
        },
      });
      expect(callParts).toEqual([
        {
          type: "tool-call",
          toolCallId: "tc-term-1",
          toolName: "shell",
          input: JSON.stringify({ command: "printf 'from-delegated-terminal\\n'" }),
          providerExecuted: true,
        },
      ]);

      const resultParts = translator.handleUpdate({
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-term-1",
          name: "run_command",
          status: "completed",
          content: [{ type: "terminal", terminalId }],
        },
      });
      expect(resultParts).toEqual([
        {
          type: "tool-result",
          toolCallId: "tc-term-1",
          toolName: "shell",
          result: { type: "text", value: "from-delegated-terminal\n" },
        },
      ]);
    } finally {
      await host.disposeAll();
    }
  });

  test("preserves rawToolName in AcpStreamTranslator for subagent correlation while emitting clean tool names", () => {
    const translator = new AcpStreamTranslator();
    translator.handleUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-sub-1",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { Role: "Auditor", Prompt: "Check auth" },
      },
    });
    expect(translator.getRawToolName("tc-sub-1")).toBe("invoke_subagent");
    expect(translator.getToolRawInput("tc-sub-1")).toEqual({
      Role: "Auditor",
      Prompt: "Check auth",
    });
  });
});
