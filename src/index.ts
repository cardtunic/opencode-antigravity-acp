import { Plugin, Provider } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  buildOpenCodeModels,
  parseStoredCatalog,
  probeAntigravityCatalog,
  type DiscoveredCatalog,
  type ProbeResult,
} from "./catalog.js";
import {
  AISDK_PACKAGE_NAME,
  AISDK_PACKAGE_SPEC,
  resolvePluginConfig,
} from "./config.js";
import {
  AntigravityAcpLanguageModel,
  HEADER_AGENT,
  HEADER_FORK_SOURCE,
  HEADER_KIND,
  HEADER_SESSION_ID,
  OPTION_INSTRUCTIONS,
} from "./language-model.js";
import { OpenCodeMcpBridge, type OpenCodeMcpServerEntry } from "./mcp-bridge.js";
import { AntigravitySessionManager, type SessionIdStore } from "./sessions.js";
import { formatSessionSubagentsMarkdown, readAllSessionSubagentWork } from "./subagents.js";
import { formatAntigravityUsageMarkdown, probeAntigravityUsage } from "./usage.js";

const STORAGE_CATALOG_KEY = "catalog";
const STORAGE_SESSIONS_KEY = "acp-sessions";
const MAX_STORED_SESSIONS = 200;

interface StoredSessionEntry {
  readonly acpSessionId: string;
  readonly updatedAt: number;
}

function parseStoredSessions(raw: unknown): Record<string, StoredSessionEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, StoredSessionEntry> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
    if (typeof rec.acpSessionId === "string" && rec.acpSessionId.trim().length > 0) {
      result[key] = {
        acpSessionId: rec.acpSessionId.trim(),
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
      };
    }
  }
  return result;
}

function createStorageSessionIdStore(ctx: Pick<Context, "storage">): SessionIdStore {
  let writeQueue: Promise<void> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    get: async (opencodeSessionID: string) => {
      const map = parseStoredSessions(await ctx.storage.get(STORAGE_SESSIONS_KEY));
      return map[opencodeSessionID]?.acpSessionId;
    },
    set: async (opencodeSessionID: string, acpSessionId: string) => {
      await enqueue(async () => {
        const map = parseStoredSessions(await ctx.storage.get(STORAGE_SESSIONS_KEY));
        map[opencodeSessionID] = { acpSessionId, updatedAt: Date.now() };
        const entries = Object.entries(map);
        if (entries.length > MAX_STORED_SESSIONS) {
          entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
          const trimmed = Object.fromEntries(entries.slice(0, MAX_STORED_SESSIONS));
          await ctx.storage.set(STORAGE_SESSIONS_KEY, trimmed as never);
          return;
        }
        await ctx.storage.set(STORAGE_SESSIONS_KEY, map as never);
      });
    },
    delete: async (opencodeSessionID: string) => {
      await enqueue(async () => {
        const map = parseStoredSessions(await ctx.storage.get(STORAGE_SESSIONS_KEY));
        if (!(opencodeSessionID in map)) return;
        delete map[opencodeSessionID];
        await ctx.storage.set(STORAGE_SESSIONS_KEY, map as never);
      });
    },
  };
}

/**
 * Tracks the currently active session manager per provider + workspace directory so that
 * any AI SDK or LanguageModelV3 instance cached by OpenCode across plugin reloads routes
 * seamlessly to the live manager instead of a closed one.
 */
const activeSessionManagers = new Map<string, AntigravitySessionManager>();

/** OpenCode system prompt entries already supplied natively by Antigravity. */
const SKIP_INSTRUCTION_KEYS = new Set(["core/date", "core/environment"]);

function extractExtraInstructions(
  system: ReadonlyArray<{ readonly text: string; readonly metadata?: unknown }>,
): string {
  const texts: string[] = [];
  // Index 0 is OpenCode's core agent prompt; Antigravity provides its own core prompt via ACP.
  for (const part of system.slice(1)) {
    const meta = part.metadata as
      | { experimental?: { instructions?: ReadonlyArray<{ key?: string; text?: string }> } }
      | undefined;
    const entries = meta?.experimental?.instructions;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry.key === "string" && SKIP_INSTRUCTION_KEYS.has(entry.key)) continue;
        if (typeof entry.text === "string" && entry.text.trim().length > 0) {
          texts.push(entry.text.trim());
        }
      }
    } else if (part.text.trim().length > 0) {
      texts.push(part.text.trim());
    }
  }
  return texts.join("\n\n");
}

function statusToConnectionProblem(result: ProbeResult) {
  if (result.status === "ready") return undefined;
  return {
    status: "needs_auth" as const,
    message: result.message,
    ...(result.status === "missing" || result.status === "outdated"
      ? { url: "https://antigravity.google/docs/getting-started" }
      : {}),
  };
}

export default Plugin.define({
  id: "opencode-antigravity-acp",
  async setup(ctx: Context) {
    const config = resolvePluginConfig(ctx.options);
    const providerID = Provider.ID.make(config.providerId);
    let mcpServersSnapshot: OpenCodeMcpServerEntry[] = [];

    if (config.bridgeMcp) {
      await ctx.mcp.transform((editor) => {
        mcpServersSnapshot = editor.list().map(([name, serverConfig]) => [
          name,
          { ...serverConfig },
        ]);
      });
    }

    const mcpBridge = config.bridgeQuestionTool ? new OpenCodeMcpBridge(ctx) : undefined;
    const sessionStore = config.resumeSessions ? createStorageSessionIdStore(ctx) : undefined;
    const sessions = new AntigravitySessionManager(config, ctx.location.directory, ctx, {
      getMcpServers: () => mcpServersSnapshot,
      mcpBridge,
      sessionStore,
    });
    const managerKey = `${config.providerId}::${ctx.location.directory}`;
    activeSessionManagers.set(managerKey, sessions);
    const resolveActiveSessions = () => activeSessionManagers.get(managerKey) ?? sessions;

    const saved = parseStoredCatalog(await ctx.storage.get(STORAGE_CATALOG_KEY));
    let currentCatalog: DiscoveredCatalog | undefined = saved;
    let lastProbe: ProbeResult | undefined = saved ? { status: "ready", catalog: saved } : undefined;

    const updateConnectionStatus = async (result: ProbeResult) => {
      try {
        const connection = await ctx.integration.connection.active(config.providerId);
        if (!connection) return;
        await ctx.integration.connection.status({
          integrationID: config.providerId,
          connection,
          status: statusToConnectionProblem(result),
        });
      } catch {
        // Ignore if connection status API is not applicable
      }
    };

    const refreshCatalog = async (): Promise<ProbeResult> => {
      const result = await probeAntigravityCatalog(config, ctx.location.directory);
      lastProbe = result;
      if (result.status === "ready") {
        const changed =
          JSON.stringify(result.catalog.models) !== JSON.stringify(currentCatalog?.models);
        currentCatalog = result.catalog;
        await ctx.storage.set(STORAGE_CATALOG_KEY, result.catalog as never);
        if (changed) {
          await ctx.provider.reload();
        }
      }
      await updateConnectionStatus(result);
      return result;
    };

    // 1. Register the native `/connect` integration using Google's official CLI OAuth flow.
    //    Never extracts, stores, or proxies OAuth tokens.
    await ctx.integration.transform((editor) => {
      editor.update(config.providerId, (integration) => {
        integration.name = config.providerName;
      });
      editor.method.update({
        integrationID: config.providerId,
        method: {
          id: config.authMethod,
          type: "command",
          label: `Continue with Google (${config.command} login)`,
          command: [config.command, "login"],
        },
      });
      editor.method.update({
        integrationID: config.providerId,
        method: {
          id: "existing-login",
          type: "external",
          label: `Use existing ${config.command} CLI login`,
        },
      });
    });

    // 2. Register the `antigravity-acp` provider and discovered models.
    await ctx.provider.transform((editor) => {
      const models = currentCatalog ? buildOpenCodeModels(config.providerId, currentCatalog) : [];
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: config.providerName,
          // Activate automatically when `agy` is ready; otherwise wait for `/connect` or refresh.
          activation: models.length > 0 ? "enabled" : "auto",
          package: AISDK_PACKAGE_SPEC,
        },
        models,
      });
    });

    // 3. Hook OpenCode's AI SDK loader to return our LanguageModelV3 backed by `agy acp --stdio`.
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== AISDK_PACKAGE_NAME) return;
        event.sdk = {
          languageModel: (modelID: string) =>
            new AntigravityAcpLanguageModel(config.providerId, modelID, resolveActiveSessions),
        };
      },
      { providerID: config.providerId },
    );

    // 4. Stamp OpenCode session metadata onto outgoing model requests so we map 1:1 to ACP sessions.
    await ctx.session.hook(
      "model.request",
      async (event) => {
        event.headers[HEADER_KIND] = event.kind;
        event.headers[HEADER_SESSION_ID] = event.sessionID;
        event.headers[HEADER_AGENT] = event.agent;
        if (event.kind === "primary") {
          try {
            const info = await ctx.session.get({ sessionID: event.sessionID });
            const forkSource = (info as { fork?: { sessionID?: string } }).fork?.sessionID;
            if (forkSource) {
              event.headers[HEADER_FORK_SOURCE] = forkSource;
            }
          } catch {
            // Best-effort fork detection
          }
        }
      },
      { providerID: config.providerId },
    );

    // 5. Forward project/custom agent instructions cleanly via ACP `_meta.antigravity.systemPrompt`.
    if (config.appendSystemPrompt) {
      await ctx.session.hook(
        "context",
        async (event) => {
          const extra = extractExtraInstructions(event.system);
          let rolePrompt = "";
          try {
            const agent = await ctx.agent.get({ agentID: event.agent });
            const data = (agent as { data?: { system?: string } }).data;
            if (typeof data?.system === "string") {
              rolePrompt = data.system.trim();
            }
          } catch {
            // Ignore if agent lookup fails
          }
          const combined = [rolePrompt, extra].filter((s) => s.length > 0).join("\n\n");
          if (combined.length > 0) {
            event.options[OPTION_INSTRUCTIONS] = combined;
          }
        },
        { providerID: config.providerId },
      );
    }

    // 6. Disable OpenCode's blind turn-replay retries (Antigravity handles transient API retries internally).
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false };
      },
      { providerID: config.providerId },
    );

    // 7. Register Antigravity slash commands (`/antigravity-refresh`, `/antigravity-usage`, `/antigravity-subagents`).
    await ctx.command.transform((editor) => {
      editor.add({
        name: "antigravity-refresh",
        description: "Re-probe Google Antigravity ACP models and authentication status",
        execute: async ({ sessionID }) => {
          const result = await refreshCatalog();
          const summary =
            result.status === "ready"
              ? `Antigravity ACP ready (${result.catalog.version ?? "unknown"}): ${result.catalog.models.length} models loaded (${result.catalog.models.map((m) => m.id).join(", ")}).`
              : `Antigravity ACP status (${result.status}): ${result.message}`;
          await ctx.session.synthetic({
            sessionID,
            text: summary,
          });
        },
      });

      editor.add({
        name: "antigravity-usage",
        description: "Show Google Antigravity account quota allowances via `agy usage`",
        execute: async ({ sessionID }) => {
          const result = await probeAntigravityUsage(config, {
            cwd: ctx.location.directory,
          });
          await ctx.session.synthetic({
            sessionID,
            text: formatAntigravityUsageMarkdown(result),
          });
        },
      });

      if (config.trackSubagents) {
        editor.add({
          name: "antigravity-subagents",
          description: "Inspect read-only Antigravity subagent activity for this session",
          execute: async ({ sessionID }) => {
            const acpSessionId = await resolveActiveSessions().getAcpSessionId(sessionID);
            if (!acpSessionId) {
              await ctx.session.synthetic({
                sessionID,
                text: "No Antigravity ACP session is associated with this OpenCode session yet.",
              });
              return;
            }
            const batches = await readAllSessionSubagentWork({
              profileDirectory: config.profileDirectory,
              rootSessionId: acpSessionId,
            });
            await ctx.session.synthetic({
              sessionID,
              text: formatSessionSubagentsMarkdown(acpSessionId, batches),
            });
          },
        });
      }
    });

    // 8. Probe immediately if no cached catalog exists, or refresh asynchronously in the background.
    if (!currentCatalog || currentCatalog.models.length === 0) {
      await refreshCatalog();
    } else {
      void refreshCatalog().catch(() => {});
    }

    // 9. Clean up ACP sessions when OpenCode deletes a session.
    const abortEvents = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted"],
          signal: abortEvents.signal,
        })) {
          if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID;
            if (sessionID) {
              await sessions.closeSession(sessionID, { forget: true });
            }
          }
        }
      } catch {
        // Expected on abort / plugin unload
      }
    })();

    void lastProbe;

    return async () => {
      abortEvents.abort();
      if (activeSessionManagers.get(managerKey) === sessions) {
        activeSessionManagers.delete(managerKey);
      }
      await sessions.closeAll();
      await mcpBridge?.close();
    };
  },
});

export {
  AntigravityAcpLanguageModel,
  AcpStreamTranslator,
  buildAcpPromptBlocks,
  mapAcpUsageToV3,
  mapStopReasonToV3,
  reconcileUsageWithContextUsed,
} from "./language-model.js";
export { AcpClient, AcpProcessError, AcpRpcError } from "./acp/client.js";
export { AcpHostCapabilities } from "./host-capabilities.js";
export {
  convertOpenCodeMcpServers,
  OpenCodeMcpBridge,
  OPENCODE_MCP_BRIDGE_NAME,
  OPENCODE_QUESTION_TOOL_NAME,
  OPENCODE_QUESTION_TOOL_PROMPT,
  parseAskUserQuestionInput,
  unwrapQuotedArgumentKeys,
} from "./mcp-bridge.js";
export {
  askOpenCodeForm,
  handleAcpPermissionRequest,
  isOpenCodeBridgePermissionRequest,
} from "./permissions.js";
export { AntigravitySessionManager, type SessionIdStore } from "./sessions.js";
export { resolvePluginConfig } from "./config.js";
export {
  buildOpenCodeModels,
  extractCatalogFromSession,
  probeAntigravityCatalog,
} from "./catalog.js";
export {
  antigravityManagedPath,
  decodeInvokeRecord,
  decodePlannerInvokeCallIds,
  formatSessionSubagentsMarkdown,
  formatSubagentToolResultSupplement,
  isSubagentToolCall,
  parseChildTranscript,
  parseSubagentLaunches,
  protoFields,
  readAllSessionSubagentWork,
  readSubagentWorkForToolCall,
} from "./subagents.js";
export {
  formatAntigravityUsageMarkdown,
  parseAntigravityUsageOutput,
  probeAntigravityUsage,
} from "./usage.js";
export {
  cleanAntigravityShellOutput,
  formatMappedToolOutput,
  mapAcpToolCall,
  type MappedToolCall,
  type ToolMappingOptions,
} from "./tool-mapping.js";
