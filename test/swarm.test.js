import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { getConfigSchema } from "../dist/config-schema.js";
import { resolveEffectiveAgentPreferences } from "../dist/config-env.js";
import { execute } from "../dist/execute.js";
import {
  formatSwarmModeLabel,
  formatSwarmWorkspaceLabel,
  normalizeSwarmMode,
  normalizeSwarmWorkspace,
  resolveEffectiveGlobalSettings,
} from "../dist/global-config.js";
import { parseAgyJsonl } from "../dist/parse.js";
import {
  buildAgyPrompt,
  detectSwarmTrigger,
  renderSwarmGuidanceNote,
} from "../dist/prompt.js";
import { parseAgyUsageOutput, summarizeQuotaWindows, clearMemoryQuotaCache } from "../dist/quota.js";
import { sessionCodec } from "../dist/session.js";
import { testEnvironment } from "../dist/test-environment.js";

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

test("global-config and config-env resolve Swarm precedence (per-agent > env > config file > default)", async () => {
  assert.equal(normalizeSwarmMode("on_demand"), "on_demand");
  assert.equal(normalizeSwarmMode("ondemand"), "on_demand");
  assert.equal(normalizeSwarmMode("always"), "always");
  assert.equal(normalizeSwarmMode(true), "always");
  assert.equal(normalizeSwarmMode("off"), "off");
  assert.equal(normalizeSwarmMode("invalid"), null);

  assert.equal(normalizeSwarmWorkspace("share"), "share");
  assert.equal(normalizeSwarmWorkspace("branch"), "branch");
  assert.equal(normalizeSwarmWorkspace("inherit"), "inherit");
  assert.equal(normalizeSwarmWorkspace("default"), "");

  assert.equal(formatSwarmModeLabel("off"), "Off");
  assert.equal(formatSwarmModeLabel("on_demand"), "On demand (/swarm)");
  assert.equal(formatSwarmModeLabel("always"), "Always");
  assert.equal(formatSwarmWorkspaceLabel(""), "Coordinator decides");
  assert.equal(formatSwarmWorkspaceLabel("share"), "Per-worker working copy (share)");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-cfg-"));
  try {
    const configPath = path.join(tmpDir, "config.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        swarmMode: "on_demand",
        swarmWorkerModel: "gemini-4-hydrogen-low",
        swarmMaxWorkers: 3,
        swarmWorkspace: "share",
      }),
      "utf8",
    );

    // Defaults when file missing and env empty
    const defaults = resolveEffectiveGlobalSettings({
      configPath: path.join(tmpDir, "missing.json"),
      hostEnv: {},
    });
    assert.equal(defaults.swarmMode, "off");
    assert.equal(defaults.swarmWorkerModel, "");
    assert.equal(defaults.swarmMaxWorkers, null);
    assert.equal(defaults.swarmWorkspace, "");
    assert.equal(defaults.sources.swarmMode, "default");

    // File overrides default
    const fromFile = resolveEffectiveGlobalSettings({ configPath, hostEnv: {} });
    assert.equal(fromFile.swarmMode, "on_demand");
    assert.equal(fromFile.swarmWorkerModel, "gemini-4-hydrogen-low");
    assert.equal(fromFile.swarmMaxWorkers, 3);
    assert.equal(fromFile.swarmWorkspace, "share");
    assert.equal(fromFile.sources.swarmMode, "file");

    // Env overrides file
    const fromEnv = resolveEffectiveGlobalSettings({
      configPath,
      hostEnv: {
        AGY_SWARM_MODE: "always",
        AGY_SWARM_WORKER_MODEL: "gemini-4-neon-low",
        AGY_SWARM_MAX_WORKERS: "5",
        AGY_SWARM_WORKSPACE: "branch",
      },
    });
    assert.equal(fromEnv.swarmMode, "always");
    assert.equal(fromEnv.swarmWorkerModel, "gemini-4-neon-low");
    assert.equal(fromEnv.swarmMaxWorkers, 5);
    assert.equal(fromEnv.swarmWorkspace, "branch");
    assert.equal(fromEnv.sources.swarmMode, "env");

    // Per-agent UI config overrides env + file
    const perAgent = resolveEffectiveAgentPreferences(
      {
        swarmMode: "off",
        swarmWorkerModel: "gemini-4-carbon-low",
        swarmMaxWorkers: 2,
        swarmWorkspace: "inherit",
      },
      {
        configPath,
        hostEnv: {
          AGY_SWARM_MODE: "always",
          AGY_SWARM_WORKER_MODEL: "gemini-4-neon-low",
          AGY_SWARM_MAX_WORKERS: "5",
          AGY_SWARM_WORKSPACE: "branch",
        },
      },
    );
    assert.equal(perAgent.swarmMode, "off");
    assert.equal(perAgent.swarmWorkerModel, "gemini-4-carbon-low");
    assert.equal(perAgent.swarmMaxWorkers, 2);
    assert.equal(perAgent.swarmWorkspace, "inherit");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("detectSwarmTrigger matches explicit wake/context requests and ignores unrelated text", () => {
  assert.equal(detectSwarmTrigger({ wakePrompt: "", context: { swarm: true } }), true);
  assert.equal(detectSwarmTrigger({ wakePrompt: "", context: { swarm: "true" } }), true);
  assert.equal(
    detectSwarmTrigger({ wakePrompt: "/swarm implement level loader and HUD in parallel", context: {} }),
    true,
  );
  assert.equal(
    detectSwarmTrigger({
      wakePrompt: "",
      context: { paperclipWake: { task: { title: "/swarm build audio pipeline" } } },
    }),
    true,
  );
  assert.equal(
    detectSwarmTrigger({ wakePrompt: "Please inspect src/swarm.ts docs", context: {} }),
    false,
  );
});

test("buildAgyPrompt prepends /swarm at byte 0 when activated, ignores AGENTS.md triggers, and skips /swarm on resume", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-prompt-"));
  try {
    const instructionsPath = path.join(tmpDir, "AGENTS.md");
    await fs.writeFile(
      instructionsPath,
      "# Agent Guide\n/swarm\nDo not let docs alone trigger swarm.\n",
      "utf8",
    );

    // 1. on_demand ignores AGENTS.md containing "/swarm"
    const ignoredDocs = await buildAgyPrompt({
      config: { instructionsFilePath: instructionsPath },
      context: {},
      env: {},
      agent: { id: "agent-1", companyId: "co-1" },
      runId: "run-1",
      conversationId: null,
      onLog: async () => {},
      swarm: { mode: "on_demand" },
    });
    assert.equal(ignoredDocs.swarmActivated, false);
    assert.equal(ignoredDocs.swarmTriggerReason, "none");
    assert.equal(ignoredDocs.prompt.startsWith("/swarm"), false);

    // 2. always prepends /swarm at byte 0 + coordinator guidance note
    const alwaysFresh = await buildAgyPrompt({
      config: { instructionsFilePath: instructionsPath },
      context: {},
      env: {},
      agent: { id: "agent-1", companyId: "co-1" },
      runId: "run-2",
      conversationId: null,
      onLog: async () => {},
      swarm: {
        mode: "always",
        workerModel: "gemini-4-hydrogen-low",
        maxWorkers: 2,
        workspace: "share",
        alreadyInSwarm: false,
      },
    });
    assert.equal(alwaysFresh.swarmActivated, true);
    assert.equal(alwaysFresh.swarmTriggerReason, "always");
    assert.ok(alwaysFresh.prompt.startsWith("/swarm\n\n"));
    assert.ok(alwaysFresh.prompt.includes('model: "gemini-4-hydrogen-low"'));
    assert.ok(alwaysFresh.prompt.includes("at most 2 active workers"));
    assert.ok(alwaysFresh.prompt.includes('workspace: "share"'));
    assert.ok(alwaysFresh.notes.some((n) => n.includes("Prepended /swarm at byte 0")));

    // 3. Resumed turn in an active swarm keeps swarmActivated=true without re-sending /swarm
    const resumed = await buildAgyPrompt({
      config: {},
      context: { paperclipWake: { comment: { body: "/swarm continue" } } },
      env: {},
      agent: { id: "agent-1", companyId: "co-1" },
      runId: "run-3",
      conversationId: "conv-existing",
      onLog: async () => {},
      swarm: {
        mode: "on_demand",
        alreadyInSwarm: true,
      },
    });
    assert.equal(resumed.swarmActivated, true);
    assert.equal(resumed.swarmTriggerReason, "resumed");
    assert.equal(resumed.prompt.startsWith("/swarm"), false);

    // 4. off never activates swarm even when wake has /swarm
    const modeOff = await buildAgyPrompt({
      config: {},
      context: { swarm: true },
      env: {},
      agent: { id: "agent-1", companyId: "co-1" },
      runId: "run-4",
      conversationId: null,
      onLog: async () => {},
      swarm: { mode: "off" },
    });
    assert.equal(modeOff.swarmActivated, false);
    assert.equal(modeOff.swarmTriggerReason, "none");
    assert.equal(modeOff.prompt.startsWith("/swarm"), false);

    const note = renderSwarmGuidanceNote({ workerModel: "gemini-4-hydrogen-low" });
    assert.ok(note.includes("@coordinator"));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("sessionCodec preserves swarmActive across serialize and deserialize", () => {
  const serialized = sessionCodec.serialize({
    conversationId: "conv-swarm-1",
    cwd: "C:/repo",
    authMode: "account",
    swarmActive: "true",
  });
  assert.deepEqual(serialized, {
    conversationId: "conv-swarm-1",
    cwd: "C:/repo",
    authMode: "account",
    swarmActive: "true",
  });

  const deserialized = sessionCodec.deserialize(serialized);
  assert.deepEqual(deserialized, serialized);
});

test("parseAgyJsonl aggregates Swarm tools and inserts newline boundaries between response steps", () => {
  const lines = [
    JSON.stringify({
      event: "init",
      conversation_id: "conv-swarm-ndjson",
      init: { tools: ["swarm", "read_board", "post_message"] },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 2,
        step_type: "tool",
        state: "DONE",
        tool_name: "swarm",
        tool_info: {
          name: "swarm",
          parameters: { action: "title", title: "Math Verification" },
          output: JSON.stringify({ status: "titled", title: "Math Verification" }),
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 3,
        step_type: "tool",
        state: "DONE",
        tool_name: "swarm",
        tool_info: {
          name: "swarm",
          parameters: {
            action: "add",
            name: "math-a",
            model: "gemini-4-hydrogen-low",
            workspace: "share",
          },
          output: JSON.stringify({
            status: "added",
            name: "math-a",
            model: "gemini-4-hydrogen-low",
            conversation_id: "conv-worker-a",
          }),
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 4,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "Waiting on workers.",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 5,
        step_type: "tool",
        state: "DONE",
        tool_name: "read_board",
        tool_info: {
          name: "read_board",
          parameters: { since: 2 },
          output: JSON.stringify({ messages: [{ from: "math-a" }], head: 4 }),
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 6,
        step_type: "tool",
        state: "DONE",
        tool_name: "post_message",
        tool_info: {
          name: "post_message",
          parameters: { text: "All workers done" },
          output: JSON.stringify({ status: "posted" }),
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 7,
        step_type: "tool",
        state: "DONE",
        tool_name: "swarm",
        tool_info: {
          name: "swarm",
          parameters: { action: "kill", name: "math-a" },
          output: JSON.stringify({ status: "killed", name: "math-a" }),
        },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-swarm-ndjson",
        step_index: 8,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "Summary complete.",
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-swarm-ndjson",
        status: "SUCCESS",
        response: "Summary complete.",
        usage: { input_tokens: 100, output_tokens: 40 },
      },
    }),
  ].join("\n");

  const parsed = parseAgyJsonl(lines);
  assert.equal(parsed.status, "SUCCESS");
  assert.equal(parsed.assistantText, "Waiting on workers.\nSummary complete.");
  assert.deepEqual(parsed.swarm, {
    active: true,
    title: "Math Verification",
    members: [
      {
        name: "math-a",
        model: "gemini-4-hydrogen-low",
        workspace: "share",
        conversationId: "conv-worker-a",
        status: "killed",
      },
    ],
    boardReads: 1,
    boardPosts: 1,
    swarmToolCalls: 3,
  });
});

test("getConfigSchema exposes Swarm group with all four Swarm fields", async () => {
  const schema = await getConfigSchema();
  const swarmFields = schema.fields.filter((f) => f.group === "Swarm");
  assert.deepEqual(
    swarmFields.map((f) => f.key),
    ["swarmMode", "swarmWorkerModel", "swarmMaxWorkers", "swarmWorkspace"],
  );
  const swarmMode = swarmFields.find((f) => f.key === "swarmMode");
  assert.equal(swarmMode?.type, "select");
  assert.deepEqual(
    swarmMode?.options?.map((o) => o.value),
    ["", "off", "on_demand", "always"],
  );
});

test("testEnvironment surfaces Swarm effective setting and slash/timeout warnings", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-testenv-"));
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;
  try {
    process.env.AGY_QUOTA_STATE_PATH = path.join(tmpDir, "missing-quota.json");
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-cfg.json");
    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("1.5.29\\n");
  process.exit(0);
}
if (args[0] === "--help") {
  process.stdout.write("Usage: agy [options]\\n");
  process.exit(0);
}
if (args.includes("models")) {
  process.stdout.write("gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n");
  process.exit(0);
}
if (args.includes("usage")) {
  process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t90%\\t2099-12-08T13:03:06Z\\n");
  process.exit(0);
}
process.exit(0);
`,
    );

    const testCmd = process.platform === "win32" ? process.execPath : fakeAgy;
    const res = await testEnvironment({
      companyId: "co-1",
      adapterType: "agy_local",
      config: {
        command: testCmd,
        swarmMode: "always",
        disableSlashCommands: true,
        timeoutSec: 300,
        fallbackToGeminiApiKey: "enabled",
        env: { GEMINI_API_KEY: "test-key" },
      },
      deployment: { mode: "local_trusted" },
    });

    assert.equal(res.status, "warn");
    const effective = res.checks.find((c) => c.code === "agy_effective_settings");
    assert.ok(effective?.message.includes("Swarm: Always."));
    assert.ok(res.checks.some((c) => c.code === "agy_swarm_slash_commands_disabled" && c.level === "warn"));
    assert.ok(res.checks.some((c) => c.code === "agy_swarm_short_timeout" && c.level === "warn"));
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("execute() handles Swarm always + disableSlashCommands override, resume without /swarm, and on_demand gating", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-swarm-exec-"));
  const statePath = path.join(tmpDir, "quota-state.json");
  const workspaceDir = path.join(tmpDir, "ws");
  const capturePath = path.join(tmpDir, "captures.jsonl");
  const prevStateEnv = process.env.AGY_QUOTA_STATE_PATH;
  const prevGlobalCfgEnv = process.env.AGY_GLOBAL_CONFIG_PATH;
  const prevSwarmEnv = process.env.AGY_SWARM_MODE;

  try {
    process.env.AGY_QUOTA_STATE_PATH = statePath;
    process.env.AGY_GLOBAL_CONFIG_PATH = path.join(tmpDir, "missing-cfg.json");
    delete process.env.AGY_SWARM_MODE;
    clearMemoryQuotaCache();

    const healthySnapshot = summarizeQuotaWindows(
      parseAgyUsageOutput("Gemini Models\tWeekly Limit Remaining\t80%\t2099-12-08T13:03:06Z\n"),
      Date.now(),
    );
    await fs.writeFile(statePath, JSON.stringify(healthySnapshot, null, 2), "utf8");

    const fakeAgy = await createFakeAgyCommand(
      tmpDir,
      `
import fs from "node:fs";
// Ignore the adapter's own capability/catalog/quota probes; only capture runs.
{
  const probeArgs = process.argv.slice(2);
  if (probeArgs.includes("--version") || probeArgs.includes("--help") || probeArgs.at(-1) === "models" || probeArgs.at(-1) === "usage") {
    process.exit(0);
  }
}
const capturePath = ${JSON.stringify(capturePath)};
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, "utf8");
const firstLine = stdinText.trim().split(/\\r?\\n/)[0] || "{}";
const msg = JSON.parse(firstLine);
const prompt = msg?.message?.content ?? "";
fs.appendFileSync(capturePath, JSON.stringify({ args, prompt }) + "\\n", "utf8");

const isResumed = args.includes("--conversation");
const convId = isResumed ? args[args.indexOf("--conversation") + 1] : "conv-swarm-live";
const events = [
  { event: "init", conversation_id: convId, init: { tools: ["swarm", "read_board", "post_message"] } },
];
if (prompt.startsWith("/swarm")) {
  events.push({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 2,
      step_type: "tool",
      state: "DONE",
      tool_name: "swarm",
      tool_info: {
        name: "swarm",
        parameters: { action: "add", name: "worker-1", model: "gemini-4-hydrogen-low" },
        output: JSON.stringify({ status: "added", name: "worker-1", model: "gemini-4-hydrogen-low" }),
      },
    },
  });
}
events.push({
  event: "result",
  result: {
    conversation_id: convId,
    status: "SUCCESS",
    response: "SWARM_OK",
    usage: { input_tokens: 20, output_tokens: 10 },
  },
});
process.stdout.write(events.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
process.exit(0);
`,
    );

    // 1. always + disableSlashCommands=true overrides --disable-slash-commands and prepends /swarm
    const metas1 = [];
    const logs1 = [];
    const res1 = await execute({
      runId: "run-swarm-1",
      agent: { id: "agent-ceo", companyId: "co-1", name: "CEO" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-pro-orchestrator",
        swarmMode: "always",
        swarmWorkerModel: "gemini-4-hydrogen-low",
        disableSlashCommands: true,
        cwd: workspaceDir,
      },
      context: {},
      onMeta: async (meta) => metas1.push(meta),
      onLog: async (_stream, chunk) => logs1.push(chunk),
    });

    assert.equal(res1.exitCode, 0);
    assert.equal(res1.sessionParams?.conversationId, "conv-swarm-live");
    assert.equal(res1.sessionParams?.swarmActive, "true");
    assert.equal(res1.resultJson?.swarm?.active, true);
    assert.equal(res1.resultJson?.swarm?.members?.[0]?.name, "worker-1");
    assert.ok(logs1.some((l) => l.includes("Suppressing --disable-slash-commands")));
    assert.ok(logs1.some((l) => l.includes("Swarm active (trigger=always")));
    assert.equal(metas1[0].commandArgs.includes("--disable-slash-commands"), false);

    // 2. Resumed swarm turn omits /swarm while preserving swarmActive="true"
    const res2 = await execute({
      runId: "run-swarm-2",
      agent: { id: "agent-ceo", companyId: "co-1", name: "CEO" },
      runtime: {
        sessionId: "conv-swarm-live",
        sessionParams: {
          conversationId: "conv-swarm-live",
          cwd: workspaceDir,
          authMode: "account",
          swarmActive: "true",
        },
      },
      config: {
        command: fakeAgy,
        model: "gemini-pro-orchestrator",
        swarmMode: "on_demand",
        cwd: workspaceDir,
      },
      context: { paperclipWake: { comment: { body: "Check worker progress" } } },
      onLog: async () => {},
    });
    assert.equal(res2.exitCode, 0);
    assert.equal(res2.sessionParams?.swarmActive, "true");

    // 3. on_demand fresh turn WITHOUT /swarm does NOT prepend /swarm
    const res3 = await execute({
      runId: "run-swarm-3",
      agent: { id: "agent-ceo", companyId: "co-1", name: "CEO" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-pro-orchestrator",
        swarmMode: "on_demand",
        cwd: workspaceDir,
      },
      context: {},
      onLog: async () => {},
    });
    assert.equal(res3.exitCode, 0);
    assert.equal(res3.sessionParams?.swarmActive, undefined);

    // 4. on_demand fresh turn WITH /swarm wake DOES prepend /swarm
    const res4 = await execute({
      runId: "run-swarm-4",
      agent: { id: "agent-ceo", companyId: "co-1", name: "CEO" },
      runtime: { sessionId: null, sessionParams: null },
      config: {
        command: fakeAgy,
        model: "gemini-pro-orchestrator",
        swarmMode: "on_demand",
        cwd: workspaceDir,
      },
      context: { paperclipWake: { task: { description: "/swarm Split into parallel tasks" } } },
      onLog: async () => {},
    });
    assert.equal(res4.exitCode, 0);
    assert.equal(res4.sessionParams?.swarmActive, "true");

    const captures = (await fs.readFile(capturePath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(captures.length, 4);
    assert.equal(captures[0].args.includes("--disable-slash-commands"), false);
    assert.ok(captures[0].prompt.startsWith("/swarm\n\n"));
    assert.ok(captures[1].args.includes("--conversation"));
    assert.equal(captures[1].prompt.startsWith("/swarm"), false);
    assert.equal(captures[2].prompt.startsWith("/swarm"), false);
    assert.ok(captures[3].prompt.startsWith("/swarm\n\n"));
  } finally {
    if (prevStateEnv === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevStateEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.AGY_GLOBAL_CONFIG_PATH;
    else process.env.AGY_GLOBAL_CONFIG_PATH = prevGlobalCfgEnv;
    if (prevSwarmEnv === undefined) delete process.env.AGY_SWARM_MODE;
    else process.env.AGY_SWARM_MODE = prevSwarmEnv;
    clearMemoryQuotaCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
