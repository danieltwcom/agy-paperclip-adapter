/**
 * Tests for the repeated-failure breaker and for surviving one MCP server that
 * agy rejects.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkRepeatFailureBreaker,
  failureSignature,
  hashAgentConfig,
  normalizeFailureText,
  recordRepeatFailureOutcome,
  repeatFailureBackoffMs,
  resolveRepeatFailureLimit,
  REPEAT_FAILURE_BASE_BACKOFF_MS,
  REPEAT_FAILURE_MAX_BACKOFF_MS,
} from "../dist/breaker.js";
import { execute } from "../dist/execute.js";
import { findRejectedMcpServers } from "../dist/mcp.js";
import { clearMemoryQuotaCache } from "../dist/quota.js";

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

const failed = (errorMessage, extra = {}) => ({
  exitCode: 1,
  signal: null,
  timedOut: false,
  errorMessage,
  errorCode: null,
  ...extra,
});
const ok = { exitCode: 0, signal: null, timedOut: false, errorMessage: null };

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

// ── Signatures ──────────────────────────────────────────────────────────────

test("the same failure on two runs gets the same signature despite ids, times and numbers", () => {
  const a = failed("spawn ENAMETOOLONG (pid 4120) at 2026-12-21T10:00:01Z run 3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90");
  const b = failed("spawn ENAMETOOLONG (pid 9981) at 2026-12-21T11:42:17.5Z run 11111111-2222-4333-8444-555555555555");
  assert.equal(failureSignature(a), failureSignature(b));
  assert.notEqual(failureSignature(a), failureSignature(failed("GEMINI_API_KEY is not set")));
  assert.equal(normalizeFailureText("a\n\n b \nc\nd"), "a | b | c");
});

test("failures with their own retry timing, timeouts and cancels never count", () => {
  for (const errorCode of [
    "cancelled",
    "agy_quota_exhausted",
    "agy_rate_limited",
    "agy_network_unavailable",
    "agy_print_timeout",
    "agy_repeated_failure",
  ]) {
    assert.equal(failureSignature(failed("x", { errorCode })), null, errorCode);
  }
  assert.equal(failureSignature(failed("x", { errorFamily: "transient_upstream" })), null);
  assert.equal(failureSignature(failed("x", { errorFamily: "provider_quota" })), null);
  assert.equal(failureSignature(failed("x", { timedOut: true })), null);
  assert.equal(failureSignature(ok), null);
  assert.ok(failureSignature(failed("x", { errorCode: "agy_auth_required" })));
});

test("the repeat-failure limit comes from the agent, then the host, then defaults to 3", () => {
  assert.equal(resolveRepeatFailureLimit({}, {}), 3);
  assert.equal(resolveRepeatFailureLimit({}, { AGY_REPEAT_FAILURE_LIMIT: "5" }), 5);
  assert.equal(resolveRepeatFailureLimit({ repeatFailureLimit: "0" }, { AGY_REPEAT_FAILURE_LIMIT: "5" }), 0);
  assert.equal(resolveRepeatFailureLimit({ repeatFailureLimit: -1 }, {}), 3);
});

test("backoff starts at 5 minutes, doubles and stops at 6 hours", () => {
  assert.equal(repeatFailureBackoffMs(3, 3), REPEAT_FAILURE_BASE_BACKOFF_MS);
  assert.equal(repeatFailureBackoffMs(4, 3), 2 * REPEAT_FAILURE_BASE_BACKOFF_MS);
  assert.equal(repeatFailureBackoffMs(40, 3), REPEAT_FAILURE_MAX_BACKOFF_MS);
});

// ── Breaker state ───────────────────────────────────────────────────────────

test("the breaker opens after three identical failures, lets one run through after the backoff and clears on success", async () => {
  const dir = await tmp("agy-breaker-");
  const filePath = path.join(dir, "streaks.json");
  try {
    const configHash = hashAgentConfig({ model: "auto" });
    const base = { agentId: "a1", configHash, filePath };
    const t0 = Date.parse("2026-12-21T10:00:00Z");
    for (let i = 0; i < 3; i += 1) {
      const before = await checkRepeatFailureBreaker({ ...base, limit: 3, now: t0 + i });
      assert.equal(before.open, false, `run ${i + 1} is allowed`);
      await recordRepeatFailureOutcome({ ...base, result: failed("GEMINI_API_KEY is not set"), now: t0 + i });
    }
    const open = await checkRepeatFailureBreaker({ ...base, limit: 3, now: t0 + 60_000 });
    assert.equal(open.open, true);
    assert.equal(open.retryNotBefore, new Date(t0 + 2 + REPEAT_FAILURE_BASE_BACKOFF_MS).toISOString());
    assert.equal(open.streak.count, 3);

    // Another agent and a changed config are not affected.
    assert.equal((await checkRepeatFailureBreaker({ ...base, agentId: "a2", limit: 3, now: t0 + 60_000 })).open, false);
    assert.equal(
      (await checkRepeatFailureBreaker({ ...base, configHash: hashAgentConfig({ model: "x" }), limit: 3, now: t0 + 60_000 })).open,
      false,
    );
    // Limit 0 turns it off.
    assert.equal((await checkRepeatFailureBreaker({ ...base, limit: 0, now: t0 + 60_000 })).open, false);

    // After the backoff one run goes through; failing again doubles the wait.
    const later = t0 + 2 + REPEAT_FAILURE_BASE_BACKOFF_MS;
    assert.equal((await checkRepeatFailureBreaker({ ...base, limit: 3, now: later })).open, false);
    await recordRepeatFailureOutcome({ ...base, result: failed("GEMINI_API_KEY is not set"), now: later });
    const again = await checkRepeatFailureBreaker({ ...base, limit: 3, now: later + 1 });
    assert.equal(again.retryNotBefore, new Date(later + 2 * REPEAT_FAILURE_BASE_BACKOFF_MS).toISOString());

    // A transient failure leaves the streak alone; a success clears it.
    await recordRepeatFailureOutcome({ ...base, result: failed("x", { errorCode: "agy_network_unavailable" }) });
    assert.equal((await checkRepeatFailureBreaker({ ...base, limit: 3, now: later + 1 })).open, true);
    await recordRepeatFailureOutcome({ ...base, result: ok });
    assert.equal((await checkRepeatFailureBreaker({ ...base, limit: 3, now: later + 1 })).open, false);
    assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a different failure restarts the count", async () => {
  const dir = await tmp("agy-breaker-");
  const filePath = path.join(dir, "streaks.json");
  try {
    const base = { agentId: "a1", configHash: "h", filePath };
    await recordRepeatFailureOutcome({ ...base, result: failed("first problem") });
    await recordRepeatFailureOutcome({ ...base, result: failed("first problem") });
    const streak = await recordRepeatFailureOutcome({ ...base, result: failed("second problem") });
    assert.equal(streak.count, 1);
    assert.equal(streak.errorSummary, "second problem");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Breaker in execute() ────────────────────────────────────────────────────

test("execute() stops starting agy after three identical failures and keeps the conversation", async () => {
  const dir = await tmp("agy-breaker-exec-");
  const runLog = path.join(dir, "runs.log");
  const prev = {
    AGY_FAILURE_STREAKS_PATH: process.env.AGY_FAILURE_STREAKS_PATH,
    AGY_QUOTA_STATE_PATH: process.env.AGY_QUOTA_STATE_PATH,
    AGY_GLOBAL_CONFIG_PATH: process.env.AGY_GLOBAL_CONFIG_PATH,
  };
  try {
    process.env.AGY_FAILURE_STREAKS_PATH = path.join(dir, "streaks.json");
    process.env.AGY_QUOTA_STATE_PATH = path.join(dir, "quota.json");
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(dir, "missing.json");
    clearMemoryQuotaCache();
    const fakeAgy = await createFakeAgyCommand(
      dir,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("--help") || args.at(-1) === "models") process.exit(0);
fs.appendFileSync(${JSON.stringify(runLog)}, "run\\n");
process.stderr.write("Error: agent profile 'reviewer' not found\\n");
process.exit(2);
`,
    );
    const run = (n, events = []) =>
      execute({
        runId: `run-breaker-${n}`,
        agent: { id: "agent-breaker", companyId: "co-1", name: "Dev" },
        runtime: { sessionId: "conv-1", sessionParams: { conversationId: "conv-1", cwd: path.join(dir, "ws") } },
        config: { command: fakeAgy, model: "auto", cwd: path.join(dir, "ws"), agyAgent: "reviewer" },
        context: {},
        onLog: async () => {},
        onEvent: async (event) => events.push(event),
      });

    for (let i = 1; i <= 3; i += 1) {
      const result = await run(i);
      assert.notEqual(result.errorCode, "agy_repeated_failure", `run ${i} starts agy`);
    }
    const events = [];
    const refused = await run(4, events);
    const runs = (await fs.readFile(runLog, "utf8")).trim().split(/\r?\n/).length;
    assert.ok(runs >= 3, "the first three runs started agy");
    const before = runs;
    assert.equal(refused.errorCode, "agy_repeated_failure");
    assert.ok(refused.errorMessage.includes("last 3 runs failed the same way"));
    assert.ok(Date.parse(refused.retryNotBefore) > Date.now());
    assert.equal(refused.sessionParams?.conversationId, "conv-1");
    assert.ok(events.some((e) => e.eventType === "agy.repeated_failure"));
    assert.equal((await fs.readFile(runLog, "utf8")).trim().split(/\r?\n/).length, before, "agy was not started");
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Rejected MCP servers ────────────────────────────────────────────────────

test("findRejectedMcpServers only blames a server named in an MCP error line", () => {
  const names = ["cloudflare-diagrams", "github", "paperclip"];
  assert.deepEqual(
    findRejectedMcpServers(names, "Error: MCP server cloudflare-diagrams: tool draw has an invalid input schema"),
    ["cloudflare-diagrams"],
  );
  // A name inside another word, or a line that is not an MCP error, does not count.
  assert.deepEqual(findRejectedMcpServers(names, "Error: failed to fetch https://github.com/x"), []);
  assert.deepEqual(findRejectedMcpServers(names, "connected to MCP server github"), []);
  assert.deepEqual(findRejectedMcpServers(names, "Error: MCP server github-enterprise rejected"), []);
});

test("execute() retries once without an MCP server that agy rejected", async () => {
  const dir = await tmp("agy-mcp-reject-");
  const runLog = path.join(dir, "runs.jsonl");
  const prev = {
    AGY_PAPERCLIP_STATE_DIR: process.env.AGY_PAPERCLIP_STATE_DIR,
    AGY_GLOBAL_CONFIG_PATH: process.env.AGY_GLOBAL_CONFIG_PATH,
    AGY_QUOTA_STATE_PATH: process.env.AGY_QUOTA_STATE_PATH,
  };
  try {
    process.env.AGY_PAPERCLIP_STATE_DIR = path.join(dir, "state");
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(dir, "missing.json");
    process.env.AGY_QUOTA_STATE_PATH = path.join(dir, "quota.json");
    clearMemoryQuotaCache();
    const fakeAgy = await createFakeAgyCommand(
      dir,
      `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("--help") || args.at(-1) === "models") process.exit(0);
let servers = [];
args.forEach((arg, i) => {
  if (arg !== "--add-dir") return;
  const file = path.join(args[i + 1], ".agents", "mcp_config.json");
  if (fs.existsSync(file)) servers = Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers);
});
fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify(servers) + "\\n");
if (servers.includes("cloudflare-diagrams")) {
  process.stderr.write("Error: MCP server cloudflare-diagrams: tool draw has an invalid input schema\\n");
  process.exit(3);
}
process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-ok", status: "SUCCESS", response: "done", usage: { input_tokens: 10, output_tokens: 2 } } }) + "\\n");
process.exit(0);
`,
    );
    const events = [];
    const result = await execute({
      runId: "run-mcp-reject",
      agent: { id: "agent-mcp", companyId: "co-1", name: "Dev" },
      runtime: { sessionId: null, sessionParams: null },
      config: { command: fakeAgy, model: "auto", cwd: path.join(dir, "ws") },
      context: {},
      runtimeMcp: {
        getServers: () => [
          { name: "cloudflare-diagrams", url: "https://diagrams.example/mcp", token: "t1" },
          { name: "github", url: "https://github.example/mcp", token: "t2" },
        ],
      },
      onLog: async () => {},
      onEvent: async (event) => events.push(event),
    });
    const runs = (await fs.readFile(runLog, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.deepEqual(runs, [["cloudflare-diagrams", "github"], ["github"]]);
    assert.equal(result.errorMessage, null);
    assert.equal(result.exitCode, 0);
    assert.equal(result.resultJson.previous_attempts?.[0]?.reason, "mcp_server_rejected");
    assert.ok(events.some((e) => e.eventType === "agy.mcp.server_dropped"));
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
