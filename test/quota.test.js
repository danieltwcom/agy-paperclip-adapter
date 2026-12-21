import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildAgyArgs } from "../dist/args.js";
import {
  AGY_ACCOUNT_SETTINGS_JSON,
  AGY_GEMINI_SETTINGS_JSON,
  isAccountOnlyModel,
  isApiFallbackDisabled,
  resolveAgyModelProvider,
  resolveApiFallbackModel,
  resolveGeminiApiKey,
} from "../dist/config-env.js";
import { detectAgyQuotaExhausted } from "../dist/parse.js";
import {
  checkAccountQuotaBucket,
  classifyQuotaBucket,
  clearMemoryQuotaCache,
  extractResetTimestampFromText,
  isBucketStateFresh,
  parseAgyUsageOutput,
  recordRuntimeQuotaExhaustion,
  summarizeQuotaWindows,
} from "../dist/quota.js";
import { sessionCodec } from "../dist/session.js";

const SAMPLE_USAGE_EXHAUSTED = [
  "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-08T13:03:06Z",
  "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
  "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-06T05:40:02Z",
  "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
].join("\n");

const SAMPLE_USAGE_HEALTHY = [
  "Gemini Models\tWeekly Limit Remaining\t82%\t2026-12-08T13:03:06Z",
  "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
  "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-06T05:40:02Z",
  "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
].join("\n");

test("parseAgyUsageOutput and summarizeQuotaWindows parse both buckets and ignore disabled windows", () => {
  const windows = parseAgyUsageOutput(SAMPLE_USAGE_EXHAUSTED);
  assert.equal(windows.length, 4);
  assert.equal(windows[0].bucket, "gemini");
  assert.equal(windows[0].remainingPct, 0);
  assert.equal(windows[0].resetAt, "2026-12-08T13:03:06Z");
  assert.equal(windows[1].disabled, true);
  assert.equal(windows[2].bucket, "claude_gpt");
  assert.equal(windows[2].resetAt, "2026-12-06T05:40:02Z");

  const summary = summarizeQuotaWindows(windows, 1_000);
  assert.equal(summary.buckets.gemini?.exhausted, true);
  assert.equal(summary.buckets.gemini?.remainingPct, 0);
  assert.equal(summary.buckets.gemini?.resetAt, "2026-12-08T13:03:06Z");
  assert.equal(summary.buckets.claude_gpt?.exhausted, true);
  assert.equal(summary.buckets.claude_gpt?.resetAt, "2026-12-06T05:40:02Z");

  const mixed = summarizeQuotaWindows(parseAgyUsageOutput(SAMPLE_USAGE_HEALTHY), 2_000);
  assert.equal(mixed.buckets.gemini?.exhausted, false);
  assert.equal(mixed.buckets.gemini?.remainingPct, 82);
  assert.equal(mixed.buckets.claude_gpt?.exhausted, true);
});

test("classifyQuotaBucket maps Gemini and orchestrator models to gemini and Claude/GPT to claude_gpt", () => {
  assert.equal(classifyQuotaBucket("gemini-4-carbon-high"), "gemini");
  assert.equal(classifyQuotaBucket("gemini-pro-orchestrator-neon"), "gemini");
  assert.equal(classifyQuotaBucket("auto"), "gemini");
  assert.equal(classifyQuotaBucket("claude-opus-5-5-high"), "claude_gpt");
  assert.equal(classifyQuotaBucket("gpt-oss-120b-medium"), "claude_gpt");
});

test("isBucketStateFresh holds exhausted cache until resetAt and expires immediately after resetAt", () => {
  const resetAt = "2026-12-08T13:03:06Z";
  const resetMs = Date.parse(resetAt);
  const exhausted = {
    exhausted: true,
    remainingPct: 0,
    resetAt,
    reason: "0%",
    checkedAt: resetMs - 60 * 60 * 1000,
  };
  assert.equal(isBucketStateFresh(exhausted, resetMs - 1_000), true);
  assert.equal(isBucketStateFresh(exhausted, resetMs + 1_000), false);

  const healthy = {
    exhausted: false,
    remainingPct: 80,
    resetAt,
    reason: null,
    checkedAt: 10_000,
  };
  assert.equal(isBucketStateFresh(healthy, 10_000 + 60_000), true);
  assert.equal(isBucketStateFresh(healthy, 10_000 + 3 * 60_000), false);
});

test("checkAccountQuotaBucket caches to disk across calls and re-probes once resetAt passes", async () => {
  clearMemoryQuotaCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-quota-test-"));
  const stateFilePath = path.join(tmpDir, "quota-state.json");
  try {
    const resetAt = "2026-12-08T13:03:06Z";
    const beforeReset = Date.parse(resetAt) - 60_000;
    const afterReset = Date.parse(resetAt) + 1_000;
    let probeCount = 0;

    // 1. First call probes and persists 0% exhausted state
    const first = await checkAccountQuotaBucket({
      bucket: "gemini",
      stateFilePath,
      now: beforeReset,
      probeFn: async () => {
        probeCount += 1;
        return summarizeQuotaWindows(parseAgyUsageOutput(SAMPLE_USAGE_EXHAUSTED), beforeReset);
      },
    });
    assert.equal(probeCount, 1);
    assert.equal(first?.exhausted, true);

    // 2. Second call before resetAt reads from disk cache without re-probing
    const second = await checkAccountQuotaBucket({
      bucket: "gemini",
      stateFilePath,
      now: beforeReset + 30_000,
      probeFn: async () => {
        probeCount += 1;
        return null;
      },
    });
    assert.equal(probeCount, 1);
    assert.equal(second?.exhausted, true);

    // 3. Call after resetAt re-probes and automatically recovers back to healthy
    const third = await checkAccountQuotaBucket({
      bucket: "gemini",
      stateFilePath,
      now: afterReset,
      probeFn: async () => {
        probeCount += 1;
        return summarizeQuotaWindows(parseAgyUsageOutput(SAMPLE_USAGE_HEALTHY), afterReset);
      },
    });
    assert.equal(probeCount, 2);
    assert.equal(third?.exhausted, false);
    assert.equal(third?.remainingPct, 82);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("recordRuntimeQuotaExhaustion captures reset timestamp from probe or stderr and persists cooldown", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-quota-reactive-"));
  const stateFilePath = path.join(tmpDir, "quota-state.json");
  try {
    const now = Date.parse("2026-12-05T04:00:00Z");
    const recorded = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stateFilePath,
      now,
      stderr: "Error: quota will reset at 2026-12-08T13:03:06Z",
      probeFn: async () => null,
    });
    assert.equal(recorded.exhausted, true);
    assert.equal(recorded.resetAt, "2026-12-08T13:03:06Z");

    // Subsequent agent immediately sees cached exhaustion without spawning a probe
    let probed = false;
    const cached = await checkAccountQuotaBucket({
      bucket: "gemini",
      stateFilePath,
      now: now + 5_000,
      probeFn: async () => {
        probed = true;
        return null;
      },
    });
    assert.equal(probed, false);
    assert.equal(cached?.exhausted, true);
    assert.equal(cached?.resetAt, "2026-12-08T13:03:06Z");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveApiFallbackModel remaps account-only models and preserves shared Gemini models", () => {
  // CEO orchestrator -> gemini-4-neon-xhigh
  assert.deepEqual(resolveApiFallbackModel("gemini-pro-orchestrator-neon"), {
    model: "gemini-4-neon-xhigh",
    remapped: true,
  });
  assert.deepEqual(resolveApiFallbackModel("gemini-pro-orchestrator"), {
    model: "gemini-4-carbon-high",
    remapped: true,
  });
  assert.deepEqual(resolveApiFallbackModel("gemini-pro-orchestrator-argon"), {
    model: "gemini-4-argon-high",
    remapped: true,
  });
  assert.deepEqual(resolveApiFallbackModel("claude-opus-5-5-high"), {
    model: "gemini-4-neon-xhigh",
    remapped: true,
  });

  // Shared Gemini models stay unchanged
  assert.deepEqual(resolveApiFallbackModel("gemini-4-carbon-high"), {
    model: "gemini-4-carbon-high",
    remapped: false,
  });
  assert.deepEqual(resolveApiFallbackModel("gemini-4-hydrogen-high"), {
    model: "gemini-4-hydrogen-high",
    remapped: false,
  });
  assert.deepEqual(resolveApiFallbackModel("auto"), {
    model: "auto",
    remapped: false,
  });

  // Explicit per-agent fallbackModel overrides even shared models
  assert.deepEqual(
    resolveApiFallbackModel("gemini-4-carbon-high", {
      configuredFallbackModel: "gemini-4-hydrogen-low",
    }),
    { model: "gemini-4-hydrogen-low", remapped: true },
  );

  // Global AGY_FALLBACK_MODEL overrides account-only models without touching shared Gemini models
  assert.deepEqual(
    resolveApiFallbackModel("claude-sonnet-5-5-high", { envFallbackModel: "gemini-4-carbon-high" }),
    { model: "gemini-4-carbon-high", remapped: true },
  );
  assert.deepEqual(
    resolveApiFallbackModel("gemini-4-carbon-high", { envFallbackModel: "gemini-4-hydrogen-low" }),
    { model: "gemini-4-carbon-high", remapped: false },
  );

  assert.equal(isAccountOnlyModel("gemini-pro-orchestrator-neon"), true);
  assert.equal(isAccountOnlyModel("gemini-4-carbon-high"), false);
});

test("auth preference, GEMINI_API_KEY precedence, settings args, session authMode, and quota detection", () => {
  assert.equal(resolveAgyModelProvider({}), "");
  assert.equal(resolveAgyModelProvider({ modelProvider: "account" }), "account");
  assert.equal(resolveAgyModelProvider({ modelProvider: "gemini" }), "gemini");

  // Per-agent env beats host env; host env is picked up when agent env is empty
  assert.equal(resolveGeminiApiKey({ GEMINI_API_KEY: "agent-key" }, { GEMINI_API_KEY: "host-key" }), "agent-key");
  assert.equal(resolveGeminiApiKey({}, { GEMINI_API_KEY: "host-key" }), "host-key");
  assert.equal(resolveGeminiApiKey({}, {}), null);
  assert.equal(isApiFallbackDisabled({}, { AGY_DISABLE_API_FALLBACK: "1" }), true);
  assert.equal(isApiFallbackDisabled({}, {}), false);

  // buildAgyArgs passes explicit settings JSON for both account and gemini authMode
  const accountArgs = buildAgyArgs({
    prompt: "hi",
    conversationId: null,
    model: "gemini-4-carbon-high",
    effort: "",
    cwd: "/w",
    skillsAddDir: null,
    sandbox: false,
    disableSlashCommands: false,
    agyAgent: "",
    timeoutSec: 0,
    authMode: "account",
    extraArgs: [],
  });
  assert.equal(accountArgs[accountArgs.indexOf("--settings") + 1], AGY_ACCOUNT_SETTINGS_JSON);

  const geminiArgs = buildAgyArgs({
    prompt: "hi",
    conversationId: null,
    model: "gemini-4-neon-xhigh",
    effort: "",
    cwd: "/w",
    skillsAddDir: null,
    sandbox: false,
    disableSlashCommands: false,
    agyAgent: "",
    timeoutSec: 0,
    authMode: "gemini",
    extraArgs: [],
  });
  assert.equal(geminiArgs[geminiArgs.indexOf("--settings") + 1], AGY_GEMINI_SETTINGS_JSON);

  // Session codec preserves authMode round-trip
  const serialized = sessionCodec.serialize({
    conversationId: "conv-42",
    cwd: "/w",
    authMode: "gemini",
  });
  assert.deepEqual(serialized, {
    conversationId: "conv-42",
    cwd: "/w",
    authMode: "gemini",
  });
  assert.deepEqual(sessionCodec.deserialize(serialized), serialized);

  // Expanded quota detection and timestamp extraction
  assert.ok(detectAgyQuotaExhausted({ stderr: "Weekly Limit Remaining: 0%" }));
  assert.ok(detectAgyQuotaExhausted({ stderr: "You have exhausted your capacity on this model" }));
  assert.ok(detectAgyQuotaExhausted({ stderr: "Your AI credits balance is too low to continue." }));
  assert.ok(detectAgyQuotaExhausted({ stderr: "Your quota will reset at 2026-12-08T13:03:06Z" }));
  assert.equal(
    extractResetTimestampFromText("Your quota will reset at 2026-12-08T13:03:06Z."),
    "2026-12-08T13:03:06Z",
  );
});

/**
 * Script prefix for fake agy binaries: exit quietly for the adapter's own
 * capability / catalog / quota probes (`--version`, `--help`, `models`,
 * `usage`) so a test only observes real run invocations.
 */
const IGNORE_PROBES = `
{
  const probeArgs = process.argv.slice(2);
  if (probeArgs.includes("--version") || probeArgs.includes("--help") || probeArgs.at(-1) === "models" || probeArgs.at(-1) === "usage" || probeArgs.at(-2) === "usage") {
    process.exit(0);
  }
}
`;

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

test("execute() keeps Gemini API key fallback disabled by default until opted in", async () => {
  const { execute } = await import("../dist/execute.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-default-disabled-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevKeyEnv = process.env.GEMINI_API_KEY;
  const prevFallbackEnv = process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    process.env.GEMINI_API_KEY = "AIzaAvailableKey";
    delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-config.json");
    clearMemoryQuotaCache();

    // No cached reading: the first run starts agy and hits the 429.
    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
const args = process.argv.slice(2);
if (args.includes("usage")) {
  process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t0%\\t2099-12-08T13:03:06Z\\n");
  process.exit(0);
}
process.stderr.write("Error: RESOURCE_EXHAUSTED 429\\n");
process.exit(1);
`,
    );

    const logs = [];
    const metas = [];
    const result = await execute({
      runId: "run-disabled-1",
      agent: { id: "agent-1", companyId: "co-1", name: "Agent" },
      runtime: { sessionId: null, sessionParams: null },
      config: { command: fakeAgy, model: "gemini-4-carbon-high", cwd: workspaceDir },
      context: {},
      onMeta: async (meta) => metas.push(meta),
      onLog: async (_stream, chunk) => logs.push(chunk),
    });

    assert.equal(result.exitCode, 1);
    assert.equal(result.billingType, "subscription");
    assert.equal(metas.length, 1);
    assert.equal(
      metas[0].commandArgs[metas[0].commandArgs.indexOf("--settings") + 1],
      AGY_ACCOUNT_SETTINGS_JSON,
    );
    assert.ok(logs.join("").includes("AGY_FALLBACK_TO_GEMINI_API_KEY=true"));
    assert.equal(result.retryNotBefore, "2099-12-08T13:03:06Z");

    // The exhaustion is now recorded, so the next run does not start agy at all.
    logs.length = 0;
    const next = await execute({
      runId: "run-disabled-2",
      agent: { id: "agent-1", companyId: "co-1", name: "Agent" },
      runtime: { sessionId: null, sessionParams: null },
      config: { command: fakeAgy, model: "gemini-4-carbon-high", cwd: workspaceDir },
      context: {},
      onMeta: async (meta) => metas.push(meta),
      onLog: async (_stream, chunk) => logs.push(chunk),
    });
    assert.equal(metas.length, 1, "no second agy run");
    assert.equal(next.errorCode, "agy_quota_exhausted");
    assert.equal(next.retryNotBefore, "2099-12-08T13:03:06Z");
    assert.equal(next.billingType, "subscription");
    assert.ok(logs.join("").includes("AGY_FALLBACK_TO_GEMINI_API_KEY=true"));
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevKeyEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKeyEnv;
    if (prevFallbackEnv === undefined) delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    else process.env.AGY_FALLBACK_TO_GEMINI_API_KEY = prevFallbackEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("execute() proactively falls back to Gemini API key with remapped CEO model and independent lowCostMode when globally opted in", async () => {
  const { execute } = await import("../dist/execute.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-proactive-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const logFile = path.join(tmpDir, "invocations.jsonl");
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevKeyEnv = process.env.GEMINI_API_KEY;
  const prevFallbackEnv = process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
  const prevLowCostEnv = process.env.AGY_LOW_COST_MODE;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    process.env.GEMINI_API_KEY = "AIzaHostFallbackKey";
    process.env.AGY_FALLBACK_TO_GEMINI_API_KEY = "true";
    process.env.AGY_LOW_COST_MODE = "flex";
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-config.json");
    clearMemoryQuotaCache();

    // Seed shared quota cache as observed from `agy --settings '{"modelProvider":""}' usage`
    const exhaustedSnapshot = summarizeQuotaWindows(
      parseAgyUsageOutput("Gemini Models\tWeekly Limit Remaining\t0%\t2099-12-08T13:03:06Z\n"),
      Date.now(),
    );
    await fs.writeFile(statePath, JSON.stringify(exhaustedSnapshot, null, 2), "utf8");

    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
import fs from "node:fs";
${IGNORE_PROBES}
const args = process.argv.slice(2);
fs.appendFileSync(
  ${JSON.stringify(logFile)},
  JSON.stringify({
    args,
    key: process.env.GEMINI_API_KEY || "",
    baseUrl: process.env.GOOGLE_GEMINI_BASE_URL || "",
  }) + "\\n"
);
process.stdout.write(
  JSON.stringify({ event: "init", conversation_id: "conv-api-1", init: { tools: [] } }) + "\\n" +
  JSON.stringify({ event: "result", result: { conversation_id: "conv-api-1", status: "SUCCESS", response: "OK_API", usage: { input_tokens: 10, output_tokens: 5 } } }) + "\\n"
);
process.exit(0);
`,
    );

    const logs = [];
    const metas = [];
    const result = await execute({
      runId: "run-proactive-1",
      agent: { id: "agent-ceo", companyId: "co-1", name: "CEO" },
      runtime: {
        sessionId: "conv-old-account",
        sessionParams: { conversationId: "conv-old-account", cwd: workspaceDir, authMode: "account" },
      },
      config: {
        command: fakeAgy,
        model: "gemini-pro-orchestrator-neon",
        cwd: workspaceDir,
      },
      context: {},
      onMeta: async (meta) => {
        metas.push(meta);
      },
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.billingType, "api");
    // The proxy was started (see baseUrl below) but this fake agy never sent a
    // model call through it, so nothing was actually served at the Flex rate.
    assert.equal(result.pricingContext?.serviceTier, "standard");
    assert.equal(result.model, "gemini-4-neon-xhigh");
    assert.equal(result.sessionParams?.authMode, "gemini");
    assert.equal(result.sessionId, "conv-api-1");

    // Exactly 1 invocation — skipped the doomed Google account run completely
    assert.equal(metas.length, 1);
    const runArgs = metas[0].commandArgs;
    assert.equal(runArgs[runArgs.indexOf("--settings") + 1], AGY_GEMINI_SETTINGS_JSON);
    assert.equal(runArgs[runArgs.indexOf("--model") + 1], "gemini-4-neon-xhigh");
    assert.equal(runArgs.includes("--conversation"), false, "must not resume an account session on gemini backend");

    const invocations = (await fs.readFile(logFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].key, "AIzaHostFallbackKey");
    assert.match(invocations[0].baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(logs.join("").includes("gemini-pro-orchestrator-neon -> gemini-4-neon-xhigh"));
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevKeyEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKeyEnv;
    if (prevFallbackEnv === undefined) delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    else process.env.AGY_FALLBACK_TO_GEMINI_API_KEY = prevFallbackEnv;
    if (prevLowCostEnv === undefined) delete process.env.AGY_LOW_COST_MODE;
    else process.env.AGY_LOW_COST_MODE = prevLowCostEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("execute() reactively falls back to Gemini API key when per-agent fallback is enabled and an account run hits 429", async () => {
  const { execute } = await import("../dist/execute.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-reactive-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevKeyEnv = process.env.GEMINI_API_KEY;
  const prevFallbackEnv = process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    process.env.GEMINI_API_KEY = "AIzaReactiveKey";
    delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-config.json");
    clearMemoryQuotaCache();

    // Seed healthy Google account quota so initial attempt uses Google account
    const healthySnapshot = summarizeQuotaWindows(
      parseAgyUsageOutput("Gemini Models\tWeekly Limit Remaining\t50%\t2099-12-08T13:03:06Z\n"),
      Date.now(),
    );
    await fs.writeFile(statePath, JSON.stringify(healthySnapshot, null, 2), "utf8");

    const nearReset = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "Z");
    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
${IGNORE_PROBES}
const args = process.argv.slice(2);
const settingsIdx = args.indexOf("--settings");
const settingsVal = settingsIdx >= 0 ? args[settingsIdx + 1] : "";
// Match regardless of Windows .cmd quote stripping
if (!/gemini/i.test(settingsVal)) {
  process.stderr.write("Error: RESOURCE_EXHAUSTED 429 quota will reset at ${nearReset}\\n");
  process.exit(1);
}
process.stdout.write(
  JSON.stringify({ event: "init", conversation_id: "conv-reactive-api", init: { tools: [] } }) + "\\n" +
  JSON.stringify({ event: "result", result: { conversation_id: "conv-reactive-api", status: "SUCCESS", response: "OK_REACTIVE", usage: { input_tokens: 12, output_tokens: 6 } } }) + "\\n"
);
process.exit(0);
`,
    );

    const metas = [];
    const result = await execute({
      runId: "run-reactive-1",
      agent: { id: "agent-dev", companyId: "co-1", name: "Dev" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-4-carbon-high",
        fallbackToGeminiApiKey: "enabled",
        cwd: workspaceDir,
      },
      context: {},
      onMeta: async (meta) => {
        metas.push(meta);
      },
      onLog: async () => {},
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.billingType, "api");
    assert.equal(result.pricingContext?.serviceTier, "standard");
    assert.equal(result.model, "gemini-4-carbon-high");
    assert.equal(result.sessionParams?.authMode, "gemini");
    assert.equal(result.summary, "OK_REACTIVE");

    assert.equal(metas.length, 2);
    assert.equal(
      metas[0].commandArgs[metas[0].commandArgs.indexOf("--settings") + 1],
      AGY_ACCOUNT_SETTINGS_JSON,
    );
    assert.equal(
      metas[1].commandArgs[metas[1].commandArgs.indexOf("--settings") + 1],
      AGY_GEMINI_SETTINGS_JSON,
    );

    // Cooldown persisted on disk for subsequent agents
    const savedState = JSON.parse(await fs.readFile(statePath, "utf8"));
    assert.equal(savedState.buckets.gemini.exhausted, true);
    assert.equal(savedState.buckets.gemini.resetAt, nearReset);
    // The account attempt is kept for the record but not billed as API usage.
    assert.equal(result.resultJson.previous_attempts?.[0]?.authMode, "account");
    assert.equal(result.resultJson.previous_attempts?.[0]?.reason, "account_quota_exhausted");
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevKeyEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKeyEnv;
    if (prevFallbackEnv === undefined) delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    else process.env.AGY_FALLBACK_TO_GEMINI_API_KEY = prevFallbackEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("execute() strips GEMINI_API_KEY during account runs but keeps it for reactive gemini fallback", async () => {
  const { execute } = await import("../dist/execute.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-exec-strip-key-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const seenPath = path.join(tmpDir, "seen-keys.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevKeyEnv = process.env.GEMINI_API_KEY;
  const prevFallbackEnv = process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    delete process.env.GEMINI_API_KEY;
    delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-config.json");
    clearMemoryQuotaCache();

    const healthySnapshot = summarizeQuotaWindows(
      parseAgyUsageOutput("Gemini Models\tWeekly Limit Remaining\t50%\t2099-12-08T13:03:06Z\n"),
      Date.now(),
    );
    await fs.writeFile(statePath, JSON.stringify(healthySnapshot, null, 2), "utf8");

    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
import fs from "node:fs";
${IGNORE_PROBES}
const args = process.argv.slice(2);
const settingsIdx = args.indexOf("--settings");
const settingsVal = settingsIdx >= 0 ? args[settingsIdx + 1] : "";
const mode = /gemini/i.test(settingsVal) ? "gemini" : "account";
const log = fs.existsSync(${JSON.stringify(seenPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(seenPath)}, "utf8")) : [];
log.push({ mode, key: process.env.GEMINI_API_KEY ?? null });
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(log), "utf8");
if (mode === "account" && process.env.AGY_TEST_TRIGGER_429 === "1") {
  process.stderr.write("Error: RESOURCE_EXHAUSTED 429 quota will reset at 2099-12-08T13:03:06Z\\n");
  process.exit(1);
}
process.stdout.write(
  JSON.stringify({ event: "init", conversation_id: "conv-" + mode, init: { tools: [] } }) + "\\n" +
  JSON.stringify({ event: "result", result: { conversation_id: "conv-" + mode, status: "SUCCESS", response: "OK_" + mode, usage: { input_tokens: 10, output_tokens: 5 } } }) + "\\n"
);
process.exit(0);
`,
    );

    // Case 1: Fallback disabled, Paperclip Secret env binds GEMINI_API_KEY -> stripped on account run
    const resDisabled = await execute({
      runId: "run-strip-disabled",
      agent: { id: "agent-dev", companyId: "co-1", name: "Dev" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-4-carbon-high",
        fallbackToGeminiApiKey: "disabled",
        cwd: workspaceDir,
        env: { GEMINI_API_KEY: "AIza-secret-from-paperclip" },
      },
      context: {},
      onLog: async () => {},
    });
    assert.equal(resDisabled.exitCode, 0);
    let log = JSON.parse(await fs.readFile(seenPath, "utf8"));
    assert.deepEqual(log, [{ mode: "account", key: null }]);

    // Case 2: Fallback enabled + 429 on account attempt -> stripped on account attempt, restored on gemini fallback
    await fs.writeFile(seenPath, "[]", "utf8");
    const resFallback = await execute({
      runId: "run-strip-fallback",
      agent: { id: "agent-dev", companyId: "co-1", name: "Dev" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-4-carbon-high",
        fallbackToGeminiApiKey: "enabled",
        cwd: workspaceDir,
        env: { GEMINI_API_KEY: "AIza-secret-from-paperclip", AGY_TEST_TRIGGER_429: "1" },
      },
      context: {},
      onLog: async () => {},
    });
    assert.equal(resFallback.exitCode, 0);
    assert.equal(resFallback.billingType, "api");
    log = JSON.parse(await fs.readFile(seenPath, "utf8"));
    assert.deepEqual(log, [
      { mode: "account", key: null },
      { mode: "gemini", key: "AIza-secret-from-paperclip" },
    ]);
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevKeyEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKeyEnv;
    if (prevFallbackEnv === undefined) delete process.env.AGY_FALLBACK_TO_GEMINI_API_KEY;
    else process.env.AGY_FALLBACK_TO_GEMINI_API_KEY = prevFallbackEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
