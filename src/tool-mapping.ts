import {
  formatToolOutput,
  normalizeToolInputJson,
  normalizeToolName,
} from "./acp/protocol.js";
import { unwrapQuotedArgumentKeys } from "./mcp-bridge.js";

export interface MappedToolCall {
  /** Original raw ACP tool name (for internal correlation such as subagent tracking). */
  readonly rawToolName: string;
  /** Canonical OpenCode v2 tool name (e.g. `shell`, `read`, `edit`, `write`, `grep`, `glob`, `list`, `websearch`, `webfetch`, `<server>.<tool>`). */
  readonly toolName: string;
  /** JSON-encoded tool input matching OpenCode v2's native tool renderers. */
  readonly inputJson: string;
}

export interface ToolMappingOptions {
  /** Known MCP server names attached to the active session so `mcp_<server>_<tool>` splits cleanly even when server names contain underscores. */
  readonly knownMcpServers?: readonly string[];
  /** Optional lookup for captured delegated ACP terminal output by `terminalId`. */
  readonly resolveTerminalOutput?: (terminalId: string) => string | undefined;
}

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "shell",
  "bash",
  "execute_command",
  "run_shell_command",
]);

const READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "read",
  "fs/read_text_file",
]);

const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "edit",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_edit",
]);

const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "write_to_file",
  "write",
  "create_file",
  "fs/write_text_file",
]);

const GREP_TOOL_NAMES = new Set([
  "grep_search",
  "grep",
  "search_content",
  "ripgrep",
]);

const GLOB_TOOL_NAMES = new Set([
  "find_by_name",
  "glob",
  "find_files",
]);

const LIST_TOOL_NAMES = new Set([
  "list_dir",
  "list",
  "list_directory",
]);

const WEBSEARCH_TOOL_NAMES = new Set([
  "search_web",
  "web_search",
  "websearch",
]);

const WEBFETCH_TOOL_NAMES = new Set([
  "read_url_content",
  "web_fetch",
  "webfetch",
  "fetch_url",
]);

function extractRawInputRecord(payload: Record<string, unknown>): Record<string, unknown> {
  const candidate = payload.rawInput ?? payload.args;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    return candidate as Record<string, unknown>;
  }
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore unparseable string inputs
    }
  }
  return {};
}

function firstNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function firstStringAllowEmpty(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") {
      return val;
    }
  }
  return undefined;
}

function firstPositiveInt(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return Math.floor(val);
    }
  }
  return undefined;
}

function extractFirstLocation(
  payload: Record<string, unknown>,
): { readonly path?: string; readonly line?: number } {
  if (!Array.isArray(payload.locations)) return {};
  for (const loc of payload.locations) {
    if (!loc || typeof loc !== "object") continue;
    const rec = loc as Record<string, unknown>;
    const locPath =
      typeof rec.path === "string" && rec.path.trim().length > 0 ? rec.path.trim() : undefined;
    const locLine =
      typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0
        ? Math.floor(rec.line)
        : undefined;
    if (locPath || locLine !== undefined) {
      return {
        ...(locPath ? { path: locPath } : {}),
        ...(locLine !== undefined ? { line: locLine } : {}),
      };
    }
  }
  return {};
}

function extractEditStrings(input: Record<string, unknown>): {
  readonly oldString?: string;
  readonly newString?: string;
} {
  const directOld = firstStringAllowEmpty(input, [
    "Target",
    "TargetContent",
    "oldString",
    "old_string",
    "oldText",
  ]);
  const directNew = firstStringAllowEmpty(input, [
    "Replacement",
    "ReplacementContent",
    "newString",
    "new_string",
    "newText",
  ]);
  if (directOld !== undefined || directNew !== undefined) {
    return {
      oldString: directOld ?? "",
      newString: directNew ?? "",
    };
  }

  const rawList = input.Edits ?? input.ReplacementChunks ?? input.edits;
  if (Array.isArray(rawList) && rawList.length > 0) {
    const oldParts: string[] = [];
    const newParts: string[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const oldPart = firstStringAllowEmpty(rec, [
        "Target",
        "TargetContent",
        "oldString",
        "old_string",
      ]);
      const newPart = firstStringAllowEmpty(rec, [
        "Replacement",
        "ReplacementContent",
        "newString",
        "new_string",
      ]);
      if (oldPart !== undefined || newPart !== undefined) {
        oldParts.push(oldPart ?? "");
        newParts.push(newPart ?? "");
      }
    }
    if (oldParts.length === 1) {
      return { oldString: oldParts[0], newString: newParts[0] };
    }
    if (oldParts.length > 1) {
      // Join distinct edit hunks with an identical blank separator line so Myers diff
      // treats the separator as unchanged context and reports exact +N -M counts.
      return {
        oldString: oldParts.join("\n\n"),
        newString: newParts.join("\n\n"),
      };
    }
  }

  return {};
}

function splitEagerMcpToolName(
  rawName: string,
  knownMcpServers?: readonly string[],
): string | undefined {
  if (!rawName.startsWith("mcp_")) return undefined;
  const rest = rawName.slice(4);
  if (!rest) return undefined;

  if (knownMcpServers && knownMcpServers.length > 0) {
    const sorted = [...knownMcpServers]
      .filter((s) => s.trim().length > 0)
      .sort((a, b) => b.length - a.length);
    for (const server of sorted) {
      const prefix = `${server}_`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return `${server}.${rest.slice(prefix.length)}`;
      }
    }
  }

  const sep = rest.indexOf("_");
  if (sep > 0 && sep < rest.length - 1) {
    return `${rest.slice(0, sep)}.${rest.slice(sep + 1)}`;
  }
  return undefined;
}

function safeJsonStringify(obj: Record<string, unknown>): string {
  try {
    return JSON.stringify(obj);
  } catch {
    return "{}";
  }
}

/**
 * Maps an ACP `tool_call` / `tool_call_update` payload into OpenCode v2's canonical
 * built-in tool names (`shell`, `read`, `edit`, `write`, `grep`, `glob`, `list`,
 * `websearch`, `webfetch`) or namespaced MCP tool names (`<server>.<tool>`) and
 * OpenCode's expected input field shapes so OpenCode Desktop (Rune) and TUI render
 * native shell consoles, file diff accordions, grouped reads, search rows, clickable
 * web links, and structured MCP parameter cards.
 */
export function mapAcpToolCall(
  payload: Record<string, unknown>,
  options: ToolMappingOptions = {},
): MappedToolCall {
  const rawToolName = normalizeToolName(payload);
  const lower = rawToolName.toLowerCase();
  const kind = typeof payload.kind === "string" ? payload.kind.trim().toLowerCase() : "";
  const hasExplicitName = typeof payload.name === "string" && payload.name.trim().length > 0;
  const input = extractRawInputRecord(payload);
  const firstLoc = extractFirstLocation(payload);
  const title =
    typeof payload.title === "string" && payload.title.trim().length > 0
      ? payload.title.trim()
      : undefined;

  // 1. Shell (`run_command`, `bash`, `shell`, or anonymous `kind: "execute"`)
  if (SHELL_TOOL_NAMES.has(lower) || (!hasExplicitName && kind === "execute")) {
    const command =
      firstNonEmptyString(input, ["CommandLine", "command", "command_line", "commandLine", "cmd"]) ??
      title;
    const description = firstNonEmptyString(input, ["toolSummary", "description", "Description"]);
    const workdir = firstNonEmptyString(input, [
      "Cwd",
      "workdir",
      "cwd",
      "WorkingDirectory",
      "working_directory",
    ]);
    const mapped: Record<string, unknown> = {};
    if (command !== undefined) mapped.command = command;
    if (description !== undefined) mapped.description = description;
    if (workdir !== undefined) mapped.workdir = workdir;
    return {
      rawToolName,
      toolName: "shell",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 2. Read (`read_file`, `view_file`, `read`, or anonymous `kind: "read"`)
  if (READ_TOOL_NAMES.has(lower) || (!hasExplicitName && kind === "read")) {
    const filePath =
      firstNonEmptyString(input, ["Path", "AbsolutePath", "path", "filePath", "file_path", "FilePath"]) ??
      firstLoc.path;
    const startLine = firstPositiveInt(input, ["StartLine", "start_line", "offset", "line"]) ?? firstLoc.line;
    const endLine = firstPositiveInt(input, ["EndLine", "end_line"]);
    const explicitLimit = firstPositiveInt(input, ["limit", "Limit"]);

    let limit = explicitLimit;
    if (limit === undefined && endLine !== undefined) {
      limit = startLine !== undefined && endLine >= startLine ? endLine - startLine + 1 : endLine;
    }

    const mapped: Record<string, unknown> = {};
    if (filePath !== undefined) mapped.path = filePath;
    if (startLine !== undefined) mapped.offset = startLine;
    if (limit !== undefined) mapped.limit = limit;
    return {
      rawToolName,
      toolName: "read",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 3. Edit (`edit_file`, `replace_file_content`, `multi_replace_file_content`, `edit`)
  if (EDIT_TOOL_NAMES.has(lower)) {
    const filePath =
      firstNonEmptyString(input, ["Path", "TargetFile", "AbsolutePath", "path", "filePath", "file_path"]) ??
      firstLoc.path;
    const { oldString, newString } = extractEditStrings(input);
    const mapped: Record<string, unknown> = {};
    if (filePath !== undefined) mapped.path = filePath;
    if (oldString !== undefined) mapped.oldString = oldString;
    if (newString !== undefined) mapped.newString = newString;
    return {
      rawToolName,
      toolName: "edit",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 4. Write (`write_file`, `write_to_file`, `write`, `create_file`)
  if (WRITE_TOOL_NAMES.has(lower)) {
    const filePath =
      firstNonEmptyString(input, ["Path", "TargetFile", "AbsolutePath", "path", "filePath", "file_path"]) ??
      firstLoc.path;
    const content = firstStringAllowEmpty(input, ["Content", "CodeContent", "content", "text"]);
    const mapped: Record<string, unknown> = {};
    if (filePath !== undefined) mapped.path = filePath;
    if (content !== undefined) mapped.content = content;
    return {
      rawToolName,
      toolName: "write",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 5. Grep (`grep_search`, `grep`)
  if (GREP_TOOL_NAMES.has(lower)) {
    const pattern = firstNonEmptyString(input, ["Query", "Pattern", "pattern", "query"]);
    const searchPath =
      firstNonEmptyString(input, ["SearchPath", "Path", "path", "Directory"]) ?? firstLoc.path;
    let include = firstNonEmptyString(input, ["include", "Include"]);
    if (!include) {
      const includesArr = input.Includes ?? input.includes;
      if (Array.isArray(includesArr)) {
        const joined = includesArr
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
          .join(",");
        if (joined) include = joined;
      }
    }
    const mapped: Record<string, unknown> = {};
    if (pattern !== undefined) mapped.pattern = pattern;
    if (searchPath !== undefined) mapped.path = searchPath;
    if (include !== undefined) mapped.include = include;
    return {
      rawToolName,
      toolName: "grep",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 6. Glob (`find_by_name`, `glob`)
  if (GLOB_TOOL_NAMES.has(lower)) {
    const pattern = firstNonEmptyString(input, ["Pattern", "pattern", "Query", "query"]);
    const searchPath =
      firstNonEmptyString(input, ["SearchDirectory", "SearchPath", "Path", "path", "Directory"]) ??
      firstLoc.path;
    const mapped: Record<string, unknown> = {};
    if (pattern !== undefined) mapped.pattern = pattern;
    if (searchPath !== undefined) mapped.path = searchPath;
    return {
      rawToolName,
      toolName: "glob",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 7. List (`list_dir`, `list`)
  if (LIST_TOOL_NAMES.has(lower)) {
    const dirPath =
      firstNonEmptyString(input, ["DirectoryPath", "Path", "path", "Directory"]) ?? firstLoc.path;
    const mapped: Record<string, unknown> = {};
    if (dirPath !== undefined) mapped.path = dirPath;
    return {
      rawToolName,
      toolName: "list",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 8. Web Search (`search_web`, `web_search`, `websearch`)
  if (WEBSEARCH_TOOL_NAMES.has(lower)) {
    const query = firstNonEmptyString(input, ["query", "Query", "search_query"]);
    const mapped: Record<string, unknown> = {};
    if (query !== undefined) mapped.query = query;
    return {
      rawToolName,
      toolName: "websearch",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 9. Web Fetch (`read_url_content`, `web_fetch`, `webfetch`)
  if (WEBFETCH_TOOL_NAMES.has(lower)) {
    const url = firstNonEmptyString(input, ["Url", "url", "uri", "URI"]);
    const mapped: Record<string, unknown> = {};
    if (url !== undefined) mapped.url = url;
    return {
      rawToolName,
      toolName: "webfetch",
      inputJson: safeJsonStringify(mapped),
    };
  }

  // 10. Lazy MCP calls (`call_mcp_tool` -> `<ServerName>.<ToolName>`)
  if (lower === "call_mcp_tool") {
    const serverName = firstNonEmptyString(input, ["ServerName", "serverName", "server"]);
    const mcpToolName = firstNonEmptyString(input, ["ToolName", "toolName", "tool"]);
    if (serverName && mcpToolName) {
      const argsObj = input.Arguments ?? input.arguments;
      const unwrapped =
        argsObj && typeof argsObj === "object" && !Array.isArray(argsObj)
          ? (unwrapQuotedArgumentKeys(argsObj) as Record<string, unknown>)
          : {};
      return {
        rawToolName,
        toolName: `${serverName}.${mcpToolName}`,
        inputJson: safeJsonStringify(unwrapped),
      };
    }
  }

  // 11. Eager MCP calls (`mcp_<server>_<tool>` -> `<server>.<tool>`)
  const namespacedMcp = splitEagerMcpToolName(rawToolName, options.knownMcpServers);
  if (namespacedMcp) {
    return {
      rawToolName,
      toolName: namespacedMcp,
      inputJson: normalizeToolInputJson(payload),
    };
  }

  // 12. Fallback: preserve raw ACP tool name and normalized JSON input
  return {
    rawToolName,
    toolName: rawToolName,
    inputJson: normalizeToolInputJson(payload),
  };
}

/**
 * Strips Antigravity's `run_command` boilerplate wrapper (`Command exited with code 0.\n\nCommand output:\n...`)
 * and normalizes CRLF line endings so OpenCode's native Shell console displays crisp terminal output.
 */
export function cleanAntigravityShellOutput(output: string, rawOutput?: unknown): string {
  const normalized = output.replace(/\r\n/g, "\n");
  const match = /^Command exited with code (-?\d+)\.\n*(?:Command output:\n)?([\s\S]*)$/.exec(
    normalized,
  );
  if (match) {
    const code = Number(match[1]);
    const body = match[2] ?? "";
    if (code === 0) {
      return body;
    }
    const trimmed = body.trimEnd();
    return trimmed.length > 0 ? `${trimmed}\n\n[exit code ${code}]` : `Command exited with code ${code}.`;
  }

  if (rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
    const exitCode = (rawOutput as Record<string, unknown>).exit_code;
    if (
      typeof exitCode === "number" &&
      Number.isFinite(exitCode) &&
      exitCode !== 0 &&
      !normalized.includes(`exit code ${exitCode}`) &&
      !normalized.includes(`exited with code ${exitCode}`)
    ) {
      const trimmed = normalized.trimEnd();
      return trimmed.length > 0
        ? `${trimmed}\n\n[exit code ${exitCode}]`
        : `Command exited with code ${exitCode}.`;
    }
  }

  return normalized;
}

/**
 * Formats an ACP `tool_call_update` result for the mapped OpenCode tool, resolving delegated
 * terminal outputs and cleaning Antigravity shell/diff wrappers where appropriate.
 */
export function formatMappedToolOutput(
  payload: Record<string, unknown>,
  mappedToolName: string,
  options: Pick<ToolMappingOptions, "resolveTerminalOutput"> = {},
): { readonly output: string; readonly isError: boolean } {
  const status = typeof payload.status === "string" ? payload.status : "";
  const isError = status === "failed" || status === "error" || status === "cancelled";

  // Check if `content` contains delegated terminal references or image/diff blocks we can enrich
  const content = payload.content;
  if (Array.isArray(content)) {
    const enrichedParts: string[] = [];
    let usedCustom = false;
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (record.type === "terminal" && typeof record.terminalId === "string") {
        const captured = options.resolveTerminalOutput?.(record.terminalId);
        if (captured !== undefined) {
          enrichedParts.push(captured.replace(/\r\n/g, "\n"));
          usedCustom = true;
          continue;
        }
        enrichedParts.push(`[terminal ${record.terminalId}]`);
        continue;
      }
      if (record.type === "content" && record.content && typeof record.content === "object") {
        const inner = record.content as Record<string, unknown>;
        if (inner.type === "text" && typeof inner.text === "string") {
          enrichedParts.push(inner.text);
          continue;
        }
        if (inner.type === "image" && typeof inner.mimeType === "string") {
          enrichedParts.push(`[image: ${inner.mimeType}]`);
          usedCustom = true;
          continue;
        }
      } else if (record.type === "text" && typeof record.text === "string") {
        enrichedParts.push(record.text);
      } else if (record.type === "diff" && typeof record.path === "string") {
        const hasOld = typeof record.oldText === "string";
        const hasNew = typeof record.newText === "string";
        if (!hasOld && hasNew) {
          const newLines = (record.newText as string).split("\n").length;
          enrichedParts.push(`Wrote ${record.path} (${newLines} lines)`);
          usedCustom = true;
        } else if (hasOld || hasNew) {
          const oldLines = hasOld ? (record.oldText as string).split("\n").length : 0;
          const newLines = hasNew ? (record.newText as string).split("\n").length : 0;
          enrichedParts.push(`Edited ${record.path} (${oldLines} -> ${newLines} lines)`);
        } else {
          enrichedParts.push(`Edited ${record.path}`);
        }
      }
    }

    if (usedCustom && enrichedParts.length > 0) {
      const joined = enrichedParts.join("\n");
      return {
        output:
          mappedToolName === "shell"
            ? cleanAntigravityShellOutput(joined, payload.rawOutput)
            : joined,
        isError,
      };
    }
  }

  const base = formatToolOutput(payload);
  if (mappedToolName === "shell") {
    return {
      output: cleanAntigravityShellOutput(base.output, payload.rawOutput),
      isError: base.isError,
    };
  }
  return base;
}
