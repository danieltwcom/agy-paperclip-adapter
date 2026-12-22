/**
 * Shared Google-account quota introspection and cooldown cache for `agy`.
 *
 * `agy --settings '{"modelProvider":""}' usage` reports tab-separated quota
 * buckets and exact ISO reset timestamps, e.g.:
 *
 *   Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-08T13:03:06Z
 *   Gemini Models\tFive Hour Limit Remaining\tdisabled\t
 *   Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-06T05:40:02Z
 *   Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t
 *
 * Caching this snapshot both in memory and on disk (`~/.agy-paperclip/quota-state.json`)
 * lets all Paperclip agents share one quota status without hammering `agy usage`
 * or repeatedly firing doomed Google-account runs while a weekly/5h limit is at 0%.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/adapter-utils";

import { AGY_ACCOUNT_SETTINGS_JSON } from "./config-env.js";
import { execAgyFile } from "./exec.js";
import { extractAgyDiagnosticText } from "./parse.js";


export type AgyQuotaBucket = "gemini" | "claude_gpt";

export interface AgyQuotaWindow {
  bucket: AgyQuotaBucket;
  label: string;
  remainingPct: number | null;
  disabled: boolean;
  resetAt: string | null;
}

export interface AgyBucketQuotaState {
  exhausted: boolean;
  remainingPct: number | null;
  resetAt: string | null;
  reason: string | null;
  checkedAt: number;
  /**
   * Set when a run that was allowed to use AI credits was still refused. Until
   * then the account is treated as empty even with credits turned on.
   */
  creditsEmptyUntil?: string | null;
}

export interface AgyQuotaSnapshot {
  checkedAt: number;
  buckets: Partial<Record<AgyQuotaBucket, AgyBucketQuotaState>>;
}

/** How long a non-exhausted quota reading stays cached before re-checking `agy usage`. */
export const HEALTHY_QUOTA_CACHE_TTL_MS = 2 * 60 * 1000;

/** Fallback cooldown duration when a runtime quota error provides no reset timestamp. */
export const DEFAULT_REACTIVE_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * Upper bound for a reset timestamp scraped from run output. The longest agy
 * account window is weekly, so anything further out is not a quota reset (it is
 * some other date that happened to be printed) and must not park every agent
 * on the paid API key.
 */
export const MAX_SCRAPED_RESET_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

const USAGE_PROBE_TIMEOUT_MS = 15_000;
const ISO_TIMESTAMP_RE = /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/;

let memorySnapshot: AgyQuotaSnapshot | null = null;
let inflightUsageProbe: Promise<AgyQuotaSnapshot | null> | null = null;

export function defaultQuotaStatePath(): string {
  const override = process.env.AGY_QUOTA_STATE_PATH?.trim();
  if (override && override.length > 0) return override;
  return path.join(os.homedir(), ".agy-paperclip", "quota-state.json");
}

/** Map an agy model id to the account quota bucket it draws from. */
export function classifyQuotaBucket(model: string): AgyQuotaBucket {
  const normalized = model.trim().toLowerCase();
  if (
    normalized.startsWith("claude") ||
    normalized.startsWith("gpt") ||
    normalized.startsWith("o1") ||
    normalized.startsWith("o3")
  ) {
    return "claude_gpt";
  }
  return "gemini";
}

export function formatQuotaBucketName(bucket: AgyQuotaBucket): string {
  return bucket === "claude_gpt" ? "Claude and GPT models" : "Gemini Models";
}

/**
 * Parse the tab-separated usage table: the `response` text inside
 * `agy usage --json` when its structured part is missing.
 */
export function parseAgyUsageOutput(stdout: string): AgyQuotaWindow[] {
  const windows: AgyQuotaWindow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || !rawLine.includes("\t")) continue;
    const parts = rawLine.split("\t");
    const rawBucket = (parts[0] ?? "").trim();
    const label = (parts[1] ?? "").trim();
    const rawStatus = (parts[2] ?? "").trim();
    const rawReset = (parts[3] ?? "").trim();
    if (!rawBucket || !label || !rawStatus) continue;

    let bucket: AgyQuotaBucket | null = null;
    if (/claude|gpt/i.test(rawBucket)) {
      bucket = "claude_gpt";
    } else if (/gemini/i.test(rawBucket)) {
      bucket = "gemini";
    }
    if (!bucket) continue;

    if (/^disabled$/i.test(rawStatus)) {
      windows.push({ bucket, label, remainingPct: null, disabled: true, resetAt: null });
      continue;
    }

    const pctMatch = rawStatus.match(/(\d+(?:\.\d+)?)\s*%/);
    const remainingPct = pctMatch ? Number(pctMatch[1]) : null;
    const resetAt = rawReset.length > 0 && Number.isFinite(Date.parse(rawReset)) ? rawReset : null;
    windows.push({
      bucket,
      label,
      remainingPct: remainingPct !== null && Number.isFinite(remainingPct) ? remainingPct : null,
      disabled: false,
      resetAt,
    });
  }
  return windows;
}

function classifyUsageGroup(name: string): AgyQuotaBucket | null {
  if (/claude|gpt/i.test(name)) return "claude_gpt";
  if (/gemini/i.test(name)) return "gemini";
  return null;
}

/**
 * Parse `agy usage --json` (agy 1.5.22+). The structured data lives under
 * `command.data.groups[].buckets[]` with `remaining_fraction` (0..1, may be the
 * integer 1) and an optional `reset_time` (absent for an unused bucket). When
 * the structured part is missing, the tab-separated `response` text is parsed
 * instead. Returns null when the output is not usage JSON at all.
 */
export function parseAgyUsageJson(stdout: string): AgyQuotaWindow[] | null {
  let doc: unknown = null;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      doc = JSON.parse(trimmed);
      break;
    } catch {
      // keep looking: agy may print a banner before the JSON line
    }
  }
  if (doc === null) {
    try {
      doc = JSON.parse(stdout.trim());
    } catch {
      return null;
    }
  }
  if (typeof doc !== "object" || doc === null) return null;
  const rec = doc as Record<string, unknown>;
  const command = rec.command as Record<string, unknown> | undefined;
  const data = command?.data as Record<string, unknown> | undefined;
  const groups = Array.isArray(data?.groups) ? (data!.groups as unknown[]) : null;

  if (groups) {
    const windows: AgyQuotaWindow[] = [];
    for (const groupRaw of groups) {
      if (typeof groupRaw !== "object" || groupRaw === null) continue;
      const group = groupRaw as Record<string, unknown>;
      const bucket = classifyUsageGroup(typeof group.name === "string" ? group.name : "");
      if (!bucket || !Array.isArray(group.buckets)) continue;
      for (const entryRaw of group.buckets) {
        if (typeof entryRaw !== "object" || entryRaw === null) continue;
        const entry = entryRaw as Record<string, unknown>;
        const label =
          (typeof entry.name === "string" && entry.name.trim()) ||
          (typeof entry.window === "string" && entry.window.trim()) ||
          (typeof entry.id === "string" && entry.id.trim()) ||
          "Limit";
        const disabled = entry.disabled === true || entry.enabled === false;
        const fraction =
          typeof entry.remaining_fraction === "number" && Number.isFinite(entry.remaining_fraction)
            ? entry.remaining_fraction
            : null;
        const resetRaw = typeof entry.reset_time === "string" ? entry.reset_time.trim() : "";
        windows.push({
          bucket,
          label,
          remainingPct:
            disabled || fraction === null
              ? null
              : Math.max(0, Math.min(100, Math.round(fraction * 1000) / 10)),
          disabled,
          resetAt: resetRaw && Number.isFinite(Date.parse(resetRaw)) ? resetRaw : null,
        });
      }
    }
    return windows;
  }

  if (typeof rec.response === "string") return parseAgyUsageOutput(rec.response);
  return null;
}

/**
 * Read account quota windows with `agy usage --json` (agy 1.5.22+). There is no
 * fallback to the text table: on an older agy the probe fails and callers
 * treat the quota as unknown, instead of paying a second `agy usage` start.
 */
export async function readAgyUsageWindows(opts: {
  command: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<AgyQuotaWindow[]> {
  const { stdout } = await execAgyFile(
    opts.command,
    ["--settings", AGY_ACCOUNT_SETTINGS_JSON, "usage", "--json"],
    { env: opts.env, timeout: opts.timeoutMs, maxBuffer: 1024 * 1024 },
  );
  return parseAgyUsageJson(stdout) ?? [];
}

/**
 * Collapse parsed windows into a per-bucket quota snapshot.
 * Disabled windows are ignored; any enabled window at 0% marks the bucket exhausted.
 */
export function summarizeQuotaWindows(
  windows: AgyQuotaWindow[],
  checkedAt = Date.now(),
): AgyQuotaSnapshot {
  const byBucket = new Map<AgyQuotaBucket, AgyQuotaWindow[]>();
  for (const win of windows) {
    const list = byBucket.get(win.bucket) ?? [];
    list.push(win);
    byBucket.set(win.bucket, list);
  }

  const buckets: Partial<Record<AgyQuotaBucket, AgyBucketQuotaState>> = {};
  for (const [bucket, list] of byBucket.entries()) {
    const enabled = list.filter((w) => !w.disabled && w.remainingPct !== null);
    if (enabled.length === 0) continue;

    const exhaustedWindows = enabled.filter((w) => (w.remainingPct ?? 1) <= 0);
    const exhausted = exhaustedWindows.length > 0;
    const remainingPct = Math.min(...enabled.map((w) => w.remainingPct as number));

    // The reported reset must belong to the window the percentage comes from:
    // when exhausted, the latest exhausted window's reset (all must clear);
    // otherwise the reset of the tightest window, not merely the soonest one.
    let resetAt: string | null = null;
    const resetCandidates = (exhausted ? exhaustedWindows : enabled.filter((w) => w.remainingPct === remainingPct))
      .map((w) => w.resetAt)
      .filter((r): r is string => r !== null);
    if (resetCandidates.length > 0) {
      resetCandidates.sort((a, b) => Date.parse(a) - Date.parse(b));
      resetAt = exhausted ? resetCandidates[resetCandidates.length - 1]! : resetCandidates[0]!;
    }

    const reason = exhausted
      ? `${formatQuotaBucketName(bucket)} ${exhaustedWindows[0]!.label} is 0%` +
        (resetAt ? ` (resets ${resetAt})` : "")
      : null;

    buckets[bucket] = {
      exhausted,
      remainingPct,
      resetAt,
      reason,
      checkedAt,
    };
  }

  return { checkedAt, buckets };
}

/** Extract an ISO-8601 reset timestamp from agy stderr/stdout if one is present. */
export function extractResetTimestampFromText(...texts: Array<string | null | undefined>): string | null {
  for (const text of texts) {
    if (!text) continue;
    const match = text.match(ISO_TIMESTAMP_RE);
    if (match && Number.isFinite(Date.parse(match[0]))) {
      return match[0];
    }
  }
  return null;
}

/**
 * Decide whether a cached bucket state is still valid at `now`.
 *
 * - Exhausted with a future `resetAt`: valid until `resetAt` arrives.
 * - Exhausted without a valid future `resetAt`: expires once `resetAt` has
 *   passed (so we immediately re-probe `agy usage`), or after `reactiveCooldownMs`
 *   if no `resetAt` was known.
 * - Healthy (not exhausted): valid for `healthyTtlMs`.
 */
export function isBucketStateFresh(
  state: AgyBucketQuotaState | undefined,
  now = Date.now(),
  opts?: { healthyTtlMs?: number; reactiveCooldownMs?: number },
): boolean {
  if (!state) return false;
  const healthyTtlMs = opts?.healthyTtlMs ?? HEALTHY_QUOTA_CACHE_TTL_MS;
  const reactiveCooldownMs = opts?.reactiveCooldownMs ?? DEFAULT_REACTIVE_COOLDOWN_MS;

  if (state.exhausted) {
    if (state.resetAt) {
      const resetMs = Date.parse(state.resetAt);
      if (Number.isFinite(resetMs)) {
        return now < resetMs;
      }
    }
    return now - state.checkedAt < reactiveCooldownMs;
  }

  return now - state.checkedAt < healthyTtlMs;
}

/**
 * Whether an account with AI credits turned on is worth trying although its
 * plan quota is used up. False only for a while after agy refused a run with
 * credits on: the balance was empty then, but it can be topped up at any time.
 */
export function creditsMayCoverExhaustion(state: AgyBucketQuotaState, now = Date.now()): boolean {
  const emptyUntil = state.creditsEmptyUntil ? Date.parse(state.creditsEmptyUntil) : Number.NaN;
  return !(Number.isFinite(emptyUntil) && now < emptyUntil);
}

async function readSnapshotFromDisk(stateFilePath: string): Promise<AgyQuotaSnapshot | null> {
  try {
    const raw = await fs.readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.checkedAt !== "number" || typeof record.buckets !== "object" || record.buckets === null) {
      return null;
    }
    return parsed as AgyQuotaSnapshot;
  } catch {
    return null;
  }
}

async function writeSnapshotToDisk(stateFilePath: string, snapshot: AgyQuotaSnapshot): Promise<void> {
  try {
    await fs.mkdir(path.dirname(stateFilePath), { recursive: true });
    const tmpPath = `${stateFilePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
    await fs.rename(tmpPath, stateFilePath);
  } catch {
    // Cache persistence is best-effort; never fail an agent run over disk cache errors.
  }
}

/** Account-plan probes never need the API key; keep it out of their env. */
function withoutGeminiApiKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.GEMINI_API_KEY === undefined) return env;
  const copy = { ...env };
  delete copy.GEMINI_API_KEY;
  return copy;
}

function mergeSnapshots(
  base: AgyQuotaSnapshot | null,
  incoming: AgyQuotaSnapshot,
): AgyQuotaSnapshot {
  const mergedBuckets: Partial<Record<AgyQuotaBucket, AgyBucketQuotaState>> = {
    ...(base?.buckets ?? {}),
  };
  for (const [bucket, state] of Object.entries(incoming.buckets) as Array<
    [AgyQuotaBucket, AgyBucketQuotaState | undefined]
  >) {
    if (!state) continue;
    const existing = mergedBuckets[bucket];
    if (!existing || state.checkedAt >= existing.checkedAt) {
      mergedBuckets[bucket] = state;
    }
  }
  return {
    checkedAt: Math.max(base?.checkedAt ?? 0, incoming.checkedAt),
    buckets: mergedBuckets,
  };
}

/**
 * Spawn `agy --settings '{"modelProvider":""}' usage` to inspect the Google
 * account's live remaining quota, regardless of `~/.gemini/antigravity-cli/settings.json`.
 */
export async function probeAccountUsage(opts: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<AgyQuotaSnapshot | null> {
  const command = opts.command?.trim() || "agy";
  try {
    const windows = await readAgyUsageWindows({
      command,
      env: withoutGeminiApiKey(opts.env ?? process.env),
      timeoutMs: opts.timeoutMs ?? USAGE_PROBE_TIMEOUT_MS,
    });
    if (windows.length === 0) return null;
    return summarizeQuotaWindows(windows, Date.now());
  } catch {
    return null;
  }
}

/**
 * Inspect whether the Google account quota bucket for `bucket` is currently
 * exhausted, using the shared memory + disk cache and deduplicating concurrent
 * `agy usage` probes.
 */
export async function checkAccountQuotaBucket(opts: {
  bucket: AgyQuotaBucket;
  command?: string;
  env?: NodeJS.ProcessEnv;
  stateFilePath?: string;
  now?: number;
  forceRefresh?: boolean;
  probeFn?: () => Promise<AgyQuotaSnapshot | null>;
}): Promise<AgyBucketQuotaState | null> {
  const now = opts.now ?? Date.now();
  const stateFilePath = opts.stateFilePath ?? defaultQuotaStatePath();
  const useDefaultCache = !opts.stateFilePath;

  if (!opts.forceRefresh) {
    const cachedMem = useDefaultCache ? memorySnapshot?.buckets[opts.bucket] : undefined;
    if (isBucketStateFresh(cachedMem, now)) {
      return cachedMem!;
    }
    const disk = await readSnapshotFromDisk(stateFilePath);
    if (disk) {
      if (useDefaultCache) {
        memorySnapshot = mergeSnapshots(memorySnapshot, disk);
      }
      const cachedDisk = disk.buckets[opts.bucket];
      if (isBucketStateFresh(cachedDisk, now)) {
        return cachedDisk!;
      }
    }
  }

  const runProbe = async (): Promise<AgyQuotaSnapshot | null> => {
    const fresh = opts.probeFn
      ? await opts.probeFn()
      : await probeAccountUsage({ command: opts.command, env: opts.env });
    if (!fresh) return null;
    const existingDisk = await readSnapshotFromDisk(stateFilePath);
    const merged = mergeSnapshots(useDefaultCache ? memorySnapshot ?? existingDisk : existingDisk, fresh);
    if (useDefaultCache) {
      memorySnapshot = merged;
    }
    await writeSnapshotToDisk(stateFilePath, merged);
    return merged;
  };

  let snapshot: AgyQuotaSnapshot | null;
  if (useDefaultCache && !opts.probeFn) {
    if (!inflightUsageProbe) {
      inflightUsageProbe = runProbe().finally(() => {
        inflightUsageProbe = null;
      });
    }
    snapshot = await inflightUsageProbe;
  } else {
    snapshot = await runProbe();
  }

  return snapshot?.buckets[opts.bucket] ?? null;
}

/**
 * The cached exhaustion state of one quota bucket, without probing agy.
 *
 * Returns the bucket only while it is recorded as exhausted and that record
 * is still current (before its reset time, or within the reactive cooldown
 * when no reset time is known). Used to refuse a run up front when fallback is
 * off: a run started into an empty account only fails, after agy's cold start
 * and Paperclip's prep. It never spawns `agy usage`, so a healthy or unknown
 * account costs nothing here.
 */
export async function peekExhaustedQuotaBucket(opts: {
  bucket: AgyQuotaBucket;
  stateFilePath?: string;
  now?: number;
}): Promise<AgyBucketQuotaState | null> {
  const now = opts.now ?? Date.now();
  const stateFilePath = opts.stateFilePath ?? defaultQuotaStatePath();
  const useDefaultCache = !opts.stateFilePath;
  const isCurrentExhaustion = (state: AgyBucketQuotaState | undefined): state is AgyBucketQuotaState =>
    !!state && state.exhausted && isBucketStateFresh(state, now);

  const cachedMem = useDefaultCache ? memorySnapshot?.buckets[opts.bucket] : undefined;
  if (cachedMem && isBucketStateFresh(cachedMem, now)) {
    return cachedMem.exhausted ? cachedMem : null;
  }
  const disk = await readSnapshotFromDisk(stateFilePath);
  if (!disk) return null;
  if (useDefaultCache) {
    memorySnapshot = mergeSnapshots(memorySnapshot, disk);
  }
  const cachedDisk = disk.buckets[opts.bucket];
  return isCurrentExhaustion(cachedDisk) ? cachedDisk : null;
}

/**
 * Reset time for a quota error seen in run output: a scraped timestamp when it
 * is in the future and within MAX_SCRAPED_RESET_MS, otherwise now + the default
 * 15-minute cooldown.
 */
export function resolveResetFromRunOutput(
  stdout: string | null | undefined,
  stderr: string | null | undefined,
  now = Date.now(),
): string {
  const scraped = extractResetTimestampFromText(stderr, extractAgyDiagnosticText(stdout));
  const scrapedMs = scraped ? Date.parse(scraped) : Number.NaN;
  return scraped && Number.isFinite(scrapedMs) && scrapedMs > now && scrapedMs - now <= MAX_SCRAPED_RESET_MS
    ? scraped
    : new Date(now + DEFAULT_REACTIVE_COOLDOWN_MS).toISOString();
}

/**
 * Default wait before retrying a run that hit a short-lived rate limit (429 /
 * RESOURCE_EXHAUSTED) while the account still had quota left.
 */
export const DEFAULT_RATE_LIMIT_RETRY_MS = 60 * 1000;
/** Bounds for a retry delay scraped from agy's diagnostics. */
const MIN_RATE_LIMIT_RETRY_MS = 5 * 1000;
const MAX_RATE_LIMIT_RETRY_MS = 15 * 60 * 1000;

const RETRY_DELAY_RES: RegExp[] = [
  // google.rpc.RetryInfo as JSON: "retryDelay": "20s" / "retryDelay":"1.5s"
  /retry[_\s-]?delay["'\s:=]*(\d+(?:\.\d+)?)\s*s\b/i,
  // Plain text: "retry in 20s", "retry after 30 seconds", "try again in 45s"
  /(?:retry|try\s+again)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i,
];

/**
 * Retry delay for a rate-limited run: the delay agy's own diagnostics ask for
 * (clamped to 5s..15min), otherwise one minute. Tool output and assistant text
 * are never read (see extractAgyDiagnosticText).
 */
export function resolveRateLimitRetryAt(
  stdout: string | null | undefined,
  stderr: string | null | undefined,
  now = Date.now(),
): string {
  let delayMs = DEFAULT_RATE_LIMIT_RETRY_MS;
  const diagnostics = [stderr ?? "", extractAgyDiagnosticText(stdout)];
  outer: for (const text of diagnostics) {
    for (const re of RETRY_DELAY_RES) {
      const match = text.match(re);
      const seconds = match ? Number(match[1]) : Number.NaN;
      if (Number.isFinite(seconds)) {
        delayMs = Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.max(MIN_RATE_LIMIT_RETRY_MS, Math.round(seconds * 1000)));
        break outer;
      }
    }
  }
  return new Date(now + delayMs).toISOString();
}

export interface RuntimeQuotaRecord extends AgyBucketQuotaState {
  /**
   * True when the run hit a 429 / rate limit but a live `agy usage` reading
   * shows the bucket still has quota. Nothing is recorded as exhausted then,
   * and `resetAt` is a short retry time, not a quota reset.
   */
  rateLimited: boolean;
}

/**
 * Record a reactive quota error observed during a Google-account run.
 *
 * Refreshes `agy usage` once (best-effort). That live reading decides what the
 * error was:
 *   - the bucket is at 0%: a real exhaustion, recorded with the authoritative
 *     reset time so every agent sees it;
 *   - the bucket still has quota: a short-lived rate limit (Google returns the
 *     same 429 / RESOURCE_EXHAUSTED for both). The healthy reading is cached,
 *     nothing is marked exhausted, and a short retry time is returned, so one
 *     throttled request does not park every agent on the paid API key;
 *   - no reading: treated as exhaustion with a scraped reset time or a
 *     15-minute cooldown, as before.
 */
export async function recordRuntimeQuotaExhaustion(opts: {
  bucket: AgyQuotaBucket;
  command?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: string | null;
  stderr?: string | null;
  /** The run could use AI credits, so its failure means those are used up too. */
  creditsEnabled?: boolean;
  stateFilePath?: string;
  now?: number;
  probeFn?: () => Promise<AgyQuotaSnapshot | null>;
}): Promise<RuntimeQuotaRecord> {
  const now = opts.now ?? Date.now();
  const stateFilePath = opts.stateFilePath ?? defaultQuotaStatePath();
  const useDefaultCache = !opts.stateFilePath;

  const probed = opts.probeFn
    ? await opts.probeFn()
    : await probeAccountUsage({ command: opts.command, env: opts.env, timeoutMs: 10_000 });
  const probedBucket = probed?.buckets[opts.bucket];

  if (
    probed &&
    probedBucket &&
    !probedBucket.exhausted &&
    typeof probedBucket.remainingPct === "number" &&
    probedBucket.remainingPct > 0
  ) {
    // Keep the healthy reading so the proactive check stays on the account.
    const existingDisk = await readSnapshotFromDisk(stateFilePath);
    const base = useDefaultCache ? memorySnapshot ?? existingDisk : existingDisk;
    const merged = mergeSnapshots(base, probed);
    if (useDefaultCache) memorySnapshot = merged;
    await writeSnapshotToDisk(stateFilePath, merged);
    const retryAt = resolveRateLimitRetryAt(opts.stdout, opts.stderr, now);
    return {
      ...probedBucket,
      exhausted: false,
      resetAt: retryAt,
      reason:
        `${formatQuotaBucketName(opts.bucket)} request was rate limited, ` +
        `but ${probedBucket.remainingPct}% of the quota is left (retry after ${retryAt})`,
      rateLimited: true,
    };
  }

  let resetAt: string | null = null;
  if (probedBucket?.exhausted && probedBucket.resetAt) {
    resetAt = probedBucket.resetAt;
  } else {
    resetAt = resolveResetFromRunOutput(opts.stdout, opts.stderr, now);
  }

  const state: AgyBucketQuotaState = {
    exhausted: true,
    remainingPct: 0,
    resetAt,
    reason:
      probedBucket?.exhausted && probedBucket.reason
        ? probedBucket.reason
        : `${formatQuotaBucketName(opts.bucket)} hit quota limit during run` +
          (resetAt ? ` (cooldown until ${resetAt})` : ""),
    checkedAt: now,
    ...(opts.creditsEnabled
      ? { creditsEmptyUntil: new Date(now + DEFAULT_REACTIVE_COOLDOWN_MS).toISOString() }
      : {}),
  };

  const existingDisk = await readSnapshotFromDisk(stateFilePath);
  const base = useDefaultCache ? memorySnapshot ?? existingDisk : existingDisk;
  const incoming: AgyQuotaSnapshot = {
    checkedAt: now,
    buckets: {
      ...(probed?.buckets ?? {}),
      [opts.bucket]: state,
    },
  };
  const merged = mergeSnapshots(base, incoming);
  if (useDefaultCache) {
    memorySnapshot = merged;
  }
  await writeSnapshotToDisk(stateFilePath, merged);
  return { ...state, rateLimited: false };
}

/** Reset in-memory quota cache (used in tests). */
export function clearMemoryQuotaCache(): void {
  memorySnapshot = null;
  inflightUsageProbe = null;
}

/**
 * Paperclip `ServerAdapterModule.getQuotaWindows()` integration — exposes live
 * Antigravity Google account quota windows directly to Paperclip's dashboard.
 */
export async function getAgyQuotaWindows(opts?: {
  command?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ProviderQuotaResult> {
  const command = opts?.command?.trim() || process.env.AGY_COMMAND?.trim() || "agy";
  try {
    const parsed = await readAgyUsageWindows({
      command,
      env: withoutGeminiApiKey(opts?.env ?? process.env),
      timeoutMs: USAGE_PROBE_TIMEOUT_MS,
    });
    const windows: QuotaWindow[] = parsed
      .filter((w) => !w.disabled && w.remainingPct !== null)
      .map((w) => ({
        label: `${formatQuotaBucketName(w.bucket)} — ${w.label}`,
        usedPercent: Math.max(0, Math.min(100, 100 - (w.remainingPct as number))),
        resetsAt: w.resetAt,
        valueLabel: `${w.remainingPct}% remaining`,
      }));
    return {
      provider: "google",
      source: "agy_usage",
      ok: true,
      windows,
    };
  } catch (err) {
    return {
      provider: "google",
      source: "agy_usage",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      windows: [],
    };
  }
}
