/**
 * Tests for the second adapter review: MCP passthrough, retryNotBefore,
 * cancellation, cost estimates, `agy usage --json`, `agy login --status`,
 * fresh-session handoff, runtime events, usage checkpoints and detectModel.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildAgyArgs } from "../dist/args.js";
import { createRunCanceller } from "../dist/cancel.js";
import { execute } from "../dist/execute.js";
import { readGlobalConfigFileDiagnostics } from "../dist/global-config.js";
import { createServerAdapter } from "../dist/index.js";
import {
  buildAgyMcpConfig,
  prepareRunMcpConfig,
  readRuntimeMcpServers,
  sanitizeMcpServerName,
  STALE_MCP_RUN_DIR_MS,
} from "../dist/mcp.js";
import { agyDisplayNameToModelId, detectAgyModel } from "../dist/models.js";
import { buildAgyPrompt } from "../dist/prompt.js";
import {
  clearMemoryQuotaCache,
  parseAgyUsageJson,
  readAgyUsageWindows,
  summarizeQuotaWindows,
} from "../dist/quota.js";
import { probeAgyLoginStatus } from "../dist/test-environment.js";

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

/** Fake agy: `body` runs for every invocation, probes included. */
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

const PROBES = `
const a = process.argv.slice(2);
const isProbe = a.includes("--version") || a.includes("--help") || a.at(-1) === "models" || a.includes("usage") || a.includes("login");
`;

const OK_RUN = `
process.stdout.write(
  JSON.stringify({ event: "init", conversation_id: "conv-1", init: { tools: [] } }) + "\\n" +
  JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "OK", usage: { input_tokens: 1000000, output_tokens: 500000, cache_read_tokens: 2000000 } } }) + "\\n"
);
process.exit(0);
`;

/** Isolate quota cache, global config and MCP state for one execute() test. */
async function withIsolatedState(fn) {
  const dir = await tmp("agy-r2-");
  const keys = [
    "AGY_QUOTA_STATE_PATH",
    "AGY_GLOBAL_CONFIG_PATH",
    "AGY_PAPERCLIP_STATE_DIR",
    "GEMINI_API_KEY",
    "AGY_FALLBACK_TO_GEMINI_API_KEY",
    "AGY_AUTH_METHOD",
    "AGY_LOW_COST_MODE",
  ];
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
  runId: "run-r2",
  agent: { id: "agent-1", companyId: "co-1", name: "Dev" },
  runtime: { sessionId: null, sessionParams: null },
  context: {},
  onLog: async () => {},
  ...extra,
  config: { command, model: "gemini-4-carbon-high", cwd: path.join(dir, "ws"), ...(extra.config ?? {}) },
});

// ── agy usage --json ────────────────────────────────────────────────────────

const USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-20T04:10:27Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-14T18:12:30Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\n",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.7919523119926453, reset_time: "2026-12-20T04:10:27Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0, reset_time: "2026-12-14T18:12:30Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

test("parseAgyUsageJson reads groups, integer fractions and missing reset times", () => {
  const windows = parseAgyUsageJson(USAGE_JSON);
  assert.equal(windows.length, 4);
  assert.deepEqual(windows[0], {
    bucket: "gemini",
    label: "Weekly Limit Remaining",
    remainingPct: 79.2,
    disabled: false,
    resetAt: "2026-12-20T04:10:27Z",
  });
  assert.equal(windows[1].remainingPct, 0);
  assert.deepEqual(windows[2], {
    bucket: "claude_gpt",
    label: "Weekly Limit Remaining",
    remainingPct: 100,
    disabled: false,
    resetAt: null,
  });
  const snapshot = summarizeQuotaWindows(windows, 0);
  assert.equal(snapshot.buckets.gemini.exhausted, true);
  assert.equal(snapshot.buckets.gemini.resetAt, "2026-12-14T18:12:30Z");
  assert.equal(snapshot.buckets.claude_gpt.exhausted, false);
});

test("parseAgyUsageJson falls back to the response text and rejects non-JSON", () => {
  const doc = JSON.parse(USAGE_JSON);
  delete doc.command;
  const windows = parseAgyUsageJson(JSON.stringify(doc));
  assert.equal(windows.length, 3);
  assert.equal(windows[0].remainingPct, 79);
  assert.equal(parseAgyUsageJson("Gemini Models\tWeekly\t50%\t\n"), null);
  assert.equal(parseAgyUsageJson(""), null);
});

test("readAgyUsageWindows uses --json and does not fall back to the text table", async () => {
  const dir = await tmp("agy-usage-");
  try {
    const modern = await createFakeAgy(
      dir,
      `const a = process.argv.slice(2);
if (a.includes("--json")) { process.stdout.write(${JSON.stringify(USAGE_JSON)} + "\\n"); process.exit(0); }
process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t1%\\t\\n"); process.exit(0);`,
    );
    const fromJson = await readAgyUsageWindows({ command: modern, env: process.env, timeoutMs: 15000 });
    assert.equal(fromJson.length, 4);
    assert.equal(fromJson[0].remainingPct, 79.2);

    // agy older than 1.5.22 rejects --json: the probe fails instead of starting agy a second time.
    const oldDir = await tmp("agy-usage-old-");
    const calls = path.join(oldDir, "calls.log");
    const old = await createFakeAgy(
      oldDir,
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, "call\\n");
const a = process.argv.slice(2);
if (a.includes("--json")) { process.stderr.write("Error: flags provided but not defined: -json\\n"); process.exit(1); }
process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t42%\\t2026-12-20T04:10:27Z\\n"); process.exit(0);`,
    );
    await assert.rejects(readAgyUsageWindows({ command: old, env: process.env, timeoutMs: 15000 }));
    assert.equal((await fs.readFile(calls, "utf8")).trim().split(/\r?\n/).length, 1);
    await fs.rm(oldDir, { recursive: true, force: true });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── agy login --status ──────────────────────────────────────────────────────

test("probeAgyLoginStatus maps exit codes and unknown flags", async () => {
  const dir = await tmp("agy-login-");
  try {
    const make = (name, body) => tmp(`agy-login-${name}-`).then((d) => createFakeAgy(d, body));
    const signedIn = await make("in", `process.stdout.write("Signed in as someone (Google OAuth).\\n"); process.exit(0);`);
    const signedOut = await make("out", `process.stdout.write("Not signed in.\\n"); process.exit(1);`);
    const oldAgy = await make("old", `process.stderr.write("Error: flags provided but not defined: -status\\n"); process.exit(1);`);
    assert.equal((await probeAgyLoginStatus(signedIn, process.env)).status, "signed_in");
    assert.equal((await probeAgyLoginStatus(signedOut, process.env)).status, "signed_out");
    assert.equal((await probeAgyLoginStatus(oldAgy, process.env)).status, "unknown");
    assert.equal((await probeAgyLoginStatus(path.join(dir, "missing-agy"), process.env)).status, "unknown");
    for (const cmd of [signedIn, signedOut, oldAgy]) await fs.rm(path.dirname(cmd), { recursive: true, force: true });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── MCP passthrough ─────────────────────────────────────────────────────────

test("MCP config: names are sanitized, deduplicated, and tokens become bearer headers", () => {
  assert.equal(sanitizeMcpServerName("  My Server! "), "My-Server");
  assert.equal(sanitizeMcpServerName("***"), "paperclip");
  const config = buildAgyMcpConfig([
    { name: "linear", url: "https://a.example/mcp", token: "tok-1" },
    { name: "linear", url: "https://b.example/mcp", token: "" },
  ]);
  assert.deepEqual(config, {
    mcpServers: {
      linear: { serverUrl: "https://a.example/mcp", headers: { Authorization: "Bearer tok-1" } },
      "linear-2": { serverUrl: "https://b.example/mcp" },
    },
  });
});

test("readRuntimeMcpServers tolerates missing accessors and drops non-http urls", () => {
  assert.deepEqual(readRuntimeMcpServers(undefined), []);
  assert.deepEqual(readRuntimeMcpServers({ getServers: () => { throw new Error("boom"); } }), []);
  const servers = readRuntimeMcpServers({
    getServers: () => [
      { name: "ok", url: "https://x.example/mcp", token: "t", connectionId: "c" },
      { name: "bad", url: "file:///etc/passwd", token: "t" },
      null,
    ],
  });
  assert.deepEqual(servers, [{ name: "ok", url: "https://x.example/mcp", token: "t" }]);
});

test("prepareRunMcpConfig writes an owner-only file, sweeps stale runs, and cleans up", async () => {
  const root = await tmp("agy-mcp-");
  try {
    assert.equal(await prepareRunMcpConfig({ runId: "r", servers: [], root }), null);

    const stale = path.join(root, "old-run");
    await fs.mkdir(stale, { recursive: true });
    const lease = await prepareRunMcpConfig({
      runId: "run/1",
      servers: [{ name: "s", url: "https://x.example/mcp", token: "secret" }],
      root,
      now: Date.now() + STALE_MCP_RUN_DIR_MS + 1000,
    });
    assert.ok(lease);
    assert.equal(lease.addDir, path.join(root, "run_1"));
    assert.deepEqual(lease.serverNames, ["s"]);
    const written = JSON.parse(await fs.readFile(lease.filePath, "utf8"));
    assert.equal(written.mcpServers.s.headers.Authorization, "Bearer secret");
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(lease.filePath)).mode & 0o777, 0o600);
    }
    await assert.rejects(fs.stat(stale), /ENOENT/);
    await lease.cleanup();
    await assert.rejects(fs.stat(lease.addDir), /ENOENT/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("buildAgyArgs adds the MCP directory after the workspace and skills roots", () => {
  const args = buildAgyArgs({
    prompt: "hi",
    conversationId: null,
    model: "auto",
    effort: "",
    mode: "",
    cwd: "/ws",
    skillsAddDir: "/skills",
    mcpAddDir: "/mcp-run",
    sandbox: false,
    disableSlashCommands: false,
    agyAgent: "",
    timeoutSec: 0,
    extraArgs: [],
    useStdin: true,
  });
  const dirs = args.flatMap((arg, i) => (arg === "--add-dir" ? [args[i + 1]] : []));
  assert.deepEqual(dirs, ["/ws", "/skills", "/mcp-run"]);
});

test("execute() passes runtime MCP servers and Paperclip tools to agy, then removes the config", async () => {
  await withIsolatedState(async (dir) => {
    const seenPath = path.join(dir, "seen.json");
    const fakeAgy = await createFakeAgy(
      dir,
      `import fs from "node:fs";
import path from "node:path";
${PROBES}
if (isProbe) process.exit(0);
const dirs = a.flatMap((arg, i) => (arg === "--add-dir" ? [a[i + 1]] : []));
let config = null;
let mcpDir = null;
for (const d of dirs) {
  const file = path.join(d, ".agents", "mcp_config.json");
  if (fs.existsSync(file)) { config = JSON.parse(fs.readFileSync(file, "utf8")); mcpDir = d; }
}
let stdin = "";
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ config, mcpDir, stdin }));
  ${OK_RUN}
});
`,
    );
    const events = [];
    const result = await execute(
      baseCtx(dir, fakeAgy, {
        runtimeMcp: {
          getServers: () => [{ name: "linear", url: "https://mcp.linear.example/mcp", token: "tok-linear", connectionId: "c1" }],
        },
        runtimeTools: {
          version: 1,
          guidance: "Use connections_search before asking for a connection.",
          mcpEndpoint: "http://127.0.0.1:3100/api/runtime-tools/mcp",
          rest: { connectionsSearch: "", connectionRequest: "" },
          bearerToken: "tok-paperclip",
          expiresAt: "2099-01-01T00:00:00Z",
          tools: ["connections_search", "connection_request"],
        },
        onEvent: async (event) => events.push(event),
      }),
    );
    assert.equal(result.exitCode, 0);
    const seen = JSON.parse(await fs.readFile(seenPath, "utf8"));
    assert.deepEqual(seen.config.mcpServers, {
      linear: { serverUrl: "https://mcp.linear.example/mcp", headers: { Authorization: "Bearer tok-linear" } },
      paperclip: {
        serverUrl: "http://127.0.0.1:3100/api/runtime-tools/mcp",
        headers: { Authorization: "Bearer tok-paperclip" },
      },
    });
    assert.match(seen.stdin, /Use connections_search before asking for a connection\./);
    assert.ok(seen.mcpDir.startsWith(path.join(dir, "state", "mcp-runs")));
    await assert.rejects(fs.stat(seen.mcpDir), /ENOENT/, "the token file is removed after the run");
    const event = events.find((e) => e.eventType === "agy.mcp.passthrough");
    assert.deepEqual(event.payload.servers, ["linear", "paperclip"]);
  });
});

test("execute() writes no MCP config when passthrough is off", async () => {
  await withIsolatedState(async (dir) => {
    const seenPath = path.join(dir, "seen.json");
    const fakeAgy = await createFakeAgy(
      dir,
      `import fs from "node:fs";
${PROBES}
if (isProbe) process.exit(0);
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(a.filter((arg, i) => a[i - 1] === "--add-dir")));
${OK_RUN}`,
    );
    const result = await execute(
      baseCtx(dir, fakeAgy, {
        config: { mcpPassthrough: false },
        runtimeMcp: { getServers: () => [{ name: "x", url: "https://x.example/mcp", token: "t", connectionId: "c" }] },
      }),
    );
    assert.equal(result.exitCode, 0);
    const dirs = JSON.parse(await fs.readFile(seenPath, "utf8"));
    assert.ok(dirs.every((d) => !d.includes("mcp-runs")));
  });
});

// ── retryNotBefore ──────────────────────────────────────────────────────────

test("execute() sets retryNotBefore from agy usage when quota runs out with no fallback", async () => {
  await withIsolatedState(async (dir) => {
    const resetAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const usage = JSON.stringify({
      command: {
        data: {
          groups: [
            { name: "Gemini Models", buckets: [{ name: "Five Hour Limit Remaining", remaining_fraction: 0, reset_time: resetAt }] },
          ],
        },
      },
    });
    // The first usage probe (before the run) reports healthy quota; later ones report exhaustion.
    const countPath = path.join(dir, "usage-count");
    const fakeAgy = await createFakeAgy(
      dir,
      `import fs from "node:fs";
${PROBES}
if (a.includes("usage")) {
  if (!a.includes("--json")) process.exit(1);
  process.stdout.write(${JSON.stringify(usage)} + "\\n");
  process.exit(0);
}
if (isProbe) process.exit(0);
process.stderr.write("Error: RESOURCE_EXHAUSTED 429 quota exceeded\\n");
process.exit(1);
`,
    );
    void countPath;
    const events = [];
    const result = await execute(baseCtx(dir, fakeAgy, { onEvent: async (e) => events.push(e) }));
    assert.equal(result.errorCode, "agy_quota_exhausted");
    assert.equal(result.errorFamily, "provider_quota");
    assert.equal(result.retryNotBefore, resetAt);
    assert.ok(events.some((e) => e.eventType === "agy.quota.exhausted" && e.payload.resetAt === resetAt));
  });
});

test("execute() falls back to a 15-minute retryNotBefore when no reset time is known", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(
      dir,
      `${PROBES}
if (isProbe) process.exit(a.includes("usage") ? 1 : 0);
process.stderr.write("Error: RESOURCE_EXHAUSTED 429 quota exceeded\\n");
process.exit(1);
`,
    );
    const before = Date.now();
    const result = await execute(baseCtx(dir, fakeAgy));
    const retryMs = Date.parse(result.retryNotBefore);
    assert.ok(retryMs >= before + 14 * 60 * 1000 && retryMs <= Date.now() + 16 * 60 * 1000);
  });
});

test("execute() leaves retryNotBefore unset on success", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(dir, `${PROBES}\nif (isProbe) process.exit(0);\n${OK_RUN}`);
    const result = await execute(baseCtx(dir, fakeAgy));
    assert.equal(result.exitCode, 0);
    assert.equal(result.retryNotBefore, undefined);
    assert.equal(result.costUsd, undefined, "account runs never report a cost");
  });
});

// ── Cost estimates ──────────────────────────────────────────────────────────

test("global config reads mcpPassthrough", async () => {
  const dir = await tmp("agy-cfg-");
  try {
    const file = path.join(dir, "config.json");
    await fs.writeFile(
      file,
      JSON.stringify({
        mcpPassthrough: "false",
      }),
    );
    const { config, error } = readGlobalConfigFileDiagnostics(file);
    assert.equal(error, null);
    assert.equal(config.mcpPassthrough, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── Cancellation ────────────────────────────────────────────────────────────

test("createRunCanceller sends SIGTERM to the process group, then SIGKILL after the grace period", async () => {
  const controller = new AbortController();
  const calls = [];
  let escalate = null;
  let spawned = 0;
  const canceller = createRunCanceller({
    signal: controller.signal,
    graceSec: 5,
    hostOnSpawn: async () => { spawned += 1; },
    ops: {
      platform: "linux",
      kill: (pid, signal) => calls.push([pid, signal]),
      setTimeout: (fn, ms) => { escalate = { fn, ms }; return 1; },
      clearTimeout: () => { escalate = null; },
    },
  });
  await canceller.onSpawn({ pid: 100, processGroupId: 100, startedAt: "now" });
  assert.equal(spawned, 1);
  assert.equal(canceller.cancelled, false);
  controller.abort();
  assert.equal(canceller.cancelled, true);
  assert.deepEqual(calls, [[-100, "SIGTERM"]]);
  assert.equal(escalate.ms, 5000);
  escalate.fn();
  assert.deepEqual(calls.at(-1), [-100, "SIGKILL"]);
  canceller.dispose();
});

test("createRunCanceller uses taskkill on Windows and stops a process spawned after the abort", async () => {
  const controller = new AbortController();
  const calls = [];
  controller.abort();
  const canceller = createRunCanceller({
    signal: controller.signal,
    graceSec: 1,
    ops: {
      platform: "win32",
      taskkill: (pid, force) => calls.push([pid, force]),
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
    },
  });
  assert.equal(canceller.cancelled, true);
  assert.deepEqual(calls, []);
  await canceller.onSpawn({ pid: 7, processGroupId: null, startedAt: "now" });
  assert.deepEqual(calls, [[7, false], [7, true]]);
  canceller.dispose();
});

test("execute() stops agy on ctx.signal and returns a cancelled result without retrying", async () => {
  await withIsolatedState(async (dir) => {
    const runsPath = path.join(dir, "runs");
    const fakeAgy = await createFakeAgy(
      dir,
      `import fs from "node:fs";
${PROBES}
if (isProbe) process.exit(0);
fs.appendFileSync(${JSON.stringify(runsPath)}, "x");
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-cancel", init: { tools: [] } }) + "\\n");
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    let ready = 0;
    const started = Date.now();
    const result = await execute(
      baseCtx(dir, fakeAgy, {
        signal: controller.signal,
        onCancellationReady: async () => { ready += 1; },
        onSpawn: async () => { setTimeout(() => controller.abort(), 300); },
        config: { graceSec: 2, timeoutSec: 60 },
      }),
    );
    assert.equal(ready, 1);
    assert.ok(Date.now() - started < 20_000, "the run settles promptly after the abort");
    assert.equal(result.errorCode, "cancelled");
    assert.equal(result.errorMessage, "Cancelled by operator");
    assert.equal(result.timedOut, false);
    assert.equal((await fs.readFile(runsPath, "utf8")).length, 1, "no retry after a cancel");
    // Without this receipt Paperclip answers 409 to the request that stopped the run,
    // so an agent that hands its task to a reviewer loses the handover.
    const receipt = result.resultJson.executionCancellation;
    assert.equal(receipt?.state, "acknowledged");
    assert.equal(typeof receipt.forced, "boolean");
    assert.ok(!Number.isNaN(Date.parse(receipt.acknowledgedAt)));
  });
});

function stopHarness({ aliveFor, graceSec = 1, platform = "linux" }) {
  const controller = new AbortController();
  const checked = [];
  const calls = [];
  const canceller = createRunCanceller({
    signal: controller.signal,
    graceSec,
    ops: {
      platform,
      kill: (pid, signal) => calls.push([pid, signal]),
      taskkill: (pid, force) => calls.push([pid, force]),
      isAlive: (target) => {
        checked.push(target);
        return aliveFor(calls);
      },
    },
  });
  return { controller, canceller, checked, calls };
}

test("confirmStopped acknowledges a stop only once the process is gone", async () => {
  let polls = 0;
  const { controller, canceller, checked } = stopHarness({ aliveFor: () => (polls += 1) < 4 });
  await canceller.onSpawn({ pid: 100, processGroupId: 100, startedAt: "now" });
  assert.equal(await canceller.confirmStopped(), null, "nothing was stopped yet");
  controller.abort();
  canceller.clearProcess();
  const receipt = await canceller.confirmStopped();
  assert.equal(receipt.state, "acknowledged");
  assert.equal(receipt.forced, false);
  assert.deepEqual(checked, [-100, -100, -100, -100], "it looks at the whole process group");
  canceller.dispose();
});

test("confirmStopped reports a forced stop, and nothing when agy survives it", async () => {
  const killed = stopHarness({ platform: "win32", aliveFor: (calls) => !calls.some(([, force]) => force) });
  await killed.canceller.onSpawn({ pid: 7, processGroupId: null, startedAt: "now" });
  killed.controller.abort();
  assert.equal((await killed.canceller.confirmStopped()).forced, true);
  assert.deepEqual(killed.calls, [[7, false], [7, true]]);
  killed.canceller.dispose();

  const stuck = stopHarness({ aliveFor: () => true });
  await stuck.canceller.onSpawn({ pid: 8, processGroupId: 8, startedAt: "now" });
  stuck.controller.abort();
  assert.equal(await stuck.canceller.confirmStopped(), null);
  stuck.canceller.dispose();
});

test("confirmStopped acknowledges a run stopped before agy started", async () => {
  const { controller, canceller, checked } = stopHarness({ aliveFor: () => true });
  controller.abort();
  assert.equal((await canceller.confirmStopped()).state, "acknowledged");
  assert.deepEqual(checked, []);
});

// ── Fresh-session handoff ───────────────────────────────────────────────────

test("buildAgyPrompt adds the fresh-session handoff only to fresh conversations", async () => {
  const base = {
    config: {},
    context: {},
    env: {},
    agent: { id: "a", companyId: "c" },
    runId: "r",
    onLog: async () => {},
  };
  const fresh = await buildAgyPrompt({ ...base, conversationId: null, freshSessionHandoff: "HANDOFF_HISTORY" });
  assert.match(fresh.prompt, /HANDOFF_HISTORY/);
  assert.equal(fresh.promptMetrics.sessionHandoffChars, "HANDOFF_HISTORY".length);

  const resumed = await buildAgyPrompt({ ...base, conversationId: "conv", freshSessionHandoff: "HANDOFF_HISTORY" });
  assert.doesNotMatch(resumed.prompt, /HANDOFF_HISTORY/);

  const contextWins = await buildAgyPrompt({
    ...base,
    context: { paperclipSessionHandoffMarkdown: "FROM_CONTEXT" },
    conversationId: null,
    freshSessionHandoff: "HANDOFF_HISTORY",
  });
  assert.match(contextWins.prompt, /FROM_CONTEXT/);
  assert.doesNotMatch(contextWins.prompt, /HANDOFF_HISTORY/);
});

test("execute() asks Paperclip for the handoff only when the conversation is fresh", async () => {
  await withIsolatedState(async (dir) => {
    const stdinPath = path.join(dir, "stdin.txt");
    const fakeAgy = await createFakeAgy(
      dir,
      `import fs from "node:fs";
${PROBES}
if (isProbe) process.exit(0);
let stdin = "";
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => { fs.writeFileSync(${JSON.stringify(stdinPath)}, stdin); ${OK_RUN} });
`,
    );
    let calls = 0;
    const getFreshSessionHandoff = async () => { calls += 1; return "PREVIOUS_SESSION_SUMMARY"; };

    const fresh = await execute(baseCtx(dir, fakeAgy, { getFreshSessionHandoff }));
    assert.equal(fresh.exitCode, 0);
    assert.equal(calls, 1);
    assert.match(await fs.readFile(stdinPath, "utf8"), /PREVIOUS_SESSION_SUMMARY/);

    const resumed = await execute(
      baseCtx(dir, fakeAgy, {
        getFreshSessionHandoff,
        runtime: { sessionId: null, sessionParams: fresh.sessionParams },
      }),
    );
    assert.equal(resumed.exitCode, 0);
    assert.equal(calls, 1, "a resumed conversation does not build a handoff");
    assert.doesNotMatch(await fs.readFile(stdinPath, "utf8"), /PREVIOUS_SESSION_SUMMARY/);
  });
});

// ── Usage checkpoints ───────────────────────────────────────────────────────

test("execute() sends a final usage checkpoint through ctx.onUsage", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(dir, `${PROBES}\nif (isProbe) process.exit(0);\n${OK_RUN}`);
    const receipts = [];
    const result = await execute(baseCtx(dir, fakeAgy, { onUsage: async (r) => receipts.push(r) }));
    assert.equal(result.exitCode, 0);
    const last = receipts.at(-1);
    assert.equal(last.complete, true);
    assert.equal(last.attemptId, "run-r2:1");
    assert.equal(last.billingType, "subscription");
    assert.deepEqual(last.usage, result.usage);
  });
});

// ── detectModel and adapter surface ─────────────────────────────────────────

test("agyDisplayNameToModelId maps agy's display names to model ids", () => {
  assert.equal(agyDisplayNameToModelId("Gemini 4 Neon (XHigh)", []), "gemini-4-neon-xhigh");
  assert.equal(agyDisplayNameToModelId("Claude Opus 5.5", []), "claude-opus-5.5");
  assert.equal(
    agyDisplayNameToModelId("Claude Opus 5.5", [{ id: "claude-opus-5-5", label: "Claude Opus 5.5 [Google account]" }]),
    "claude-opus-5-5",
  );
  assert.equal(agyDisplayNameToModelId("  ", []), "");
});

test("detectAgyModel reads the model from agy's settings file", async () => {
  const dir = await tmp("agy-settings-");
  try {
    const file = path.join(dir, "settings.json");
    assert.equal(await detectAgyModel({ settingsPath: file }), null);
    await fs.writeFile(file, "{not json");
    assert.equal(await detectAgyModel({ settingsPath: file }), null);
    await fs.writeFile(file, JSON.stringify({ model: "Gemini 4 Neon (XHigh)", permissions: {} }));
    const detected = await detectAgyModel({ settingsPath: file });
    assert.equal(detected.model, "gemini-4-neon-xhigh");
    assert.equal(detected.provider, "google");
    assert.equal(detected.source, file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the adapter module exposes the new hooks", () => {
  const adapter = createServerAdapter();
  assert.equal(typeof adapter.detectModel, "function");
  assert.equal(adapter.runtimeToolDelivery, "native_mcp");
  assert.equal(typeof adapter.getQuotaWindows, "function");
});

test("a healthy bucket reports the reset of the window its percentage comes from", () => {
  const snapshot = summarizeQuotaWindows(
    [
      { bucket: "gemini", label: "Weekly Limit Remaining", remainingPct: 79, disabled: false, resetAt: "2026-12-20T04:10:27Z" },
      { bucket: "gemini", label: "Five Hour Limit Remaining", remainingPct: 100, disabled: false, resetAt: "2026-12-14T18:12:30Z" },
    ],
    0,
  );
  assert.equal(snapshot.buckets.gemini.remainingPct, 79);
  assert.equal(snapshot.buckets.gemini.resetAt, "2026-12-20T04:10:27Z");
});

// ── Per-run usage on resumed conversations ──────────────────────────────────

test("resolveRunUsage: fresh runs use the result; resumed runs subtract the stored total", async () => {
  const { resolveRunUsage } = await import("../dist/result.js");
  const result = { inputTokens: 9_372_526, outputTokens: 362_347, cachedInputTokens: 45_282_043 };
  const steps = { inputTokens: 49_767, outputTokens: 4_272, cachedInputTokens: 408_206 };
  const baseline = { inputTokens: 9_322_759, outputTokens: 358_075, cachedInputTokens: 44_873_837 };

  const fresh = resolveRunUsage({ resumed: false, resultUsage: result, stepUsage: steps, baseline: null });
  assert.deepEqual(fresh.usage, result);
  assert.equal(fresh.basis, "result");

  const resumed = resolveRunUsage({ resumed: true, resultUsage: result, stepUsage: steps, baseline });
  assert.deepEqual(resumed.usage, steps, "real numbers from agy 1.5.30: the delta equals the step sum");
  assert.deepEqual(resumed.conversationUsage, result);
  assert.equal(resumed.basis, "result_minus_baseline");

  const noBaseline = resolveRunUsage({ resumed: true, resultUsage: result, stepUsage: steps, baseline: undefined });
  assert.deepEqual(noBaseline.usage, steps);
  assert.equal(noBaseline.basis, "steps");

  // A baseline larger than the result (e.g. a compacted conversation) is not trusted.
  const shrunk = resolveRunUsage({
    resumed: true,
    resultUsage: result,
    stepUsage: steps,
    baseline: { inputTokens: 99_999_999, outputTokens: 1 },
  });
  assert.deepEqual(shrunk.usage, steps);

  const truncated = resolveRunUsage({ resumed: true, resultUsage: undefined, stepUsage: steps, baseline });
  assert.deepEqual(truncated.usage, steps);
  assert.deepEqual(truncated.conversationUsage, result);
});

test("execute() bills a resumed run for its own tokens, not the conversation total", async () => {
  await withIsolatedState(async (dir) => {
    const fakeAgy = await createFakeAgy(
      dir,
      `${PROBES}
if (isProbe) process.exit(0);
const resumed = a.includes("--conversation");
const step = (i, inp, out, cache) => JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-u", step_index: i, state: "DONE", step_type: "agent_response", usage: { input_tokens: inp, output_tokens: out, cache_read_tokens: cache } } });
const lines = [JSON.stringify({ event: "init", conversation_id: "conv-u", init: { tools: [] } })];
if (!resumed) {
  lines.push(step(1, 1000, 100, 0), step(2, 2000, 200, 500));
  lines.push(JSON.stringify({ event: "result", result: { conversation_id: "conv-u", status: "SUCCESS", response: "one", num_turns: 1, usage: { input_tokens: 3000, output_tokens: 300, cache_read_tokens: 500 } } }));
} else {
  lines.push(step(5, 400, 40, 3000));
  lines.push(JSON.stringify({ event: "result", result: { conversation_id: "conv-u", status: "SUCCESS", response: "two", num_turns: 2, usage: { input_tokens: 3400, output_tokens: 340, cache_read_tokens: 3500 } } }));
}
process.stdout.write(lines.join("\\n") + "\\n");
process.exit(0);
`,
    );
    const first = await execute(baseCtx(dir, fakeAgy));
    assert.deepEqual(first.usage, { inputTokens: 3000, outputTokens: 300, cachedInputTokens: 500 });
    assert.deepEqual(first.sessionParams.conversationUsage, first.usage);

    const receipts = [];
    const second = await execute(
      baseCtx(dir, fakeAgy, {
        runtime: { sessionId: null, sessionParams: first.sessionParams },
        onUsage: async (r) => receipts.push(r),
      }),
    );
    assert.deepEqual(second.usage, { inputTokens: 400, outputTokens: 40, cachedInputTokens: 3000 });
    assert.deepEqual(receipts.at(-1).usage, second.usage);
    assert.deepEqual(second.sessionParams.conversationUsage, {
      inputTokens: 3400,
      outputTokens: 340,
      cachedInputTokens: 3500,
    });
    assert.equal(second.resultJson.usage.input_tokens, 400);
    assert.equal(second.resultJson.conversation_totals.usage.input_tokens, 3400);
    assert.equal(second.resultJson.conversation_totals.num_turns, 2);

    // A session saved by an older adapter version has no stored total: use the steps.
    const legacy = { ...first.sessionParams };
    delete legacy.conversationUsage;
    const third = await execute(baseCtx(dir, fakeAgy, { runtime: { sessionId: null, sessionParams: legacy } }));
    assert.deepEqual(third.usage, { inputTokens: 400, outputTokens: 40, cachedInputTokens: 3000 });
    assert.equal(third.resultJson.run_usage_basis, "steps");
  });
});
