/**
 * Circuit breaker for repeated identical failures.
 *
 * Some failures repeat on every wake until a person changes something: a
 * missing API key, a command line agy cannot start (`spawn ENAMETOOLONG`), a
 * signed-out CLI. Paperclip wakes the agent again and again, and each wake
 * pays Paperclip's prep and agy's cold start only to fail the same way (about
 * 150 runs in the Dec 2-17 data).
 *
 * After `limit` consecutive failures with the same signature and the same
 * agent config, the next runs are refused without starting agy until a
 * backoff passes (5 minutes, doubling per further failure, at most 6 hours).
 * When the backoff passes one run is let through; success clears the streak.
 * Changing the agent's config (including its secrets) clears it too, because
 * the signature includes a hash of the config.
 *
 * Failures that already carry their own retry timing (quota, rate limits,
 * network, timeouts) or that a person caused (cancel) never count.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";

export const DEFAULT_REPEAT_FAILURE_LIMIT = 3;
export const REPEAT_FAILURE_BASE_BACKOFF_MS = 5 * 60 * 1000;
export const REPEAT_FAILURE_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const REPEAT_FAILURE_ERROR_CODE = "agy_repeated_failure";

/** Error codes that have their own retry timing or are not the agent's fault. */
const NOT_COUNTED_CODES = new Set([
  "cancelled",
  "agy_quota_exhausted",
  "agy_rate_limited",
  "agy_network_unavailable",
  "agy_print_timeout",
  "agy_interrupted",
  REPEAT_FAILURE_ERROR_CODE,
]);

export interface FailureStreak {
  signature: string;
  configHash: string;
  count: number;
  firstAt: number;
  lastAt: number;
  errorCode: string | null;
  /** First line of the error, for the refusal message. */
  errorSummary: string;
}

type StreakFile = Record<string, FailureStreak>;

export function defaultFailureStreaksPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_FAILURE_STREAKS_PATH?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".agy-paperclip", "failure-streaks.json");
}

/** Per-agent `repeatFailureLimit`, else `AGY_REPEAT_FAILURE_LIMIT`, else 3. 0 turns it off. */
export function resolveRepeatFailureLimit(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  for (const raw of [config.repeatFailureLimit, env.AGY_REPEAT_FAILURE_LIMIT]) {
    if (raw === undefined || raw === null || raw === "") continue;
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return DEFAULT_REPEAT_FAILURE_LIMIT;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Hash of the agent config. Only the hash is stored, never the config (it holds secrets). */
export function hashAgentConfig(config: Record<string, unknown>): string {
  return createHash("sha256").update(stableStringify(config)).digest("hex").slice(0, 32);
}

/**
 * Error text with run-specific noise removed, so the same failure on two runs
 * gets the same signature: ids, timestamps, paths under temp dirs and numbers.
 */
export function normalizeFailureText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" | ")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 400);
}

/** The signature of a failed result that counts toward the breaker, else null. */
export function failureSignature(result: AdapterExecutionResult): string | null {
  const failed =
    Boolean(result.errorMessage) || (result.exitCode !== null && result.exitCode !== undefined && result.exitCode !== 0);
  if (!failed) return null;
  if (result.timedOut) return null;
  if (result.errorCode && NOT_COUNTED_CODES.has(result.errorCode)) return null;
  if (result.errorFamily === "transient_upstream" || result.errorFamily === "provider_quota") return null;
  const text = normalizeFailureText(result.errorMessage ?? "");
  return `${result.errorCode ?? "error"}:${result.exitCode ?? "-"}:${text}`;
}

export function repeatFailureBackoffMs(count: number, limit: number): number {
  const over = Math.max(0, count - limit);
  return Math.min(REPEAT_FAILURE_BASE_BACKOFF_MS * 2 ** over, REPEAT_FAILURE_MAX_BACKOFF_MS);
}

async function readStreaks(filePath: string): Promise<StreakFile> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as StreakFile) : {};
  } catch {
    return {};
  }
}

async function writeStreaks(filePath: string, streaks: StreakFile): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(streaks, null, 2)}\n`, "utf8");
  await fs.rename(tmp, filePath);
}

export interface BreakerCheck {
  open: boolean;
  retryNotBefore: string | null;
  streak: FailureStreak | null;
}

/** Whether this agent's next run should be refused, and until when. */
export async function checkRepeatFailureBreaker(opts: {
  agentId: string;
  configHash: string;
  limit: number;
  now?: number;
  filePath?: string;
}): Promise<BreakerCheck> {
  if (opts.limit <= 0) return { open: false, retryNotBefore: null, streak: null };
  const now = opts.now ?? Date.now();
  const streaks = await readStreaks(opts.filePath ?? defaultFailureStreaksPath());
  const streak = streaks[opts.agentId] ?? null;
  if (!streak || streak.configHash !== opts.configHash || streak.count < opts.limit) {
    return { open: false, retryNotBefore: null, streak };
  }
  const reopenAt = streak.lastAt + repeatFailureBackoffMs(streak.count, opts.limit);
  if (now >= reopenAt) return { open: false, retryNotBefore: null, streak };
  return { open: true, retryNotBefore: new Date(reopenAt).toISOString(), streak };
}

/**
 * Record a run's outcome. A success clears the agent's streak; a counted
 * failure extends it (or starts a new one when the signature or config
 * changed); anything else leaves it alone.
 */
export async function recordRepeatFailureOutcome(opts: {
  agentId: string;
  configHash: string;
  result: AdapterExecutionResult;
  now?: number;
  filePath?: string;
}): Promise<FailureStreak | null> {
  const filePath = opts.filePath ?? defaultFailureStreaksPath();
  const now = opts.now ?? Date.now();
  const { result } = opts;
  const succeeded = !result.errorMessage && !result.timedOut && (result.exitCode ?? 0) === 0;
  const signature = failureSignature(result);
  if (!succeeded && !signature) return null;

  const streaks = await readStreaks(filePath);
  const current = streaks[opts.agentId];
  if (succeeded) {
    if (!current) return null;
    delete streaks[opts.agentId];
    await writeStreaks(filePath, streaks);
    return null;
  }
  const same = current && current.signature === signature && current.configHash === opts.configHash;
  const next: FailureStreak = same
    ? { ...current, count: current.count + 1, lastAt: now }
    : {
        signature: signature!,
        configHash: opts.configHash,
        count: 1,
        firstAt: now,
        lastAt: now,
        errorCode: result.errorCode ?? null,
        errorSummary: (result.errorMessage ?? "").split(/\r?\n/)[0]!.trim().slice(0, 200),
      };
  streaks[opts.agentId] = next;
  await writeStreaks(filePath, streaks);
  return next;
}
