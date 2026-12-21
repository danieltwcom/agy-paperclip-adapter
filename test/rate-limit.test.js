import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkAccountQuotaBucket,
  clearMemoryQuotaCache,
  DEFAULT_RATE_LIMIT_RETRY_MS,
  parseAgyUsageOutput,
  recordRuntimeQuotaExhaustion,
  resolveRateLimitRetryAt,
  summarizeQuotaWindows,
} from "../dist/quota.js";

const HEALTHY_TABLE = "Gemini Models\tWeekly Limit Remaining\t80%\t2099-12-08T13:03:06Z\n";
const EXHAUSTED_TABLE = "Gemini Models\tWeekly Limit Remaining\t0%\t2099-12-08T13:03:06Z\n";

async function createFakeAgyCommand(tmpDir, behaviorScript) {
  const jsPath = path.join(tmpDir, "fake-agy.mjs");
  await fs.writeFile(jsPath, behaviorScript, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(tmpDir, "fake-agy.cmd");
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(tmpDir, "fake-agy.sh");
  await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  await fs.chmod(shPath, 0o755);
  return shPath;
}

test("resolveRateLimitRetryAt reads agy's retry delay, clamps it, and defaults to one minute", () => {
  const now = Date.parse("2026-12-17T05:00:00Z");
  const at = (iso) => Date.parse(iso) - now;

  assert.equal(at(resolveRateLimitRetryAt("", 'Error 429: {"retryDelay": "20s"}', now)), 20_000);
  assert.equal(at(resolveRateLimitRetryAt("", "rate limited, please retry in 45 seconds", now)), 45_000);
  // Clamped to 5s .. 15min.
  assert.equal(at(resolveRateLimitRetryAt("", "retry after 1s", now)), 5_000);
  assert.equal(at(resolveRateLimitRetryAt("", "retry in 7200s", now)), 15 * 60_000);
  // Nothing to read: one minute.
  assert.equal(at(resolveRateLimitRetryAt("", "429 Too Many Requests", now)), DEFAULT_RATE_LIMIT_RETRY_MS);
  // Tool output is never read: an agent looking at code that says "retry in 2s" does not set the delay.
  const toolStep = JSON.stringify({
    event: "step_update",
    step_update: { step_index: 1, step_type: "tool", tool_info: { output: "retry in 600s" } },
  });
  assert.equal(at(resolveRateLimitRetryAt(toolStep, "429", now)), DEFAULT_RATE_LIMIT_RETRY_MS);
});

test("recordRuntimeQuotaExhaustion treats a 429 as a rate limit when the live reading shows quota left", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-rate-limit-"));
  const stateFilePath = path.join(tmpDir, "quota-state.json");
  try {
    const now = Date.now();
    const healthy = summarizeQuotaWindows(parseAgyUsageOutput(HEALTHY_TABLE), now);
    const recorded = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stateFilePath,
      now,
      stderr: "Error: 429 RESOURCE_EXHAUSTED: rate limit exceeded, retry in 20s",
      probeFn: async () => healthy,
    });
    assert.equal(recorded.rateLimited, true);
    assert.equal(recorded.exhausted, false);
    assert.equal(recorded.remainingPct, 80);
    assert.equal(Date.parse(recorded.resetAt) - now, 20_000);

    // The shared cache keeps the healthy reading, so no other agent is moved to the paid key.
    const saved = JSON.parse(await fs.readFile(stateFilePath, "utf8"));
    assert.equal(saved.buckets.gemini.exhausted, false);
    let probed = false;
    const next = await checkAccountQuotaBucket({
      bucket: "gemini",
      stateFilePath,
      now: now + 1_000,
      probeFn: async () => {
        probed = true;
        return null;
      },
    });
    assert.equal(probed, false);
    assert.equal(next?.exhausted, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("recordRuntimeQuotaExhaustion still records a real exhaustion when the live reading is 0%", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-rate-limit-"));
  const stateFilePath = path.join(tmpDir, "quota-state.json");
  try {
    const now = Date.now();
    const exhausted = summarizeQuotaWindows(parseAgyUsageOutput(EXHAUSTED_TABLE), now);
    const recorded = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stateFilePath,
      now,
      stderr: "Error: 429 RESOURCE_EXHAUSTED",
      probeFn: async () => exhausted,
    });
    assert.equal(recorded.rateLimited, false);
    assert.equal(recorded.exhausted, true);
    assert.equal(recorded.resetAt, "2099-12-08T13:03:06Z");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("execute() does not fall back to the paid key on a rate limit when quota is left", async () => {
  const { execute } = await import("../dist/execute.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-rate-limit-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const runLog = path.join(tmpDir, "runs.jsonl");
  const prev = {
    AGY_QUOTA_STATE_PATH: process.env.AGY_QUOTA_STATE_PATH,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AGY_FALLBACK_TO_GEMINI_API_KEY: process.env.AGY_FALLBACK_TO_GEMINI_API_KEY,
    AGY_GLOBAL_CONFIG_PATH: process.env.AGY_GLOBAL_CONFIG_PATH,
  };

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    process.env.GEMINI_API_KEY = "AIzaShouldNotBeUsed";
    delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-config.json");
    clearMemoryQuotaCache();

    await fs.writeFile(
      statePath,
      JSON.stringify(summarizeQuotaWindows(parseAgyUsageOutput(HEALTHY_TABLE), Date.now())),
      "utf8",
    );

    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("--help") || args.at(-1) === "models") process.exit(0);
// agy usage --json can carry the text table in its response field.
if (args.at(-2) === "usage" && args.at(-1) === "--json") {
  process.stdout.write(JSON.stringify({ response: ${JSON.stringify(HEALTHY_TABLE)} }) + "\\n");
  process.exit(0);
}
const settingsIdx = args.indexOf("--settings");
const settings = settingsIdx >= 0 ? args[settingsIdx + 1] : "";
fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify({ gemini: /gemini/i.test(settings) }) + "\\n");
process.stderr.write('Error: 429 RESOURCE_EXHAUSTED rate limit exceeded {"retryDelay": "30s"}\\n');
process.exit(1);
`,
    );

    const events = [];
    const startedAt = Date.now();
    const result = await execute({
      runId: "run-rate-limit-1",
      agent: { id: "agent-dev", companyId: "co-1", name: "Dev" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-4-carbon-high",
        fallbackToGeminiApiKey: "enabled",
        cwd: workspaceDir,
      },
      context: {},
      onLog: async () => {},
      onEvent: async (event) => {
        events.push(event);
      },
    });

    const runs = (await fs.readFile(runLog, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.deepEqual(runs, [{ gemini: false }], "only the account run happens; no paid retry");
    assert.equal(result.billingType, "subscription");
    assert.equal(result.errorCode, "agy_rate_limited");
    assert.equal(result.errorFamily, "transient_upstream");
    const retryIn = Date.parse(result.retryNotBefore) - startedAt;
    assert.ok(retryIn >= 25_000 && retryIn <= 60_000, `retryNotBefore ~30s out, got ${retryIn}ms`);
    assert.ok(events.some((e) => e.eventType === "agy.rate_limited"));
    assert.ok(!events.some((e) => e.eventType === "agy.quota.fallback"));

    const saved = JSON.parse(await fs.readFile(statePath, "utf8"));
    assert.equal(saved.buckets.gemini.exhausted, false);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
