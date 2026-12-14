/**
 * Regression tests for the issues found in the December 2026 adapter review.
 * Each block names the problem it pins down.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  parseExtraArgsWithWarnings,
  resolveEffectiveAgentPreferences,
} from "../dist/config-env.js";
import { escapeCmdArgument } from "../dist/exec.js";
import { startGeminiLowCostProxy, sweepOrphanedBatchJobs } from "../dist/gemini-proxy.js";
import { readGlobalConfigFileDiagnostics } from "../dist/global-config.js";
import {
  detectAgyAuthRequired,
  detectAgyQuotaExhausted,
  extractAgyDiagnosticText,
  isAgyTransientNetworkError,
  parseAgyJsonl,
} from "../dist/parse.js";
import { buildAgyPrompt, hashInstructions, renderApiAccessNote } from "../dist/prompt.js";
import { clearMemoryQuotaCache, recordRuntimeQuotaExhaustion } from "../dist/quota.js";
import {
  addUsage,
  describeAttemptFailure,
  firstNonEmptyLine,
  resolveReportedServiceTier,
} from "../dist/result.js";
import { sessionCodec } from "../dist/session.js";
import { normalizeSkillLinkPath, syncSkills } from "../dist/skills.js";

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

async function createFakeAgy(dir, body) {
  const js = path.join(dir, "fake-agy.mjs");
  await fs.writeFile(
    js,
    `{
  const a = process.argv.slice(2);
  if (a.includes("--version") || a.includes("--help") || a.at(-1) === "models" || a.at(-1) === "usage" || a.at(-2) === "usage") process.exit(0);
}
${body}`,
  );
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

const line = (obj) => JSON.stringify(obj);

// A transcript where the agent merely *reads* code that talks about 429s,
// 401s and 503s. None of that is agy's own failure.
const TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT = [
  line({ event: "init", conversation_id: "c-1" }),
  line({
    event: "step_update",
    step_update: {
      step_index: 2,
      step_type: "tool",
      state: "DONE",
      tool_name: "view_file",
      tool_info: {
        output:
          "if (res.status === 429) throw new Error('rate limit exceeded; quota exceeded until 2031-01-01T00:00:00Z');\n" +
          "if (res.status === 401) throw new Error('Unauthorized');\n" +
          "// 503 UNAVAILABLE ECONNRESET socket hang up; conversation not found",
      },
    },
  }),
  line({
    event: "step_update",
    step_update: { step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "Handled the 429 rate limit case." },
  }),
].join("\n");

// ── 1. Detection must not scan tool output / assistant text ────────────────

test("quota/auth/network/session detection ignores tool output and assistant text", async () => {
  const parsed = parseAgyJsonl(TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT);
  const input = { stdout: TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT, stderr: "", parsed };
  assert.equal(detectAgyQuotaExhausted(input), false);
  assert.equal(detectAgyAuthRequired(input).requiresAuth, false);
  assert.equal(isAgyTransientNetworkError(TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT, ""), false);
  const { isAgySessionUnrecoverableError } = await import("../dist/parse.js");
  assert.equal(isAgySessionUnrecoverableError(TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT, ""), false);
});

test("detection still sees agy's own diagnostics: stderr, plain stdout lines, error and result events", () => {
  assert.equal(detectAgyQuotaExhausted({ stdout: "", stderr: "Error: RESOURCE_EXHAUSTED 429" }), true);
  assert.equal(detectAgyQuotaExhausted({ stdout: "Error: quota exceeded for this week\n", stderr: "" }), true);
  assert.equal(
    detectAgyQuotaExhausted({
      stdout: line({ event: "error", error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } }),
      stderr: "",
    }),
    true,
  );
  const resultFailure = line({ event: "result", result: { status: "ERROR", error: "Please log in with agy login" } });
  assert.equal(detectAgyAuthRequired({ stdout: resultFailure, stderr: "" }).requiresAuth, true);
});

test("extractAgyDiagnosticText keeps plain lines and error fields only", () => {
  const text = extractAgyDiagnosticText(
    [
      "Fetching...",
      TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT,
      line({ event: "result", result: { status: "SUCCESS", response: "429 everywhere" } }),
    ].join("\n"),
  );
  assert.equal(text, "Fetching...");
});

test("normalizeSkillLinkPath strips Windows long-path prefixes and trailing separators", () => {
  const a = normalizeSkillLinkPath("\\\\?\\C:\\skills\\alpha\\");
  const b = normalizeSkillLinkPath("C:\\skills\\alpha");
  assert.equal(a, b);
});

test("a scraped reset time is only trusted from diagnostics and within a week", async () => {
  const dir = await tmp("agy-reset-");
  const stateFilePath = path.join(dir, "q.json");
  const now = Date.parse("2026-12-14T00:00:00Z");
  try {
    // Date only in the transcript: ignored -> default 15 min cooldown.
    const fromTranscript = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stdout: TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT,
      stderr: "Error: RESOURCE_EXHAUSTED 429",
      stateFilePath,
      now,
      probeFn: async () => null,
    });
    assert.equal(fromTranscript.resetAt, new Date(now + 15 * 60 * 1000).toISOString());

    // Far-future date in stderr: not a quota window -> default cooldown.
    const farFuture = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stderr: "quota will reset at 2099-12-08T13:03:06Z",
      stateFilePath,
      now,
      probeFn: async () => null,
    });
    assert.equal(farFuture.resetAt, new Date(now + 15 * 60 * 1000).toISOString());

    // Plausible date in stderr: used.
    const plausible = await recordRuntimeQuotaExhaustion({
      bucket: "gemini",
      stderr: "quota will reset at 2026-12-16T05:00:00Z",
      stateFilePath,
      now,
      probeFn: async () => null,
    });
    assert.equal(plausible.resetAt, "2026-12-16T05:00:00Z");
  } finally {
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("execute(): an agent reading 429-handling code and then crashing does not trigger paid fallback", async () => {
  const { execute } = await import("../dist/execute.js");
  const dir = await tmp("agy-no-false-fallback-");
  const prev = {
    q: process.env.AGY_QUOTA_STATE_PATH,
    g: process.env.AGY_GLOBAL_CONFIG_PATH,
  };
  process.env.AGY_QUOTA_STATE_PATH = path.join(dir, "q.json");
  process.env.AGY_GLOBAL_CONFIG_PATH = path.join(dir, "missing.json");
  clearMemoryQuotaCache();
  try {
    const cmd = await createFakeAgy(
      dir,
      `process.stdout.write(${JSON.stringify(TRANSCRIPT_WITH_SCARY_TOOL_OUTPUT + "\n")}); process.exit(1);`,
    );
    const metas = [];
    const result = await execute({
      runId: "r",
      agent: { id: "a", companyId: "c", name: "n" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: cmd,
        cwd: path.join(dir, "ws"),
        fallbackToGeminiApiKey: "enabled",
        env: { GEMINI_API_KEY: "AIza-test" },
      },
      context: {},
      onLog: async () => {},
      onMeta: async (meta) => metas.push(meta),
    });
    assert.equal(metas.length, 1, "no retry on the paid key");
    assert.equal(result.billingType, "subscription");
    assert.equal(result.errorCode, null);
    assert.equal(result.errorFamily, null);
    assert.ok(result.errorMessage && result.errorMessage.length > 0);
    const state = await fs.readFile(process.env.AGY_QUOTA_STATE_PATH, "utf8").catch(() => null);
    assert.equal(state, null, "no quota cooldown recorded");
  } finally {
    if (prev.q === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prev.q;
    if (prev.g === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prev.g;
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── 2. Failed runs always carry an error message ───────────────────────────

test("firstNonEmptyLine returns null, not an empty string", () => {
  assert.equal(firstNonEmptyLine(""), null);
  assert.equal(firstNonEmptyLine("\n  \n"), null);
  assert.equal(firstNonEmptyLine("\n boom \nmore"), "boom");
});

test("describeAttemptFailure falls through to a useful message", () => {
  assert.equal(
    describeAttemptFailure({ parsedErrorMessage: null, stderr: "", missingResult: true, exitCode: 1 }),
    "agy exited without emitting a result event; the stream-json output was truncated.",
  );
  assert.equal(
    describeAttemptFailure({ parsedErrorMessage: null, stderr: "", missingResult: false, exitCode: 3 }),
    "agy exited with code 3",
  );
  assert.equal(
    describeAttemptFailure({ parsedErrorMessage: null, stderr: "\nfatal: x\n", missingResult: true, exitCode: 1 }),
    "fatal: x",
  );
});

test("execute(): a silent crash reports an error message", async () => {
  const { execute } = await import("../dist/execute.js");
  const dir = await tmp("agy-silent-crash-");
  const prevG = process.env.AGY_GLOBAL_CONFIG_PATH;
  process.env.AGY_GLOBAL_CONFIG_PATH = path.join(dir, "missing.json");
  try {
    const cmd = await createFakeAgy(dir, "process.exit(1);");
    const result = await execute({
      runId: "r",
      agent: { id: "a", companyId: "c", name: "n" },
      runtime: { sessionId: null, sessionParams: null },
      config: { command: cmd, cwd: path.join(dir, "ws") },
      context: {},
      onLog: async () => {},
    });
    assert.equal(result.exitCode, 1);
    assert.match(result.errorMessage ?? "", /without emitting a result event/);
  } finally {
    if (prevG === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevG;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── 3. Session codec keeps the remote identity ─────────────────────────────

test("session codec round-trips remoteExecution and instructionsHash", () => {
  const params = {
    conversationId: "conv-1",
    cwd: "/w",
    remoteExecution: { kind: "ssh", host: "box", user: "me" },
    instructionsHash: "abc123",
  };
  const roundTripped = sessionCodec.deserialize(sessionCodec.serialize(params));
  assert.deepEqual(roundTripped, params);
  assert.equal("remoteExecution" in sessionCodec.serialize({ conversationId: "x", remoteExecution: "nope" }), false);
});

// ── Usage accounting ───────────────────────────────────────────────────────

test("a truncated run sums per-step usage instead of keeping only the last step", () => {
  const stdout = [
    line({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", usage: { input_tokens: 1, output_tokens: 1 } } }),
    line({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 5, thinking_tokens: 3 } } }),
    line({ event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "DONE", usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 7, thinking_tokens: 4 } } }),
  ].join("\n");
  const parsed = parseAgyJsonl(stdout);
  assert.deepEqual(parsed.usage, { inputTokens: 300, outputTokens: 30, cachedInputTokens: 12 });
  assert.equal(parsed.thinkingTokens, 7);
});

test("addUsage sums and tolerates undefined", () => {
  assert.equal(addUsage(undefined, undefined), undefined);
  assert.deepEqual(addUsage({ inputTokens: 1, outputTokens: 2 }, undefined), { inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(
    addUsage({ inputTokens: 1, outputTokens: 2, cachedInputTokens: 3 }, { inputTokens: 10, outputTokens: 20 }),
    { inputTokens: 11, outputTokens: 22, cachedInputTokens: 3 },
  );
});

// ── Service tier is observed, not assumed ──────────────────────────────────

test("resolveReportedServiceTier only reports a discounted tier the proxy actually served", () => {
  const stats = (flexTurns, batchTurns) => ({ flexTurns, batchTurns, flexRetries: 0, autoFallbacksToBatch: 0, batchJobsSubmitted: 0 });
  assert.equal(resolveReportedServiceTier("account", stats(3, 0)), undefined);
  assert.equal(resolveReportedServiceTier("gemini", null), "standard");
  assert.equal(resolveReportedServiceTier("gemini", stats(0, 0)), "standard");
  assert.equal(resolveReportedServiceTier("gemini", stats(4, 0)), "flex");
  assert.equal(resolveReportedServiceTier("gemini", stats(0, 2)), "batch");
  assert.equal(resolveReportedServiceTier("gemini", stats(5, 2)), "flex");
  assert.equal(resolveReportedServiceTier("gemini", stats(1, 2)), "batch");
});

// ── Batch proxy ────────────────────────────────────────────────────────────

async function startUpstream(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    await handler(req, res, raw ? JSON.parse(raw) : null);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("batch mode answers non-SSE streamGenerateContent with a JSON array, and survives a garbled poll", async () => {
  const dir = await tmp("agy-batch-array-");
  let requests = [];
  let polls = 0;
  const upstream = await startUpstream((req, res, body) => {
    if (req.url?.includes(":batchGenerateContent")) {
      requests = body.batch.input_config.requests.requests;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "batches/arr-1" }));
      return;
    }
    if (req.url === "/v1beta/batches/arr-1") {
      polls += 1;
      if (polls === 1) {
        // Garbled body: must be treated as transient, not abandon the job.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{not json");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          done: true,
          metadata: { state: "BATCH_STATE_SUCCEEDED" },
          response: {
            inlinedResponses: {
              inlinedResponses: requests.map((entry) => ({
                metadata: entry.metadata,
                response: { candidates: [{ content: { parts: [{ text: "OK" }] } }] },
              })),
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const proxy = await startGeminiLowCostProxy({
    mode: "batch",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 30,
    batchCoalesceMs: 0,
    flexMaxRetries: 0,
    batchPollIntervalsMs: [5],
    batchJobsFilePath: path.join(dir, "jobs.json"),
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1beta/models/m:streamGenerateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "array-key" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body), "non-SSE stream form is an array");
    assert.equal(body[0].candidates[0].content.parts[0].text, "OK");
    assert.equal(polls, 2);
  } finally {
    await proxy.close();
    await upstream.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("orphaned batch jobs from a dead process are cancelled; live ones and other keys are left alone", async () => {
  const dir = await tmp("agy-batch-sweep-");
  const jobsFilePath = path.join(dir, "jobs.json");
  const cancelled = [];
  const upstream = await startUpstream((req, res) => {
    if (req.url?.endsWith(":cancel")) cancelled.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  const { createHash } = await import("node:crypto");
  const keyHash = createHash("sha256").update("sweep-key").digest("hex").slice(0, 12);
  const base = { model: "m", state: "BATCH_STATE_RUNNING", requestCount: 1, createdAt: "x", updatedAt: "x", upstreamBaseUrl: upstream.baseUrl, apiVersion: "v1beta" };
  await fs.writeFile(
    jobsFilePath,
    JSON.stringify({
      "batches/dead": { ...base, name: "batches/dead", pid: 111, keyHash },
      "batches/alive": { ...base, name: "batches/alive", pid: 222, keyHash },
      "batches/other-key": { ...base, name: "batches/other-key", pid: 111, keyHash: "ffffffffffff" },
      "batches/legacy": { ...base, name: "batches/legacy" },
    }),
  );
  try {
    const result = await sweepOrphanedBatchJobs({
      jobsFilePath,
      upstreamBaseUrl: upstream.baseUrl,
      apiKey: "sweep-key",
      isAlive: (pid) => pid === 222,
    });
    assert.deepEqual(result, ["batches/dead"]);
    assert.deepEqual(cancelled, ["/v1beta/batches/dead:cancel"]);
    const ledger = JSON.parse(await fs.readFile(jobsFilePath, "utf8"));
    assert.deepEqual(Object.keys(ledger).sort(), ["batches/alive", "batches/legacy", "batches/other-key"]);
  } finally {
    await upstream.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Skills ─────────────────────────────────────────────────────────────────

async function writeSkill(root, name) {
  const d = path.join(root, name);
  await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(d, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  return d;
}

test("agent scope prunes links to skills removed from the company and re-points stale versions", async () => {
  const dir = await tmp("agy-skill-prune-");
  try {
    const v1 = await writeSkill(path.join(dir, "v1"), "alpha");
    const v2 = await writeSkill(path.join(dir, "v2"), "alpha");
    const gone = await writeSkill(path.join(dir, "old"), "retired");
    const skillsRootPath = path.join(dir, "root");
    const cfg = (entries) => ({
      skillsRootPath,
      paperclipRuntimeSkills: entries.map(([key, source]) => ({ key, runtimeName: key.split("/").pop(), source })),
    });
    const ctx = (config) => ({ agentId: "agent-1", companyId: "co", adapterType: "agy_local", config });

    await syncSkills(ctx(cfg([["co/alpha", v1], ["co/retired", gone]])), ["co/alpha", "co/retired"]);
    const home = path.join(skillsRootPath, ".agents", "skills");
    assert.equal(normalizeSkillLinkPath(await fs.readlink(path.join(home, "retired")), home), normalizeSkillLinkPath(gone));

    // "retired" is no longer offered at all, and alpha moved to a new version.
    await syncSkills(ctx(cfg([["co/alpha", v2]])), ["co/alpha"]);
    const names = (await fs.readdir(home)).sort();
    assert.deepEqual(names, ["alpha"]);
    assert.equal(normalizeSkillLinkPath(await fs.readlink(path.join(home, "alpha")), home), normalizeSkillLinkPath(v2));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Prompt ─────────────────────────────────────────────────────────────────

test("instructions are not re-sent on resume when unchanged, and are re-sent when they change", async () => {
  const dir = await tmp("agy-instr-");
  try {
    const file = path.join(dir, "AGENTS.md");
    await fs.writeFile(file, "BE NICE");
    const base = {
      config: { instructionsFilePath: file },
      context: {},
      env: {},
      agent: { id: "a", companyId: "c" },
      runId: "r",
      onLog: async () => {},
    };
    const fresh = await buildAgyPrompt({ ...base, conversationId: null });
    assert.match(fresh.prompt, /BE NICE/);
    assert.equal(fresh.instructionsHash, hashInstructions("BE NICE"));

    const resumed = await buildAgyPrompt({ ...base, conversationId: "c1", previousInstructionsHash: fresh.instructionsHash });
    assert.doesNotMatch(resumed.prompt, /BE NICE/);

    await fs.writeFile(file, "BE NICER");
    const changed = await buildAgyPrompt({ ...base, conversationId: "c1", previousInstructionsHash: fresh.instructionsHash });
    assert.match(changed.prompt, /BE NICER/);

    const unknown = await buildAgyPrompt({ ...base, conversationId: "c1", previousInstructionsHash: null });
    assert.match(unknown.prompt, /BE NICER/, "sessions saved before this change still get instructions");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the API access note has a PowerShell variant", () => {
  const env = { PAPERCLIP_API_URL: "http://x/api", PAPERCLIP_API_KEY: "k" };
  assert.match(renderApiAccessNote(env), /curl -s/);
  const ps = renderApiAccessNote(env, "powershell");
  assert.match(ps, /Invoke-RestMethod/);
  assert.doesNotMatch(ps, /\$\{PAPERCLIP_API_URL%/);
});

// ── Windows probe escaping ─────────────────────────────────────────────────

test("escapeCmdArgument quotes JSON settings for cmd.exe", () => {
  assert.equal(escapeCmdArgument("--version", false), '^"--version^"');
  assert.equal(escapeCmdArgument('{"modelProvider":""}', false), '^"{\\^"modelProvider\\^":\\^"\\^"}^"');
  assert.equal(escapeCmdArgument("a&b", true), '^^^"a^^^&b^^^"');
});

// ── Config hygiene ─────────────────────────────────────────────────────────

test("parseExtraArgsWithWarnings flags an unterminated quote", () => {
  assert.deepEqual(parseExtraArgsWithWarnings("--a 'b c'"), { args: ["--a", "b c"], warnings: [] });
  const res = parseExtraArgsWithWarnings('--settings "{oops');
  assert.deepEqual(res.args, ["--settings", "{oops"]);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /unterminated double quote/);
});

test("readGlobalConfigFileDiagnostics reports invalid JSON but not a missing file", async () => {
  const dir = await tmp("agy-gcfg-");
  try {
    assert.deepEqual(readGlobalConfigFileDiagnostics(path.join(dir, "none.json")), { config: {}, error: null });
    const bad = path.join(dir, "bad.json");
    await fs.writeFile(bad, "{ lowCostMode: flex");
    const res = readGlobalConfigFileDiagnostics(bad);
    assert.deepEqual(res.config, {});
    assert.match(res.error ?? "", /invalid JSON/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("per-agent batch/flex tuning accepts strings from the settings form", () => {
  const prefs = resolveEffectiveAgentPreferences(
    { batchTurnTimeoutSec: "900", batchCoalesceMs: "0", flexMaxRetries: "2" },
    { env: {}, hostEnv: {}, fileConfig: {} },
  );
  assert.equal(prefs.batchTurnTimeoutSec, 900);
  assert.equal(prefs.batchCoalesceMs, 0);
  assert.equal(prefs.flexMaxRetries, 2);
});
