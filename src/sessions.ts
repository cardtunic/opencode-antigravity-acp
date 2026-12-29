import type { Context } from "@opencode/plugin/promise/plugin";
import { AcpClient } from "./acp/client.js";
import {
  findModeConfigOption,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  supportsEagerMcpServers,
  supportsMcpHttp,
  supportsPromptSteering,
  supportsSessionClose,
  supportsSessionFork,
  supportsSessionResume,
  supportsSystemPromptAppend,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpPromptResult,
  type AcpSessionConfigOption,
  type AcpSessionUpdateParams,
} from "./acp/protocol.js";
import type { AntigravityAcpMode, AntigravityPluginConfig } from "./config.js";
import { AcpHostCapabilities } from "./host-capabilities.js";
import {
  convertOpenCodeMcpServers,
  OPENCODE_MCP_BRIDGE_NAME,
  OPENCODE_QUESTION_TOOL_PROMPT,
  type OpenCodeMcpBridge,
  type OpenCodeMcpServerEntry,
} from "./mcp-bridge.js";
import { handleAcpPermissionRequest } from "./permissions.js";

export type RequestKind = "primary" | "compaction" | "title" | "generate";

export interface RunTurnInput {
  readonly kind: RequestKind;
  readonly opencodeSessionID?: string;
  readonly forkSourceSessionID?: string;
  readonly agent?: string;
  readonly modelId: string;
  readonly thoughtLevel?: string;
  readonly systemPromptAppend?: string;
  readonly content?: readonly AcpContentBlock[];
  readonly resolveContent?: (context: {
    readonly isExistingSession: boolean;
    readonly acpSessionId: string;
  }) => readonly AcpContentBlock[];
  readonly onSessionReady?: (info: {
    readonly acpSessionId: string;
    readonly resumed: boolean;
    readonly mcpServerNames?: readonly string[];
    readonly resolveTerminalOutput?: (terminalId: string) => string | undefined;
  }) => void;
  readonly onUpdate: (params: AcpSessionUpdateParams) => void;
  readonly signal?: AbortSignal;
}

export interface SessionIdStore {
  readonly get: (opencodeSessionID: string) => Promise<string | undefined>;
  readonly set: (opencodeSessionID: string, acpSessionId: string) => Promise<void>;
  readonly delete: (opencodeSessionID: string) => Promise<void>;
}

export interface SessionManagerExtras {
  readonly getMcpServers?: () => readonly OpenCodeMcpServerEntry[];
  readonly mcpBridge?: OpenCodeMcpBridge;
  readonly sessionStore?: SessionIdStore;
}

export type SessionManagerContext = Pick<Context, "permission" | "session"> &
  Partial<Pick<Context, "event">>;

interface ManagedSession {
  readonly client: AcpClient;
  readonly hostCapabilities: AcpHostCapabilities;
  readonly init: AcpInitializeResult;
  readonly acpSessionId: string;
  readonly opencodeSessionID: string;
  readonly mcpServerNames: readonly string[];
  currentModelId?: string;
  currentThoughtLevel?: string;
  currentMode?: string;
  configOptions?: readonly AcpSessionConfigOption[];
  lastUsedAt: number;
  activeTurns: number;
  queue: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Manages persistent `agy acp --stdio` sessions mapped 1:1 to OpenCode primary sessions,
 * with `session/resume` restoration across idle closes/restarts, `agy >= 1.5.0` prompt steering,
 * and short-lived isolated sessions for auxiliary requests (title/compaction/generate).
 */
export class AntigravitySessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingCreates = new Map<
    string,
    Promise<{ readonly session: ManagedSession; readonly hasPriorHistory: boolean }>
  >();
  private readonly persistedAcpSessionIds = new Map<string, string>();
  private generation = 0;

  constructor(
    private readonly config: AntigravityPluginConfig,
    private readonly directory: string,
    private readonly ctx: SessionManagerContext,
    private readonly extras: SessionManagerExtras = {},
  ) {}

  get profileDirectory(): string {
    return this.config.profileDirectory;
  }

  get trackSubagents(): boolean {
    return this.config.trackSubagents;
  }

  hasSession(opencodeSessionID: string): boolean {
    const existing = this.sessions.get(opencodeSessionID);
    return Boolean(existing && !existing.client.isClosed);
  }

  async getAcpSessionId(opencodeSessionID: string): Promise<string | undefined> {
    const active = this.sessions.get(opencodeSessionID);
    if (active && !active.client.isClosed) {
      return active.acpSessionId;
    }
    const cached = this.persistedAcpSessionIds.get(opencodeSessionID);
    if (cached) return cached;
    if (this.extras.sessionStore) {
      try {
        const stored = await this.extras.sessionStore.get(opencodeSessionID);
        if (stored) {
          this.persistedAcpSessionIds.set(opencodeSessionID, stored);
          return stored;
        }
      } catch {
        // Ignore storage read failures
      }
    }
    return undefined;
  }

  private async rememberAcpSessionId(opencodeSessionID: string, acpSessionId: string): Promise<void> {
    this.persistedAcpSessionIds.set(opencodeSessionID, acpSessionId);
    if (this.extras.sessionStore) {
      try {
        await this.extras.sessionStore.set(opencodeSessionID, acpSessionId);
      } catch {
        // Best-effort persistence
      }
    }
  }

  private async forgetAcpSessionId(opencodeSessionID: string): Promise<void> {
    this.persistedAcpSessionIds.delete(opencodeSessionID);
    if (this.extras.sessionStore) {
      try {
        await this.extras.sessionStore.delete(opencodeSessionID);
      } catch {
        // Best-effort cleanup
      }
    }
  }

  async runTurn(input: RunTurnInput): Promise<AcpPromptResult> {
    if (input.kind !== "primary" || !input.opencodeSessionID) {
      const result = await this.runEphemeralTurn(input);
      if (
        input.kind === "compaction" &&
        input.opencodeSessionID &&
        result.stopReason !== "cancelled"
      ) {
        // OpenCode just compacted this session into a fresh checkpoint; reset the underlying
        // persistent ACP session so the next primary turn starts cleanly from the checkpoint
        // instead of appending it onto the uncompacted ACP history.
        await this.closeSession(input.opencodeSessionID, { forget: true });
      }
      return result;
    }

    const { session: managed, hasPriorHistory } = await this.getOrCreateSession(
      input.opencodeSessionID,
      input.forkSourceSessionID,
      input.systemPromptAppend,
    );

    input.onSessionReady?.({
      acpSessionId: managed.acpSessionId,
      resumed: hasPriorHistory,
      mcpServerNames: managed.mcpServerNames,
      resolveTerminalOutput: (terminalId) =>
        managed.hostCapabilities.getCapturedTerminalOutput(terminalId),
    });

    const executeTurn = async (isSteering: boolean): Promise<AcpPromptResult> => {
      this.clearIdleTimer(managed);
      managed.activeTurns += 1;
      try {
        if (!isSteering) {
          await this.syncSessionConfig(managed, {
            modelId: input.modelId,
            thoughtLevel: input.thoughtLevel,
            mode: this.resolveMode(input.agent),
          });
        }

        managed.hostCapabilities.updateContext({
          opencodeSessionID: input.opencodeSessionID,
          agent: input.agent,
          bridgePermissions: this.config.bridgePermissions,
        });

        managed.client.setPermissionHandler((params) =>
          handleAcpPermissionRequest(
            {
              ctx: this.ctx,
              opencodeSessionID: input.opencodeSessionID,
              agent: input.agent,
              kind: input.kind,
              bridgePermissions: this.config.bridgePermissions,
              autoAllowQuestionBridge: this.config.bridgeQuestionTool,
            },
            params,
          ),
        );

        const promptBlocks = input.resolveContent
          ? input.resolveContent({
              isExistingSession: hasPriorHistory || isSteering,
              acpSessionId: managed.acpSessionId,
            })
          : (input.content ?? [{ type: "text", text: "Continue." }]);

        const unsubscribe = managed.client.onSessionUpdate((updateParams) => {
          if (updateParams.sessionId !== managed.acpSessionId) return;
          if (
            updateParams.update.sessionUpdate === "config_option_update" &&
            Array.isArray(updateParams.update.configOptions)
          ) {
            managed.configOptions = updateParams.update.configOptions as AcpSessionConfigOption[];
          }
          input.onUpdate(updateParams);
        });

        try {
          return await managed.client.prompt(
            {
              sessionId: managed.acpSessionId,
              prompt: promptBlocks,
            },
            input.signal,
          );
        } finally {
          unsubscribe();
          managed.lastUsedAt = Date.now();
        }
      } catch (err) {
        if (managed.client.isClosed) {
          this.sessions.delete(managed.opencodeSessionID);
          this.extras.mcpBridge?.unregisterSession(managed.opencodeSessionID);
          await managed.hostCapabilities.disposeAll();
        }
        throw err;
      } finally {
        managed.activeTurns = Math.max(0, managed.activeTurns - 1);
        if (managed.activeTurns === 0 && !managed.client.isClosed) {
          this.scheduleIdleTimer(managed);
        }
      }
    };

    // On `agy >= 1.5.0`, sending a follow-up `session/prompt` while a turn is running steers
    // the active turn instead of blocking behind the local queue (matching T3 Code).
    if (
      managed.activeTurns > 0 &&
      this.config.promptSteering &&
      supportsPromptSteering(managed.init)
    ) {
      return executeTurn(true);
    }

    return this.enqueueTurn(managed, () => executeTurn(false));
  }

  async closeSession(
    opencodeSessionID: string,
    options?: { readonly forget?: boolean },
  ): Promise<void> {
    if (options?.forget) {
      await this.forgetAcpSessionId(opencodeSessionID);
    }
    const managed = this.sessions.get(opencodeSessionID);
    if (!managed) return;
    this.sessions.delete(opencodeSessionID);
    this.clearIdleTimer(managed);
    this.extras.mcpBridge?.unregisterSession(opencodeSessionID);
    if (supportsSessionClose(managed.init)) {
      await managed.client.closeSession(managed.acpSessionId);
    }
    const shared = [...this.sessions.values()].some((other) => other.client === managed.client);
    if (!shared) {
      await managed.hostCapabilities.disposeAll();
      await managed.client.close();
    }
  }

  async closeAll(): Promise<void> {
    this.generation++;
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.closeSession(id)));
  }

  private resolveMode(agent: string | undefined): AntigravityAcpMode {
    if (agent === "plan") return "plan";
    return this.config.mode;
  }

  private async buildSessionMcpServers(
    init: AcpInitializeResult,
    opencodeSessionID: string,
  ): Promise<{
    readonly mcpServers: AcpMcpServer[];
    readonly questionBridgeAttached: boolean;
  }> {
    const servers: AcpMcpServer[] = [];
    let questionBridgeAttached = false;

    const shouldAttachBridge =
      this.config.bridgeQuestionTool &&
      Boolean(this.extras.mcpBridge) &&
      supportsMcpHttp(init);

    if (shouldAttachBridge && this.extras.mcpBridge) {
      try {
        const bridgeServer =
          await this.extras.mcpBridge.getServerConfigForSession(opencodeSessionID);
        servers.push(bridgeServer);
        questionBridgeAttached = true;
      } catch {
        // Best-effort: continue without local question MCP bridge if port binding fails
      }
    }

    if (this.config.bridgeMcp && this.extras.getMcpServers) {
      const configured = this.extras.getMcpServers();
      const forwarded = convertOpenCodeMcpServers(configured, init, {
        excludeNames: questionBridgeAttached ? new Set([OPENCODE_MCP_BRIDGE_NAME]) : undefined,
      });
      servers.push(...forwarded);
    }

    return { mcpServers: servers, questionBridgeAttached };
  }

  private async getOrCreateSession(
    opencodeSessionID: string,
    forkSourceSessionID: string | undefined,
    systemPromptAppend: string | undefined,
  ): Promise<{ readonly session: ManagedSession; readonly hasPriorHistory: boolean }> {
    const existing = this.sessions.get(opencodeSessionID);
    if (existing && !existing.client.isClosed) {
      return { session: existing, hasPriorHistory: true };
    }
    if (existing) {
      this.sessions.delete(opencodeSessionID);
    }

    const inFlight = this.pendingCreates.get(opencodeSessionID);
    if (inFlight) return inFlight;

    const creation = this.createManagedSession(
      opencodeSessionID,
      forkSourceSessionID,
      systemPromptAppend,
    ).finally(() => {
      this.pendingCreates.delete(opencodeSessionID);
    });

    this.pendingCreates.set(opencodeSessionID, creation);
    return creation;
  }

  private async createManagedSession(
    opencodeSessionID: string,
    forkSourceSessionID: string | undefined,
    systemPromptAppend: string | undefined,
  ): Promise<{ readonly session: ManagedSession; readonly hasPriorHistory: boolean }> {
    // If OpenCode forked an active session and the ACP server supports `session/fork`,
    // fork cleanly inside the parent process while attaching MCP servers for the new session.
    const parent = forkSourceSessionID ? this.sessions.get(forkSourceSessionID) : undefined;
    if (parent && !parent.client.isClosed && supportsSessionFork(parent.init)) {
      try {
        const { mcpServers, questionBridgeAttached } = await this.buildSessionMcpServers(
          parent.init,
          opencodeSessionID,
        );
        const sessionMeta = this.buildSessionMeta(
          parent.init,
          systemPromptAppend,
          questionBridgeAttached,
          mcpServers,
        );
        const forked = await parent.client.forkSession({
          sessionId: parent.acpSessionId,
          cwd: this.directory,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        });
        const managed: ManagedSession = {
          client: parent.client,
          hostCapabilities: parent.hostCapabilities,
          init: parent.init,
          acpSessionId: forked.sessionId,
          opencodeSessionID,
          mcpServerNames: mcpServers.map((s) => s.name),
          currentModelId: parent.currentModelId,
          currentThoughtLevel: parent.currentThoughtLevel,
          currentMode: parent.currentMode,
          configOptions: forked.configOptions ?? parent.configOptions,
          lastUsedAt: Date.now(),
          activeTurns: 0,
          queue: Promise.resolve(),
        };
        this.sessions.set(opencodeSessionID, managed);
        await this.rememberAcpSessionId(opencodeSessionID, forked.sessionId);
        this.scheduleIdleTimer(managed);
        return { session: managed, hasPriorHistory: true };
      } catch {
        this.extras.mcpBridge?.unregisterSession(opencodeSessionID);
        // Fall through to creating a fresh ACP session
      }
    }

    const gen = this.generation;
    const hostCapabilities = new AcpHostCapabilities({
      ctx: this.ctx,
      directory: this.directory,
      opencodeSessionID,
      bridgePermissions: this.config.bridgePermissions,
    });

    const client = new AcpClient({
      command: this.config.command,
      args: this.config.args,
      cwd: this.directory,
      defaultTimeoutMs: this.config.probeTimeoutMs,
      cancelTimeoutMs: this.config.cancelTimeoutMs,
      clientCapabilities: {
        fs: {
          readTextFile: this.config.delegateFs,
          writeTextFile: this.config.delegateFs,
        },
        terminal: this.config.delegateTerminal,
      },
      ...(this.config.delegateFs
        ? {
            onFsReadTextFile: (params) => hostCapabilities.readTextFile(params),
            onFsWriteTextFile: (params) => hostCapabilities.writeTextFile(params),
          }
        : {}),
      ...(this.config.delegateTerminal
        ? {
            onTerminalCreate: (params) => hostCapabilities.createTerminal(params),
            onTerminalOutput: (params) => hostCapabilities.getTerminalOutput(params),
            onTerminalWaitForExit: (params) => hostCapabilities.waitForTerminalExit(params),
            onTerminalKill: (params) => hostCapabilities.killTerminal(params),
            onTerminalRelease: (params) => hostCapabilities.releaseTerminal(params),
          }
        : {}),
    });

    try {
      const init = await client.initialize(this.config.probeTimeoutMs);
      const { mcpServers, questionBridgeAttached } = await this.buildSessionMcpServers(
        init,
        opencodeSessionID,
      );
      const sessionMeta = this.buildSessionMeta(
        init,
        systemPromptAppend,
        questionBridgeAttached,
        mcpServers,
      );

      let acpSessionId: string | undefined;
      let configOptions: readonly AcpSessionConfigOption[] | undefined;
      let modelsCurrentId: string | undefined;
      let modesCurrentId: string | undefined;
      let resumed = false;

      if (this.config.resumeSessions && supportsSessionResume(init)) {
        const previousAcpSessionId = await this.getAcpSessionId(opencodeSessionID);
        if (previousAcpSessionId) {
          try {
            const resumedResult = await client.resumeSession({
              sessionId: previousAcpSessionId,
              cwd: this.directory,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
              timeoutMs: this.config.probeTimeoutMs,
            });
            acpSessionId = resumedResult.sessionId ?? previousAcpSessionId;
            configOptions = resumedResult.configOptions;
            modelsCurrentId = resumedResult.models?.currentModelId;
            modesCurrentId = resumedResult.modes?.currentModeId;
            resumed = true;
          } catch {
            // Persisted session may be gone or incompatible; fall back cleanly to session/new
          }
        }
      }

      if (!acpSessionId) {
        const created = await client.newSession({
          cwd: this.directory,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
          timeoutMs: this.config.probeTimeoutMs,
        });
        acpSessionId = created.sessionId;
        configOptions = created.configOptions;
        modelsCurrentId = created.models?.currentModelId;
        modesCurrentId = created.modes?.currentModeId;
      }

      const modelOpt = findModelConfigOption(configOptions);
      const thoughtOpt = findThoughtLevelConfigOption(configOptions);
      const modeOpt = findModeConfigOption(configOptions);

      const managed: ManagedSession = {
        client,
        hostCapabilities,
        init,
        acpSessionId,
        opencodeSessionID,
        mcpServerNames: mcpServers.map((s) => s.name),
        currentModelId: modelOpt?.currentValue ?? modelsCurrentId,
        currentThoughtLevel: thoughtOpt?.currentValue,
        currentMode: modeOpt?.currentValue ?? modesCurrentId,
        configOptions,
        lastUsedAt: Date.now(),
        activeTurns: 0,
        queue: Promise.resolve(),
      };

      if (this.generation !== gen) {
        this.extras.mcpBridge?.unregisterSession(opencodeSessionID);
        if (supportsSessionClose(init)) {
          await client.closeSession(acpSessionId);
        }
        await hostCapabilities.disposeAll();
        await client.close();
        throw new Error("Antigravity ACP session was closed during initialization");
      }

      this.sessions.set(opencodeSessionID, managed);
      await this.rememberAcpSessionId(opencodeSessionID, acpSessionId);
      this.scheduleIdleTimer(managed);
      return { session: managed, hasPriorHistory: resumed };
    } catch (err) {
      this.extras.mcpBridge?.unregisterSession(opencodeSessionID);
      await hostCapabilities.disposeAll();
      await client.close();
      throw err;
    }
  }

  private async runEphemeralTurn(input: RunTurnInput): Promise<AcpPromptResult> {
    const client = new AcpClient({
      command: this.config.command,
      args: this.config.args,
      cwd: this.directory,
      defaultTimeoutMs: this.config.probeTimeoutMs,
      cancelTimeoutMs: this.config.cancelTimeoutMs,
      onPermissionRequest: (params) =>
        handleAcpPermissionRequest(
          {
            ctx: this.ctx,
            opencodeSessionID: input.opencodeSessionID,
            agent: input.agent,
            kind: input.kind,
            bridgePermissions: false,
            autoAllowQuestionBridge: false,
          },
          params,
        ),
    });

    try {
      const init = await client.initialize(this.config.probeTimeoutMs);
      const created = await client.newSession({
        cwd: this.directory,
        mcpServers: [],
        timeoutMs: this.config.probeTimeoutMs,
      });

      const temp: ManagedSession = {
        client,
        hostCapabilities: new AcpHostCapabilities({
          ctx: this.ctx,
          directory: this.directory,
          bridgePermissions: false,
        }),
        init,
        acpSessionId: created.sessionId,
        opencodeSessionID: "__ephemeral__",
        mcpServerNames: [],
        currentModelId: findModelConfigOption(created.configOptions)?.currentValue ?? created.models?.currentModelId,
        currentThoughtLevel: findThoughtLevelConfigOption(created.configOptions)?.currentValue,
        currentMode: findModeConfigOption(created.configOptions)?.currentValue ?? created.modes?.currentModeId,
        configOptions: created.configOptions,
        lastUsedAt: Date.now(),
        activeTurns: 1,
        queue: Promise.resolve(),
      };

      await this.syncSessionConfig(temp, {
        modelId: input.modelId,
        thoughtLevel: input.thoughtLevel,
        mode: "default",
      });

      const promptBlocks = input.resolveContent
        ? input.resolveContent({
            isExistingSession: false,
            acpSessionId: created.sessionId,
          })
        : (input.content ?? [{ type: "text", text: "Continue." }]);

      const unsubscribe = client.onSessionUpdate((updateParams) => {
        if (updateParams.sessionId !== created.sessionId) return;
        input.onUpdate(updateParams);
      });

      try {
        return await client.prompt(
          {
            sessionId: created.sessionId,
            prompt: promptBlocks,
          },
          input.signal,
        );
      } finally {
        unsubscribe();
        if (supportsSessionClose(init)) {
          await client.closeSession(created.sessionId);
        }
      }
    } finally {
      await client.close();
    }
  }

  private resolveEagerMcpServerNames(
    mcpServers: readonly AcpMcpServer[],
    questionBridgeAttached: boolean,
  ): string[] {
    if (this.config.eagerMcpServers === false) return [];
    const attachedNames = new Set(mcpServers.map((s) => s.name));
    if (this.config.eagerMcpServers === true) {
      return [...attachedNames];
    }
    const eager = new Set<string>();
    if (questionBridgeAttached && attachedNames.has(OPENCODE_MCP_BRIDGE_NAME)) {
      eager.add(OPENCODE_MCP_BRIDGE_NAME);
    }
    for (const name of this.config.eagerMcpServers) {
      if (attachedNames.has(name)) {
        eager.add(name);
      }
    }
    return [...eager];
  }

  private buildSessionMeta(
    init: AcpInitializeResult,
    systemPromptAppend: string | undefined,
    questionBridgeAttached: boolean,
    mcpServers: readonly AcpMcpServer[],
  ): Record<string, unknown> | undefined {
    const antigravity: Record<string, unknown> = {};

    if (this.config.appendSystemPrompt && supportsSystemPromptAppend(init)) {
      const parts: string[] = [];
      const trimmed = systemPromptAppend?.trim();
      if (trimmed) parts.push(trimmed);
      if (questionBridgeAttached) parts.push(OPENCODE_QUESTION_TOOL_PROMPT);
      if (parts.length > 0) {
        antigravity.systemPrompt = { append: parts.join("\n\n") };
      }
    }

    if (supportsEagerMcpServers(init)) {
      const eagerNames = this.resolveEagerMcpServerNames(mcpServers, questionBridgeAttached);
      if (eagerNames.length > 0) {
        antigravity.eagerMcpServers = eagerNames;
      }
    }

    return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
  }

  private async syncSessionConfig(
    session: ManagedSession,
    desired: {
      readonly modelId: string;
      readonly thoughtLevel?: string;
      readonly mode: AntigravityAcpMode;
    },
  ): Promise<void> {
    const modelOpt = findModelConfigOption(session.configOptions);
    const thoughtOpt = findThoughtLevelConfigOption(session.configOptions);
    const modeOpt = findModeConfigOption(session.configOptions);

    if (desired.modelId && desired.modelId !== session.currentModelId) {
      if (modelOpt) {
        await session.client.setConfigOption({
          sessionId: session.acpSessionId,
          configId: modelOpt.id,
          value: desired.modelId,
        });
      } else {
        const legacyId = desired.thoughtLevel
          ? `${desired.modelId}-${desired.thoughtLevel}`
          : desired.modelId;
        await session.client.setModel({
          sessionId: session.acpSessionId,
          modelId: legacyId,
        });
      }
      session.currentModelId = desired.modelId;
    }

    if (
      thoughtOpt &&
      desired.thoughtLevel &&
      desired.thoughtLevel !== session.currentThoughtLevel
    ) {
      await session.client.setConfigOption({
        sessionId: session.acpSessionId,
        configId: thoughtOpt.id,
        value: desired.thoughtLevel,
      });
      session.currentThoughtLevel = desired.thoughtLevel;
    }

    if (desired.mode !== session.currentMode) {
      if (modeOpt) {
        await session.client.setConfigOption({
          sessionId: session.acpSessionId,
          configId: modeOpt.id,
          value: desired.mode,
        });
      } else {
        try {
          await session.client.setMode({
            sessionId: session.acpSessionId,
            modeId: desired.mode,
          });
        } catch {
          // Some older ACP runtimes omit session/set_mode
        }
      }
      session.currentMode = desired.mode;
    }
  }

  private enqueueTurn<T>(session: ManagedSession, task: () => Promise<T>): Promise<T> {
    const next = session.queue.then(task, task);
    session.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private clearIdleTimer(session: ManagedSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private scheduleIdleTimer(session: ManagedSession): void {
    this.clearIdleTimer(session);
    if (this.config.idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      // Only close the underlying process if no other session shares this client (e.g. via fork)
      const shared = [...this.sessions.values()].some(
        (other) => other !== session && other.client === session.client,
      );
      this.sessions.delete(session.opencodeSessionID);
      this.extras.mcpBridge?.unregisterSession(session.opencodeSessionID);
      if (supportsSessionClose(session.init)) {
        void session.client.closeSession(session.acpSessionId);
      }
      if (!shared) {
        void session.hostCapabilities.disposeAll().finally(() => {
          void session.client.close();
        });
      }
    }, this.config.idleTimeoutMs);
    session.idleTimer.unref?.();
  }
}
