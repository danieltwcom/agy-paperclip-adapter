/**
 * Parser for the `agy --output-format stream-json` NDJSON stream.
 *
 * The Antigravity CLI emits one JSON object per line with a top-level `event`
 * discriminator. Three events matter to Paperclip:
 *
 *   {"event":"init","conversation_id":"…","init":{"cwd":…,"tools":[…],"permission_mode":…}}
 *   {"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE"|"DONE",
 *      "step_type":"user_input"|"agent_response"|"tool","text_delta":"…",
 *      "tool_name":"…","tool_info":{…},"duration_seconds":…,"usage":{…}}}
 *   {"event":"result","result":{"status":"SUCCESS","response":"…","num_turns":1,"usage":{…}}}
 *
 * `usage` on the `result` event is the total for the whole invocation (agy sums
 * the per-step usage), which is why the adapter reports `usageBasis: "per_run"`.
 */

import type { UsageSummary } from "@paperclipai/adapter-utils";

/** A tool the model invoked during the run, reconstructed from paired step_update events. */
export interface AgyToolInvocation {
  stepIndex: number;
  name: string;
  parameters: Record<string, unknown> | null;
  output: string | null;
  durationSeconds: number | null;
  completed: boolean;
  isError: boolean;
}

/** A swarm worker added, updated, or retired during the run. */
export interface AgySwarmMemberSummary {
  name: string;
  model?: string;
  workspace?: string;
  conversationId?: string;
  status: "added" | "killed";
}

/** Aggregated telemetry for an Antigravity Swarm invocation inside a run. */
export interface AgySwarmSummary {
  active: boolean;
  title: string | null;
  members: AgySwarmMemberSummary[];
  boardReads: number;
  boardPosts: number;
  swarmToolCalls: number;
}

export interface AgyParsedStream {
  /** agy's conversation id — the resume handle, passed back via --conversation. */
  conversationId: string | null;
  /** Terminal status string from the result event, e.g. "SUCCESS". */
  status: string | null;
  /**
   * Why the turn ended early, straight from agy's result event. Null when it
   * finished normally, or when agy is too old to report it.
   */
  finishedReason: AgyFinishedReason | null;
  /** Final assistant response text from the result event. */
  response: string | null;
  usage: UsageSummary | undefined;
  /**
   * Usage exactly as the result event reported it. On a resumed conversation
   * this is agy's running total for the whole conversation, not this run.
   */
  resultUsage: UsageSummary | undefined;
  /** Sum of this invocation's per-step usage (latest reading per step index). */
  stepUsage: UsageSummary | undefined;
  /** Reasoning tokens, reported separately by agy and folded into output tokens. */
  thinkingTokens: number | null;
  numTurns: number | null;
  durationSeconds: number | null;
  /** Raw result payload, surfaced to Paperclip as resultJson. */
  resultEvent: Record<string, unknown> | null;
  errorMessage: string | null;
  summary: string | null;
  tools: AgyToolInvocation[];
  /** Tool names agy advertised in the init event. */
  availableTools: string[];
  permissionMode: string | null;
  /** Concatenated assistant text deltas — a fallback when result.response is absent. */
  assistantText: string;
  /** Lines that were not parseable JSON objects. A non-zero count is a protocol drift signal. */
  malformedLines: number;
  /** Non-null when the run invoked agy swarm / board coordination tools. */
  swarm: AgySwarmSummary | null;
}

/** agy omits `finished_reason` when a turn finishes normally. */
export type AgyFinishedReason = "print_timeout" | "interrupted" | "error";

const AGY_SUCCESS_STATUS = "SUCCESS";

function readFinishedReason(value: unknown): AgyFinishedReason | null {
  return value === "print_timeout" || value === "interrupted" || value === "error" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readUsage(value: unknown): { usage: UsageSummary; thinkingTokens: number | null } | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const inputTokens = asFiniteNumber(raw.input_tokens) ?? 0;
  const outputTokens = asFiniteNumber(raw.output_tokens) ?? 0;
  const cachedInputTokens = asFiniteNumber(raw.cache_read_tokens);
  const thinkingTokens = asFiniteNumber(raw.thinking_tokens);
  const usage: UsageSummary = { inputTokens, outputTokens };
  if (cachedInputTokens !== null) usage.cachedInputTokens = cachedInputTokens;
  return { usage, thinkingTokens };
}

/**
 * Pull an error string out of a result payload. agy has not been observed
 * emitting a non-SUCCESS result, so this reads the plausible field names rather
 * than committing to one shape.
 */
function readResultError(result: Record<string, unknown>): string | null {
  for (const key of ["error", "error_message", "errorMessage", "message", "detail"]) {
    const found = asTrimmedString(result[key]);
    if (found) return found;
  }
  const nested = asRecord(result.error);
  if (nested) {
    for (const key of ["message", "detail", "description"]) {
      const found = asTrimmedString(nested[key]);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The run summary is the whole response. Paperclip posts it as the chat or
 * task reply when the agent did not comment itself, so a shortened summary
 * (e.g. only the first line) shows up as a cut-off message.
 */
function fullText(text: string): string | null {
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJsonObjectSafe(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function summarizeSwarmTools(tools: AgyToolInvocation[]): AgySwarmSummary | null {
  let swarmToolCalls = 0;
  let boardReads = 0;
  let boardPosts = 0;
  let swarmWaitCalls = 0;
  let title: string | null = null;
  const membersByName = new Map<string, AgySwarmMemberSummary>();

  for (const tool of tools) {
    if (tool.name === "swarm") {
      swarmToolCalls += 1;
      const params = tool.parameters ?? {};
      const out = parseJsonObjectSafe(tool.output);
      const action = asTrimmedString(params.action);
      if (action === "title") {
        title = asTrimmedString(out?.title) ?? asTrimmedString(params.title) ?? title;
      } else if (action === "add") {
        const name = asTrimmedString(out?.name) ?? asTrimmedString(params.name);
        if (name) {
          const existing = membersByName.get(name);
          const model = asTrimmedString(out?.model) ?? asTrimmedString(params.model) ?? existing?.model;
          const workspace = asTrimmedString(params.workspace) ?? existing?.workspace;
          const conversationId = asTrimmedString(out?.conversation_id) ?? existing?.conversationId;
          membersByName.set(name, {
            name,
            ...(model ? { model } : {}),
            ...(workspace ? { workspace } : {}),
            ...(conversationId ? { conversationId } : {}),
            status: "added",
          });
        }
      } else if (action === "model") {
        const name = asTrimmedString(out?.name) ?? asTrimmedString(params.name);
        const model = asTrimmedString(out?.model) ?? asTrimmedString(params.model);
        if (name && model) {
          const existing = membersByName.get(name);
          membersByName.set(name, {
            ...(existing ?? { name, status: "added" }),
            model,
          });
        }
      } else if (action === "kill") {
        const name = asTrimmedString(out?.name) ?? asTrimmedString(params.name);
        if (name) {
          const existing = membersByName.get(name);
          membersByName.set(name, {
            ...(existing ?? { name }),
            status: "killed",
          });
        }
      }
      continue;
    }
    if (tool.name === "read_board") {
      boardReads += 1;
      continue;
    }
    if (tool.name === "post_message") {
      boardPosts += 1;
      continue;
    }
    if (tool.name === "swarm_wait") {
      swarmWaitCalls += 1;
    }
  }

  if (swarmToolCalls === 0 && boardReads === 0 && boardPosts === 0 && swarmWaitCalls === 0) {
    return null;
  }

  return {
    active: true,
    title,
    members: [...membersByName.values()],
    boardReads,
    boardPosts,
    swarmToolCalls,
  };
}

function sumStepUsage(
  entries: Array<{ usage: UsageSummary; thinkingTokens: number | null }>,
): { usage: UsageSummary; thinkingTokens: number | null } {
  let inputTokens = 0;
  let outputTokens = 0;
  let cached: number | null = null;
  let thinking: number | null = null;
  for (const entry of entries) {
    inputTokens += entry.usage.inputTokens;
    outputTokens += entry.usage.outputTokens;
    if (typeof entry.usage.cachedInputTokens === "number") {
      cached = (cached ?? 0) + entry.usage.cachedInputTokens;
    }
    if (entry.thinkingTokens !== null) thinking = (thinking ?? 0) + entry.thinkingTokens;
  }
  const usage: UsageSummary = { inputTokens, outputTokens };
  if (cached !== null) usage.cachedInputTokens = cached;
  return { usage, thinkingTokens: thinking };
}

export function parseAgyJsonl(stdout: string): AgyParsedStream {
  const parsed: AgyParsedStream = {
    conversationId: null,
    status: null,
    finishedReason: null,
    response: null,
    usage: undefined,
    resultUsage: undefined,
    stepUsage: undefined,
    thinkingTokens: null,
    numTurns: null,
    durationSeconds: null,
    resultEvent: null,
    errorMessage: null,
    summary: null,
    tools: [],
    availableTools: [],
    permissionMode: null,
    assistantText: "",
    malformedLines: 0,
    swarm: null,
  };

  // Tools are reported twice (ACTIVE then DONE) keyed by step_index, so
  // in-progress calls can be upgraded in place instead of duplicated.
  const toolsByStep = new Map<number, AgyToolInvocation>();
  // Step usage is per step (not cumulative), and a step can report usage more
  // than once (ACTIVE then DONE), so keep the latest reading per step index and
  // sum across steps when the run dies before its result event.
  const usageByStep = new Map<number | string, { usage: UsageSummary; thinkingTokens: number | null }>();
  let anonymousUsageSeq = 0;
  let lastResponseStepIndex: number | null = null;
  // Assistant text is built from many small deltas. Track its last character
  // here: calling endsWith() on the growing string makes V8 flatten it on every
  // response step, which turns a long run's parse quadratic.
  let assistantTextEndsWithNewline = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (!line.startsWith("{")) continue;

    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      parsed.malformedLines += 1;
      continue;
    }
    if (!event) {
      parsed.malformedLines += 1;
      continue;
    }

    const kind = asTrimmedString(event.event);

    if (kind === "init") {
      parsed.conversationId = asTrimmedString(event.conversation_id) ?? parsed.conversationId;
      const init = asRecord(event.init);
      if (init) {
        if (Array.isArray(init.tools)) {
          parsed.availableTools = init.tools.filter(
            (value): value is string => typeof value === "string",
          );
        }
        parsed.permissionMode = asTrimmedString(init.permission_mode) ?? parsed.permissionMode;
      }
      continue;
    }

    if (kind === "step_update") {
      const step = asRecord(event.step_update);
      if (!step) continue;
      parsed.conversationId = asTrimmedString(step.conversation_id) ?? parsed.conversationId;

      const stepUsage = readUsage(step.usage);
      if (stepUsage) {
        const usageKey = asFiniteNumber(step.step_index) ?? `anon-${anonymousUsageSeq++}`;
        usageByStep.set(usageKey, stepUsage);
      }

      const stepType = asTrimmedString(step.step_type);
      const state = asTrimmedString(step.state);

      if (stepType === "agent_response") {
        // text_delta is a true incremental chunk: concatenating every delta in
        // order reconstructs the assistant message. When Swarm wakes across
        // separate response steps, insert a newline boundary between turns.
        if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
          const stepIndex = asFiniteNumber(step.step_index);
          if (
            stepIndex !== null &&
            lastResponseStepIndex !== null &&
            stepIndex !== lastResponseStepIndex &&
            parsed.assistantText.length > 0 &&
            !assistantTextEndsWithNewline
          ) {
            parsed.assistantText += "\n";
          }
          parsed.assistantText += step.text_delta;
          assistantTextEndsWithNewline = step.text_delta.endsWith("\n");
          if (stepIndex !== null) lastResponseStepIndex = stepIndex;
        }
        continue;
      }

      if (stepType === "tool") {
        const stepIndex = asFiniteNumber(step.step_index);
        if (stepIndex === null) continue;
        const toolInfo = asRecord(step.tool_info);
        const name =
          asTrimmedString(step.tool_name) ??
          (toolInfo ? asTrimmedString(toolInfo.name) : null) ??
          "tool";
        const existing = toolsByStep.get(stepIndex);
        const invocation: AgyToolInvocation = existing ?? {
          stepIndex,
          name,
          parameters: null,
          output: null,
          durationSeconds: null,
          completed: false,
          isError: false,
        };
        invocation.name = name;
        if (toolInfo) {
          const parameters = asRecord(toolInfo.parameters);
          if (parameters) invocation.parameters = parameters;
          const output = asTrimmedString(toolInfo.output);
          if (output) invocation.output = output;
          if (toolInfo.error !== undefined && toolInfo.error !== null) invocation.isError = true;
        }
        const duration = asFiniteNumber(step.duration_seconds);
        if (duration !== null) invocation.durationSeconds = duration;
        if (state === "DONE") invocation.completed = true;
        toolsByStep.set(stepIndex, invocation);
      }
      continue;
    }

    if (kind === "result") {
      const result = asRecord(event.result);
      if (!result) continue;
      parsed.resultEvent = result;
      parsed.conversationId = asTrimmedString(result.conversation_id) ?? parsed.conversationId;
      parsed.status = asTrimmedString(result.status) ?? parsed.status;
      parsed.finishedReason = readFinishedReason(result.finished_reason);
      parsed.response = typeof result.response === "string" ? result.response : parsed.response;
      parsed.numTurns = asFiniteNumber(result.num_turns) ?? parsed.numTurns;
      parsed.durationSeconds = asFiniteNumber(result.duration_seconds) ?? parsed.durationSeconds;
      const resultUsage = readUsage(result.usage);
      if (resultUsage) {
        parsed.usage = resultUsage.usage;
        parsed.resultUsage = resultUsage.usage;
        parsed.thinkingTokens = resultUsage.thinkingTokens;
      }
      const resultError = readResultError(result);
      if (resultError) parsed.errorMessage = resultError;
      continue;
    }
  }

  parsed.tools = [...toolsByStep.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  parsed.swarm = summarizeSwarmTools(parsed.tools);

  // Fall back to the summed per-step usage when the run died before emitting a
  // result event, so a crashed run still bills the tokens it consumed.
  if (usageByStep.size > 0) {
    const summed = sumStepUsage([...usageByStep.values()]);
    parsed.stepUsage = summed.usage;
    if (!parsed.usage) {
      parsed.usage = summed.usage;
      parsed.thinkingTokens = summed.thinkingTokens;
    }
  }

  const responseText = parsed.response ?? parsed.assistantText;
  parsed.summary = fullText(responseText);

  if (!parsed.errorMessage && parsed.status !== null && parsed.status !== AGY_SUCCESS_STATUS) {
    parsed.errorMessage = `agy finished with status ${parsed.status}`;
  }

  return parsed;
}

/**
 * Incremental usage reader for live checkpoints.
 *
 * Live usage updates used to re-parse everything agy had printed so far, every
 * ten seconds, and keep a second copy of it. That work grows with the square of
 * the run's length. This reads each line once, as it arrives, and keeps only
 * the per-step usage (the same rules as parseAgyJsonl: the latest reading per
 * step index, summed across steps).
 */
export interface AgyUsageTracker {
  /** Feed a raw stdout chunk; partial lines are held until they complete. */
  push(chunk: string): void;
  /**
   * Usage so far. On a resumed conversation agy's result event is a running
   * total for the whole conversation, so pass `resumed` to always use the
   * summed steps.
   */
  usage(opts?: { resumed?: boolean }): UsageSummary | undefined;
}

export function createAgyUsageTracker(): AgyUsageTracker {
  const usageByStep = new Map<number | string, { usage: UsageSummary; thinkingTokens: number | null }>();
  let anonymousUsageSeq = 0;
  let resultUsage: UsageSummary | undefined;
  let pending = "";

  const readLine = (rawLine: string) => {
    const line = rawLine.trim();
    // Only lines that carry usage matter; skip the JSON parse for the rest.
    if (!line.startsWith("{") || !line.includes('"usage"')) return;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!event) return;
    const kind = asTrimmedString(event.event);
    if (kind === "step_update") {
      const step = asRecord(event.step_update);
      const stepUsage = step ? readUsage(step.usage) : null;
      if (step && stepUsage) {
        const usageKey = asFiniteNumber(step.step_index) ?? `anon-${anonymousUsageSeq++}`;
        usageByStep.set(usageKey, stepUsage);
      }
    } else if (kind === "result") {
      const result = asRecord(event.result);
      const read = result ? readUsage(result.usage) : null;
      if (read) resultUsage = read.usage;
    }
  };

  return {
    push(chunk: string) {
      const text = pending + chunk;
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline === -1) {
        pending = text;
        return;
      }
      pending = text.slice(lastNewline + 1);
      for (const line of text.slice(0, lastNewline).split("\n")) readLine(line);
    },
    usage(opts) {
      if (!opts?.resumed && resultUsage) return resultUsage;
      if (usageByStep.size === 0) return undefined;
      return sumStepUsage([...usageByStep.values()]).usage;
    },
  };
}

/** True when the run reached a result event that reported success. */
export function isAgySuccessResult(parsed: AgyParsedStream): boolean {
  return parsed.status === AGY_SUCCESS_STATUS;
}

const AUTH_PATTERNS: RegExp[] = [
  /not\s+(?:logged\s?in|authenticated|signed\s?in)/i,
  /please\s+(?:log|sign)\s?in/i,
  /authentication\s+(?:required|failed|error)/i,
  /\bunauthenticated\b/i,
  /\bunauthorized\b/i,
  /credentials?\s+(?:not\s+found|missing|expired|invalid)/i,
  /GEMINI_API_KEY[^\n]{0,80}not\s+set/i,
  /api[_\s-]?key[^\n]{0,40}(?:invalid|missing|not\s+(?:set|valid))/i,
  /(?:run|use)\s+`?agy\s+(?:login|auth)/i,
  /\b401\b/,
];

const QUOTA_PATTERNS: RegExp[] = [
  /\bquota\s+(?:exceeded|exhausted|reached|limit|will\s+reset)/i,
  /\bout\s+of\s+quota\b/i,
  /\b(?:weekly|five[- ]?hour|usage)\s+limit\s+(?:reached|exceeded|exhausted|remaining:\s*0%)/i,
  /\bexhausted\s+(?:your\s+)?(?:capacity|quota|limit)/i,
  /\bcredits?\s+balance\s+is\s+too\s+low/i,
  /\binsufficient\s+(?:ai\s+)?credits?\b/i,
  // agy 1.6.1's recovery menu title ("Out of AI credits").
  /\bout\s+of\s+(?:ai\s+)?credits\b/i,
  /\brate\s?limit(?:ed|s)?\b/i,
  /resource[_\s]exhausted/i,
  /too\s+many\s+requests/i,
  /\b429\b/,
];

// "Your AI credits balance is too low" is a quota condition. Its wording can
// also trip an auth pattern, and quota must win so the run gets a retry time.
const CREDIT_PATTERNS: RegExp[] = [
  /\bcredits?\s+balance\s+is\s+too\s+low/i,
  /\binsufficient\s+(?:ai\s+)?credits?\b/i,
  /\bout\s+of\s+(?:ai\s+)?credits\b/i,
];

// agy's own --print-timeout firing ("print timeout after 28m30s"). It is a
// timeout, not a network failure, even when the text mentions a deadline.
const PRINT_TIMEOUT_PATTERNS: RegExp[] = [/\bprint[\s_-]?timeout\b/i];

const TRANSIENT_PATTERNS: RegExp[] = [
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b/,
  /socket\s+hang\s?up/i,
  /network\s+(?:is\s+)?(?:unreachable|error|unavailable)/i,
  /temporarily\s+unavailable/i,
  /connection\s+(?:reset|refused|closed|timed\s?out)/i,
  /\b50[234]\b/,
  /\bUNAVAILABLE\b/,
  /\bDEADLINE_EXCEEDED\b/,
];

const SESSION_UNRECOVERABLE_PATTERNS: RegExp[] = [
  /conversation[^\n]{0,80}not\s+found/i,
  /(?:unknown|invalid|missing|expired)\s+conversation/i,
  /no\s+such\s+conversation/i,
  /conversation[_\s]not[_\s]found/i,
  /failed\s+to\s+(?:load|resume|open)\s+conversation/i,
];

/**
 * Reduce agy's stdout to the parts that can describe agy's *own* failure.
 *
 * stdout is mostly the NDJSON transcript: assistant text and every tool
 * output the agent saw. Matching error patterns against that misfires on
 * ordinary work (an agent reading HTTP client code that mentions "429" is not a
 * quota error), and a misfire here can route runs onto a paid API key. So only
 * these count:
 *   - lines that are not JSON objects (agy's own plain-text diagnostics),
 *   - `error` events and any error-looking fields on them,
 *   - the error fields of the `result` event.
 * Tool outputs and assistant text deltas are deliberately excluded.
 */
// The auth, quota, network and session checks all read the same stdout at the
// end of a run. Remember the last answer so the transcript is parsed once.
let lastDiagnosticInput: string | null = null;
let lastDiagnosticOutput = "";

export function extractAgyDiagnosticText(stdout: string | null | undefined): string {
  if (!stdout) return "";
  if (stdout === lastDiagnosticInput) return lastDiagnosticOutput;
  const text = computeAgyDiagnosticText(stdout);
  lastDiagnosticInput = stdout;
  lastDiagnosticOutput = text;
  return text;
}

function computeAgyDiagnosticText(stdout: string): string {
  const out: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (!line.startsWith("{")) {
      out.push(line);
      continue;
    }
    let event: Record<string, unknown> | null = null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      // A line that looks like JSON but is not is plain diagnostic output.
      out.push(line);
      continue;
    }
    if (!event) continue;
    const kind = asTrimmedString(event.event);
    if (kind === "error") {
      const payload = asRecord(event.error);
      const message =
        asTrimmedString(event.error) ??
        asTrimmedString(event.message) ??
        (payload ? readResultError({ error: payload }) ?? asTrimmedString(payload.status) : null);
      if (message) out.push(message);
      if (payload && typeof payload.code === "number") out.push(String(payload.code));
      continue;
    }
    if (kind === "result") {
      const result = asRecord(event.result);
      if (!result) continue;
      const message = readResultError(result);
      if (message) out.push(message);
      const status = asTrimmedString(result.status);
      if (status && status !== AGY_SUCCESS_STATUS) out.push(status);
    }
  }
  return out.join("\n");
}

function matchesAny(patterns: RegExp[], ...texts: Array<string | null | undefined>): boolean {
  for (const text of texts) {
    if (!text) continue;
    for (const pattern of patterns) {
      if (pattern.test(text)) return true;
    }
  }
  return false;
}

/**
 * True when agy itself says the turn was stopped, by its time limit or by a
 * signal. The error text then lists the commands it stopped, and those can
 * contain anything ("401", "rate limit"), so it says nothing about the cause.
 */
function wasStopped(parsed: AgyParsedStream | null | undefined): boolean {
  return parsed?.finishedReason === "print_timeout" || parsed?.finishedReason === "interrupted";
}

/**
 * Detect that agy needs an interactive login. Paperclip surfaces this as a
 * distinct error code so the operator sees "authenticate", not "unknown crash".
 * Only stderr, agy's own diagnostics and the result error are inspected (see
 * extractAgyDiagnosticText).
 */
export function detectAgyAuthRequired(input: {
  stdout?: string | null;
  stderr?: string | null;
  parsed?: AgyParsedStream | null;
}): { requiresAuth: boolean } {
  if (wasStopped(input.parsed)) return { requiresAuth: false };
  const resultError = input.parsed?.errorMessage ?? null;
  const diagnostics = extractAgyDiagnosticText(input.stdout);
  if (matchesAny(CREDIT_PATTERNS, diagnostics, input.stderr, resultError)) {
    return { requiresAuth: false };
  }
  return {
    requiresAuth: matchesAny(AUTH_PATTERNS, diagnostics, input.stderr, resultError),
  };
}

/**
 * True when agy stopped because its own --print-timeout fired. agy's
 * `finished_reason` decides; the text is only read when agy did not send one.
 */
export function isAgyPrintTimeout(input: {
  stdout?: string | null;
  stderr?: string | null;
  parsed?: AgyParsedStream | null;
}): boolean {
  if (input.parsed?.finishedReason) return input.parsed.finishedReason === "print_timeout";
  const resultError = input.parsed?.errorMessage ?? null;
  return matchesAny(
    PRINT_TIMEOUT_PATTERNS,
    extractAgyDiagnosticText(input.stdout),
    input.stderr,
    resultError,
  );
}

export function detectAgyQuotaExhausted(input: {
  stdout?: string | null;
  stderr?: string | null;
  parsed?: AgyParsedStream | null;
}): boolean {
  if (wasStopped(input.parsed)) return false;
  const resultError = input.parsed?.errorMessage ?? null;
  return matchesAny(QUOTA_PATTERNS, extractAgyDiagnosticText(input.stdout), input.stderr, resultError);
}

export function isAgyTransientNetworkError(
  stdout?: string | null,
  stderr?: string | null,
): boolean {
  return matchesAny(TRANSIENT_PATTERNS, extractAgyDiagnosticText(stdout), stderr);
}

/**
 * True when a resume attempt failed because the conversation is gone. The
 * adapter retries once with a fresh conversation on this signal.
 */
export function isAgySessionUnrecoverableError(
  stdout?: string | null,
  stderr?: string | null,
): boolean {
  return matchesAny(SESSION_UNRECOVERABLE_PATTERNS, extractAgyDiagnosticText(stdout), stderr);
}

/** Human-readable failure line for a non-success result event. */
export function describeAgyFailure(parsed: AgyParsedStream): string | null {
  if (parsed.errorMessage) return parsed.errorMessage;
  if (parsed.status !== null && parsed.status !== AGY_SUCCESS_STATUS) {
    return `agy finished with status ${parsed.status}`;
  }
  return null;
}
