/**
 * Pure helpers that turn one agy attempt into Paperclip result fields. Kept
 * out of execute.ts so they can be unit-tested without spawning processes.
 */

import type { UsageSummary } from "@paperclipai/adapter-utils";
import {
  readPaperclipIssueWorkModeFromContext,
  stringifyPaperclipWakePayload,
} from "@paperclipai/adapter-utils/server-utils";

import type { AgyAuthMode } from "./config-env.js";
import type { GeminiProxyStats } from "./gemini-proxy.js";
import type { AgyParsedStream } from "./parse.js";

/** First non-empty trimmed line, or null (never ""), so `??` chains fall through. */
export function firstNonEmptyLine(text: string | null | undefined): string | null {
  if (!text) return null;
  const line = text
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line && line.length > 0 ? line : null;
}

/**
 * Human-readable failure message for a failed attempt. Always returns a
 * non-empty string so a failed run never reaches Paperclip with no message.
 */
export function describeAttemptFailure(input: {
  parsedErrorMessage: string | null;
  stderr: string;
  missingResult: boolean;
  exitCode: number | null;
}): string {
  return (
    input.parsedErrorMessage?.trim() ||
    firstNonEmptyLine(input.stderr) ||
    (input.missingResult
      ? "agy exited without emitting a result event; the stream-json output was truncated."
      : `agy exited with code ${input.exitCode ?? -1}`)
  );
}

/**
 * Service tier to report for pricing. Based only on what the low-cost proxy
 * actually served: configuring flex/batch does not by itself make a run
 * cheaper (the proxy can be skipped on remote targets, or a run can fail
 * before any model call). Mixed runs report the tier that served more turns.
 */
export function resolveReportedServiceTier(
  authMode: AgyAuthMode,
  proxyStats: GeminiProxyStats | null,
): string | undefined {
  if (authMode !== "gemini") return undefined;
  if (!proxyStats) return "standard";
  const { flexTurns, batchTurns } = proxyStats;
  if (flexTurns === 0 && batchTurns === 0) return "standard";
  return batchTurns > flexTurns ? "batch" : "flex";
}

/** Add two usage summaries (either may be undefined). */
export function addUsage(
  a: UsageSummary | undefined,
  b: UsageSummary | undefined,
): UsageSummary | undefined {
  if (!a) return b;
  if (!b) return a;
  const sum: UsageSummary = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  if (typeof a.cachedInputTokens === "number" || typeof b.cachedInputTokens === "number") {
    sum.cachedInputTokens = (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0);
  }
  return sum;
}

/**
 * Copy the wake/issue identifiers from the run context into the child env so a
 * shell inside agy can call the Paperclip API for the right issue.
 */
function readUsageTotals(raw: unknown): UsageSummary | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const num = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const inputTokens = num(rec.inputTokens);
  const outputTokens = num(rec.outputTokens);
  if (inputTokens === null || outputTokens === null) return null;
  const cached = num(rec.cachedInputTokens);
  return { inputTokens, outputTokens, ...(cached !== null ? { cachedInputTokens: cached } : {}) };
}

export interface ResolvedRunUsage {
  /** Usage for this invocation only. */
  usage: UsageSummary | undefined;
  /** agy's running total for the conversation after this run, when known. */
  conversationUsage: UsageSummary | null;
  basis: "result" | "result_minus_baseline" | "steps";
}

/**
 * Work out one invocation's own usage.
 *
 * On a fresh conversation agy's result event totals the invocation, so it is
 * used as is. On a resumed conversation the result event is a running total for
 * the whole conversation (observed on agy 1.5.30: each resumed result minus the
 * previous one equals that run's summed step usage exactly), so the per-run
 * figure is the result minus the total stored after the previous run, or, when
 * no usable baseline is stored, the sum of this run's steps.
 */
export function resolveRunUsage(input: {
  resumed: boolean;
  resultUsage: UsageSummary | undefined;
  stepUsage: UsageSummary | undefined;
  baseline: unknown;
}): ResolvedRunUsage {
  const { resultUsage, stepUsage } = input;
  if (!input.resumed) {
    return {
      usage: resultUsage ?? stepUsage,
      conversationUsage: resultUsage ?? stepUsage ?? null,
      basis: resultUsage ? "result" : "steps",
    };
  }
  const baseline = readUsageTotals(input.baseline);
  if (resultUsage && baseline) {
    const input_ = resultUsage.inputTokens - baseline.inputTokens;
    const output = resultUsage.outputTokens - baseline.outputTokens;
    const cachedNow = resultUsage.cachedInputTokens;
    const cached = typeof cachedNow === "number" ? cachedNow - (baseline.cachedInputTokens ?? 0) : null;
    if (input_ >= 0 && output >= 0 && (cached === null || cached >= 0)) {
      return {
        usage: {
          inputTokens: input_,
          outputTokens: output,
          ...(cached !== null ? { cachedInputTokens: cached } : {}),
        },
        conversationUsage: resultUsage,
        basis: "result_minus_baseline",
      };
    }
  }
  if (resultUsage) {
    // No usable baseline. The steps are exact for this invocation; without
    // them, nothing can be attributed to this run.
    return { usage: stepUsage, conversationUsage: resultUsage, basis: "steps" };
  }
  // Truncated resumed run: keep the running total moving when a baseline exists.
  const next = baseline && stepUsage ? addUsage(baseline, stepUsage) ?? null : null;
  return { usage: stepUsage, conversationUsage: next, basis: "steps" };
}

export interface ConversationCounters {
  numTurns?: number;
  durationSeconds?: number;
}

export interface ResolvedRunCounters {
  /** This invocation's turns, when known. */
  numTurns: number | null;
  /** This invocation's duration in seconds. */
  durationSeconds: number | null;
  /** agy's running totals for the conversation after this run, to store for the next one. */
  conversationTotals: ConversationCounters | null;
}

function readCounters(raw: unknown): ConversationCounters | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const out: ConversationCounters = {};
  const turns = num(rec.numTurns);
  const duration = num(rec.durationSeconds);
  if (turns !== undefined) out.numTurns = turns;
  if (duration !== undefined) out.durationSeconds = duration;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Per-run `num_turns` and `duration_seconds`.
 *
 * Like usage, agy's result event reports these as running totals for the whole
 * conversation on a resumed run. The per-run figure is the result minus the
 * totals stored after the previous run. Without a usable baseline the duration
 * falls back to this invocation's wall time and the turn count is left unknown.
 */
export function resolveRunCounters(input: {
  resumed: boolean;
  numTurns: number | null;
  durationSeconds: number | null;
  baseline: unknown;
  wallSeconds: number;
}): ResolvedRunCounters {
  const totals: ConversationCounters = {};
  if (input.numTurns !== null) totals.numTurns = input.numTurns;
  if (input.durationSeconds !== null) totals.durationSeconds = input.durationSeconds;
  const conversationTotals = Object.keys(totals).length > 0 ? totals : null;
  if (!input.resumed) {
    return { numTurns: input.numTurns, durationSeconds: input.durationSeconds, conversationTotals };
  }
  const baseline = readCounters(input.baseline);
  const diff = (now: number | null, before: number | undefined): number | null =>
    now !== null && before !== undefined && now - before >= 0 ? now - before : null;
  const durationDiff = diff(input.durationSeconds, baseline?.durationSeconds);
  return {
    numTurns: diff(input.numTurns, baseline?.numTurns),
    durationSeconds:
      durationDiff !== null ? Math.round(durationDiff * 100) / 100 : Math.round(input.wallSeconds * 100) / 100,
    conversationTotals,
  };
}

export function applyWakeEnv(env: Record<string, string>, context: Record<string, unknown>): void {
  const readTrimmed = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = context[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return null;
  };

  const taskId = readTrimmed("taskId", "issueId");
  if (taskId) env.PAPERCLIP_TASK_ID = taskId;

  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;

  const wakeReason = readTrimmed("wakeReason");
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;

  const wakeCommentId = readTrimmed("wakeCommentId", "commentId");
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;

  const approvalId = readTrimmed("approvalId");
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;

  const approvalStatus = readTrimmed("approvalStatus");
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;

  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");

  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  if (wakePayloadJson) env.PAPERCLIP_WAKE_PAYLOAD_JSON = wakePayloadJson;
}

export interface PreviousAttemptSummary {
  authMode: AgyAuthMode;
  model: string;
  exitCode: number | null;
  reason: string;
  usage?: UsageSummary;
}

/** Characters of stdout / stderr kept in resultJson when agy emitted no result event. */
export const RESULT_JSON_OUTPUT_TAIL_CHARS = 16 * 1024;

function tailForResultJson(text: string): { text: string; omitted: number } {
  if (text.length <= RESULT_JSON_OUTPUT_TAIL_CHARS) return { text, omitted: 0 };
  let start = text.length - RESULT_JSON_OUTPUT_TAIL_CHARS;
  // Start on a line boundary when one is close, so the tail stays readable.
  const nextNewline = text.indexOf("\n", start);
  if (nextNewline !== -1 && nextNewline - start < 1024) start = nextNewline + 1;
  return { text: text.slice(start), omitted: start };
}

export function buildResultJson(
  parsed: AgyParsedStream,
  stdout: string,
  stderr: string,
  previousAttempts: PreviousAttemptSummary[] = [],
): Record<string, unknown> {
  const previous = previousAttempts.length > 0 ? { previous_attempts: previousAttempts } : {};
  if (parsed.resultEvent) {
    return {
      conversationContinuation: "continue_conversation_v1",
      ...parsed.resultEvent,
      ...(parsed.thinkingTokens !== null ? { thinking_tokens: parsed.thinkingTokens } : {}),
      ...(parsed.tools.length > 0
        ? { tool_invocations: parsed.tools.map((tool) => tool.name) }
        : {}),
      ...(parsed.swarm ? { swarm: parsed.swarm } : {}),
      ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
      ...previous,
    };
  }
  // The run log already holds the full output; keep only the tail here so a
  // run without a result event does not store hundreds of KB in the database.
  const stdoutTail = tailForResultJson(stdout);
  const stderrTail = tailForResultJson(stderr);
  return {
    conversationContinuation: "continue_conversation_v1",
    stdout: stdoutTail.text,
    stderr: stderrTail.text,
    ...(stdoutTail.omitted > 0 ? { stdout_omitted_chars: stdoutTail.omitted } : {}),
    ...(stderrTail.omitted > 0 ? { stderr_omitted_chars: stderrTail.omitted } : {}),
    ...(parsed.swarm ? { swarm: parsed.swarm } : {}),
    ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
    ...previous,
  };
}
