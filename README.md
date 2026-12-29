# opencode-antigravity-acp

An OpenCode v2 plugin that integrates **Google Antigravity** using the official **Agent Client Protocol (ACP)** (`agy acp --stdio`), following the same ToS-safe architecture used by [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md).

## Why this is ToS-safe

Per Google's clarification on the [Google AI Developers Forum](https://discuss.ai.google.dev/t/tos-clarification-is-t3-code-official-antigravity-acp-agent-permitted-under-the-antigravity-terms-of-service/192027/5):

- **Official unmodified binary only**: Strictly spawns your local official `agy` binary in ACP mode (`agy acp --stdio`) over standard JSON-RPC 2.0 stdio.
- **Native OAuth authentication**: Uses `agy`'s own built-in OAuth sign-in (`agy login` / `oauth-personal`). This plugin **never** reads, extracts, caches, or proxies OAuth tokens and never calls internal Google Cloud Code endpoints directly.
- **No `agy -p` looping or account rotation**: Runs real, persistent interactive ACP sessions mapped 1:1 to your OpenCode sessions, for single-user interactive development.
- **Interactive permissions & OpenCode integration**: Forwards ACP `session/request_permission` requests to OpenCode's native permission prompts and interactive forms, delegates ACP `fs/*` and `terminal/*` requests back through OpenCode's host environment and permission checks, forwards OpenCode's configured MCP servers, and exposes OpenCode's native interactive form UI (`ask_user_question`) over a local authenticated Streamable HTTP MCP bridge.

## Prerequisites

1. **Google Antigravity CLI (`agy`)** version **1.5.1+** installed on your `PATH` (check with `agy --version`).
2. **Sign in** using Google's official flow:
   ```bash
   agy login
   ```
3. **OpenCode v2** (`opencode --version` >= `2.0.0`).

## Installation

Add the local plugin directory to your global `~/.config/opencode/opencode.jsonc` (or project `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/home/kaleb/code/opencode-antigravity-acp"
  ]
}
```

Or pass plugin options using the object form:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/kaleb/code/opencode-antigravity-acp",
      "options": {
        "command": "agy",
        "mode": "default",
        "appendSystemPrompt": true,
        "bridgePermissions": true,
        "delegateFs": true,
        "delegateTerminal": true,
        "bridgeMcp": true,
        "bridgeQuestionTool": true,
        "idleTimeoutMs": 600000
      }
    }
  ]
}
```

## Usage in OpenCode

1. Start OpenCode (`opencode`).
2. If you are already signed in to `agy`, your Antigravity models automatically appear under **`Antigravity (ACP)`** in `/models` (for example `antigravity-acp/gemini-4-neon#high`, `antigravity-acp/gemini-helium#medium`, `antigravity-acp/gemini-4-carbon#high`, etc.).
3. If you are not signed in yet, run `/connect`, select **Antigravity (ACP)**, and choose **Continue with Google (`agy login`)**.
4. Run `/antigravity-refresh` anytime in OpenCode to re-probe available models and authentication status.
5. Run `/antigravity-usage` to view your Gemini and Claude/GPT quota allowances via `agy usage` (requires `agy` 1.5.22+).
6. Run `/antigravity-subagents` to inspect read-only subagent child work and transcripts for the active session.

## Configuration Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `command` | `string` | `OPENCODE_ANTIGRAVITY_PATH` or `"agy"` | Path to the official `agy` binary. |
| `args` | `string[]` | `[]` | Extra CLI flags appended after `agy acp --stdio` (e.g. `["--sandbox"]`). |
| `mode` | `"default" \| "accept-edits" \| "auto" \| "plan"` | `"default"` | Default Antigravity ACP permission mode (OpenCode's `plan` agent automatically uses `"plan"`). |
| `authMethod` | `"oauth-personal" \| "oauth-business" \| "gemini-api-key" \| "agent-platform"` | `"oauth-personal"` | Native ACP auth method ID shown in `/connect`. |
| `appendSystemPrompt` | `boolean` | `true` | Append OpenCode project instructions (`AGENTS.md`, skills, custom agent role, and `ask_user_question` guidance) via ACP `_meta.antigravity.systemPrompt`. |
| `bridgePermissions` | `boolean` | `true` | Bridge ACP `session/request_permission` prompts (and delegated `fs/*` / `terminal/*` checks) to OpenCode's native permission system. |
| `delegateFs` | `boolean` | `true` | Advertise and handle ACP `fs/read_text_file` and `fs/write_text_file` client capabilities under OpenCode's permission checks. |
| `delegateTerminal` | `boolean` | `true` | Advertise and handle ACP `terminal/*` client capabilities under OpenCode's permission checks. |
| `bridgeMcp` | `boolean` | `true` | Forward OpenCode's configured MCP servers to ACP sessions (respecting agent `mcpCapabilities`). |
| `bridgeQuestionTool` | `boolean` | `true` | Expose OpenCode's native interactive form UI (`ask_user_question`) to ACP sessions via a local authenticated Streamable HTTP MCP bridge. |
| `eagerMcpServers` | `boolean \| string[]` | `true` | Send `_meta.antigravity.eagerMcpServers` on `agy >= 1.5.26` so bridged MCP tools appear directly instead of lazy-loading behind `call_mcp_tool`. |
| `resumeSessions` | `boolean` | `true` | Persist OpenCode→ACP session IDs and restore sessions via ACP `session/resume` across idle timeouts and restarts. |
| `promptSteering` | `boolean` | `true` | Allow concurrent `session/prompt` steering of an active turn on `agy >= 1.5.0`. |
| `cancelTimeoutMs` | `number` | `15000` | Max time to wait for `session/prompt` to settle after sending `session/cancel` (`wait-for-prompt` semantics). |
| `trackSubagents` | `boolean` | `true` | Read Antigravity's native SQLite DB + child transcripts read-only to enrich `invoke_subagent` results and power `/antigravity-subagents`. |
| `profileDirectory` | `string` | `~/.gemini` | Base Antigravity profile directory (or `OPENCODE_ANTIGRAVITY_PROFILE_DIR`) used for read-only subagent inspection. |
| `idleTimeoutMs` | `number` | `600000` (10 min) | Idle timeout before closing warm `agy acp` subprocesses (`0` disables auto-close). |
| `probeTimeoutMs` | `number` | `20000` | Timeout in ms for initial `initialize` + `session/new` probing. |
| `providerId` | `string` | `"antigravity-acp"` | Provider ID in OpenCode (`<providerId>/<modelId>`). |
| `providerName` | `string` | `"Antigravity (ACP)"` | Display name shown in OpenCode UI. |

## Development

```bash
bun install
bun run typecheck
bun test
```
