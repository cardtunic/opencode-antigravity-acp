import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Field numbers from Antigravity's trajectory protobufs (`exa.cortex_pb`), matching T3 Code.
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_TOOL_CALLS = 7;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
export const INVOKE_SUBAGENT_STEP_TYPE = 127;

// Strict read bounds so untrusted or huge session artifacts never exhaust memory.
const MAX_STEP_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const STEP_TEXT_CAP = 1_500;
const MAX_SWARM_ADD_LAUNCHES = 64;

const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROFILE_SUBDIRS = ["antigravity-cli", "antigravity-acp"] as const;

const NON_TOOL_RESULT_STEP_TYPES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export interface SubagentLaunchSpec {
  readonly role: string;
  readonly prompt: string;
}

export interface SubagentChildRef {
  readonly conversationId: string;
  readonly logUri?: string;
}

export interface SubagentInvokeRecord {
  readonly toolCallId?: string;
  readonly launches: readonly SubagentLaunchSpec[];
  readonly children: readonly SubagentChildRef[];
}

export interface ChildToolStepSummary {
  readonly name: string;
  readonly status: "completed" | "failed" | "in_progress";
  readonly summary?: string;
}

export interface ChildTranscriptSummary {
  readonly conversationId: string;
  readonly role: string;
  readonly prompt: string;
  readonly model?: string;
  readonly status: "completed" | "failed" | "in_progress";
  readonly toolCalls: readonly ChildToolStepSummary[];
  readonly lastMessage?: string;
  readonly errors: readonly string[];
  readonly stepCount: number;
  readonly truncated: boolean;
}

export interface SubagentWorkResult {
  readonly toolCallId?: string;
  readonly children: readonly ChildTranscriptSummary[];
}

interface ReadonlySqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface ReadonlySqliteDatabase {
  prepare(sql: string): ReadonlySqliteStatement;
  close(): void;
}

/**
 * Opens a SQLite database strictly read-only across both Bun (`bun:sqlite`) and Node 22+ (`node:sqlite`).
 * Returns `undefined` if no native SQLite module is available or the file cannot be opened.
 */
async function openReadonlySqlite(dbPath: string): Promise<ReadonlySqliteDatabase | undefined> {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    try {
      const mod = (await import("bun:sqlite")) as {
        Database: new (filename: string, options?: { readonly?: boolean }) => ReadonlySqliteDatabase;
      };
      return new mod.Database(dbPath, { readonly: true });
    } catch {
      return undefined;
    }
  }
  try {
    const specifier = "node:sqlite";
    const mod = (await import(/* @vite-ignore */ specifier)) as {
      DatabaseSync: new (
        filename: string,
        options?: { readOnly?: boolean },
      ) => ReadonlySqliteDatabase;
    };
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return undefined;
  }
}

/**
 * Minimal protobuf wire-format scanner that extracts all length-delimited (wire type 2) fields
 * with their field numbers, matching T3 Code's `protoFields`.
 */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;

  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };

  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) {
      varint();
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else {
      throw new Error("Unsupported wire type");
    }
  }

  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

function protoMessages(bytes: Uint8Array | undefined, fieldNumber: number): Uint8Array[] {
  if (!bytes) return [];
  const matches: Uint8Array[] = [];
  for (const [field, value] of protoFields(bytes)) {
    if (field === fieldNumber) matches.push(value);
  }
  return matches;
}

function protoMessage(bytes: Uint8Array | undefined, fieldNumber: number): Uint8Array | undefined {
  return protoMessages(bytes, fieldNumber)[0];
}

function protoText(bytes: Uint8Array | undefined, fieldNumber: number): string | undefined {
  const value = protoMessage(bytes, fieldNumber);
  return value ? utf8Decoder.decode(value) : undefined;
}

/**
 * Decodes a protobuf `STEP_INVOKE_SUBAGENT` payload from Antigravity's trajectory `steps` table.
 * Returns `undefined` if malformed or if any child ID fails strict validation.
 */
export function decodeInvokeRecord(payload: Uint8Array): SubagentInvokeRecord | undefined {
  try {
    const invoke = protoMessage(payload, STEP_INVOKE_SUBAGENT);
    if (!invoke) return undefined;

    const children: SubagentChildRef[] = protoMessages(invoke, INVOKE_RESULTS).map((result) => ({
      conversationId: protoText(result, 1) ?? "",
      ...(protoText(result, 2) ? { logUri: protoText(result, 2) } : {}),
    }));

    if (children.length === 0 || children.length > MAX_CHILDREN) return undefined;
    if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;

    const metadata = protoMessage(payload, STEP_METADATA);
    const metaToolCall = protoMessage(metadata, METADATA_TOOL_CALL);
    const toolCallId = protoText(metaToolCall, 1);

    const launches: SubagentLaunchSpec[] = protoMessages(invoke, INVOKE_SPECS).map((spec) => ({
      role: protoText(spec, 2) ?? "",
      prompt: protoText(spec, 3) ?? "",
    }));

    return {
      ...(toolCallId ? { toolCallId } : {}),
      launches,
      children,
    };
  } catch {
    return undefined;
  }
}

export function decodePlannerInvokeCallIds(payload: Uint8Array): readonly string[] {
  try {
    const planner = protoMessage(payload, STEP_PLANNER_RESPONSE);
    if (!planner) return [];
    const ids: string[] = [];
    for (const call of protoMessages(planner, PLANNER_TOOL_CALLS)) {
      const id = protoText(call, 1);
      const name = protoText(call, 2);
      if (name === "invoke_subagent" && id) {
        ids.push(id);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * Verifies every path segment below `profileRoot` exists with the expected file/directory type
 * and contains zero symlinks (preventing symlink escapes across sessions or outside the profile).
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: readonly string[],
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: fs.Stats } | undefined> {
  let current = profileRoot;
  let info: fs.Stats | undefined;

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      return undefined;
    }
    current = path.join(current, segment);
    info = await fsp.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      !info ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }

  if (!info) return undefined;
  const resolved = await fsp.realpath(current).catch(() => undefined);
  return resolved === current ? { path: current, info } : undefined;
}

export function isSubagentToolCall(toolName: string, rawInput?: unknown): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (normalized === "invoke_subagent" || normalized.includes("invoke_subagent")) {
    return true;
  }
  if (normalized === "swarm" && rawInput && typeof rawInput === "object") {
    const action = (rawInput as Record<string, unknown>).action;
    return typeof action === "string" && action.trim().toLowerCase() === "add";
  }
  return false;
}

/**
 * Extracts launched subagent roles & prompts from `invoke_subagent` (single or batch) or `swarm add`.
 */
export function parseSubagentLaunches(
  toolName: string,
  rawInput: unknown,
): readonly SubagentLaunchSpec[] {
  if (!rawInput || typeof rawInput !== "object") return [];
  const input = rawInput as Record<string, unknown>;
  const normalized = toolName.trim().toLowerCase();

  if (normalized === "swarm") {
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    if (action !== "add") return [];
    const baseName =
      typeof input.name === "string" ? input.name.trim().replace(/^@/, "") : "";
    const brief = typeof input.brief === "string" ? input.brief.trim() : "";
    const tasks = Array.isArray(input.tasks)
      ? input.tasks.filter((t): t is string => typeof t === "string")
      : [];
    const requestedCount =
      typeof input.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
    const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
    const roleSuffix =
      typeof input.role === "string" && input.role.trim().length > 0 && input.role.trim() !== "worker"
        ? ` (${input.role.trim()})`
        : "";

    if (count === 1) {
      const task = tasks[0]?.trim() ?? "";
      const prompt = brief && task ? `${brief}\n\n${task}` : brief || task;
      return [{ role: `${baseName || "worker"}${roleSuffix}`, prompt }];
    }

    const launches: SubagentLaunchSpec[] = [];
    for (let i = 0; i < count; i++) {
      const task = tasks[i]?.trim() ?? "";
      const prompt = brief && task ? `${brief}\n\n${task}` : brief || task;
      launches.push({
        role: `${baseName || "worker"}-${i + 1}${roleSuffix}`,
        prompt,
      });
    }
    return launches;
  }

  // Batch `invoke_subagent`: { Subagents: [{ Role, Prompt }, ...] }
  if (Array.isArray(input.Subagents)) {
    const launches: SubagentLaunchSpec[] = [];
    for (const item of input.Subagents.slice(0, MAX_CHILDREN)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const role = typeof rec.Role === "string" ? rec.Role.trim() : "";
      const prompt = typeof rec.Prompt === "string" ? rec.Prompt.trim() : "";
      if (role || prompt) {
        launches.push({ role, prompt });
      }
    }
    if (launches.length > 0) return launches;
  }

  // Single `invoke_subagent` (agy 1.5+): { Role, Prompt }
  const role = typeof input.Role === "string" ? input.Role.trim() : "";
  const prompt = typeof input.Prompt === "string" ? input.Prompt.trim() : "";
  if (role || prompt) {
    return [{ role, prompt }];
  }

  return [];
}

interface RawTranscriptLine {
  readonly step_index: number;
  readonly type: string;
  readonly status?: string;
  readonly content?: string;
  readonly error?: string;
  readonly model?: string;
  readonly tool_calls?: ReadonlyArray<{
    readonly name: string;
    readonly args?: unknown;
  }>;
}

function parseTranscriptLine(line: string): RawTranscriptLine | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.step_index !== "number" || rec.step_index < 0) return undefined;
    if (typeof rec.type !== "string" || !rec.type) return undefined;

    const toolCalls = Array.isArray(rec.tool_calls)
      ? rec.tool_calls
          .filter(
            (tc): tc is { name: string; args?: unknown } =>
              Boolean(tc && typeof tc === "object" && typeof (tc as { name?: unknown }).name === "string"),
          )
          .map((tc) => ({ name: tc.name, args: tc.args }))
      : undefined;

    return {
      step_index: rec.step_index,
      type: rec.type,
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
      ...(typeof rec.content === "string" ? { content: rec.content } : {}),
      ...(typeof rec.error === "string" ? { error: rec.error } : {}),
      ...(typeof rec.model === "string" ? { model: rec.model } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    };
  } catch {
    return undefined;
  }
}

function cleanToolContent(content: string | undefined): string | undefined {
  if (!content) return undefined;
  const lines = content.split(/\r?\n/u);
  let i = 0;
  while (i < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[i] ?? "")) {
    i++;
  }
  const cleaned = lines.slice(i).join("\n").trim();
  return cleaned || undefined;
}

function capText(text: string, limit = STEP_TEXT_CAP): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function decodeToolArgs(args: unknown): Record<string, unknown> | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") {
      try {
        out[key] = JSON.parse(value);
      } catch {
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

function summarizeToolArgs(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of ["toolSummary", "CommandLine", "command", "Path", "AbsolutePath", "File", "Query", "query", "url"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return capText(val.trim(), 120);
    }
  }
  return undefined;
}

function classifyStepStatus(
  status: string | undefined,
): "completed" | "failed" | "in_progress" {
  const norm = status?.trim().toUpperCase();
  if (norm === "ERROR" || norm === "FAILED" || norm === "CANCELLED" || norm === "CANCELED") {
    return "failed";
  }
  if (norm === "RUNNING" || norm === "PENDING" || norm === "IN_PROGRESS") {
    return "in_progress";
  }
  return "completed";
}

/**
 * Parses an Antigravity child `transcript.jsonl` into a concise structured summary
 * of model, tool executions, errors, and final reply.
 */
export function parseChildTranscript(
  jsonlContent: string,
  options: {
    readonly conversationId: string;
    readonly role: string;
    readonly prompt: string;
    readonly truncated?: boolean;
  },
): ChildTranscriptSummary {
  const steps: RawTranscriptLine[] = [];
  for (const line of jsonlContent.split("\n")) {
    const parsed = parseTranscriptLine(line);
    if (parsed) steps.push(parsed);
  }

  let model: string | undefined;
  let lastMessage: string | undefined;
  const toolCalls: ChildToolStepSummary[] = [];
  const errors: string[] = [];
  let hasRunningTool = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.model?.trim()) {
        model = step.model.trim();
      }
      const content = step.content?.trim();
      if (content) {
        lastMessage = capText(content);
      }
      const calls = step.tool_calls ?? [];
      if (calls.length > 0) {
        const resultSteps: RawTranscriptLine[] = [];
        let cursor = i + 1;
        while (
          cursor < steps.length &&
          resultSteps.length < calls.length &&
          !NON_TOOL_RESULT_STEP_TYPES.has(steps[cursor]!.type)
        ) {
          resultSteps.push(steps[cursor]!);
          cursor++;
        }
        i = cursor - 1;

        for (let idx = 0; idx < calls.length; idx++) {
          const call = calls[idx]!;
          const resultStep = resultSteps[idx];
          const status = resultStep ? classifyStepStatus(resultStep.status) : "in_progress";
          if (status === "in_progress") hasRunningTool = true;
          const decoded = decodeToolArgs(call.args);
          const summary = summarizeToolArgs(decoded);
          toolCalls.push({
            name: call.name.trim(),
            status,
            ...(summary ? { summary } : {}),
          });
          if (status === "failed") {
            const errMsg = (resultStep?.error ?? cleanToolContent(resultStep?.content))?.trim();
            if (errMsg) errors.push(`${call.name.trim()}: ${capText(errMsg, 240)}`);
          }
        }
      }
      continue;
    }

    if (step.status?.trim().toUpperCase() === "ERROR") {
      const msg = (step.error ?? cleanToolContent(step.content) ?? "").trim();
      if (msg) errors.push(capText(msg, 300));
    }
  }

  const status: "completed" | "failed" | "in_progress" = hasRunningTool
    ? "in_progress"
    : errors.length > 0 && !lastMessage
      ? "failed"
      : "completed";

  return {
    conversationId: options.conversationId,
    role: options.role || options.conversationId,
    prompt: options.prompt,
    ...(model ? { model } : {}),
    status,
    toolCalls,
    ...(lastMessage ? { lastMessage } : {}),
    errors,
    stepCount: steps.length,
    truncated: options.truncated === true,
  };
}

async function resolveSessionDbLocation(
  profileRoot: string,
  rootSessionId: string,
): Promise<{ readonly subdir: string; readonly dbPath: string } | undefined> {
  if (!NATIVE_ID.test(rootSessionId)) return undefined;
  for (const subdir of PROFILE_SUBDIRS) {
    const found = await antigravityManagedPath(
      profileRoot,
      [subdir, "conversations", `${rootSessionId}.db`],
      "file",
    );
    if (found) {
      return { subdir, dbPath: found.path };
    }
  }
  return undefined;
}

async function readChildTranscriptTail(
  profileRoot: string,
  preferredSubdir: string,
  child: SubagentChildRef,
  byteCap: number,
): Promise<{ readonly contents: string; readonly truncated: boolean } | undefined> {
  if (!NATIVE_ID.test(child.conversationId)) return undefined;

  const subdirsToTry = [
    preferredSubdir,
    ...PROFILE_SUBDIRS.filter((s) => s !== preferredSubdir),
  ];

  let expectedPath: string | undefined;
  for (const subdir of subdirsToTry) {
    const found = await antigravityManagedPath(
      profileRoot,
      [subdir, "brain", child.conversationId, ".system_generated", "logs", "transcript.jsonl"],
      "file",
    );
    if (found) {
      expectedPath = found.path;
      break;
    }
  }
  if (!expectedPath) return undefined;

  if (child.logUri) {
    try {
      const named = fileURLToPath(child.logUri);
      const realNamed = await fsp.realpath(named).catch(() => undefined);
      if (realNamed !== expectedPath) return undefined;
    } catch {
      return undefined;
    }
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fsp.open(expectedPath, flags).catch(() => undefined);
  if (!handle) return undefined;

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - byteCap);
    const readStart = Math.max(0, tailStart - 1);
    const length = stat.size - readStart;
    if (length <= 0) return { contents: "", truncated: false };
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, readStart);
    const slice = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const nl = slice.indexOf(0x0a);
      if (nl === -1) return { contents: "", truncated: true };
      lineStart = nl + 1;
    }
    return {
      contents: slice.toString("utf8", lineStart),
      truncated: tailStart > 0,
    };
  } finally {
    await handle.close();
  }
}

function payloadOfRow(row: unknown): Uint8Array | undefined {
  if (!row || typeof row !== "object" || !("step_payload" in row)) return undefined;
  const payload = (row as { step_payload?: unknown }).step_payload;
  return payload instanceof Uint8Array ? payload : undefined;
}

function readAllInvokeRecordsFromDb(db: ReadonlySqliteDatabase): SubagentInvokeRecord[] {
  const records: SubagentInvokeRecord[] = [];
  const rows = db
    .prepare(
      "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 ORDER BY idx LIMIT ?",
    )
    .all(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, MAX_INVOKE_ROWS);

  let totalBytes = 0;
  for (const row of rows) {
    const size =
      row && typeof row === "object" && "size" in row
        ? Number((row as { size?: unknown }).size ?? 0)
        : 0;
    totalBytes += size;
    if (size > MAX_STEP_BYTES || totalBytes > MAX_SCAN_BYTES) break;
    const payload = payloadOfRow(row);
    if (!payload) continue;
    const decoded = decodeInvokeRecord(payload);
    if (decoded) records.push(decoded);
  }
  return records;
}

function findMatchingInvokeRecord(
  db: ReadonlySqliteDatabase,
  options: {
    readonly rootSessionId: string;
    readonly toolCallId: string;
    readonly launches: readonly SubagentLaunchSpec[];
  },
): SubagentInvokeRecord | undefined {
  const stepMatch = /^(.+):(\d+)$/.exec(options.toolCallId);
  if (stepMatch && stepMatch[1] === options.rootSessionId) {
    const plannerIdx = Number(stepMatch[2]);
    const plannerRow = db
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES);
    const plannerPayload = payloadOfRow(plannerRow);
    const callIds = plannerPayload ? decodePlannerInvokeCallIds(plannerPayload) : [];
    if (callIds.length === 1) {
      const targetCallId = callIds[0]!;
      const rows = db
        .prepare(
          "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx LIMIT ?",
        )
        .all(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx, MAX_INVOKE_ROWS);
      let totalBytes = 0;
      for (const row of rows) {
        const size =
          row && typeof row === "object" && "size" in row
            ? Number((row as { size?: unknown }).size ?? 0)
            : 0;
        totalBytes += size;
        if (size > MAX_STEP_BYTES || totalBytes > MAX_SCAN_BYTES) return undefined;
        const payload = payloadOfRow(row);
        if (!payload) continue;
        const decoded = decodeInvokeRecord(payload);
        if (decoded && decoded.toolCallId === targetCallId) {
          return decoded;
        }
      }
    }
  }

  // Fallback for permission-prompted calls (random toolCallId) or direct toolCallId match:
  const allRecords = readAllInvokeRecordsFromDb(db);
  const direct = allRecords.find((r) => r.toolCallId === options.toolCallId);
  if (direct) return direct;

  if (options.launches.length === 0) return undefined;
  const sig = JSON.stringify(options.launches.map((l) => [l.role.trim(), l.prompt.trim()]));
  const matches = allRecords.filter(
    (r) => JSON.stringify(r.launches.map((l) => [l.role.trim(), l.prompt.trim()])) === sig,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

async function hydrateInvokeRecord(
  profileRoot: string,
  subdir: string,
  record: SubagentInvokeRecord,
): Promise<SubagentWorkResult> {
  const byteCap = Math.min(
    TRANSCRIPT_BYTE_CAP,
    Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, record.children.length)),
  );
  const children = await Promise.all(
    record.children.map(async (child, idx): Promise<ChildTranscriptSummary> => {
      const launch = record.launches[idx];
      const role = launch?.role || child.conversationId;
      const prompt = launch?.prompt || "";
      const raw = await readChildTranscriptTail(profileRoot, subdir, child, byteCap).catch(
        () => undefined,
      );
      if (!raw || raw.contents.length === 0) {
        return {
          conversationId: child.conversationId,
          role,
          prompt,
          status: "in_progress",
          toolCalls: [],
          errors: [],
          stepCount: 0,
          truncated: false,
        };
      }
      return parseChildTranscript(raw.contents, {
        conversationId: child.conversationId,
        role,
        prompt,
        truncated: raw.truncated,
      });
    }),
  );

  return {
    ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
    children,
  };
}

/**
 * Reads native Antigravity child-work transcripts for a single `invoke_subagent` / `swarm` tool call.
 * Fails closed to `undefined` on any missing file, symlink violation, or parse error.
 */
export async function readSubagentWorkForToolCall(options: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly rawInput?: unknown;
}): Promise<SubagentWorkResult | undefined> {
  try {
    const profileRoot = await fsp.realpath(options.profileDirectory).catch(() => undefined);
    if (!profileRoot) return undefined;

    const dbLoc = await resolveSessionDbLocation(profileRoot, options.rootSessionId);
    if (!dbLoc) return undefined;

    const db = await openReadonlySqlite(dbLoc.dbPath);
    if (!db) return undefined;

    let record: SubagentInvokeRecord | undefined;
    try {
      const launches = parseSubagentLaunches(options.toolName, options.rawInput);
      record = findMatchingInvokeRecord(db, {
        rootSessionId: options.rootSessionId,
        toolCallId: options.toolCallId,
        launches,
      });
    } finally {
      db.close();
    }

    if (!record) return undefined;
    return await hydrateInvokeRecord(profileRoot, dbLoc.subdir, record);
  } catch {
    return undefined;
  }
}

/**
 * Reads all subagent invocations and their child transcripts for an Antigravity session ID.
 * Fails closed to an empty array if the DB is absent or unreadable.
 */
export async function readAllSessionSubagentWork(options: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
}): Promise<readonly SubagentWorkResult[]> {
  try {
    const profileRoot = await fsp.realpath(options.profileDirectory).catch(() => undefined);
    if (!profileRoot) return [];

    const dbLoc = await resolveSessionDbLocation(profileRoot, options.rootSessionId);
    if (!dbLoc) return [];

    const db = await openReadonlySqlite(dbLoc.dbPath);
    if (!db) return [];

    let records: SubagentInvokeRecord[];
    try {
      records = readAllInvokeRecordsFromDb(db);
    } finally {
      db.close();
    }

    if (records.length === 0) return [];
    return await Promise.all(
      records.map((record) => hydrateInvokeRecord(profileRoot, dbLoc.subdir, record)),
    );
  } catch {
    return [];
  }
}

/**
 * Formats a concise child-work supplement to append to a settled `invoke_subagent` tool result
 * inside OpenCode's stream.
 */
export function formatSubagentToolResultSupplement(work: SubagentWorkResult): string | undefined {
  if (work.children.length === 0) return undefined;
  const lines: string[] = ["", "[Antigravity Subagent Activity]"];
  for (const child of work.children) {
    const metaParts: string[] = [child.status];
    if (child.model) metaParts.push(child.model);
    if (child.toolCalls.length > 0) metaParts.push(`${child.toolCalls.length} tool call(s)`);
    lines.push(`- ${child.role} (${metaParts.join(", ")}):`);
    if (child.toolCalls.length > 0) {
      const preview = child.toolCalls
        .slice(-5)
        .map((tc) => (tc.summary ? `${tc.name}(${tc.summary})` : tc.name))
        .join(" -> ");
      const prefix = child.toolCalls.length > 5 ? "… -> " : "";
      lines.push(`  Tools: ${prefix}${preview}`);
    }
    if (child.errors.length > 0) {
      lines.push(`  Errors: ${child.errors.slice(0, 2).join("; ")}`);
    }
  }
  return lines.join("\n");
}

/**
 * Formats a Markdown report of all subagent batches in a session for `/antigravity-subagents`.
 */
export function formatSessionSubagentsMarkdown(
  rootSessionId: string,
  batches: readonly SubagentWorkResult[],
): string {
  if (batches.length === 0) {
    return `No Antigravity subagent activity found for session \`${rootSessionId}\`.`;
  }

  const lines: string[] = [
    `## Antigravity Subagent Work (\`${rootSessionId}\`)`,
    "",
  ];

  batches.forEach((batch, batchIndex) => {
    lines.push(`### Batch ${batchIndex + 1} (${batch.children.length} subagent${batch.children.length === 1 ? "" : "s"})`);
    for (const child of batch.children) {
      const badges = [child.status, ...(child.model ? [child.model] : [])].join(" · ");
      lines.push(`- **${child.role}** (\`${child.conversationId}\` — ${badges})`);
      if (child.toolCalls.length > 0) {
        const toolList = child.toolCalls
          .slice(-8)
          .map((tc) => `\`${tc.name}\`${tc.summary ? ` (${tc.summary})` : ""}`)
          .join(", ");
        const more = child.toolCalls.length > 8 ? ` (+${child.toolCalls.length - 8} earlier)` : "";
        lines.push(`  - **Tools (${child.toolCalls.length})**: ${toolList}${more}`);
      }
      if (child.errors.length > 0) {
        lines.push(`  - **Errors**: ${child.errors.join(" | ")}`);
      }
      if (child.lastMessage) {
        lines.push(`  - **Latest reply**: ${capText(child.lastMessage, 400)}`);
      }
    }
    lines.push("");
  });

  return lines.join("\n").trim();
}
