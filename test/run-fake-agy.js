/** Shared by tests that run execute() against a stand-in agy. */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { execute } from "../dist/execute.js";
import { clearMemoryQuotaCache, parseAgyUsageOutput, summarizeQuotaWindows } from "../dist/quota.js";

export async function withEnv(vars, fn) {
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

export async function createFakeAgy(dir, script) {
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

/** The `--settings` value. A Windows .cmd shim doubles its quotes and splits it at spaces. */
function parseSettingsArg(args) {
  const rest = args.slice(args.indexOf("--settings") + 1);
  const end = rest.findIndex((arg) => arg.startsWith("-"));
  const text = rest.slice(0, end === -1 ? undefined : end).join(" ");
  return JSON.parse(process.platform === "win32" ? text.replace(/^"|"$/g, "").replaceAll('""', '"') : text);
}

/**
 * A temp dir with its own quota state, agy settings file and run log. `run`
 * starts execute() with a fake agy: `onRun` is the script body for a real run
 * (`gemini` is true when agy was told to use the API key), `runs()` says which
 * backend each run used, and `runSettings()` what it got in `--settings`.
 */
export async function withRunner({ settings, quotaTable, env = {} }, fn) {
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
fs.appendFileSync(${JSON.stringify(runLog)}, JSON.stringify({ gemini, args }) + "\\n");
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
        const readRuns = async () =>
          (await fs.readFile(runLog, "utf8").catch(() => ""))
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        const runs = async () => (await readRuns()).map((entry) => (entry.gemini ? "api key" : "account"));
        /** The parsed `--settings` value of every real run so far. */
        const runSettings = async () =>
          (await readRuns()).map(({ args }) => parseSettingsArg(args));
        return await fn({ dir, run, runs, runSettings, settingsPath });
      },
    );
  } finally {
    clearMemoryQuotaCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
}
