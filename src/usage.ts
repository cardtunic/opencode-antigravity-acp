import { spawn } from "node:child_process";
import type { AntigravityPluginConfig } from "./config.js";

const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
const ENTERPRISE_USAGE_DOCS_URL =
  "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity";

export interface AntigravityUsageBucket {
  readonly id: string;
  readonly name: string;
  readonly window: string;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly resetTime?: string;
  readonly description?: string;
}

export interface AntigravityUsageGroup {
  readonly name: string;
  readonly description?: string;
  readonly buckets: readonly AntigravityUsageBucket[];
}

export type AntigravityUsageResult =
  | {
      readonly status: "ready";
      readonly checkedAt: string;
      readonly summary?: string;
      readonly groups: readonly AntigravityUsageGroup[];
    }
  | {
      readonly status: "unsupported";
      readonly checkedAt: string;
      readonly message: string;
      readonly docsUrl?: string;
    }
  | {
      readonly status: "missing" | "outdated" | "needs_auth" | "error";
      readonly checkedAt: string;
      readonly message: string;
    };

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function normalizeGroupName(name: string | undefined, fallbackId: string): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  if (fallbackId.startsWith("gemini-")) return "Gemini Models";
  if (fallbackId.startsWith("3p-")) return "Claude and GPT models";
  return "Antigravity Models";
}

function normalizeWindowLabel(window: string | undefined, name: string | undefined): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  if (window === "5h") return "Five Hour Limit Remaining";
  if (window === "weekly") return "Weekly Limit Remaining";
  return window?.trim() || "Quota Remaining";
}

/**
 * Parses `agy usage --json` stdout into structured model-group allowance windows,
 * matching T3 Code's `antigravityUsageLimits.ts` semantics.
 */
export function parseAntigravityUsageOutput(
  stdout: string,
  checkedAt = new Date().toISOString(),
): AntigravityUsageResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      status: "error",
      checkedAt,
      message: "Antigravity returned empty usage output.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      status: "error",
      checkedAt,
      message: "Could not parse `agy usage --json` output.",
    };
  }

  if (!parsed || typeof parsed !== "object") {
    return {
      status: "error",
      checkedAt,
      message: "Unexpected `agy usage --json` payload.",
    };
  }

  const root = parsed as Record<string, unknown>;
  if (root.status !== "SUCCESS") {
    const errText =
      typeof root.error === "string" && root.error.trim().length > 0
        ? root.error.trim()
        : "Antigravity usage query did not succeed.";
    return { status: "error", checkedAt, message: errText };
  }

  const command =
    root.command && typeof root.command === "object"
      ? (root.command as Record<string, unknown>)
      : undefined;
  const data =
    command?.data && typeof command.data === "object"
      ? (command.data as Record<string, unknown>)
      : undefined;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : undefined;

  if (!rawGroups) {
    return {
      status: "error",
      checkedAt,
      message: "Missing quota groups in `agy usage --json` output.",
    };
  }

  const allBucketsEmpty = rawGroups.every(
    (g) => !g || typeof g !== "object" || !Array.isArray((g as { buckets?: unknown }).buckets) || (g as { buckets: unknown[] }).buckets.length === 0,
  );
  const adminManaged = rawGroups.some((g) => {
    const desc = g && typeof g === "object" ? (g as { description?: unknown }).description : undefined;
    return typeof desc === "string" && /contact your administrator for usage details/i.test(desc);
  });

  if (allBucketsEmpty && adminManaged) {
    return {
      status: "unsupported",
      checkedAt,
      message:
        "Google does not report remaining quota for this managed account. Ask your administrator for usage details.",
      docsUrl: ENTERPRISE_USAGE_DOCS_URL,
    };
  }

  const groups: AntigravityUsageGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const rec = rawGroup as Record<string, unknown>;
    const rawBuckets = Array.isArray(rec.buckets) ? rec.buckets : [];
    const buckets: AntigravityUsageBucket[] = [];

    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as Record<string, unknown>;
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
        continue;
      }
      const id = typeof b.id === "string" ? b.id : "";
      const fraction = clampFraction(b.remaining_fraction);
      const remainingPercent = Math.round(fraction * 100);
      const usedPercent = Math.max(0, Math.min(100, 100 - remainingPercent));
      const windowKey = typeof b.window === "string" ? b.window : "";
      const resetTime =
        typeof b.reset_time === "string" && b.reset_time.trim().length > 0
          ? b.reset_time.trim()
          : undefined;
      const description =
        typeof b.description === "string" && b.description.trim().length > 0
          ? b.description.trim()
          : undefined;

      buckets.push({
        id,
        name: normalizeWindowLabel(windowKey, typeof b.name === "string" ? b.name : undefined),
        window: windowKey || "unknown",
        remainingPercent,
        usedPercent,
        ...(resetTime ? { resetTime } : {}),
        ...(description ? { description } : {}),
      });
    }

    if (buckets.length > 0) {
      const groupName = normalizeGroupName(
        typeof rec.name === "string" ? rec.name : undefined,
        buckets[0]!.id,
      );
      const groupDesc =
        typeof rec.description === "string" && rec.description.trim().length > 0
          ? rec.description.trim()
          : undefined;
      groups.push({
        name: groupName,
        ...(groupDesc ? { description: groupDesc } : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return {
      status: "error",
      checkedAt,
      message: "Antigravity returned no readable quota buckets.",
    };
  }

  const summary =
    typeof data?.description === "string" && data.description.trim().length > 0
      ? data.description.trim()
      : undefined;

  return {
    status: "ready",
    checkedAt,
    ...(summary ? { summary } : {}),
    groups,
  };
}

/**
 * Runs the official `agy usage --json` command to read account quota allowances
 * without accessing tokens or calling internal endpoints directly.
 */
export async function probeAntigravityUsage(
  config: Pick<AntigravityPluginConfig, "command" | "probeTimeoutMs">,
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<AntigravityUsageResult> {
  const checkedAt = new Date().toISOString();
  const timeoutMs = options?.timeoutMs ?? Math.max(config.probeTimeoutMs, DEFAULT_USAGE_TIMEOUT_MS);

  return new Promise<AntigravityUsageResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result: AntigravityUsageResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(config.command, ["usage", "--json"], {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish({
        status: "error",
        checkedAt,
        message: `\`${config.command} usage --json\` timed out after ${timeoutMs}ms.`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout += chunk.slice(0, MAX_STDOUT_BYTES - stdout.length);
      }
    });

    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish({
          status: "missing",
          checkedAt,
          message: `Antigravity CLI (\`${config.command}\`) was not found on PATH.`,
        });
        return;
      }
      finish({
        status: "error",
        checkedAt,
        message: `Failed to execute \`${config.command} usage --json\`: ${err.message}`,
      });
    });

    child.on("close", (code) => {
      if (code === 0) {
        finish(parseAntigravityUsageOutput(stdout, checkedAt));
        return;
      }
      if (/please sign in|not (?:logged|signed) in|unauthenticated/i.test(stderr)) {
        finish({
          status: "needs_auth",
          checkedAt,
          message: `Sign in with Google (\`${config.command} login\`) to view Antigravity quota limits.`,
        });
        return;
      }
      if (/unexpected argument "usage"|unknown command.*usage/i.test(stderr)) {
        finish({
          status: "outdated",
          checkedAt,
          message: `Update Antigravity CLI to 1.5.22 or newer (\`${config.command} update\`) to check quota usage.`,
        });
        return;
      }
      const detail = stderr.trim();
      finish({
        status: "error",
        checkedAt,
        message: detail
          ? `Could not read Antigravity limits (exit ${code ?? "unknown"}): ${detail.slice(0, 300)}`
          : `Could not read Antigravity limits (exit ${code ?? "unknown"}).`,
      });
    });
  });
}

function renderBar(remainingPercent: number, width = 12): string {
  const filled = Math.round((Math.max(0, Math.min(100, remainingPercent)) / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

/**
 * Formats Antigravity quota usage into clean Markdown for `/antigravity-usage`.
 */
export function formatAntigravityUsageMarkdown(result: AntigravityUsageResult): string {
  if (result.status !== "ready") {
    const extra = result.status === "unsupported" && result.docsUrl ? `\n\nDocs: ${result.docsUrl}` : "";
    return `Antigravity usage (${result.status}): ${result.message}${extra}`;
  }

  const lines: string[] = ["## Antigravity Quota Usage", ""];
  for (const group of result.groups) {
    lines.push(`### ${group.name}`);
    if (group.description) {
      lines.push(`_${group.description}_`);
    }
    lines.push("");
    lines.push("| Window | Remaining | Bar | Reset |");
    lines.push("| --- | --- | --- | --- |");
    for (const bucket of group.buckets) {
      const reset = bucket.resetTime ? `\`${bucket.resetTime}\`` : "—";
      lines.push(
        `| ${bucket.name} | **${bucket.remainingPercent}%** | \`${renderBar(bucket.remainingPercent)}\` | ${reset} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}
