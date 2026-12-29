import os from "node:os";
import path from "node:path";

export type AntigravityAcpMode = "default" | "accept-edits" | "auto" | "plan";

export type AntigravityAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export interface AntigravityPluginConfig {
  /** Path or name of the official `agy` CLI binary (default: OPENCODE_ANTIGRAVITY_PATH or "agy"). */
  readonly command: string;
  /** Extra CLI flags appended after `["acp", "--stdio"]` (e.g. `["--sandbox"]`). */
  readonly args: readonly string[];
  /** Default ACP session mode for non-plan turns (default: "default"). */
  readonly mode: AntigravityAcpMode;
  /** Native ACP auth method ID used when authenticating (default: "oauth-personal"). */
  readonly authMethod: AntigravityAuthMethod;
  /** Whether to append OpenCode project/agent instructions via ACP `_meta.antigravity.systemPrompt`. */
  readonly appendSystemPrompt: boolean;
  /** Whether to bridge ACP `session/request_permission` to OpenCode's native permission prompts. */
  readonly bridgePermissions: boolean;
  /** Whether to advertise and handle ACP `fs/read_text_file` and `fs/write_text_file` requests. */
  readonly delegateFs: boolean;
  /** Whether to advertise and handle ACP `terminal/*` requests. */
  readonly delegateTerminal: boolean;
  /** Whether to forward OpenCode's configured MCP servers to ACP sessions. */
  readonly bridgeMcp: boolean;
  /** Whether to expose OpenCode's interactive form/question tool to ACP sessions via a local MCP bridge. */
  readonly bridgeQuestionTool: boolean;
  /**
   * Controls `_meta.antigravity.eagerMcpServers` on `agy >= 1.5.26`:
   * - `true` (default): mark `opencode` bridge and forwarded OpenCode MCP servers eager.
   * - `false`: disable eager MCP declaration.
   * - `string[]`: mark the named servers (plus `opencode` when attached) eager.
   */
  readonly eagerMcpServers: boolean | readonly string[];
  /** Whether to persist ACP session IDs and restore sessions via `session/resume` across idle closes/restarts. */
  readonly resumeSessions: boolean;
  /** Whether to allow concurrent prompt steering on active turns for `agy >= 1.5.0`. */
  readonly promptSteering: boolean;
  /** Maximum ms to wait for `session/prompt` to settle after sending `session/cancel` (`wait-for-prompt`). */
  readonly cancelTimeoutMs: number;
  /** Whether to read Antigravity's native SQLite DB + child transcripts read-only for subagent tracking. */
  readonly trackSubagents: boolean;
  /** Base Antigravity profile directory containing `antigravity-cli` / `antigravity-acp` (default: `~/.gemini`). */
  readonly profileDirectory: string;
  /** How long to keep idle `agy acp` subprocesses warm before closing them (ms). */
  readonly idleTimeoutMs: number;
  /** Timeout for initial ACP probe (`initialize` + `session/new`) in ms. */
  readonly probeTimeoutMs: number;
  /** OpenCode provider ID (default: "antigravity-acp"). */
  readonly providerId: string;
  /** OpenCode provider display name (default: "Antigravity (ACP)"). */
  readonly providerName: string;
}

const VALID_MODES = new Set<AntigravityAcpMode>(["default", "accept-edits", "auto", "plan"]);
const VALID_AUTH_METHODS = new Set<AntigravityAuthMethod>([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

export const DEFAULT_PROVIDER_ID = "antigravity-acp";
export const DEFAULT_PROVIDER_NAME = "Antigravity (ACP)";
export const AISDK_PACKAGE_NAME = "@opencode/antigravity-acp";
export const AISDK_PACKAGE_SPEC = `aisdk:${AISDK_PACKAGE_NAME}`;

export function resolvePluginConfig(
  rawOptions: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AntigravityPluginConfig {
  const opts = rawOptions ?? {};

  const command =
    typeof opts.command === "string" && opts.command.trim().length > 0
      ? opts.command.trim()
      : env.OPENCODE_ANTIGRAVITY_PATH?.trim() || "agy";

  const args = Array.isArray(opts.args)
    ? opts.args.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];

  const mode: AntigravityAcpMode =
    typeof opts.mode === "string" && VALID_MODES.has(opts.mode as AntigravityAcpMode)
      ? (opts.mode as AntigravityAcpMode)
      : "default";

  const authMethod: AntigravityAuthMethod =
    typeof opts.authMethod === "string" &&
    VALID_AUTH_METHODS.has(opts.authMethod as AntigravityAuthMethod)
      ? (opts.authMethod as AntigravityAuthMethod)
      : "oauth-personal";

  const appendSystemPrompt =
    typeof opts.appendSystemPrompt === "boolean" ? opts.appendSystemPrompt : true;

  const bridgePermissions =
    typeof opts.bridgePermissions === "boolean" ? opts.bridgePermissions : true;

  const delegateFs =
    typeof opts.delegateFs === "boolean" ? opts.delegateFs : true;

  const delegateTerminal =
    typeof opts.delegateTerminal === "boolean" ? opts.delegateTerminal : true;

  const bridgeMcp =
    typeof opts.bridgeMcp === "boolean" ? opts.bridgeMcp : true;

  const bridgeQuestionTool =
    typeof opts.bridgeQuestionTool === "boolean" ? opts.bridgeQuestionTool : true;

  const eagerMcpServers: boolean | readonly string[] =
    typeof opts.eagerMcpServers === "boolean"
      ? opts.eagerMcpServers
      : Array.isArray(opts.eagerMcpServers)
        ? opts.eagerMcpServers
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim())
        : true;

  const resumeSessions =
    typeof opts.resumeSessions === "boolean" ? opts.resumeSessions : true;

  const promptSteering =
    typeof opts.promptSteering === "boolean" ? opts.promptSteering : true;

  const cancelTimeoutMs =
    typeof opts.cancelTimeoutMs === "number" &&
    Number.isFinite(opts.cancelTimeoutMs) &&
    opts.cancelTimeoutMs >= 0
      ? opts.cancelTimeoutMs
      : 15_000;

  const trackSubagents =
    typeof opts.trackSubagents === "boolean" ? opts.trackSubagents : true;

  const profileDirectory =
    typeof opts.profileDirectory === "string" && opts.profileDirectory.trim().length > 0
      ? opts.profileDirectory.trim()
      : env.OPENCODE_ANTIGRAVITY_PROFILE_DIR?.trim() || path.join(os.homedir(), ".gemini");

  const idleTimeoutMs =
    typeof opts.idleTimeoutMs === "number" && Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs >= 0
      ? opts.idleTimeoutMs
      : 10 * 60 * 1000;

  const probeTimeoutMs =
    typeof opts.probeTimeoutMs === "number" && Number.isFinite(opts.probeTimeoutMs) && opts.probeTimeoutMs > 0
      ? opts.probeTimeoutMs
      : 20_000;

  const providerId =
    typeof opts.providerId === "string" && opts.providerId.trim().length > 0
      ? opts.providerId.trim()
      : DEFAULT_PROVIDER_ID;

  const providerName =
    typeof opts.providerName === "string" && opts.providerName.trim().length > 0
      ? opts.providerName.trim()
      : DEFAULT_PROVIDER_NAME;

  return {
    command,
    args,
    mode,
    authMethod,
    appendSystemPrompt,
    bridgePermissions,
    delegateFs,
    delegateTerminal,
    bridgeMcp,
    bridgeQuestionTool,
    eagerMcpServers,
    resumeSessions,
    promptSteering,
    cancelTimeoutMs,
    trackSubagents,
    profileDirectory,
    idleTimeoutMs,
    probeTimeoutMs,
    providerId,
    providerName,
  };
}
