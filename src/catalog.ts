import { Model, Provider } from "@opencode/plugin";
import { AcpClient, AcpProcessError, AcpRpcError } from "./acp/client.js";
import {
  compareVersions,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  flattenSelectOptions,
  MIN_OPEN_MODEL_ACCESS_VERSION,
  parseAntigravityVersion,
  type AcpInitializeResult,
  type AcpPromptCapabilities,
  type AcpSessionNewResult,
} from "./acp/protocol.js";
import type { AntigravityPluginConfig } from "./config.js";

export interface CatalogModelEntry {
  readonly id: string;
  readonly name: string;
  readonly thoughtLevels: readonly string[];
  readonly defaultThoughtLevel?: string;
  readonly contextWindow: number;
  readonly capabilities: {
    readonly image: boolean;
    readonly audio: boolean;
    readonly embeddedContext: boolean;
  };
}

export interface DiscoveredCatalog {
  readonly version?: string;
  readonly models: readonly CatalogModelEntry[];
  readonly discoveredAt: number;
}

export type ProbeResult =
  | { readonly status: "ready"; readonly catalog: DiscoveredCatalog }
  | { readonly status: "missing"; readonly message: string }
  | { readonly status: "outdated"; readonly version: string; readonly message: string }
  | { readonly status: "needs_auth"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

const DEFAULT_CONTEXT_WINDOW = 1_048_576;

const AUTH_ERROR_PATTERNS = [
  /unauthenticated/i,
  /not\s+(?:logged|signed)\s+in/i,
  /auth(?:entication)?\s+required/i,
  /login\s+required/i,
  /subscription_required/i,
  /please\s+(?:log|sign)\s+in/i,
  /no\s+credentials/i,
];

export function isAuthError(error: unknown): boolean {
  if (error instanceof AcpRpcError && (error.code === -32000 || error.code === 401 || error.code === 403)) {
    if (AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(error.message))) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export function extractCatalogFromSession(
  init: AcpInitializeResult,
  session: AcpSessionNewResult,
  observedContextWindow?: number,
): DiscoveredCatalog {
  const contextWindow =
    observedContextWindow && observedContextWindow > 0
      ? observedContextWindow
      : DEFAULT_CONTEXT_WINDOW;

  const promptCaps: AcpPromptCapabilities = init.agentCapabilities?.promptCapabilities ?? {};
  const capabilities = {
    image: promptCaps.image === true,
    audio: promptCaps.audio === true,
    embeddedContext: promptCaps.embeddedContext === true,
  };

  const modelOption = findModelConfigOption(session.configOptions);
  const thoughtOption = findThoughtLevelConfigOption(session.configOptions);
  const availableModels = session.models?.availableModels ?? [];
  const availableIds = new Set(availableModels.map((m) => m.modelId));
  const globalThoughtLevels = flattenSelectOptions(thoughtOption).map((opt) => opt.value);
  const defaultThoughtLevel =
    typeof thoughtOption?.currentValue === "string" ? thoughtOption.currentValue : undefined;

  const entries: CatalogModelEntry[] = [];
  const configModels = flattenSelectOptions(modelOption);

  if (configModels.length > 0) {
    for (const option of configModels) {
      const id = option.value;
      const name = option.name?.trim() || id;

      // Determine which thought levels this specific model supports by cross-referencing
      // `models.availableModels` (e.g., `gemini-4-neon-high` vs `gemini-pro-orchestrator-neon`).
      let modelThoughtLevels: string[] = [];
      if (availableIds.size > 0 && globalThoughtLevels.length > 0) {
        const matched = globalThoughtLevels.filter((level) => availableIds.has(`${id}-${level}`));
        if (matched.length > 0) {
          modelThoughtLevels = matched;
        } else if (!availableIds.has(id)) {
          // If neither exact ID nor suffixed IDs appear in availableModels, expose global levels
          modelThoughtLevels = [...globalThoughtLevels];
        }
      } else if (globalThoughtLevels.length > 0) {
        modelThoughtLevels = [...globalThoughtLevels];
      }

      const preferred =
        defaultThoughtLevel && modelThoughtLevels.includes(defaultThoughtLevel)
          ? defaultThoughtLevel
          : modelThoughtLevels.includes("high")
            ? "high"
            : modelThoughtLevels[0];

      entries.push({
        id,
        name,
        thoughtLevels: modelThoughtLevels,
        ...(preferred ? { defaultThoughtLevel: preferred } : {}),
        contextWindow,
        capabilities,
      });
    }
  } else if (availableModels.length > 0) {
    for (const available of availableModels) {
      entries.push({
        id: available.modelId,
        name: available.name?.trim() || available.modelId,
        thoughtLevels: [],
        contextWindow,
        capabilities,
      });
    }
  }

  return {
    version: init.agentInfo?.version,
    models: entries,
    discoveredAt: Date.now(),
  };
}

export async function probeAntigravityCatalog(
  config: AntigravityPluginConfig,
  cwd: string,
): Promise<ProbeResult> {
  const client = new AcpClient({
    command: config.command,
    args: config.args,
    cwd,
    defaultTimeoutMs: config.probeTimeoutMs,
  });

  let observedContextWindow: number | undefined;
  const offUpdate = client.onSessionUpdate(({ update }) => {
    if (update.sessionUpdate === "usage_update" && typeof update.size === "number" && update.size > 0) {
      observedContextWindow = update.size;
    }
  });

  try {
    const init = await client.initialize(config.probeTimeoutMs);
    const parsedVersion = parseAntigravityVersion(init.agentInfo?.version);
    if (parsedVersion && compareVersions(parsedVersion, MIN_OPEN_MODEL_ACCESS_VERSION) < 0) {
      return {
        status: "outdated",
        version: init.agentInfo?.version ?? "unknown",
        message: `Antigravity CLI ${init.agentInfo?.version} is too old for open ACP model access. Run \`agy update\` to upgrade to 1.5.1+.`,
      };
    }

    const session = await client.newSession({
      cwd,
      mcpServers: [],
      timeoutMs: config.probeTimeoutMs,
    });

    const catalog = extractCatalogFromSession(init, session, observedContextWindow);
    await client.closeSession(session.sessionId);

    if (catalog.models.length === 0) {
      return {
        status: "needs_auth",
        message: `Antigravity ACP returned no available models. Run \`${config.command} login\` and refresh.`,
      };
    }

    return { status: "ready", catalog };
  } catch (error) {
    if (error instanceof AcpProcessError && /ENOENT|not found|Failed to start/i.test(error.message)) {
      return {
        status: "missing",
        message: `Antigravity CLI (\`${config.command}\`) is not installed or not on PATH. Install Antigravity CLI, then run \`${config.command} login\`.`,
      };
    }
    if (isAuthError(error)) {
      return {
        status: "needs_auth",
        message: `Antigravity is not signed in. Run \`${config.command} login\` (or connect via /connect) using your Google account.`,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      message: `Antigravity ACP probe failed: ${message}`,
    };
  } finally {
    offUpdate();
    await client.close();
  }
}

export function buildOpenCodeModels(
  providerIdString: string,
  catalog: DiscoveredCatalog,
): Model.Info[] {
  const providerID = Provider.ID.make(providerIdString);

  return catalog.models.map((entry): Model.Info => {
    const defaults = Model.Info.default(providerID, Model.ID.make(entry.id));
    const inputModalities: ("text" | "image" | "audio" | "pdf")[] = ["text"];
    if (entry.capabilities.image) inputModalities.push("image");
    if (entry.capabilities.audio) inputModalities.push("audio");
    if (entry.capabilities.embeddedContext) inputModalities.push("pdf");

    const variants = entry.thoughtLevels.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thoughtLevel: level },
    }));

    return {
      ...defaults,
      name: entry.name,
      limit: {
        context: entry.contextWindow,
        output: 0,
      },
      capabilities: {
        tools: true,
        input: inputModalities,
        output: ["text"],
      },
      ...(entry.defaultThoughtLevel && entry.thoughtLevels.includes(entry.defaultThoughtLevel)
        ? { experimental: { defaultVariant: Model.VariantID.make(entry.defaultThoughtLevel) } }
        : {}),
      variants,
      cost: [],
    };
  });
}

export function parseStoredCatalog(value: unknown): DiscoveredCatalog | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.models)) return undefined;

  const models: CatalogModelEntry[] = [];
  for (const item of record.models) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.name !== "string") continue;
    const thoughtLevels = Array.isArray(entry.thoughtLevels)
      ? entry.thoughtLevels.filter((v): v is string => typeof v === "string")
      : [];
    const caps =
      entry.capabilities && typeof entry.capabilities === "object"
        ? (entry.capabilities as Record<string, unknown>)
        : {};
    models.push({
      id: entry.id,
      name: entry.name,
      thoughtLevels,
      ...(typeof entry.defaultThoughtLevel === "string"
        ? { defaultThoughtLevel: entry.defaultThoughtLevel }
        : {}),
      contextWindow:
        typeof entry.contextWindow === "number" && entry.contextWindow > 0
          ? entry.contextWindow
          : DEFAULT_CONTEXT_WINDOW,
      capabilities: {
        image: caps.image === true,
        audio: caps.audio === true,
        embeddedContext: caps.embeddedContext === true,
      },
    });
  }

  return {
    version: typeof record.version === "string" ? record.version : undefined,
    models,
    discoveredAt: typeof record.discoveredAt === "number" ? record.discoveredAt : 0,
  };
}
