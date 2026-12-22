/**
 * Tests for the December 22 comparison with agy's official docs: the agy
 * version warning on Windows, AI credits, `finished_reason`, and Gemini Helium
 * on the API key.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { failureSignature } from "../dist/breaker.js";
import { compareAgyVersions, describeAgyVersionProblem } from "../dist/cli-capabilities.js";
import { resolveApiFallbackModel } from "../dist/config-env.js";
import { execute } from "../dist/execute.js";
import { detectAgyModel, pickLiveGeminiApiEquivalent } from "../dist/models.js";
import { parseAgyJsonl } from "../dist/parse.js";
import {
  clearMemoryQuotaCache,
  creditsMayCoverExhaustion,
  parseAgyUsageOutput,
  summarizeQuotaWindows,
} from "../dist/quota.js";
import { readAgySettingsFile, usesAiCredits } from "../dist/agy-settings.js";
import { testEnvironment } from "../dist/test-environment.js";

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

async function createFakeAgy(dir, script) {
  const jsPath = path.join(dir, "fake-agy.mjs");
  await fs.writeFile(jsPath, script, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "fake-agy.cmd");
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, "fake-agy.sh");
  await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  await fs.chmod(shPath, 0o755);
  return shPath;
}

/**
 * A temp dir with its own quota state, agy settings file and run log. `run`
 * starts execute() with a fake agy: `onRun` is the script body for a real run
 * (`gemini` is true when agy was told to use the API key).
 */
async function withRunner({ settings, quotaTable, env = {} }, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-162-"));
  const runLog = path.join(dir, "runs.jsonl");
  const settingsPath = path.join(dir, "settings.json");
  const quotaPath = path.join(dir, "quota-state.json");
  if (settings !== undefined) await fs.writeFile(settingsPath, settings, "utf8");
  if (quotaTable) {
    await fs.writeFile(
      quotaPath,
      JSON.stringify(summarizeQuotaWindows(parseAgyUsageOutput(quotaTable), Date.now())),
      "utf8",
    );
  }
  try {
    return await withEnv(
      {
        AGY_QUOTA_STATE_PATH: quotaPath,
        AGY_SETTINGS_PATH: settingsPath,
        AGY_GLOBAL_CONFIG_PATH: path.join(dir, "missing.json"),
        AGY_FALLBACK_TO_GEMINI_API_KEY: undefined,
        GEMINI_API_KEY: undefined,
        ...env,
      },
      async () => {
        clearMemoryQuotaCache();
        const run = async ({ onRun, config = {}, version = "1.6.2" }) => {
          const command = await createFakeAgy(
            dir,
            `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write(${JSON.stringify(version)} + "\\n"); process.exit(0); }
if (args.includes("--help") || args.at(-1) === "models") process.exit(0);
if (args.includes("usage")) process.exit(1);
// The quotes arrive differently through a Windows .cmd shim, so ignore them.
const gemini = /modelProvider\\W+gemini/.test(args.join(" "));
fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify({ gemini }) + "\\n");
const result = (extra) => process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-1", usage: { input_tokens: 10, output_tokens: 2 }, ...extra } }) + "\\n");
const ok = () => result({ status: "SUCCESS", response: "done" });
${onRun}
`,
          );
          const logs = [];
          const result = await execute({
            runId: "run-162",
            agent: { id: "agent-162", companyId: "co-1", name: "Dev" },
            runtime: { sessionId: null, sessionParams: null },
            config: {
              command,
              model: "gemini-4-carbon-high",
              cwd: path.join(dir, "ws"),
              repeatFailureLimit: 0,
              ...config,
            },
            context: {},
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          });
          return { result, log: logs.join("") };
        };
        const runs = async () =>
          (await fs.readFile(runLog, "utf8").catch(() => ""))
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => (JSON.parse(line).gemini ? "api key" : "account"));
        return await fn({ dir, run, runs, settingsPath });
      },
    );
  } finally {
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// ── agy version on Windows ──────────────────────────────────────────────────

test("agy versions compare by number, not by text", () => {
  assert.ok(compareAgyVersions("1.6.1", "1.6.2") < 0);
  assert.ok(compareAgyVersions("1.10.0", "1.6.2") > 0);
  assert.equal(compareAgyVersions("agy version 1.6.2 (build 7)", "1.6.2"), 0);
  assert.equal(compareAgyVersions("dev", "1.6.2"), null);
});

test("an agy older than 1.6.2 is reported on Windows only", () => {
  assert.match(describeAgyVersionProblem("1.6.1", "win32"), /1\.6\.2/);
  assert.equal(describeAgyVersionProblem("1.6.2", "win32"), null);
  assert.equal(describeAgyVersionProblem("1.6.1", "linux"), null);
  assert.equal(describeAgyVersionProblem(null, "win32"), null);
});

test("Test environment warns about an old agy on Windows when skills go to the shared folder", async () => {
  await withRunner({}, async ({ dir }) => {
    const command = await createFakeAgy(
      dir,
      `if (process.argv.includes("--version")) process.stdout.write("1.6.1\\n");\nprocess.exit(0);\n`,
    );
    const versionCheck = async (config) =>
      (await testEnvironment({ adapterType: "agy_local", companyId: "co-1", config: { command, ...config } })).checks.find(
        (c) => c.code === "agy_version_skips_linked_skills",
      );
    const shared = await versionCheck({ skillsScope: "global" });
    if (process.platform === "win32") assert.equal(shared?.level, "warn");
    else assert.equal(shared, undefined);
    assert.equal(await versionCheck({}), undefined, "per-agent skills are copied, so the version does not matter");
  });
});

test("a run logs the old-agy warning on Windows when skills go to the shared folder", async () => {
  await withRunner({}, async ({ run }) => {
    const old = await run({ onRun: "ok();", version: "1.6.1", config: { skillsScope: "global" } });
    assert.equal(old.result.errorMessage, null);
    assert.equal(/older than 1\.6\.2/.test(old.log), process.platform === "win32");
  });
});

// ── AI credits ──────────────────────────────────────────────────────────────

test("agy's settings file is read with or without a byte order mark", async () => {
  await withRunner({ settings: "\uFEFF" + JSON.stringify({ useG1Credits: true, model: "Gemini 4 Neon (XHigh)" }) }, async ({ settingsPath, dir }) => {
    assert.equal((await readAgySettingsFile(settingsPath)).useG1Credits, true);
    assert.deepEqual(await readAgySettingsFile(path.join(dir, "nope.json")), {});
    assert.equal((await detectAgyModel({ settingsPath })).model, "gemini-4-neon-xhigh");
  });
});

test("AI credits come from agy's settings file unless the run's own --settings says otherwise", async () => {
  await withRunner({ settings: '{"useG1Credits":true}' }, async ({ settingsPath, dir }) => {
    assert.equal(await usesAiCredits({ extraArgs: [], settingsPath }), true);
    assert.equal(await usesAiCredits({ extraArgs: ["--settings", '{"useG1Credits":false}'], settingsPath }), false);
    assert.equal(await usesAiCredits({ extraArgs: ['--settings={"verbosity":"low"}'], settingsPath }), true);
    const off = path.join(dir, "off.json");
    await fs.writeFile(off, '{"useG1Credits":false}', "utf8");
    assert.equal(await usesAiCredits({ extraArgs: ["--settings", off], settingsPath }), false);
    assert.equal(await usesAiCredits({ extraArgs: [], settingsPath: path.join(dir, "nope.json") }), false);
  });
});

const FALLBACK_ON = { quotaFallback: "enabled", env: { GEMINI_API_KEY: "AIzaTestKey" } };

test("with AI credits on, a run at 0% plan quota stays on the account instead of the paid API key", async () => {
  await withRunner({ settings: '{"useG1Credits":true}', quotaTable: EXHAUSTED_TABLE }, async ({ run, runs }) => {
    const { result, log } = await run({ onRun: "ok();", config: FALLBACK_ON });
    assert.deepEqual(await runs(), ["account"]);
    assert.equal(result.errorMessage, null);
    assert.equal(result.billingType, "subscription");
    assert.match(log, /AI credits/);
  });
});

test("with AI credits on and fallback off, a run at 0% plan quota still starts agy", async () => {
  await withRunner({ settings: '{"useG1Credits":true}', quotaTable: EXHAUSTED_TABLE }, async ({ run, runs }) => {
    const { result } = await run({ onRun: "ok();" });
    assert.deepEqual(await runs(), ["account"]);
    assert.equal(result.errorMessage, null);
  });
});

test("with AI credits off, a run at 0% plan quota still goes to the API key", async () => {
  await withRunner({ settings: '{"useG1Credits":false}', quotaTable: EXHAUSTED_TABLE }, async ({ run, runs }) => {
    await run({ onRun: "ok();", config: FALLBACK_ON });
    assert.deepEqual(await runs(), ["api key"]);
  });
});

const CREDITS_EMPTY = `
if (gemini) ok();
else { process.stderr.write("Your AI credits balance is too low to continue.\\n"); process.exit(3); }
`;

test("when the credits run out too, the run falls back and later runs skip the doomed account attempt", async () => {
  await withRunner({ settings: '{"useG1Credits":true}', quotaTable: EXHAUSTED_TABLE }, async ({ run, runs }) => {
    const first = await run({ onRun: CREDITS_EMPTY, config: FALLBACK_ON });
    assert.equal(first.result.errorMessage, null);
    assert.equal(first.result.billingType, "api");
    assert.deepEqual(await runs(), ["account", "api key"]);

    await run({ onRun: CREDITS_EMPTY, config: FALLBACK_ON });
    assert.deepEqual(await runs(), ["account", "api key", "api key"]);
  });
});

test("empty credits are tried again after a while, because they can be topped up", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const base = { exhausted: true, remainingPct: 0, resetAt: "2099-01-01T00:00:00Z", reason: null, checkedAt: now };
  assert.equal(creditsMayCoverExhaustion(base, now), true);
  const empty = { ...base, creditsEmptyUntil: "2026-12-22T12:15:00Z" };
  assert.equal(creditsMayCoverExhaustion(empty, now), false);
  assert.equal(creditsMayCoverExhaustion(empty, now + 16 * 60_000), true);
});

test("Test environment says AI credits cover an empty plan instead of warning", async () => {
  const usage = JSON.stringify({
    command: { data: { groups: [{ name: "Gemini Models", buckets: [{ name: "Weekly Limit", remaining_fraction: 0, reset_time: "2099-12-08T13:03:06Z" }] }] } },
  });
  const script = `
const args = process.argv.slice(2);
if (args.includes("--version")) process.stdout.write("1.6.2\\n");
if (args.at(-1) === "models") process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon (High)\\n");
if (args.includes("usage")) process.stdout.write(${JSON.stringify(usage)} + "\\n");
process.exit(0);
`;
  for (const [credits, level] of [[true, "info"], [false, "warn"]]) {
    await withRunner({ settings: JSON.stringify({ useG1Credits: credits }) }, async ({ dir }) => {
      const command = await createFakeAgy(dir, script);
      const { checks } = await testEnvironment({ adapterType: "agy_local", companyId: "co-1", config: { command } });
      const check = checks.find((c) => c.code === "agy_account_quota_exhausted");
      assert.equal(check?.level, level);
      assert.equal(/AI credits/.test(check.message), credits);
    });
  }
});

// ── finished_reason ─────────────────────────────────────────────────────────

test("finished_reason is read from the result event", () => {
  const line = (result) => JSON.stringify({ event: "result", result });
  assert.equal(parseAgyJsonl(line({ status: "ERROR", finished_reason: "print_timeout" })).finishedReason, "print_timeout");
  assert.equal(parseAgyJsonl(line({ status: "SUCCESS" })).finishedReason, null);
});

test("a print timeout that names a task with 401 or 429 in it is still a timeout", async () => {
  await withRunner({}, async ({ run, runs }) => {
    const { result } = await run({
      config: FALLBACK_ON,
      onRun: `
process.stderr.write('AGY_ERROR: {"message":"terminated: node expect-401.js, node expect-429.js"}\\n');
result({ status: "ERROR", response: "half", finished_reason: "print_timeout" });
process.exitCode = 3;
`,
    });
    assert.equal(result.errorCode, "agy_print_timeout");
    assert.equal(result.errorFamily, null);
    assert.deepEqual(await runs(), ["account"], "not retried on the paid key");
  });
});

test("an answer cut off by the print timeout is a failure even when agy exits 0", async () => {
  await withRunner({}, async ({ run }) => {
    const { result } = await run({
      onRun: `result({ status: "SUCCESS", response: "half an answer", finished_reason: "print_timeout" });`,
    });
    assert.equal(result.errorCode, "agy_print_timeout");
    assert.match(result.errorMessage, /time limit/);
    assert.equal(result.summary, "half an answer");
    assert.equal(result.sessionParams.conversationId, "conv-1");
  });
});

test("an interrupted run gets its own code and does not count as a repeated failure", async () => {
  await withRunner({}, async ({ run }) => {
    const { result } = await run({
      onRun: `
process.stderr.write("stopped while running: grep 'not logged in' app.log\\n");
result({ status: "INTERRUPTED", finished_reason: "interrupted" });
process.exitCode = 130;
`,
    });
    assert.equal(result.errorCode, "agy_interrupted");
    assert.equal(failureSignature(result), null);
  });
});

test("finished_reason error keeps the text-based classification, minus the timeout guess", async () => {
  await withRunner({}, async ({ run }) => {
    const auth = await run({
      onRun: `
process.stderr.write("not logged in\\n");
result({ status: "ERROR", error: "sign in first; earlier print timeout ignored", finished_reason: "error" });
process.exitCode = 3;
`,
    });
    assert.equal(auth.result.errorCode, "agy_auth_required");
    const other = await run({
      onRun: `
result({ status: "ERROR", error: "tool crashed in print_timeout.test.js", finished_reason: "error" });
process.exitCode = 3;
`,
    });
    assert.equal(other.result.errorCode, null);
  });
});

// ── Gemini Helium on the API key ────────────────────────────────────────────

test("Helium maps to Hydrogen on an API key that does not offer Helium", () => {
  const live = new Set(["gemini-4-neon-high", "gemini-4-hydrogen-high", "gemini-4-hydrogen-low"]);
  assert.equal(pickLiveGeminiApiEquivalent("gemini-helium-high", live), "gemini-4-hydrogen-high");
  assert.equal(pickLiveGeminiApiEquivalent("gemini-helium-low", live), "gemini-4-hydrogen-low");
  assert.deepEqual(
    resolveApiFallbackModel("gemini-helium-high", {
      liveGeminiApiModelIds: live,
      pickLiveEquivalent: (requested) => pickLiveGeminiApiEquivalent(requested, live),
    }),
    { model: "gemini-4-hydrogen-high", remapped: true },
  );
});

test("another Helium tier wins over Hydrogen, and without either the best live model is used", () => {
  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-helium-high", new Set(["gemini-helium-low", "gemini-4-hydrogen-high"])),
    "gemini-helium-low",
  );
  assert.equal(pickLiveGeminiApiEquivalent("gemini-helium-high", new Set(["gemini-4-neon-high"])), "gemini-4-neon-high");
});
