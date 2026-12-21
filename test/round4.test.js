/**
 * Tests for the December 21 review: tool refresh on resume, the skill-listing
 * hint, agy 1.6.1's "Out of AI credits" wording, and failing fast on an
 * account already recorded as exhausted when fallback is off.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createServerAdapter } from "../dist/index.js";
import { detectAgyAuthRequired, detectAgyQuotaExhausted } from "../dist/parse.js";
import {
  clearMemoryQuotaCache,
  parseAgyUsageOutput,
  peekExhaustedQuotaBucket,
  summarizeQuotaWindows,
} from "../dist/quota.js";

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

const HEALTHY_TABLE = "Gemini Models\tWeekly Limit Remaining\t80%\t2099-12-08T13:03:06Z\n";
const EXHAUSTED_TABLE = "Gemini Models\tWeekly Limit Remaining\t0%\t2099-12-08T13:03:06Z\n";

async function withEnv(vars, fn) {
  const prev = {};
  for (const key of Object.keys(vars)) prev[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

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

// ── Adapter capabilities ────────────────────────────────────────────────────

test("the adapter can refresh tools on a resumed conversation while MCP passthrough is on", async () => {
  const dir = await tmp("agy-r4-caps-");
  try {
    await withEnv({ AGY_GLOBAL_CONFIG_PATH: path.join(dir, "missing.json") }, async () => {
      const adapter = createServerAdapter();
      assert.equal(typeof adapter.supportsToolRefreshOnResume, "function");
      assert.equal(adapter.supportsToolRefreshOnResume({}), true, "passthrough is on by default");
      assert.equal(adapter.supportsToolRefreshOnResume({ mcpPassthrough: true }), true);
      assert.equal(adapter.supportsToolRefreshOnResume({ mcpPassthrough: false }), false);
    });

    // A global `mcpPassthrough: false` applies when the agent does not set it.
    const configPath = path.join(dir, "config.json");
    await fs.writeFile(configPath, JSON.stringify({ mcpPassthrough: false }), "utf8");
    await withEnv({ AGY_GLOBAL_CONFIG_PATH: configPath }, async () => {
      const adapter = createServerAdapter();
      assert.equal(adapter.supportsToolRefreshOnResume({}), false);
      assert.equal(adapter.supportsToolRefreshOnResume({ mcpPassthrough: true }), true);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("skill listing declares that it reads no env keys", () => {
  assert.deepEqual(createServerAdapter().skillListingEnvKeys, []);
});

// ── Error classification ────────────────────────────────────────────────────

test("agy 1.6.1's \"Out of AI credits\" is a quota failure, not an auth failure", () => {
  const stderr = "Out of AI credits. Run /upgrade or agy login with another account to keep going.";
  assert.equal(detectAgyQuotaExhausted({ stderr }), true);
  assert.equal(detectAgyAuthRequired({ stderr }).requiresAuth, false);
  assert.equal(detectAgyQuotaExhausted({ stderr: "Quota limit reached" }), true);
  // Ordinary wording about credits is not a quota error.
  assert.equal(detectAgyQuotaExhausted({ stderr: "credits: see CONTRIBUTORS.md" }), false);
});

// ── Cached exhaustion peek ──────────────────────────────────────────────────

test("peekExhaustedQuotaBucket returns only a current exhaustion and never probes", async () => {
  const dir = await tmp("agy-r4-peek-");
  const stateFilePath = path.join(dir, "quota-state.json");
  try {
    const now = Date.now();
    assert.equal(await peekExhaustedQuotaBucket({ bucket: "gemini", stateFilePath, now }), null, "no file");

    await fs.writeFile(
      stateFilePath,
      JSON.stringify(summarizeQuotaWindows(parseAgyUsageOutput(HEALTHY_TABLE), now)),
      "utf8",
    );
    assert.equal(await peekExhaustedQuotaBucket({ bucket: "gemini", stateFilePath, now }), null, "healthy");

    await fs.writeFile(
      stateFilePath,
      JSON.stringify(summarizeQuotaWindows(parseAgyUsageOutput(EXHAUSTED_TABLE), now)),
      "utf8",
    );
    const exhausted = await peekExhaustedQuotaBucket({ bucket: "gemini", stateFilePath, now });
    assert.equal(exhausted?.exhausted, true);
    assert.equal(exhausted?.resetAt, "2099-12-08T13:03:06Z");

    // Past the reset time the record no longer counts.
    const afterReset = Date.parse("2099-12-08T13:03:07Z");
    assert.equal(await peekExhaustedQuotaBucket({ bucket: "gemini", stateFilePath, now: afterReset }), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Fail fast in execute() ──────────────────────────────────────────────────

async function runWithCachedQuota({ table, config }) {
  const dir = await tmp("agy-r4-failfast-");
  const statePath = path.join(dir, "quota-state.json");
  const runLog = path.join(dir, "runs.jsonl");
  try {
    return await withEnv(
      {
        AGY_QUOTA_STATE_PATH: statePath,
        AGY_GLOBAL_CONFIG_PATH: path.join(dir, "missing.json"),
        AGY_FALLBACK_TO_GEMINI_API_KEY: undefined,
        GEMINI_API_KEY: undefined,
      },
      async () => {
        clearMemoryQuotaCache();
        await fs.writeFile(
          statePath,
          JSON.stringify(summarizeQuotaWindows(parseAgyUsageOutput(table), Date.now())),
          "utf8",
        );
        const fakeAgy = await createFakeAgyCommand(
          dir,
          `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("--help") || args.at(-1) === "models") process.exit(0);
if (args.includes("usage")) process.exit(1);
fs.appendFileSync(${JSON.stringify(runLog)}, "run\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-new", status: "SUCCESS", response: "done", usage: { input_tokens: 10, output_tokens: 2 } } }) + "\\n");
process.exit(0);
`,
        );
        const events = [];
        const logs = [];
        const result = await execute({
          runId: "run-r4-failfast",
          agent: { id: "agent-r4", companyId: "co-1", name: "Dev" },
          runtime: {
            sessionId: "conv-old",
            sessionParams: { conversationId: "conv-old", cwd: path.join(dir, "ws") },
          },
          config: { command: fakeAgy, model: "gemini-4-carbon-high", cwd: path.join(dir, "ws"), ...config },
          context: {},
          onLog: async (_stream, chunk) => {
            logs.push(chunk);
          },
          onEvent: async (event) => {
            events.push(event);
          },
        });
        const runs = await fs
          .readFile(runLog, "utf8")
          .then((text) => text.trim().split(/\r?\n/).filter(Boolean).length)
          .catch(() => 0);
        return { result, events, logs, runs };
      },
    );
  } finally {
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const { execute } = await import("../dist/execute.js");

test("execute() does not start agy when the account is recorded as exhausted and fallback is off", async () => {
  const { result, events, runs } = await runWithCachedQuota({ table: EXHAUSTED_TABLE, config: {} });
  assert.equal(runs, 0, "agy was never started");
  assert.equal(result.errorCode, "agy_quota_exhausted");
  assert.equal(result.errorFamily, "provider_quota");
  assert.equal(result.retryNotBefore, "2099-12-08T13:03:06Z");
  assert.equal(result.billingType, "subscription");
  assert.ok(result.errorMessage.includes("2099-12-08T13:03:06Z"));
  // The stored conversation is handed back so the next run after the reset resumes it.
  assert.equal(result.sessionParams?.conversationId, "conv-old");
  assert.notEqual(result.clearSession, true);
  assert.ok(events.some((e) => e.eventType === "agy.quota.exhausted" && e.payload?.trigger === "cached"));
});

test("execute() still runs when the cached reading is healthy", async () => {
  const { result, runs } = await runWithCachedQuota({ table: HEALTHY_TABLE, config: {} });
  assert.equal(runs, 1);
  assert.equal(result.errorMessage, null);
  assert.equal(result.sessionParams?.conversationId, "conv-new");
});

test("execute() does not fail fast when the agent runs on a Gemini API key", async () => {
  const { runs } = await runWithCachedQuota({
    table: EXHAUSTED_TABLE,
    config: { authMethod: "gemini", env: { GEMINI_API_KEY: "AIzaTestKey" } },
  });
  assert.equal(runs, 1);
});
