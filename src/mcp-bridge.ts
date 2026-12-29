import crypto from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  supportsMcpHttp,
  supportsMcpSse,
  type AcpInitializeResult,
  type AcpMcpEnvVar,
  type AcpMcpHeader,
  type AcpMcpServer,
} from "./acp/protocol.js";
import {
  askOpenCodeForm,
  type FormBridgeContext,
  type OpenCodeFormField,
  type OpenCodeFormOption,
} from "./permissions.js";

export const OPENCODE_MCP_BRIDGE_NAME = "opencode";
export const OPENCODE_QUESTION_TOOL_NAME = "ask_user_question";

export const OPENCODE_QUESTION_TOOL_PROMPT =
  `When you need to ask the user clarifying questions, present multiple-choice options, or collect structured input, prefer calling the \`${OPENCODE_QUESTION_TOOL_NAME}\` tool from the \`${OPENCODE_MCP_BRIDGE_NAME}\` MCP server so the prompt renders natively in OpenCode's interactive form UI.`;

export interface OpenCodeMcpConfigLike {
  readonly type: "local" | "remote" | string;
  readonly disabled?: boolean;
  readonly command?: readonly string[];
  readonly environment?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
}

export type OpenCodeMcpServerEntry = readonly [string, OpenCodeMcpConfigLike];

function toEnvList(env: Record<string, string> | undefined): AcpMcpEnvVar[] {
  if (!env || typeof env !== "object") return [];
  const list: AcpMcpEnvVar[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") {
      list.push({ name, value });
    }
  }
  return list;
}

function toHeaderList(headers: Record<string, string> | undefined): AcpMcpHeader[] {
  if (!headers || typeof headers !== "object") return [];
  const list: AcpMcpHeader[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      list.push({ name, value });
    }
  }
  return list;
}

/**
 * Converts OpenCode's configured MCP servers into ACP `session/new` `mcpServers` entries,
 * respecting disabled flags and the ACP agent's advertised `mcpCapabilities`.
 */
export function convertOpenCodeMcpServers(
  entries: readonly OpenCodeMcpServerEntry[],
  init: AcpInitializeResult | undefined,
  options?: { readonly excludeNames?: ReadonlySet<string> },
): AcpMcpServer[] {
  const servers: AcpMcpServer[] = [];
  const seen = new Set<string>(options?.excludeNames ?? []);
  const allowHttp = supportsMcpHttp(init);
  const allowSse = supportsMcpSse(init);

  for (const [rawName, config] of entries) {
    const name = rawName.trim();
    if (!name || seen.has(name) || !config || config.disabled === true) continue;

    if (config.type === "local") {
      const cmd = Array.isArray(config.command)
        ? config.command.filter((part): part is string => typeof part === "string" && part.length > 0)
        : [];
      if (cmd.length === 0) continue;
      seen.add(name);
      servers.push({
        name,
        command: cmd[0]!,
        args: cmd.slice(1),
        env: toEnvList(config.environment),
      });
      continue;
    }

    if (config.type === "remote") {
      const url = typeof config.url === "string" ? config.url.trim() : "";
      if (!url) continue;
      if (allowHttp) {
        seen.add(name);
        servers.push({
          type: "http",
          name,
          url,
          headers: toHeaderList(config.headers),
        });
      } else if (allowSse) {
        seen.add(name);
        servers.push({
          type: "sse",
          name,
          url,
          headers: toHeaderList(config.headers),
        });
      }
    }
  }

  return servers;
}

function unwrapQuotedKey(key: string): string {
  if (!key.startsWith('"') || !key.endsWith('"')) return key;
  try {
    const decoded: unknown = JSON.parse(key);
    return typeof decoded === "string" ? decoded : key;
  } catch {
    return key;
  }
}

/**
 * Antigravity sends some MCP tool argument keys as JSON string literals:
 * e.g. `a@b` arrives as `"a@b"`, and a key that really is `"a"` arrives as `"\"a\""`.
 * Decoding each key once restores the name the server originally defined.
 */
export function unwrapQuotedArgumentKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(unwrapQuotedArgumentKeys);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const entries = Object.entries(value as Record<string, unknown>).map(
    ([key, entry]) => [key, unwrapQuotedArgumentKeys(entry)] as const,
  );
  const unwrapped = entries.map(
    ([key, entry]) => [unwrapQuotedKey(key), entry] as const,
  );
  // Preserve original keys if unwrapping would collide.
  if (new Set(unwrapped.map(([key]) => key)).size !== entries.length) {
    return Object.fromEntries(entries);
  }
  return Object.fromEntries(unwrapped);
}

const ASK_USER_QUESTION_TOOL_SCHEMA = {
  name: OPENCODE_QUESTION_TOOL_NAME,
  description:
    "Ask the user one or more structured questions using OpenCode's native interactive form UI. Supports single-select choices, multi-select choices, free-text inputs, booleans, and numbers.",
  inputSchema: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Short title displayed at the top of the OpenCode form.",
      },
      fields: {
        type: "array",
        description: "Ordered list of form fields/questions to show to the user.",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            key: {
              type: "string",
              description: "Unique identifier for this field in the returned answers object.",
            },
            type: {
              type: "string",
              enum: ["string", "multiselect", "boolean", "number", "integer"],
              description:
                "Field type (default: \"string\"). Use \"string\" with options for single-select, or \"multiselect\" with options for multi-select.",
            },
            title: {
              type: "string",
              description: "Question or label shown to the user.",
            },
            description: {
              type: "string",
              description: "Optional helper text explaining the question.",
            },
            required: {
              type: "boolean",
              description: "Whether the user must answer this field (default: true).",
            },
            placeholder: {
              type: "string",
              description: "Placeholder text for free-text string fields.",
            },
            custom: {
              type: "boolean",
              description:
                "Allow the user to type a custom answer in addition to choosing from options.",
            },
            options: {
              type: "array",
              description: "Selectable choices for string or multiselect fields.",
              items: {
                type: "object",
                properties: {
                  value: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                },
                required: ["label"],
              },
            },
          },
          required: ["key"],
        },
      },
    },
    required: ["title", "fields"],
  },
} as const;

function parseOptions(raw: unknown): OpenCodeFormOption[] {
  if (!Array.isArray(raw)) return [];
  const options: OpenCodeFormOption[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      const value = item.trim();
      options.push({ value, label: value });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const label =
      typeof record.label === "string" && record.label.trim().length > 0
        ? record.label.trim()
        : typeof record.value === "string" && record.value.trim().length > 0
          ? record.value.trim()
          : undefined;
    if (!label) continue;
    const value =
      typeof record.value === "string" && record.value.trim().length > 0
        ? record.value.trim()
        : label;
    const description =
      typeof record.description === "string" && record.description.trim().length > 0
        ? record.description.trim()
        : undefined;
    options.push({
      value,
      label,
      ...(description ? { description } : {}),
    });
  }
  return options;
}

function parseSingleField(raw: unknown, index: number): OpenCodeFormField | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const key =
    typeof record.key === "string" && record.key.trim().length > 0
      ? record.key.trim()
      : `q${index + 1}`;
  const title =
    typeof record.title === "string" && record.title.trim().length > 0
      ? record.title.trim()
      : typeof record.question === "string" && record.question.trim().length > 0
        ? record.question.trim()
        : typeof record.label === "string" && record.label.trim().length > 0
          ? record.label.trim()
          : undefined;
  const description =
    typeof record.description === "string" && record.description.trim().length > 0
      ? record.description.trim()
      : undefined;
  const required = typeof record.required === "boolean" ? record.required : true;
  const rawType = typeof record.type === "string" ? record.type.toLowerCase() : "string";
  const options = parseOptions(record.options);
  const custom =
    typeof record.custom === "boolean"
      ? record.custom
      : typeof record.allowCustom === "boolean"
        ? record.allowCustom
        : undefined;

  if (rawType === "boolean") {
    return {
      key,
      type: "boolean",
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required,
      ...(typeof record.default === "boolean" ? { default: record.default } : {}),
    };
  }

  if (rawType === "number" || rawType === "integer") {
    return {
      key,
      type: rawType,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required,
      ...(typeof record.minimum === "number" ? { minimum: record.minimum } : {}),
      ...(typeof record.maximum === "number" ? { maximum: record.maximum } : {}),
      ...(typeof record.default === "number" ? { default: record.default } : {}),
    };
  }

  if ((rawType === "multiselect" || record.multiSelect === true) && options.length > 0) {
    return {
      key,
      type: "multiselect",
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      required,
      options,
      ...(custom !== undefined ? { custom } : {}),
      ...(typeof record.minItems === "number" ? { minItems: record.minItems } : {}),
      ...(typeof record.maxItems === "number" ? { maxItems: record.maxItems } : {}),
    };
  }

  return {
    key,
    type: "string",
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    required,
    ...(typeof record.placeholder === "string" ? { placeholder: record.placeholder } : {}),
    ...(typeof record.default === "string" ? { default: record.default } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(custom !== undefined ? { custom } : {}),
  };
}

export function parseAskUserQuestionInput(rawArgs: unknown): {
  readonly title: string;
  readonly fields: readonly [OpenCodeFormField, ...OpenCodeFormField[]];
} | {
  readonly error: string;
} {
  if (!rawArgs || typeof rawArgs !== "object") {
    return { error: "Arguments must be a JSON object with `title` and `fields`." };
  }
  const args = rawArgs as Record<string, unknown>;
  const rawFields = Array.isArray(args.fields)
    ? args.fields
    : Array.isArray(args.questions)
      ? args.questions
      : typeof args.question === "string" && args.question.trim().length > 0
        ? [
            {
              key: "answer",
              title: args.question.trim(),
              type: args.multiSelect === true ? "multiselect" : "string",
              options: args.options,
              custom: args.custom ?? args.allowCustom,
              placeholder: args.placeholder,
              description: args.description,
              required: args.required,
            },
          ]
        : [];

  const parsed: OpenCodeFormField[] = [];
  for (let i = 0; i < rawFields.length; i++) {
    const field = parseSingleField(rawFields[i], i);
    if (field) parsed.push(field);
  }

  if (parsed.length === 0) {
    return { error: "At least one valid field is required in `fields`." };
  }

  const title =
    typeof args.title === "string" && args.title.trim().length > 0
      ? args.title.trim()
      : parsed[0]!.title ?? "Question";

  return {
    title,
    fields: parsed as [OpenCodeFormField, ...OpenCodeFormField[]],
  };
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

/**
 * Lightweight in-process Streamable HTTP MCP server bound to 127.0.0.1 that exposes
 * OpenCode's native interactive form UI (`ask_user_question`) to ACP sessions.
 */
export class OpenCodeMcpBridge {
  private readonly authToken = crypto.randomBytes(24).toString("hex");
  private readonly routeToSession = new Map<string, string>();
  private readonly sessionToRoute = new Map<string, string>();
  private server: Server | undefined;
  private startPromise: Promise<number> | undefined;
  private port: number | undefined;
  private generation = 0;

  constructor(private readonly ctx: FormBridgeContext) {}

  async getServerConfigForSession(
    opencodeSessionID: string,
  ): Promise<Extract<AcpMcpServer, { readonly type: "http" }>> {
    const port = await this.ensureStarted();
    let routeId = this.sessionToRoute.get(opencodeSessionID);
    if (!routeId) {
      routeId = crypto.randomBytes(12).toString("hex");
      this.sessionToRoute.set(opencodeSessionID, routeId);
      this.routeToSession.set(routeId, opencodeSessionID);
    }
    return {
      type: "http",
      name: OPENCODE_MCP_BRIDGE_NAME,
      url: `http://127.0.0.1:${port}/mcp/${routeId}`,
      headers: [{ name: "Authorization", value: `Bearer ${this.authToken}` }],
    };
  }

  unregisterSession(opencodeSessionID: string): void {
    const routeId = this.sessionToRoute.get(opencodeSessionID);
    if (!routeId) return;
    this.sessionToRoute.delete(opencodeSessionID);
    this.routeToSession.delete(routeId);
  }

  async close(): Promise<void> {
    this.generation++;
    this.routeToSession.clear();
    this.sessionToRoute.clear();
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    this.startPromise = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private async ensureStarted(): Promise<number> {
    if (this.port !== undefined) return this.port;
    if (this.startPromise) return this.startPromise;

    const gen = this.generation;
    this.startPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.once("error", (err) => {
        if (this.generation === gen) {
          this.startPromise = undefined;
        }
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo | null;
        if (!address || typeof address.port !== "number") {
          server.close();
          if (this.generation === gen) {
            this.startPromise = undefined;
          }
          reject(new Error("Failed to bind OpenCode MCP bridge server"));
          return;
        }
        if (this.generation !== gen) {
          server.close();
          reject(new Error("OpenCode MCP bridge closed while starting"));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve(address.port);
      });
    });

    return this.startPromise;
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== "string") return false;
    const expected = `Bearer ${this.authToken}`;
    return constantTimeEquals(authHeader, expected);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAuthorized(req)) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized" },
      });
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([a-f0-9]+)$/.exec(url.pathname);
    const routeId = match?.[1];
    const sessionID = routeId ? this.routeToSession.get(routeId) : undefined;
    if (!routeId || !sessionID) {
      sendJson(res, 404, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32004, message: "Unknown MCP bridge session" },
      });
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const reqAbort = new AbortController();
    req.once("aborted", () => reqAbort.abort());
    res.once("close", () => {
      if (!res.writableEnded) reqAbort.abort();
    });

    if (Array.isArray(body)) {
      const responses: Record<string, unknown>[] = [];
      for (const item of body) {
        const reply = await this.handleRpcMessage(sessionID, routeId, item, reqAbort.signal);
        if (reply) responses.push(reply);
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, responses, { "Mcp-Session-Id": routeId });
      return;
    }

    const reply = await this.handleRpcMessage(sessionID, routeId, body, reqAbort.signal);
    if (!reply) {
      res.writeHead(202, { "Mcp-Session-Id": routeId });
      res.end();
      return;
    }
    sendJson(res, 200, reply, { "Mcp-Session-Id": routeId });
  }

  private async handleRpcMessage(
    sessionID: string,
    _routeId: string,
    message: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    if (!message || typeof message !== "object") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const record = message as Record<string, unknown>;
    const hasId = "id" in record && record.id !== undefined && record.id !== null;
    const id = record.id as string | number | undefined;
    const method = typeof record.method === "string" ? record.method : "";
    const params =
      record.params && typeof record.params === "object"
        ? (record.params as Record<string, unknown>)
        : {};

    // JSON-RPC notifications (e.g. `notifications/initialized`) require no response payload.
    if (!hasId) {
      return undefined;
    }

    if (method === "initialize") {
      const clientVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim().length > 0
          ? params.protocolVersion.trim()
          : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: OPENCODE_MCP_BRIDGE_NAME,
            version: "0.1.0",
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [ASK_USER_QUESTION_TOOL_SCHEMA],
        },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (toolName !== OPENCODE_QUESTION_TOOL_NAME) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          },
        };
      }

      const parsed = parseAskUserQuestionInput(unwrapQuotedArgumentKeys(params.arguments));
      if ("error" in parsed) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: parsed.error }],
          },
        };
      }

      try {
        const formResult = await askOpenCodeForm({
          ctx: this.ctx,
          sessionID,
          title: parsed.title,
          fields: parsed.fields,
          metadata: {
            provider: "antigravity-acp",
            source: "mcp-bridge",
            tool: OPENCODE_QUESTION_TOOL_NAME,
          },
          signal,
        });

        const payload =
          formResult.status === "answered"
            ? { status: "answered", answers: formResult.answer }
            : {
                status: "cancelled",
                ...(formResult.message ? { message: formResult.message } : {}),
              };

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Failed to display OpenCode form: ${msg}` }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  }
}
