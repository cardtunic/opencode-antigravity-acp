import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import type {
  AcpFsReadTextFileParams,
  AcpFsReadTextFileResult,
  AcpFsWriteTextFileParams,
  AcpTerminalCreateParams,
  AcpTerminalCreateResult,
  AcpTerminalExitStatus,
  AcpTerminalIdParams,
  AcpTerminalOutputResult,
} from "./acp/protocol.js";

export interface HostCapabilityContext {
  readonly ctx: Pick<Context, "permission">;
  readonly directory: string;
  readonly opencodeSessionID?: string;
  readonly agent?: string;
  readonly bridgePermissions: boolean;
}

interface ManagedTerminal {
  readonly id: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly outputByteLimit: number;
  outputChunks: Buffer[];
  outputBytes: number;
  truncated: boolean;
  exitStatus?: AcpTerminalExitStatus;
  readonly exited: Promise<AcpTerminalExitStatus>;
}

const DEFAULT_TERMINAL_OUTPUT_LIMIT = 1_048_576; // 1 MiB
const RELEASED_TERMINAL_CACHE_LIMIT = 32;
const RELEASED_TERMINAL_MAX_CHARS = 262_144; // 256 KiB per released terminal snapshot

function resolveSessionPath(baseDir: string, requestedPath: string): string {
  return path.isAbsolute(requestedPath) ? requestedPath : path.resolve(baseDir, requestedPath);
}

function sliceLines(content: string, line?: number, limit?: number): string {
  if (line === undefined && limit === undefined) return content;
  const lines = content.split("\n");
  const startIndex = Math.max(0, (line !== undefined ? Math.floor(line) : 1) - 1);
  const endIndex =
    limit !== undefined && limit >= 0 ? startIndex + Math.floor(limit) : lines.length;
  return lines.slice(startIndex, endIndex).join("\n");
}

function buildTerminalCommandLabel(command: string, args?: readonly string[]): string {
  if (!args || args.length === 0) return command;
  return [command, ...args].join(" ");
}

function trimBufferFromStart(chunks: Buffer[], maxBytes: number): {
  readonly chunks: Buffer[];
  readonly totalBytes: number;
  readonly truncated: boolean;
} {
  let totalBytes = chunks.reduce((sum, buf) => sum + buf.length, 0);
  if (totalBytes <= maxBytes) {
    return { chunks, totalBytes, truncated: false };
  }

  let excess = totalBytes - maxBytes;
  const remaining: Buffer[] = [];
  for (const chunk of chunks) {
    if (excess <= 0) {
      remaining.push(chunk);
      continue;
    }
    if (chunk.length <= excess) {
      excess -= chunk.length;
      continue;
    }
    let sliced = chunk.subarray(excess);
    excess = 0;
    // Advance past any UTF-8 continuation bytes (0b10xxxxxx) so we never split a multi-byte char.
    let offset = 0;
    while (offset < sliced.length && (sliced[offset]! & 0xc0) === 0x80) {
      offset++;
    }
    if (offset > 0) {
      sliced = sliced.subarray(offset);
    }
    if (sliced.length > 0) {
      remaining.push(sliced);
    }
  }

  totalBytes = remaining.reduce((sum, buf) => sum + buf.length, 0);
  return { chunks: remaining, totalBytes, truncated: true };
}

/**
 * Implements ACP client-side host capabilities (`fs/read_text_file`, `fs/write_text_file`,
 * and `terminal/*`) routed through OpenCode's native permission system and host environment.
 */
export class AcpHostCapabilities {
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly releasedTerminalOutputs = new Map<string, string>();
  private terminalCounter = 0;
  private activeContext: HostCapabilityContext;

  constructor(initialContext: HostCapabilityContext) {
    this.activeContext = initialContext;
  }

  updateContext(next: Partial<HostCapabilityContext>): void {
    this.activeContext = {
      ...this.activeContext,
      ...next,
    };
  }

  private async assertPermission(
    action: "read" | "edit" | "bash",
    resource: string,
    tool: string,
    title: string,
  ): Promise<void> {
    const { ctx, opencodeSessionID, agent, bridgePermissions } = this.activeContext;
    if (!bridgePermissions || !opencodeSessionID) return;
    await ctx.permission.assert({
      sessionID: opencodeSessionID as never,
      ...(agent ? { agent: agent as never } : {}),
      action,
      resources: [resource],
      save: [resource],
      metadata: {
        provider: "antigravity-acp",
        tool,
        title,
      },
    });
  }

  async readTextFile(params: AcpFsReadTextFileParams): Promise<AcpFsReadTextFileResult> {
    const resolved = resolveSessionPath(this.activeContext.directory, params.path);
    await this.assertPermission("read", resolved, "fs/read_text_file", `Read ${resolved}`);
    const content = await readFile(resolved, "utf8");
    return {
      content: sliceLines(content, params.line, params.limit),
    };
  }

  async writeTextFile(params: AcpFsWriteTextFileParams): Promise<void> {
    const resolved = resolveSessionPath(this.activeContext.directory, params.path);
    await this.assertPermission("edit", resolved, "fs/write_text_file", `Write ${resolved}`);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, params.content, "utf8");
  }

  async createTerminal(params: AcpTerminalCreateParams): Promise<AcpTerminalCreateResult> {
    const cwd = params.cwd
      ? resolveSessionPath(this.activeContext.directory, params.cwd)
      : this.activeContext.directory;
    const label = buildTerminalCommandLabel(params.command, params.args);

    await this.assertPermission("bash", label, "terminal/create", label);

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (Array.isArray(params.env)) {
      for (const entry of params.env) {
        if (entry && typeof entry.name === "string" && typeof entry.value === "string") {
          env[entry.name] = entry.value;
        }
      }
    }

    const useShell = !params.args || params.args.length === 0;
    const child = useShell
      ? spawn(params.command, {
          cwd,
          env,
          shell: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(params.command, [...params.args!], {
          cwd,
          env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });

    const id = `term-${++this.terminalCounter}`;
    const outputByteLimit =
      typeof params.outputByteLimit === "number" &&
      Number.isFinite(params.outputByteLimit) &&
      params.outputByteLimit > 0
        ? Math.floor(params.outputByteLimit)
        : DEFAULT_TERMINAL_OUTPUT_LIMIT;

    let resolveExit!: (status: AcpTerminalExitStatus) => void;
    const exited = new Promise<AcpTerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });

    const terminal: ManagedTerminal = {
      id,
      child,
      outputByteLimit,
      outputChunks: [],
      outputBytes: 0,
      truncated: false,
      exited,
    };

    const appendOutput = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (buf.length === 0) return;
      terminal.outputChunks.push(buf);
      terminal.outputBytes += buf.length;
      if (terminal.outputBytes > terminal.outputByteLimit) {
        const trimmed = trimBufferFromStart(terminal.outputChunks, terminal.outputByteLimit);
        terminal.outputChunks = trimmed.chunks;
        terminal.outputBytes = trimmed.totalBytes;
        terminal.truncated = true;
      }
    };

    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);

    let settled = false;
    const settle = (status: AcpTerminalExitStatus) => {
      if (settled) return;
      settled = true;
      terminal.exitStatus = status;
      resolveExit(status);
    };

    child.on("error", (err) => {
      appendOutput(`${err.message}\n`);
      settle({ exitCode: 1, signal: null });
    });

    child.on("exit", (code, signal) => {
      settle({ exitCode: code, signal });
    });

    this.terminals.set(id, terminal);
    return { terminalId: id };
  }

  private getTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      throw new Error(`Unknown ACP terminal ID: ${terminalId}`);
    }
    return terminal;
  }

  async getTerminalOutput(params: AcpTerminalIdParams): Promise<AcpTerminalOutputResult> {
    const terminal = this.getTerminal(params.terminalId);
    const output = Buffer.concat(terminal.outputChunks).toString("utf8");
    return {
      output,
      truncated: terminal.truncated,
      ...(terminal.exitStatus ? { exitStatus: terminal.exitStatus } : {}),
    };
  }

  async waitForTerminalExit(params: AcpTerminalIdParams): Promise<AcpTerminalExitStatus> {
    const terminal = this.getTerminal(params.terminalId);
    return terminal.exited;
  }

  async killTerminal(params: AcpTerminalIdParams): Promise<void> {
    const terminal = this.getTerminal(params.terminalId);
    if (terminal.exitStatus) return;
    try {
      terminal.child.kill("SIGTERM");
    } catch {
      return;
    }
    const forceTimer = setTimeout(() => {
      if (!terminal.exitStatus) {
        try {
          terminal.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1_500);
    forceTimer.unref?.();
    await Promise.race([
      terminal.exited,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2_000);
        t.unref?.();
      }),
    ]);
    clearTimeout(forceTimer);
  }

  /**
   * Returns captured output for an active or recently released delegated terminal ID,
   * so ACP `tool_call_update` terminal content blocks can inline real shell output.
   */
  getCapturedTerminalOutput(terminalId: string): string | undefined {
    const active = this.terminals.get(terminalId);
    if (active) {
      return Buffer.concat(active.outputChunks).toString("utf8");
    }
    return this.releasedTerminalOutputs.get(terminalId);
  }

  private rememberReleasedOutput(terminal: ManagedTerminal): void {
    const raw = Buffer.concat(terminal.outputChunks).toString("utf8");
    const capped =
      raw.length > RELEASED_TERMINAL_MAX_CHARS ? raw.slice(-RELEASED_TERMINAL_MAX_CHARS) : raw;
    this.releasedTerminalOutputs.set(terminal.id, capped);
    while (this.releasedTerminalOutputs.size > RELEASED_TERMINAL_CACHE_LIMIT) {
      const oldestKey = this.releasedTerminalOutputs.keys().next().value;
      if (oldestKey === undefined) break;
      this.releasedTerminalOutputs.delete(oldestKey);
    }
  }

  async releaseTerminal(params: AcpTerminalIdParams): Promise<void> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) return;
    this.rememberReleasedOutput(terminal);
    this.terminals.delete(params.terminalId);
    if (!terminal.exitStatus) {
      try {
        terminal.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const forceTimer = setTimeout(() => {
        if (!terminal.exitStatus) {
          try {
            terminal.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 1_000);
      forceTimer.unref?.();
    }
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.terminals.keys()];
    await Promise.allSettled(
      ids.map((terminalId) => this.releaseTerminal({ sessionId: "", terminalId })),
    );
  }
}
