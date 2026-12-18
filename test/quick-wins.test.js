/**
 * Tests for the December 18 review quick wins: the quotaFallback rename,
 * per-run turns and duration on resumed runs, error classification, the
 * incremental live usage reader, the linear assistant-text build, the capped
 * resultJson output and the one-line skill-sync receipt.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveEffectiveAgentPreferences } from "../dist/config-env.js";
import { execute } from "../dist/execute.js";
import {
  createAgyUsageTracker,
  detectAgyAuthRequired,
  detectAgyQuotaExhausted,
  isAgyPrintTimeout,
  isAgyTransientNetworkError,
  parseAgyJsonl,
} from "../dist/parse.js";
import { clearMemoryQuotaCache } from "../dist/quota.js";
import { buildResultJson, RESULT_JSON_OUTPUT_TAIL_CHARS, resolveRunCounters } from "../dist/result.js";
import { sessionCodec } from "../dist/session.js";

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

// ── quotaFallback rename ────────────────────────────────────────────────────

const prefsFor = (config, fileConfig = {}) =>
  resolveEffectiveAgentPreferences(config, { env: {}, hostEnv: {}, fileConfig });

test("quotaFallback sets the per-agent fallback", () => {
  assert.equal(prefsFor({ quotaFallback: "enabled" }).fallbackToGeminiApiKey, true);
  assert.equal(prefsFor({ quotaFallback: "disabled" }, { fallbackToGeminiApiKey: true }).fallbackToGeminiApiKey, false);
});

test("quotaFallback wins over the legacy fallbackToGeminiApiKey", () => {
  const prefs = prefsFor({ quotaFallback: "disabled", fallbackToGeminiApiKey: "enabled" });
  assert.equal(prefs.fallbackToGeminiApiKey, false);
});

test("the legacy fallbackToGeminiApiKey is still read when quotaFallback is unset", () => {
  assert.equal(prefsFor({ fallbackToGeminiApiKey: "enabled" }).fallbackToGeminiApiKey, true);
  assert.equal(prefsFor({ quotaFallback: "", fallbackToGeminiApiKey: "enabled" }).fallbackToGeminiApiKey, true);
});

test("a redacted legacy value inherits the global default instead of reading as a choice", () => {
  const redacted = { modelProvider: "account", fallbackToGeminiApiKey: "***REDACTED***" };
  assert.equal(prefsFor(redacted, { fallbackToGeminiApiKey: true }).fallbackToGeminiApiKey, true);
  assert.equal(prefsFor(redacted, { fallbackToGeminiApiKey: false }).fallbackToGeminiApiKey, false);
});

test("an account-pinned agent with neither key keeps fallback off", () => {
  assert.equal(
    prefsFor({ modelProvider: "account" }, { fallbackToGeminiApiKey: true }).fallbackToGeminiApiKey,
    false,
  );
});

test("the settings form uses quotaFallback, not a key Paperclip redacts", async () => {
  const { getConfigSchema } = await import("../dist/config-schema.js");
  const schema = await getConfigSchema();
  const keys = JSON.stringify(schema);
  assert.ok(keys.includes('"quotaFallback"'));
  assert.ok(!keys.includes('"key":"fallbackToGeminiApiKey"'));
});

// ── Error classification ────────────────────────────────────────────────────

test("a low credit balance is a quota failure, not an auth failure", () => {
  const stderr = "Error 401: Your AI credits balance is too low to continue.";
  assert.equal(detectAgyAuthRequired({ stderr }).requiresAuth, false);
  assert.equal(detectAgyQuotaExhausted({ stderr }), true);
  // A plain 401 is still auth.
  assert.equal(detectAgyAuthRequired({ stderr: "Error 401: unauthorized" }).requiresAuth, true);
});

test("agy's own print timeout is not a network failure", () => {
  const stderr = "print timeout after 28m30s (DEADLINE_EXCEEDED), response partial";
  assert.equal(isAgyPrintTimeout({ stderr }), true);
  assert.equal(isAgyPrintTimeout({ stderr: "connection reset by peer" }), false);
  // The raw network check would have matched; execute() checks the timeout first.
  assert.equal(isAgyTransientNetworkError("", stderr), true);
});

// ── Live usage tracker ──────────────────────────────────────────────────────

const step = (i, inp, out, cache) =>
  JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: "c", step_index: i, state: "DONE", step_type: "agent_response", usage: { input_tokens: inp, output_tokens: out, cache_read_tokens: cache } },
  });

test("the live usage tracker matches a full parse, whatever the chunk boundaries", () => {
  const stdout =
    [
      JSON.stringify({ event: "init", conversation_id: "c", init: { tools: [] } }),
      step(1, 100, 10, 5),
      step(1, 120, 12, 6), // ACTIVE then DONE: keep the latest reading per step
      step(2, 200, 20, 0),
      JSON.stringify({ event: "step_update", step_update: { conversation_id: "c", step_index: 3, step_type: "agent_response", text_delta: "hi" } }),
    ].join("\n") + "\n";
  for (const size of [1, 7, 64, stdout.length]) {
    const tracker = createAgyUsageTracker();
    for (let i = 0; i < stdout.length; i += size) tracker.push(stdout.slice(i, i + size));
    assert.deepEqual(tracker.usage(), parseAgyJsonl(stdout).usage, `chunk size ${size}`);
  }
});

test("the live usage tracker uses step usage on a resumed conversation", () => {
  const tracker = createAgyUsageTracker();
  tracker.push(step(1, 100, 10, 5) + "\n");
  tracker.push(
    JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", usage: { input_tokens: 9999, output_tokens: 999 } } }) + "\n",
  );
  assert.equal(tracker.usage().inputTokens, 9999);
  assert.deepEqual(tracker.usage({ resumed: true }), { inputTokens: 100, outputTokens: 10, cachedInputTokens: 5 });
});

// ── Parser ──────────────────────────────────────────────────────────────────

test("assistant text still gets one newline between response steps", () => {
  const delta = (i, text) =>
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "c", step_index: i, step_type: "agent_response", text_delta: text } });
  const parsed = parseAgyJsonl([delta(1, "one"), delta(1, " two"), delta(2, "three\n"), delta(3, "four")].join("\n"));
  assert.equal(parsed.assistantText, "one two\nthree\nfour");
});

test("parsing many response steps stays roughly linear", () => {
  const build = (steps) => {
    const lines = [];
    for (let i = 0; i < steps; i += 1) {
      lines.push(JSON.stringify({ event: "step_update", step_update: { conversation_id: "c", step_index: i, step_type: "agent_response", text_delta: "some words of a reply " } }));
    }
    return lines.join("\n");
  };
  // Best of three, so one garbage-collection pause cannot fail the test.
  const time = (text) => {
    let best = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      parseAgyJsonl(text);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const small = build(20_000);
  const large = build(80_000);
  time(small); // warm up
  const ratio = time(large) / Math.max(time(small), 1);
  // 4x the input: linear is ~4x; the old quadratic build was well over 10x.
  assert.ok(ratio < 10, `4x input took ${ratio.toFixed(1)}x as long`);
});

test("a run with no result event stores only the tail of its output", () => {
  const stdout = "line of output\n".repeat(10_000);
  const json = buildResultJson(parseAgyJsonl(""), stdout, "short stderr");
  assert.ok(json.stdout.length <= RESULT_JSON_OUTPUT_TAIL_CHARS);
  assert.ok(json.stdout.startsWith("line of output"));
  assert.equal(json.stdout_omitted_chars, stdout.length - json.stdout.length);
  assert.equal(json.stderr, "short stderr");
  assert.equal(json.stderr_omitted_chars, undefined);
});

// ── Per-run turns and duration ──────────────────────────────────────────────

test("resolveRunCounters subtracts the stored conversation totals", () => {
  const fresh = resolveRunCounters({ resumed: false, numTurns: 1, durationSeconds: 40, baseline: null, wallSeconds: 41 });
  assert.deepEqual(fresh, { numTurns: 1, durationSeconds: 40, conversationTotals: { numTurns: 1, durationSeconds: 40 } });

  const resumed = resolveRunCounters({
    resumed: true,
    numTurns: 5,
    durationSeconds: 8400,
    baseline: { numTurns: 4, durationSeconds: 8330 },
    wallSeconds: 72,
  });
  assert.equal(resumed.numTurns, 1);
  assert.equal(resumed.durationSeconds, 70);
  assert.deepEqual(resumed.conversationTotals, { numTurns: 5, durationSeconds: 8400 });

  const noBaseline = resolveRunCounters({ resumed: true, numTurns: 5, durationSeconds: 8400, baseline: undefined, wallSeconds: 72.345 });
  assert.equal(noBaseline.numTurns, null);
  assert.equal(noBaseline.durationSeconds, 72.35);
});

test("conversationTotals survives the session codec", () => {
  const params = sessionCodec.deserialize(
    sessionCodec.serialize({ conversationId: "c", conversationTotals: { numTurns: 3, durationSeconds: 12 } }),
  );
  assert.deepEqual(params.conversationTotals, { numTurns: 3, durationSeconds: 12 });
});

async function createFakeAgy(dir, body) {
  const js = path.join(dir, "fake-agy.mjs");
  await fs.writeFile(js, body);
  if (process.platform === "win32") {
    const cmd = path.join(dir, "fake-agy.cmd");
    await fs.writeFile(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, "fake-agy.sh");
  await fs.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
  await fs.chmod(sh, 0o755);
  return sh;
}

async function withIsolatedState(fn) {
  const dir = await tmp("agy-qw-");
  const keys = ["AGY_QUOTA_STATE_PATH", "AGY_GLOBAL_CONFIG_PATH", "AGY_PAPERCLIP_STATE_DIR", "GEMINI_API_KEY", "AGY_FALLBACK_TO_GEMINI_API_KEY", "AGY_AUTH_METHOD", "AGY_LOW_COST_MODE"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    process.env.AGY_QUOTA_STATE_PATH = path.join(dir, "quota-state.json");
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(dir, "config.json");
    process.env.AGY_PAPERCLIP_STATE_DIR = path.join(dir, "state");
    clearMemoryQuotaCache();
    return await fn(dir);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const baseCtx = (dir, command, extra = {}) => ({
  runId: "run-qw",
  agent: { id: "agent-qw", companyId: "co-1", name: "Dev" },
  runtime: { sessionId: null, sessionParams: null },
  context: {},
  onLog: async () => {},
  ...extra,
  config: { command, model: "gemini-4-carbon-high", cwd: path.join(dir, "ws"), ...(extra.config ?? {}) },
});

const PROBES = `
const a = process.argv.slice(2);
const isProbe = a.includes("--version") || a.includes("--help") || a.at(-1) === "models" || a.includes("usage") || a.includes("login");
`;

test("execute() reports a resumed run's own turns and duration", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(
      dir,
      `${PROBES}
if (isProbe) process.exit(0);
const resumed = a.includes("--conversation");
const result = (turns, secs) => JSON.stringify({ event: "result", result: { conversation_id: "conv-d", status: "SUCCESS", response: "ok", num_turns: turns, duration_seconds: secs, usage: { input_tokens: 10 * turns, output_tokens: turns } } });
process.stdout.write([JSON.stringify({ event: "init", conversation_id: "conv-d", init: { tools: [] } }), resumed ? result(3, 900) : result(2, 600)].join("\\n") + "\\n");
process.exit(0);
`,
    );
    const first = await execute(baseCtx(dir, fakeAgy));
    assert.equal(first.resultJson.duration_seconds, 600);
    assert.deepEqual(first.sessionParams.conversationTotals, { numTurns: 2, durationSeconds: 600 });

    const second = await execute(baseCtx(dir, fakeAgy, { runtime: { sessionId: null, sessionParams: first.sessionParams } }));
    assert.equal(second.resultJson.num_turns, 1);
    assert.equal(second.resultJson.duration_seconds, 300);
    assert.equal(second.resultJson.conversation_totals.duration_seconds, 900);
    assert.deepEqual(second.sessionParams.conversationTotals, { numTurns: 3, durationSeconds: 900 });
  });
});

test("execute() classifies agy's print timeout as agy_print_timeout", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(
      dir,
      `${PROBES}
if (isProbe) process.exit(0);
process.stderr.write("print timeout after 28m30s: DEADLINE_EXCEEDED, response partial\\n");
process.exit(1);
`,
    );
    const result = await execute(baseCtx(dir, fakeAgy));
    assert.equal(result.errorCode, "agy_print_timeout");
    assert.equal(result.errorFamily, null);
  });
});
