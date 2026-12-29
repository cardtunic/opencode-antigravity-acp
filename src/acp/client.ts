import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AcpClientCapabilities,
  AcpContentBlock,
  AcpFsReadTextFileParams,
  AcpFsReadTextFileResult,
  AcpFsWriteTextFileParams,
  AcpInitializeResult,
  AcpMcpServer,
  AcpPromptResult,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionForkResult,
  AcpSessionNewResult,
  AcpSessionResumeResult,
  AcpSessionUpdateParams,
  AcpTerminalCreateParams,
  AcpTerminalCreateResult,
  AcpTerminalExitStatus,
  AcpTerminalIdParams,
  AcpTerminalOutputResult,
  JsonRpcErrorObject,
  JsonRpcId,
} from "./protocol.js";

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(error: JsonRpcErrorObject) {
    super(error.message || `ACP JSON-RPC error ${error.code}`);
    this.name = "AcpRpcError";
    this.code = error.code;
    this.data = error.data;
  }
}

export class AcpProcessError extends Error {
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;

  constructor(
    message: string,
    details: { readonly stderr: string; readonly exitCode?: number | null; readonly signal?: NodeJS.Signals | null },
  ) {
    super(message);
    this.name = "AcpProcessError";
    this.stderr = details.stderr;
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
  }
}

export type PermissionHandler = (
  params: AcpRequestPermissionParams,
) => Promise<AcpRequestPermissionResult>;

export interface AcpHostRequestHandlers {
  readonly onFsReadTextFile?: (
    params: AcpFsReadTextFileParams,
  ) => Promise<AcpFsReadTextFileResult>;
  readonly onFsWriteTextFile?: (params: AcpFsWriteTextFileParams) => Promise<void>;
  readonly onTerminalCreate?: (
    params: AcpTerminalCreateParams,
  ) => Promise<AcpTerminalCreateResult>;
  readonly onTerminalOutput?: (params: AcpTerminalIdParams) => Promise<AcpTerminalOutputResult>;
  readonly onTerminalWaitForExit?: (
    params: AcpTerminalIdParams,
  ) => Promise<AcpTerminalExitStatus>;
  readonly onTerminalKill?: (params: AcpTerminalIdParams) => Promise<void>;
  readonly onTerminalRelease?: (params: AcpTerminalIdParams) => Promise<void>;
}

export type SessionUpdateListener = (params: AcpSessionUpdateParams) => void;

export interface AcpClientOptions extends AcpHostRequestHandlers {
  /** Official `agy` binary path or command name. */
  readonly command: string;
  /** Extra CLI flags appended after `["acp", "--stdio"]`. */
  readonly args?: readonly string[];
  /** Working directory for the spawned subprocess. */
  readonly cwd: string;
  /** Optional environment overrides (inherits `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Client metadata reported in `initialize`. */
  readonly clientInfo?: { readonly name: string; readonly version: string };
  /** ACP client capabilities advertised in `initialize`. */
  readonly clientCapabilities?: AcpClientCapabilities;
  /** Handler for agent -> client `session/request_permission` requests. */
  readonly onPermissionRequest?: PermissionHandler;
  /** Default request timeout for non-prompt RPC calls (ms). */
  readonly defaultTimeoutMs?: number;
  /** Maximum ms to wait for an in-flight `session/prompt` to settle after `session/cancel` (default: 15000). */
  readonly cancelTimeoutMs?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const STDERR_RING_LIMIT = 16_384;

/**
 * Pure JSON-RPC 2.0 over stdio client for Google's official `agy acp --stdio` binary.
 * Communicates strictly via standard ACP protocol messages without accessing or proxying tokens.
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly updateListeners = new Set<SessionUpdateListener>();
  private readonly defaultTimeoutMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly clientInfo: { readonly name: string; readonly version: string };
  private readonly clientCapabilities: AcpClientCapabilities;
  private permissionHandler: PermissionHandler;
  private hostHandlers: AcpHostRequestHandlers;
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;
  private exitError: Error | undefined;
  private initResult: AcpInitializeResult | undefined;

  constructor(options: AcpClientOptions) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 15_000;
    this.clientInfo = options.clientInfo ?? {
      name: "opencode-antigravity-acp",
      version: "0.1.0",
    };
    this.clientCapabilities = options.clientCapabilities ?? {
      fs: {
        readTextFile: Boolean(options.onFsReadTextFile),
        writeTextFile: Boolean(options.onFsWriteTextFile),
      },
      terminal: Boolean(options.onTerminalCreate),
    };
    this.permissionHandler =
      options.onPermissionRequest ??
      (async () => ({ outcome: { outcome: "cancelled" } }));
    this.hostHandlers = {
      onFsReadTextFile: options.onFsReadTextFile,
      onFsWriteTextFile: options.onFsWriteTextFile,
      onTerminalCreate: options.onTerminalCreate,
      onTerminalOutput: options.onTerminalOutput,
      onTerminalWaitForExit: options.onTerminalWaitForExit,
      onTerminalKill: options.onTerminalKill,
      onTerminalRelease: options.onTerminalRelease,
    };

    const spawnArgs = ["acp", "--stdio", ...(options.args ?? [])];
    this.child = spawn(options.command, spawnArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stdout.on("data", (chunk: string) => this.handleStdoutChunk(chunk));
    this.child.stderr.on("data", (chunk: string) => this.appendStderr(chunk));

    this.child.on("error", (err) => {
      const error = new AcpProcessError(
        `Failed to start Antigravity ACP binary "${options.command}": ${err.message}`,
        { stderr: this.stderrBuffer },
      );
      this.handleProcessClosed(error);
    });

    this.child.on("exit", (code, signal) => {
      const detail = this.stderrBuffer.trim();
      const suffix = detail ? `: ${detail.slice(-400)}` : "";
      const error = new AcpProcessError(
        `Antigravity ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
        { stderr: this.stderrBuffer, exitCode: code, signal },
      );
      this.handleProcessClosed(error);
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get initializeResult(): AcpInitializeResult | undefined {
    return this.initResult;
  }

  get stderr(): string {
    return this.stderrBuffer;
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  setHostHandlers(handlers: AcpHostRequestHandlers): void {
    this.hostHandlers = handlers;
  }

  onSessionUpdate(listener: SessionUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  async initialize(timeoutMs = this.defaultTimeoutMs): Promise<AcpInitializeResult> {
    const result = (await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: this.clientCapabilities.fs?.readTextFile === true,
            writeTextFile: this.clientCapabilities.fs?.writeTextFile === true,
          },
          terminal: this.clientCapabilities.terminal === true,
        },
        clientInfo: this.clientInfo,
      },
      { timeoutMs },
    )) as AcpInitializeResult;
    this.initResult = result;
    return result;
  }

  async authenticate(methodId: string, timeoutMs = 120_000): Promise<unknown> {
    return this.request("authenticate", { methodId }, { timeoutMs });
  }

  async newSession(params: {
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServer[];
    readonly _meta?: Record<string, unknown>;
    readonly timeoutMs?: number;
  }): Promise<AcpSessionNewResult> {
    return (await this.request(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      { timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs },
    )) as AcpSessionNewResult;
  }

  async resumeSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServer[];
    readonly _meta?: Record<string, unknown>;
    readonly timeoutMs?: number;
  }): Promise<AcpSessionResumeResult> {
    return (await this.request(
      "session/resume",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      { timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs },
    )) as AcpSessionResumeResult;
  }

  async forkSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServer[];
    readonly _meta?: Record<string, unknown>;
  }): Promise<AcpSessionForkResult> {
    return (await this.request(
      "session/fork",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      { timeoutMs: this.defaultTimeoutMs },
    )) as AcpSessionForkResult;
  }

  async setConfigOption(params: {
    readonly sessionId: string;
    readonly configId: string;
    readonly value: string;
  }): Promise<unknown> {
    return this.request("session/set_config_option", params, {
      timeoutMs: this.defaultTimeoutMs,
    });
  }

  async setModel(params: { readonly sessionId: string; readonly modelId: string }): Promise<unknown> {
    return this.request("session/set_model", params, {
      timeoutMs: this.defaultTimeoutMs,
    });
  }

  async setMode(params: { readonly sessionId: string; readonly modeId: string }): Promise<unknown> {
    return this.request("session/set_mode", params, {
      timeoutMs: this.defaultTimeoutMs,
    });
  }

  async prompt(
    params: {
      readonly sessionId: string;
      readonly prompt: readonly AcpContentBlock[];
      readonly _meta?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    return (await this.request(
      "session/prompt",
      {
        sessionId: params.sessionId,
        prompt: params.prompt,
        ...(params._meta ? { _meta: params._meta } : {}),
      },
      {
        timeoutMs: 0,
        signal,
        cancelSessionId: params.sessionId,
        cancelBehavior: "wait-for-prompt",
      },
    )) as AcpPromptResult;
  }

  cancelSession(sessionId: string): void {
    if (this.closed) return;
    this.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (this.closed) return;
    try {
      await this.request("session/close", { sessionId }, { timeoutMs: 5_000 });
    } catch {
      // Best-effort cleanup when closing sessions
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const closeErr = new Error("Antigravity ACP client closed");
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(closeErr);
      this.pending.delete(id);
    }

    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }

    if (this.child.exitCode === null && this.child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1_500);
        killTimer.unref?.();

        this.child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });

        try {
          this.child.kill("SIGTERM");
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      });
    }
  }

  request(
    method: string,
    params: unknown,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly cancelSessionId?: string;
      readonly cancelBehavior?: "interrupt" | "wait-for-prompt";
    },
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(this.exitError ?? new Error("Antigravity ACP client is closed"));
    }

    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const signal = options?.signal;
    const cancelBehavior = options?.cancelBehavior ?? "interrupt";

    return new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) {
        if (options?.cancelSessionId) this.cancelSession(options.cancelSessionId);
        if (cancelBehavior === "wait-for-prompt") {
          resolve({ stopReason: "cancelled" });
        } else {
          reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
        }
        return;
      }

      let abortGrace: ReturnType<typeof setTimeout> | undefined;
      let cancelSent = false;

      const onAbort = () => {
        if (cancelSent) return;
        cancelSent = true;
        if (options?.cancelSessionId) {
          this.cancelSession(options.cancelSessionId);
        }
        // Under T3 Code's `wait-for-prompt` cancel semantics, send `session/cancel` and allow
        // the active `session/prompt` RPC to finish settling cleanly (emitting final updates
        // and returning `{ stopReason: "cancelled" }`) before falling back after cancelTimeoutMs.
        const graceMs =
          cancelBehavior === "wait-for-prompt"
            ? Math.max(500, this.cancelTimeoutMs)
            : 3_000;
        abortGrace = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          cleanup();
          if (cancelBehavior === "wait-for-prompt") {
            resolve({ stopReason: "cancelled" });
          } else {
            reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
          }
        }, graceMs);
        abortGrace.unref?.();
      };

      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        if (abortGrace) {
          clearTimeout(abortGrace);
          abortGrace = undefined;
        }
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          cleanup();
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }

      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (reason) => {
          cleanup();
          reject(reason);
        },
      });

      this.writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  private writeMessage(message: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Exit handler will fail pending requests
    }
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > STDERR_RING_LIMIT) {
      this.stderrBuffer = this.stderrBuffer.slice(-STDERR_RING_LIMIT);
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split("\n");
    this.stdoutBuffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Ignore non-JSON diagnostic lines emitted on stdout
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      this.dispatchMessage(parsed as Record<string, unknown>);
    }
  }

  private dispatchMessage(message: Record<string, unknown>): void {
    const hasId = "id" in message && message.id !== undefined && message.id !== null;
    const hasMethod = typeof message.method === "string";

    // Response to one of our outgoing requests
    if (hasId && !hasMethod) {
      const id = message.id as JsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error && typeof message.error === "object") {
        entry.reject(new AcpRpcError(message.error as JsonRpcErrorObject));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Server -> client JSON-RPC request (expects a response with matching id)
    if (hasId && hasMethod) {
      const id = message.id as JsonRpcId;
      const method = message.method as string;
      void this.handleServerRequest(id, method, message.params);
      return;
    }

    // Server -> client JSON-RPC notification
    if (hasMethod) {
      const method = message.method as string;
      if (method === "session/update" && message.params && typeof message.params === "object") {
        const params = message.params as AcpSessionUpdateParams;
        for (const listener of this.updateListeners) {
          try {
            listener(params);
          } catch {
            // Isolate listener errors
          }
        }
      }
    }
  }

  private async handleServerRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method === "session/request_permission") {
      try {
        const result = await this.permissionHandler(params as AcpRequestPermissionParams);
        this.writeMessage({ jsonrpc: "2.0", id, result });
      } catch (err) {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } },
        });
        void err;
      }
      return;
    }

    const dispatch = async <T>(handler: (() => Promise<T>) | undefined): Promise<void> => {
      if (!handler) {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not implemented by client: ${method}`,
          },
        });
        return;
      }
      try {
        const result = await handler();
        this.writeMessage({ jsonrpc: "2.0", id, result: result === undefined ? {} : result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message,
          },
        });
      }
    };

    switch (method) {
      case "fs/read_text_file":
        await dispatch(
          this.hostHandlers.onFsReadTextFile
            ? () => this.hostHandlers.onFsReadTextFile!(params as AcpFsReadTextFileParams)
            : undefined,
        );
        return;
      case "fs/write_text_file":
        await dispatch(
          this.hostHandlers.onFsWriteTextFile
            ? () => this.hostHandlers.onFsWriteTextFile!(params as AcpFsWriteTextFileParams)
            : undefined,
        );
        return;
      case "terminal/create":
        await dispatch(
          this.hostHandlers.onTerminalCreate
            ? () => this.hostHandlers.onTerminalCreate!(params as AcpTerminalCreateParams)
            : undefined,
        );
        return;
      case "terminal/output":
        await dispatch(
          this.hostHandlers.onTerminalOutput
            ? () => this.hostHandlers.onTerminalOutput!(params as AcpTerminalIdParams)
            : undefined,
        );
        return;
      case "terminal/wait_for_exit":
        await dispatch(
          this.hostHandlers.onTerminalWaitForExit
            ? () => this.hostHandlers.onTerminalWaitForExit!(params as AcpTerminalIdParams)
            : undefined,
        );
        return;
      case "terminal/kill":
        await dispatch(
          this.hostHandlers.onTerminalKill
            ? () => this.hostHandlers.onTerminalKill!(params as AcpTerminalIdParams)
            : undefined,
        );
        return;
      case "terminal/release":
        await dispatch(
          this.hostHandlers.onTerminalRelease
            ? () => this.hostHandlers.onTerminalRelease!(params as AcpTerminalIdParams)
            : undefined,
        );
        return;
      default:
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not implemented by client: ${method}`,
          },
        });
    }
  }

  private handleProcessClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.exitError = error;
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
