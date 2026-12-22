/** Tests for the extra agy settings field (`agySettings`) and the agent picker. */

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { mergeAgySettings, parseAgySettings } from "../dist/agy-settings.js";
import { clearCliCapabilitiesCache, listAgyAgents, parseAgyAgentsOutput } from "../dist/cli-capabilities.js";
import { getConfigSchema } from "../dist/config-schema.js";
import { testEnvironment } from "../dist/test-environment.js";
import { createFakeAgy, withEnv, withRunner } from "./run-fake-agy.js";

const ORCHESTRATOR = { planner: "Gemini 4 Neon (XHigh)" };
const API_KEY = { env: { GEMINI_API_KEY: "AIzaTestKey" } };

// ── Reading and merging ─────────────────────────────────────────────────────

test("agySettings accepts JSON text or an object, and empty means none", () => {
  assert.deepEqual(parseAgySettings('{"verbosity":"low"}'), { settings: { verbosity: "low" }, error: null });
  assert.deepEqual(parseAgySettings({ verbosity: "low" }), { settings: { verbosity: "low" }, error: null });
  for (const empty of [undefined, null, "", "  \n"]) {
    assert.deepEqual(parseAgySettings(empty), { settings: {}, error: null });
  }
});

test("agySettings that is not a JSON object is an error, not an empty setting", () => {
  for (const bad of ["{oops", "[1]", '"text"', "null", 5, ["a"]]) {
    const { settings, error } = parseAgySettings(bad);
    assert.deepEqual(settings, {});
    assert.match(error, /JSON object/, JSON.stringify(bad));
  }
});

test("deny rules saved in agy stay in force when a run brings its own permissions", () => {
  const saved = { permissions: { deny: ["command(sudo)", "command(rm)"], allow: ["command(ls)"] } };
  assert.deepEqual(
    mergeAgySettings({ permissions: { deny: ["command(rm)", "command(git push)"] } }, saved).permissions,
    { deny: ["command(sudo)", "command(rm)", "command(git push)"] },
  );
  assert.deepEqual(mergeAgySettings({ permissions: { allow: ["command(ls)"] } }, saved).permissions, {
    allow: ["command(ls)"],
    deny: ["command(sudo)", "command(rm)"],
  });
  // Without permissions of its own, a run keeps agy's saved ones untouched.
  assert.deepEqual(mergeAgySettings({ verbosity: "low" }, saved), { verbosity: "low" });
  // Malformed rules are passed on as they are, so agy itself rejects them.
  assert.deepEqual(mergeAgySettings({ permissions: { deny: "command(rm)" } }, saved).permissions, { deny: "command(rm)" });
});

// ── Runs ────────────────────────────────────────────────────────────────────

test("extra agy settings are passed together with the account choice", async () => {
  await withRunner({}, async ({ run, runSettings }) => {
    const { result } = await run({
      onRun: "ok();",
      config: { agySettings: JSON.stringify({ orchestrator: ORCHESTRATOR }) },
    });
    assert.equal(result.errorMessage, null);
    assert.deepEqual(await runSettings(), [{ modelProvider: "", orchestrator: ORCHESTRATOR }]);
  });
});

test("extra agy settings keep quota fallback working and apply on the API key too", async () => {
  await withRunner({}, async ({ run, runs, runSettings }) => {
    const { result } = await run({
      onRun: `if (gemini) ok(); else { process.stderr.write("quota exceeded\\n"); process.exit(3); }`,
      config: { ...API_KEY, quotaFallback: "enabled", agySettings: { orchestrator: ORCHESTRATOR } },
    });
    assert.equal(result.errorMessage, null);
    assert.deepEqual(await runs(), ["account", "api key"]);
    assert.deepEqual((await runSettings()).map((s) => s.orchestrator), [ORCHESTRATOR, ORCHESTRATOR]);
  });
});

test("modelProvider in the extra settings cannot switch a run to the paid API key", async () => {
  await withRunner({}, async ({ run, runs, runSettings }) => {
    const agySettings = { modelProvider: "gemini" };
    const { log } = await run({ onRun: "ok();", config: { ...API_KEY, agySettings } });
    assert.deepEqual(agySettings, { modelProvider: "gemini" }, "the agent config is not modified");
    assert.deepEqual(await runs(), ["account"]);
    assert.deepEqual(await runSettings(), [{ modelProvider: "" }]);
    assert.match(log, /modelProvider.*ignored/);
  });
});

test("a run adds agy's saved deny rules to its own permissions", async () => {
  const settings = JSON.stringify({ permissions: { deny: ["command(sudo)"] } });
  await withRunner({ settings }, async ({ run, runSettings }) => {
    await run({ onRun: "ok();", config: { agySettings: { permissions: { deny: ["command(git push)"] } } } });
    assert.deepEqual((await runSettings())[0].permissions.deny, ["command(sudo)", "command(git push)"]);
  });
});

test("AI credits can be turned on for one agent", async () => {
  const quotaTable = "Gemini Models\tWeekly Limit Remaining\t0%\t2099-12-08T13:03:06Z\n";
  await withRunner({ quotaTable }, async ({ run, runs }) => {
    await run({ onRun: "ok();", config: { ...API_KEY, quotaFallback: "enabled", agySettings: { useG1Credits: true } } });
    assert.deepEqual(await runs(), ["account"]);
  });
});

test("a run does not start with broken extra settings, because they may hold deny rules", async () => {
  await withRunner({}, async ({ run, runs }) => {
    const broken = await run({ onRun: "ok();", config: { agySettings: '{"permissions":' } });
    assert.equal(broken.result.errorCode, "agy_config_invalid");
    assert.match(broken.result.errorMessage, /Extra agy settings/);

    const twice = await run({
      onRun: "ok();",
      config: { agySettings: { verbosity: "low" }, extraArgs: ["--settings", "{}"] },
    });
    assert.equal(twice.result.errorCode, "agy_config_invalid");
    assert.match(twice.result.errorMessage, /--settings/);
    assert.deepEqual(await runs(), []);
  });
});

// ── Test environment ────────────────────────────────────────────────────────

/** Like agy 1.6: rejects unknown keys in --settings before doing anything. */
const STRICT_AGY = `
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("1.6.2\\n"); process.exit(0); }
const value = args[args.indexOf("--settings") + 1] ?? "{}";
const unknown = args.includes("--settings") && Object.keys(JSON.parse(value)).find((k) => !["modelProvider", "orchestrator"].includes(k));
if (unknown) { process.stderr.write('Error: --settings: unknown setting "' + unknown + '"\\n'); process.exit(1); }
process.exit(0);
`;

test("Test environment lets agy check the extra settings", async () => {
  await withRunner({}, async ({ dir }) => {
    const command = await createFakeAgy(dir, STRICT_AGY);
    const check = async (agySettings, extra = {}) =>
      (
        await testEnvironment({ adapterType: "agy_local", companyId: "co-1", config: { command, agySettings, ...extra } })
      ).checks.filter((c) => c.code.startsWith("agy_extra_settings"));

    const good = await check({ orchestrator: ORCHESTRATOR });
    assert.deepEqual(good.map((c) => [c.code, c.level]), [["agy_extra_settings_ok", "info"]]);
    assert.match(good[0].message, /orchestrator/);

    const typo = await check({ orchestratr: ORCHESTRATOR });
    assert.deepEqual(typo.map((c) => [c.code, c.level]), [["agy_extra_settings_invalid", "error"]]);
    assert.match(typo[0].detail, /unknown setting "orchestratr"/);

    assert.equal((await check("{oops"))[0].level, "error");
    assert.equal((await check({ orchestrator: ORCHESTRATOR }, { extraArgs: "--settings {}" }))[0].level, "error");
    const provider = await check({ modelProvider: "gemini" });
    assert.deepEqual(provider.map((c) => [c.code, c.level]), [["agy_extra_settings_ignored", "warn"]]);
    assert.deepEqual(await check(undefined), []);
  });
});

// ── Agent picker ────────────────────────────────────────────────────────────

test("agy agents prints one name per line; anything else is not a name", () => {
  assert.deepEqual(parseAgyAgentsOutput("reviewer\r\nrelease-notes\nreviewer\n\n"), ["reviewer", "release-notes"]);
  assert.deepEqual(parseAgyAgentsOutput("No agents found.\n"), []);
  assert.deepEqual(parseAgyAgentsOutput(""), []);
});

test("the agent field offers agy's custom agents and still accepts a typed name", async () => {
  await withRunner({}, async ({ dir }) => {
    const command = await createFakeAgy(
      dir,
      `if (process.argv.at(-1) === "agents") process.stdout.write("reviewer\\nrelease-notes\\n");\nprocess.exit(0);\n`,
    );
    await withEnv({ AGY_COMMAND: command }, async () => {
      clearCliCapabilitiesCache();
      const { fields } = await getConfigSchema();
      const field = fields.find((f) => f.key === "agyAgent");
      assert.equal(field.type, "combobox");
      assert.deepEqual(field.options.map((o) => o.value), ["", "reviewer", "release-notes"]);
      const settings = fields.find((f) => f.key === "agySettings");
      assert.equal(settings.type, "textarea");
    });
    clearCliCapabilitiesCache();
  });
});

test("a missing agy leaves the agent list empty", async () => {
  await withRunner({}, async ({ dir }) => {
    assert.deepEqual(await listAgyAgents(path.join(dir, "no-such-agy")), []);
  });
});
