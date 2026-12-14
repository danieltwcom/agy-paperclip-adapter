/**
 * Local loopback Gemini API proxy for strict 50%-off Low-Cost Modes:
 *
 *   - `flex`: injects `"serviceTier": "flex"` on `:streamGenerateContent` /
 *     `:generateContent` and streams SSE directly back to `agy`. Retries shed
 *     (`503`/`UNAVAILABLE`) turns with backoff; never escalates to Standard.
 *   - `batch`: coalesces concurrent turns across Paperclip agents targeting the
 *     same `(upstream, model, apiKey)` into a single `:batchGenerateContent`
 *     inline submission, polls until completion, and emits a single valid SSE
 *     `data: <GenerateContentResponse>\n\n` chunk (holding HTTP headers until
 *     completion because `agy`'s SSE parser rejects `: keep-alive` comments).
 *     Cancels orphaned jobs on abort/timeout; never escalates to Standard.
 *   - `auto`: starts every turn on `flex` (fast + preserves 95% implicit cache
 *     hits) and degrades to `batch` only if `flex` is persistently shed (`503`),
 *     staying strictly at 50% off throughout.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import type { AgyLowCostMode } from "./global-config.js";

export type ProxyActiveLowCostMode = Exclude<AgyLowCostMode, "off">;

export interface GeminiProxyLeaseOptions {
  mode: ProxyActiveLowCostMode;
  upstreamBaseUrl?: string;
  batchTurnTimeoutSec: number;
  batchCoalesceMs: number;
  flexMaxRetries: number;
  /** Injectable timings for deterministic fast tests. */
  flexRetryBaseMs?: number;
  batchPollIntervalsMs?: number[];
  batchJobsFilePath?: string;
  onLog?: (message: string) => void | Promise<void>;
}

export interface GeminiProxyStats {
  flexTurns: number;
  batchTurns: number;
  flexRetries: number;
  autoFallbacksToBatch: number;
  batchJobsSubmitted: number;
}

export interface GeminiProxyLease {
  baseUrl: string;
  mode: ProxyActiveLowCostMode;
  stats: GeminiProxyStats;
  close: () => Promise<void>;
}

interface ParsedGenRoute {
  apiVersion: string;
  model: string;
  method: "streamGenerateContent" | "generateContent";
  queryString: string;
  isSse: boolean;
}

interface PendingBatchItem {
  key: string;
  requestBody: Record<string, unknown>;
  isSse: boolean;
  /** True for non-SSE `:streamGenerateContent`, whose real response is a JSON array. */
  wrapInArray: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  resolve: (response: Record<string, unknown>) => void;
  reject: (err: BatchTurnError) => void;
  stats: GeminiProxyStats;
  onLog?: (message: string) => void | Promise<void>;
}

interface BatchJobRecord {
  name: string;
  model: string;
  state: string;
  requestCount: number;
  createdAt: string;
  updatedAt: string;
  /** Process that submitted and is polling the job. */
  pid?: number;
  /** Truncated sha256 of the API key (never the key itself), to match orphans to a key. */
  keyHash?: string;
  upstreamBaseUrl?: string;
  apiVersion?: string;
}

class BatchTurnError extends Error {
  readonly statusCode: number;
  readonly body: Record<string, unknown>;

  constructor(statusCode: number, message: string, status = "UNAVAILABLE") {
    super(message);
    this.statusCode = statusCode;
    this.body = { error: { code: statusCode, message, status } };
  }
}

const DEFAULT_UPSTREAM_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_POLL_INTERVALS_MS = [5_000, 10_000, 15_000, 30_000, 60_000];
const MAX_INLINE_BATCH_REQUESTS = 50;
const MAX_INLINE_BATCH_BYTES = 15 * 1024 * 1024;
const GEN_ROUTE_RE = /^\/(v1beta|v1)\/models\/([^/:]+):(streamGenerateContent|generateContent)(\?.*)?$/i;

const SUCCEEDED_STATES = new Set(["BATCH_STATE_SUCCEEDED", "JOB_STATE_SUCCEEDED"]);
const FAILED_STATES = new Set([
  "BATCH_STATE_FAILED",
  "JOB_STATE_FAILED",
  "BATCH_STATE_CANCELLED",
  "JOB_STATE_CANCELLED",
  "BATCH_STATE_EXPIRED",
  "JOB_STATE_EXPIRED",
]);

function defaultBatchJobsPath(): string {
  const override = process.env.AGY_BATCH_JOBS_PATH?.trim();
  if (override && override.length > 0) return override;
  return path.join(os.homedir(), ".agy-paperclip", "batch-jobs.json");
}

function parseGenRoute(rawUrl: string): ParsedGenRoute | null {
  const match = rawUrl.match(GEN_ROUTE_RE);
  if (!match) return null;
  const queryString = match[4] ?? "";
  const method = match[3] as "streamGenerateContent" | "generateContent";
  const isSse =
    method === "streamGenerateContent" &&
    /(?:^|[?&])alt=sse(?:&|$)/i.test(queryString);
  return {
    apiVersion: match[1]!,
    model: decodeURIComponent(match[2]!),
    method,
    queryString,
    isSse,
  };
}

function extractApiKey(req: http.IncomingMessage, rawUrl: string): string | null {
  const headerVal = req.headers["x-goog-api-key"];
  if (typeof headerVal === "string" && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  if (Array.isArray(headerVal) && headerVal[0]?.trim()) {
    return headerVal[0].trim();
  }
  try {
    const u = new URL(rawUrl, "http://127.0.0.1");
    const q = u.searchParams.get("key")?.trim();
    if (q) return q;
  } catch {
    // ignore malformed URL
  }
  return null;
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isSheddingStatus(status: number, bodyText: string): boolean {
  if (status === 503 || status === 504) return true;
  if (status === 429 && /overloaded|unavailable|shed|capacity|service.?tier/i.test(bodyText)) {
    return true;
  }
  return false;
}

/**
 * Extract the array of inline batch response entries from any of the Gemini
 * Batch API response envelopes.
 */
export function extractBatchInlinedResponses(
  pollJson: unknown,
): Array<{ metadata?: { key?: string }; response?: Record<string, unknown>; error?: Record<string, unknown> }> | null {
  if (typeof pollJson !== "object" || pollJson === null) return null;
  const root = pollJson as Record<string, unknown>;
  const response = root.response as Record<string, unknown> | undefined;
  const metadata = root.metadata as Record<string, unknown> | undefined;
  const dest = root.dest as Record<string, unknown> | undefined;

  const candidates: unknown[] = [
    (response?.inlinedResponses as Record<string, unknown> | undefined)?.inlinedResponses,
    (response?.inlined_responses as Record<string, unknown> | undefined)?.inlined_responses,
    response?.inlinedResponses,
    response?.inlined_responses,
    (dest?.inlinedResponses as Record<string, unknown> | undefined)?.inlinedResponses,
    dest?.inlinedResponses,
    (
      (metadata?.output as Record<string, unknown> | undefined)?.inlinedResponses as
        | Record<string, unknown>
        | undefined
    )?.inlinedResponses,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate as Array<{
        metadata?: { key?: string };
        response?: Record<string, unknown>;
        error?: Record<string, unknown>;
      }>;
    }
  }
  return null;
}

function readBatchState(pollJson: Record<string, unknown>): string {
  const metaState = (pollJson.metadata as Record<string, unknown> | undefined)?.state;
  if (typeof metaState === "string" && metaState.trim().length > 0) return metaState.trim();
  if (typeof pollJson.state === "string" && pollJson.state.trim().length > 0) {
    return pollJson.state.trim();
  }
  return "";
}

// ── Persistent batch job ledger (best-effort observability) ──────────────────
let jobLedgerLock: Promise<void> = Promise.resolve();

function updateBatchJobLedger(
  filePath: string,
  mutate: (jobs: Record<string, BatchJobRecord>) => void,
): Promise<void> {
  const next = jobLedgerLock.then(async () => {
    try {
      let current: Record<string, BatchJobRecord> = {};
      try {
        const raw = await fs.readFile(filePath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          current = parsed as Record<string, BatchJobRecord>;
        }
      } catch {
        // missing or corrupt file starts fresh
      }
      mutate(current);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(current, null, 2), "utf8");
      await fs.rename(tmp, filePath);
    } catch {
      // Best-effort ledger; never fail an agent turn on disk I/O
    }
  });
  jobLedgerLock = next.catch(() => undefined);
  return next;
}

// ── Orphaned batch job sweep ─────────────────────────────────────────────────
//
// The ledger used to be write-only: a job submitted by a Paperclip process that
// then crashed kept running (and billing) with nobody polling it. Now, the
// first time this process submits a batch for a given key, it cancels ledger
// entries for that key whose submitting process is gone. The key is needed to
// cancel, which is why the sweep runs lazily per key rather than at startup.

const sweptKeyHashes = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else.
    return (err as { code?: unknown } | null)?.code === "EPERM";
  }
}

export async function sweepOrphanedBatchJobs(params: {
  jobsFilePath: string;
  upstreamBaseUrl: string;
  apiKey: string;
  onLog?: (message: string) => void | Promise<void>;
  /** Injectable for tests. */
  isAlive?: (pid: number) => boolean;
}): Promise<string[]> {
  const keyHash = hashKey(params.apiKey);
  const isAlive = params.isAlive ?? isProcessAlive;
  let orphans: BatchJobRecord[] = [];
  try {
    const raw = await fs.readFile(params.jobsFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      orphans = Object.values(parsed as Record<string, BatchJobRecord>).filter(
        (job) =>
          job &&
          typeof job.name === "string" &&
          job.keyHash === keyHash &&
          (job.upstreamBaseUrl ?? params.upstreamBaseUrl) === params.upstreamBaseUrl &&
          typeof job.pid === "number" &&
          !isAlive(job.pid),
      );
    }
  } catch {
    return [];
  }
  const cancelled: string[] = [];
  for (const job of orphans) {
    await cancelBatchJobBestEffort(
      params.upstreamBaseUrl,
      job.apiVersion ?? "v1beta",
      job.name,
      params.apiKey,
    );
    cancelled.push(job.name);
  }
  if (cancelled.length > 0) {
    await updateBatchJobLedger(params.jobsFilePath, (jobs) => {
      for (const name of cancelled) delete jobs[name];
    });
    void params.onLog?.(
      `[paperclip] Cancelled ${cancelled.length} orphaned Gemini Batch API job(s) left by a previous Paperclip process: ${cancelled.join(", ")}.\n`,
    );
  }
  return cancelled;
}

// ── Cross-agent Batch Coalescer ──────────────────────────────────────────────
interface CoalesceBucket {
  upstreamBaseUrl: string;
  apiVersion: string;
  model: string;
  apiKey: string;
  coalesceMs: number;
  pollIntervalsMs: number[];
  jobsFilePath: string;
  items: PendingBatchItem[];
  approxBytes: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const coalesceBuckets = new Map<string, CoalesceBucket>();

function hashKey(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function enqueueCoalescedBatchRequest(params: {
  upstreamBaseUrl: string;
  apiVersion: string;
  model: string;
  apiKey: string;
  requestBody: Record<string, unknown>;
  isSse: boolean;
  wrapInArray: boolean;
  timeoutMs: number;
  coalesceMs: number;
  pollIntervalsMs: number[];
  jobsFilePath: string;
  signal: AbortSignal;
  stats: GeminiProxyStats;
  onLog?: (message: string) => void | Promise<void>;
}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      reject(new BatchTurnError(499, "Client disconnected before batch submission.", "CANCELLED"));
      return;
    }

    const bucketKey = `${params.upstreamBaseUrl}|${params.apiVersion}|${params.model}|${hashKey(params.apiKey)}|${params.jobsFilePath}`;
    let bucket = coalesceBuckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        upstreamBaseUrl: params.upstreamBaseUrl,
        apiVersion: params.apiVersion,
        model: params.model,
        apiKey: params.apiKey,
        coalesceMs: params.coalesceMs,
        pollIntervalsMs: params.pollIntervalsMs,
        jobsFilePath: params.jobsFilePath,
        items: [],
        approxBytes: 0,
        timer: null,
      };
      coalesceBuckets.set(bucketKey, bucket);
    }

    const cleanBody: Record<string, unknown> = { ...params.requestBody };
    delete cleanBody.serviceTier;
    delete cleanBody.service_tier;
    const itemBytes = Buffer.byteLength(JSON.stringify(cleanBody), "utf8");

    const item: PendingBatchItem = {
      key: `req-${bucket.items.length}-${crypto.randomBytes(3).toString("hex")}`,
      requestBody: cleanBody,
      isSse: params.isSse,
      wrapInArray: params.wrapInArray,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      resolve,
      reject,
      stats: params.stats,
      onLog: params.onLog,
    };

    bucket.items.push(item);
    bucket.approxBytes += itemBytes;

    const flush = () => {
      if (bucket!.timer) {
        clearTimeout(bucket!.timer);
        bucket!.timer = null;
      }
      coalesceBuckets.delete(bucketKey);
      const batchItems = bucket!.items.filter((entry) => !entry.signal.aborted);
      const abortedItems = bucket!.items.filter((entry) => entry.signal.aborted);
      for (const aborted of abortedItems) {
        aborted.reject(new BatchTurnError(499, "Client disconnected before batch submission.", "CANCELLED"));
      }
      if (batchItems.length === 0) return;
      void executeCoalescedBatchJob(bucket!, batchItems);
    };

    if (
      params.coalesceMs <= 0 ||
      bucket.items.length >= MAX_INLINE_BATCH_REQUESTS ||
      bucket.approxBytes >= MAX_INLINE_BATCH_BYTES
    ) {
      flush();
    } else if (!bucket.timer) {
      bucket.timer = setTimeout(flush, params.coalesceMs);
    }
  });
}

async function cancelBatchJobBestEffort(
  upstreamBaseUrl: string,
  apiVersion: string,
  batchName: string,
  apiKey: string,
): Promise<void> {
  try {
    await fetch(`${upstreamBaseUrl}/${apiVersion}/${batchName}:cancel`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey },
    });
  } catch {
    // Best-effort cancellation
  }
}

async function executeCoalescedBatchJob(
  bucket: CoalesceBucket,
  items: PendingBatchItem[],
): Promise<void> {
  const { upstreamBaseUrl, apiVersion, model, apiKey, pollIntervalsMs, jobsFilePath } = bucket;
  const keyHash = hashKey(apiKey);
  if (!sweptKeyHashes.has(keyHash)) {
    sweptKeyHashes.add(keyHash);
    const firstLog = items.find((item) => item.onLog)?.onLog;
    await sweepOrphanedBatchJobs({ jobsFilePath, upstreamBaseUrl, apiKey, onLog: firstLog });
  }
  const createUrl = `${upstreamBaseUrl}/${apiVersion}/models/${encodeURIComponent(model)}:batchGenerateContent`;
  const payload = {
    batch: {
      display_name: `paperclip-agy-${Date.now()}-${items.length}req`,
      input_config: {
        requests: {
          requests: items.map((item) => ({
            request: item.requestBody,
            metadata: { key: item.key },
          })),
        },
      },
    },
  };

  let batchName = "";
  try {
    const createRes = await fetch(createUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
    });

    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => "");
      let message = `Gemini Batch API creation failed (HTTP ${createRes.status})`;
      try {
        const parsed = JSON.parse(errText) as { error?: { message?: string } };
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        if (errText.trim()) message = `${message}: ${errText.trim().slice(0, 300)}`;
      }
      const err = new BatchTurnError(createRes.status, message);
      for (const item of items) item.reject(err);
      return;
    }

    const created = (await createRes.json()) as Record<string, unknown>;
    batchName = typeof created.name === "string" ? created.name.trim() : "";
    if (!batchName) {
      const err = new BatchTurnError(502, "Gemini Batch API returned a job with no resource name.");
      for (const item of items) item.reject(err);
      return;
    }

    const uniqueStats = new Set(items.map((i) => i.stats));
    for (const s of uniqueStats) s.batchJobsSubmitted += 1;

    const nowIso = new Date().toISOString();
    await updateBatchJobLedger(jobsFilePath, (jobs) => {
      jobs[batchName] = {
        name: batchName,
        model,
        state: readBatchState(created) || "BATCH_STATE_PENDING",
        requestCount: items.length,
        createdAt: nowIso,
        updatedAt: nowIso,
        pid: process.pid,
        keyHash,
        upstreamBaseUrl,
        apiVersion,
      };
    });

    const notifiedLogs = new Set<(msg: string) => void | Promise<void>>();
    for (const item of items) {
      if (item.onLog && !notifiedLogs.has(item.onLog)) {
        notifiedLogs.add(item.onLog);
        void item.onLog(
          `[paperclip] Submitted Gemini Batch API job ${batchName} (${items.length} request${items.length === 1 ? "" : "s"}, model=${model}).\n`,
        );
      }
    }

    const startedAt = Date.now();
    const maxTimeoutMs = Math.max(...items.map((item) => item.timeoutMs));
    let pollAttempt = 0;

    // Enforce individual caller timeouts so faster-timeout agents don't hang
    const settledItems = new Set<PendingBatchItem>();
    const perItemTimers = items.map((item) => {
      const timer = setTimeout(() => {
        if (settledItems.has(item)) return;
        settledItems.add(item);
        item.reject(
          new BatchTurnError(
            504,
            `Gemini Batch API job ${batchName} exceeded per-turn wait cap (${Math.round(item.timeoutMs / 1000)}s); strictly staying at 50% off without escalating to Standard pricing.`,
            "DEADLINE_EXCEEDED",
          ),
        );
      }, item.timeoutMs);
      return { item, timer };
    });

    try {
      while (true) {
        const activeItems = items.filter((item) => !settledItems.has(item) && !item.signal.aborted);
        if (activeItems.length === 0) {
          await cancelBatchJobBestEffort(upstreamBaseUrl, apiVersion, batchName, apiKey);
          return;
        }

        const waitMs =
          pollIntervalsMs[Math.min(pollAttempt, pollIntervalsMs.length - 1)] ?? 15_000;
        pollAttempt += 1;
        // Sleep in short slices so a job whose callers all went away is
        // cancelled promptly instead of after up to a full poll interval.
        const wakeAt = Date.now() + waitMs;
        while (Date.now() < wakeAt) {
          await sleepAbortable(Math.min(1_000, wakeAt - Date.now()));
          if (!items.some((item) => !settledItems.has(item) && !item.signal.aborted)) break;
        }

        const stillActive = items.filter((item) => !settledItems.has(item) && !item.signal.aborted);
        if (stillActive.length === 0) {
          await cancelBatchJobBestEffort(upstreamBaseUrl, apiVersion, batchName, apiKey);
          return;
        }

        if (Date.now() - startedAt > maxTimeoutMs + 5_000) {
          await cancelBatchJobBestEffort(upstreamBaseUrl, apiVersion, batchName, apiKey);
          return;
        }

        // A network blip or a garbled body while polling is transient: the job
        // is still running upstream, so keep polling until the deadline rather
        // than abandoning (and still paying for) it.
        let pollRes: Response;
        try {
          pollRes = await fetch(`${upstreamBaseUrl}/${apiVersion}/${batchName}`, {
            headers: { "x-goog-api-key": apiKey },
          });
        } catch {
          continue;
        }
        if (!pollRes.ok) {
          // Transient polling error (e.g. 500/503): continue polling until deadline
          if (pollRes.status >= 500 || pollRes.status === 429) continue;
          const errText = await pollRes.text().catch(() => "");
          const err = new BatchTurnError(
            pollRes.status,
            `Gemini Batch API poll failed (HTTP ${pollRes.status}): ${errText.slice(0, 240)}`,
          );
          for (const item of stillActive) {
            settledItems.add(item);
            item.reject(err);
          }
          return;
        }

        let pollJson: Record<string, unknown>;
        try {
          pollJson = (await pollRes.json()) as Record<string, unknown>;
        } catch {
          continue;
        }
        const state = readBatchState(pollJson);
        const isDone = pollJson.done === true || SUCCEEDED_STATES.has(state) || FAILED_STATES.has(state);

        await updateBatchJobLedger(jobsFilePath, (jobs) => {
          if (jobs[batchName]) {
            jobs[batchName]!.state = state || (isDone ? "DONE" : jobs[batchName]!.state);
            jobs[batchName]!.updatedAt = new Date().toISOString();
          }
        });

        if (!isDone) continue;

        if (pollJson.error || FAILED_STATES.has(state)) {
          const errObj = pollJson.error as { code?: number; message?: string } | undefined;
          const err = new BatchTurnError(
            503,
            errObj?.message || `Gemini Batch API job ${batchName} finished with state ${state || "FAILED"}.`,
          );
          for (const item of stillActive) {
            settledItems.add(item);
            item.reject(err);
          }
          return;
        }

        const responses = extractBatchInlinedResponses(pollJson);
        if (!responses || responses.length === 0) {
          const err = new BatchTurnError(
            502,
            `Gemini Batch API job ${batchName} succeeded but returned no inlinedResponses.`,
          );
          for (const item of stillActive) {
            settledItems.add(item);
            item.reject(err);
          }
          return;
        }

        const byKey = new Map<
          string,
          { response?: Record<string, unknown>; error?: Record<string, unknown> }
        >();
        for (const entry of responses) {
          const k = entry.metadata?.key;
          if (typeof k === "string" && k.length > 0) {
            byKey.set(k, entry);
          }
        }

        await updateBatchJobLedger(jobsFilePath, (jobs) => {
          delete jobs[batchName];
        });

        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx]!;
          if (settledItems.has(item)) continue;
          settledItems.add(item);
          if (item.signal.aborted) {
            item.reject(new BatchTurnError(499, "Client disconnected.", "CANCELLED"));
            continue;
          }
          const matched = byKey.get(item.key) ?? responses[idx];
          if (!matched) {
            item.reject(
              new BatchTurnError(502, `No matching batch response found for request ${item.key}.`),
            );
            continue;
          }
          if (matched.error) {
            const msg =
              typeof matched.error.message === "string"
                ? matched.error.message
                : `Batch item ${item.key} failed.`;
            const code = typeof matched.error.code === "number" ? matched.error.code : 500;
            item.reject(new BatchTurnError(code >= 400 && code < 600 ? code : 500, msg));
            continue;
          }
          if (!matched.response) {
            item.reject(
              new BatchTurnError(502, `Batch item ${item.key} contained neither response nor error.`),
            );
            continue;
          }
          item.stats.batchTurns += 1;
          item.resolve(matched.response);
        }
        return;
      }
    } finally {
      for (const { timer } of perItemTimers) clearTimeout(timer);
      if (batchName) {
        await updateBatchJobLedger(jobsFilePath, (jobs) => {
          delete jobs[batchName];
        });
      }
    }
  } catch (err) {
    // Anything unexpected after submission: cancel the job so it does not keep
    // running (and billing) with no one waiting for it.
    if (batchName) {
      await cancelBatchJobBestEffort(upstreamBaseUrl, apiVersion, batchName, apiKey);
    }
    const wrapped =
      err instanceof BatchTurnError
        ? err
        : new BatchTurnError(502, err instanceof Error ? err.message : String(err));
    for (const item of items) item.reject(wrapped);
  }
}

// ── Flex Execution (strict 50%-off streaming) ────────────────────────────────

async function executeFlexRequest(params: {
  upstreamBaseUrl: string;
  rawUrl: string;
  reqHeaders: http.IncomingHttpHeaders;
  requestBody: Record<string, unknown>;
  maxRetries: number;
  retryBaseMs: number;
  signal: AbortSignal;
  stats: GeminiProxyStats;
  onLog?: (message: string) => void | Promise<void>;
}): Promise<{ ok: true; response: Response } | { ok: false; shed: boolean; status: number; bodyText: string; contentType: string }> {
  const flexBody = JSON.stringify({
    ...params.requestBody,
    serviceTier: "flex",
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  for (const name of ["x-goog-api-key", "x-goog-api-client", "accept"]) {
    const val = params.reqHeaders[name];
    if (typeof val === "string" && val.length > 0) headers[name] = val;
    else if (Array.isArray(val) && val[0]) headers[name] = val[0];
  }

  let lastStatus = 503;
  let lastBodyText = JSON.stringify({
    error: { code: 503, message: "Flex tier unavailable.", status: "UNAVAILABLE" },
  });
  let lastContentType = "application/json";

  for (let attempt = 0; attempt <= params.maxRetries; attempt += 1) {
    if (params.signal.aborted) {
      return {
        ok: false,
        shed: false,
        status: 499,
        bodyText: JSON.stringify({ error: { code: 499, message: "Aborted", status: "CANCELLED" } }),
        contentType: "application/json",
      };
    }

    let upstreamRes: Response | null = null;
    try {
      upstreamRes = await fetch(`${params.upstreamBaseUrl}${params.rawUrl}`, {
        method: "POST",
        headers,
        body: flexBody,
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal.aborted) throw err;
      // Connection-level failure: retry it like a shed request (still Flex).
      lastStatus = 503;
      lastContentType = "application/json";
      lastBodyText = JSON.stringify({
        error: {
          code: 503,
          message: `Flex request failed: ${err instanceof Error ? err.message : String(err)}`,
          status: "UNAVAILABLE",
        },
      });
    }

    if (upstreamRes?.ok) {
      params.stats.flexTurns += 1;
      return { ok: true, response: upstreamRes };
    }

    if (upstreamRes) {
      lastStatus = upstreamRes.status;
      lastContentType = upstreamRes.headers.get("content-type") || "application/json";
      lastBodyText = await upstreamRes.text().catch(() => "");
    }

    const shed = upstreamRes === null || isSheddingStatus(lastStatus, lastBodyText);
    if (!shed) {
      return {
        ok: false,
        shed: false,
        status: lastStatus,
        bodyText: lastBodyText,
        contentType: lastContentType,
      };
    }

    if (attempt < params.maxRetries) {
      params.stats.flexRetries += 1;
      const delayMs = Math.min(30_000, params.retryBaseMs * Math.pow(2, attempt));
      void params.onLog?.(
        `[paperclip] Gemini Flex tier shed request (HTTP ${lastStatus}); retrying Flex (attempt ${attempt + 1}/${params.maxRetries}) in ${Math.round(delayMs / 1000)}s (staying strictly at 50% off).\n`,
      );
      const stillAlive = await sleepAbortable(delayMs, params.signal);
      if (!stillAlive) {
        return {
          ok: false,
          shed: false,
          status: 499,
          bodyText: JSON.stringify({ error: { code: 499, message: "Aborted", status: "CANCELLED" } }),
          contentType: "application/json",
        };
      }
    } else {
      return {
        ok: false,
        shed: true,
        status: lastStatus,
        bodyText: lastBodyText,
        contentType: lastContentType,
      };
    }
  }

  return {
    ok: false,
    shed: true,
    status: lastStatus,
    bodyText: lastBodyText,
    contentType: lastContentType,
  };
}

async function pipeFetchResponseToHttp(upstreamRes: Response, res: http.ServerResponse): Promise<void> {
  const ct = upstreamRes.headers.get("content-type") || "application/json";
  res.writeHead(upstreamRes.status, {
    "Content-Type": ct,
    "Cache-Control": "no-cache",
  });
  if (!upstreamRes.body) {
    res.end();
    return;
  }
  const reader = upstreamRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        res.write(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded) res.end();
  }
}

function sendSynthesizedGeminiResponse(
  res: http.ServerResponse,
  isSse: boolean,
  genResponse: Record<string, unknown>,
  wrapInArray = false,
): void {
  if (res.writableEnded || res.headersSent) return;
  if (isSse) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    res.write(`data: ${JSON.stringify(genResponse)}\n\n`);
    res.end();
  } else {
    res.writeHead(200, { "Content-Type": "application/json" });
    // Non-SSE `:streamGenerateContent` returns a JSON array of chunks.
    res.end(JSON.stringify(wrapInArray ? [genResponse] : genResponse));
  }
}

/**
 * Start a dedicated loopback proxy on `127.0.0.1:0` for one `agy` execution.
 * Multiple concurrent proxies share the global `coalesceBuckets` map so
 * simultaneous `batch` (or `auto` downgraded to `batch`) turns across agents
 * automatically coalesce into a single `:batchGenerateContent` API call.
 */
export async function startGeminiLowCostProxy(
  options: GeminiProxyLeaseOptions,
): Promise<GeminiProxyLease> {
  const upstreamBaseUrl = (options.upstreamBaseUrl?.trim() || DEFAULT_UPSTREAM_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const retryBaseMs = options.flexRetryBaseMs ?? 2_000;
  const pollIntervalsMs = options.batchPollIntervalsMs ?? DEFAULT_POLL_INTERVALS_MS;
  const jobsFilePath = options.batchJobsFilePath ?? defaultBatchJobsPath();
  const stats: GeminiProxyStats = {
    flexTurns: 0,
    batchTurns: 0,
    flexRetries: 0,
    autoFallbacksToBatch: 0,
    batchJobsSubmitted: 0,
  };

  const activeControllers = new Set<AbortController>();

  const server = http.createServer(async (req, res) => {
    req.socket?.setTimeout(0);
    const controller = new AbortController();
    activeControllers.add(controller);
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
      activeControllers.delete(controller);
    });

    try {
      const rawUrl = req.url ?? "/";
      const method = (req.method ?? "GET").toUpperCase();
      const bodyBuf = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
      const parsedRoute = method === "POST" ? parseGenRoute(rawUrl) : null;

      // Pass non-generation calls (e.g. GET /v1beta/models, countTokens) straight through.
      if (!parsedRoute) {
        const passHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (k === "host" || k === "content-length" || k === "connection") continue;
          if (typeof v === "string") passHeaders[k] = v;
          else if (Array.isArray(v) && v[0]) passHeaders[k] = v[0];
        }
        const upstream = await fetch(`${upstreamBaseUrl}${rawUrl}`, {
          method,
          headers: passHeaders,
          body: bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
          signal: controller.signal,
        });
        await pipeFetchResponseToHttp(upstream, res);
        return;
      }

      let requestBody: Record<string, unknown>;
      try {
        const parsed = JSON.parse(bodyBuf.toString("utf8")) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Request body must be a JSON object");
        }
        requestBody = parsed as Record<string, unknown>;
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: err instanceof Error ? err.message : "Invalid JSON body",
              status: "INVALID_ARGUMENT",
            },
          }),
        );
        return;
      }

      const apiKey = extractApiKey(req, rawUrl);

      const runBatch = async () => {
        if (!apiKey) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: 401,
                message: "Missing GEMINI_API_KEY header for Gemini Batch API.",
                status: "UNAUTHENTICATED",
              },
            }),
          );
          return;
        }
        try {
          const genResponse = await enqueueCoalescedBatchRequest({
            upstreamBaseUrl,
            apiVersion: parsedRoute.apiVersion,
            model: parsedRoute.model,
            apiKey,
            requestBody,
            isSse: parsedRoute.isSse,
            wrapInArray: parsedRoute.method === "streamGenerateContent" && !parsedRoute.isSse,
            timeoutMs: Math.max(1_000, options.batchTurnTimeoutSec * 1000),
            coalesceMs: options.batchCoalesceMs,
            pollIntervalsMs,
            jobsFilePath,
            signal: controller.signal,
            stats,
            onLog: options.onLog,
          });
          sendSynthesizedGeminiResponse(
            res,
            parsedRoute.isSse,
            genResponse,
            parsedRoute.method === "streamGenerateContent" && !parsedRoute.isSse,
          );
        } catch (err) {
          if (res.writableEnded || res.headersSent) return;
          if (err instanceof BatchTurnError) {
            res.writeHead(err.statusCode, { "Content-Type": "application/json" });
            res.end(JSON.stringify(err.body));
          } else {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: 502,
                  message: err instanceof Error ? err.message : String(err),
                  status: "UNAVAILABLE",
                },
              }),
            );
          }
        }
      };

      if (options.mode === "batch") {
        await runBatch();
        return;
      }

      // Both "flex" and "auto" run Flex first (50% off streaming)
      const flexResult = await executeFlexRequest({
        upstreamBaseUrl,
        rawUrl,
        reqHeaders: req.headers,
        requestBody,
        maxRetries: options.flexMaxRetries,
        retryBaseMs,
        signal: controller.signal,
        stats,
        onLog: options.onLog,
      });

      if (flexResult.ok) {
        await pipeFetchResponseToHttp(flexResult.response, res);
        return;
      }

      // In "auto" mode, persistent Flex shedding degrades to Batch API (still 50% off!)
      if (options.mode === "auto" && flexResult.shed && !controller.signal.aborted) {
        stats.autoFallbacksToBatch += 1;
        void options.onLog?.(
          `[paperclip] Gemini Flex tier remained shed after ${options.flexMaxRetries} retries; routing turn to Gemini Batch API (staying strictly at 50% off).\n`,
        );
        await runBatch();
        return;
      }

      if (!res.writableEnded && !res.headersSent) {
        res.writeHead(flexResult.status, { "Content-Type": flexResult.contentType });
        res.end(flexResult.bodyText);
      }
    } catch (err) {
      if (res.headersSent) {
        // Mid-stream failure: the status line is gone, so just end the stream.
        if (!res.writableEnded) res.destroy();
      } else if (!res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: 502,
              message: err instanceof Error ? err.message : String(err),
              status: "UNAVAILABLE",
            },
          }),
        );
      }
    } finally {
      activeControllers.delete(controller);
    }
  });

  // Disable Node HTTP server default 5-minute request timeout so long Flex/Batch turns never drop
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind local Gemini proxy address.");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    mode: options.mode,
    stats,
    close: async () => {
      for (const ctrl of activeControllers) ctrl.abort();
      activeControllers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await jobLedgerLock;
    },
  };
}
