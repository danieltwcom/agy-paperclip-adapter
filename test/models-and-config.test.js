import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildAgyArgs, modelHasEffortSuffix } from "../dist/args.js";
import { parseAgyHelpOutput, stripEffortSuffix } from "../dist/cli-capabilities.js";
import {
  isAccountOnlyModel,
  resolveApiFallbackModel,
  resolveEffectiveAgentPreferences,
} from "../dist/config-env.js";
import { resolveEffectiveGlobalSettings } from "../dist/global-config.js";
import {
  parseGeminiApiModelsMetadata,
  pickLiveGeminiApiEquivalent,
} from "../dist/models.js";

test("parseAgyHelpOutput dynamically syncs effort tiers, modes, and flags", () => {
  const sampleHelp = `
Usage of agy.exe:
  --effort   Reasoning effort for the current CLI session (low|medium|high|xhigh|max|ultra)
  --mode     Set the agent execution mode for this session (accept-edits, auto, plan)
  --sandbox  Run in a sandbox
`;
  const parsed = parseAgyHelpOutput(sampleHelp);
  assert.deepEqual(parsed.effortLevels, ["low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(parsed.modes, ["accept-edits", "auto", "plan"]);
  assert.ok(parsed.flags.has("--effort"));
  assert.ok(parsed.flags.has("--mode"));

  assert.equal(stripEffortSuffix("gemini-4-neon-xhigh", parsed.effortLevels), "gemini-4-neon");
  assert.equal(stripEffortSuffix("gemini-5-pro-ultra", parsed.effortLevels), "gemini-5-pro");
  assert.equal(modelHasEffortSuffix("gemini-5-pro-ultra", parsed.effortLevels), true);

  const args = buildAgyArgs({
    prompt: "p",
    conversationId: null,
    model: "claude-sonnet-4-6",
    effort: "xhigh",
    mode: "plan",
    validEffortLevels: parsed.effortLevels,
    validModes: parsed.modes,
    cwd: "/w",
    skillsAddDir: null,
    sandbox: false,
    disableSlashCommands: false,
    agyAgent: "",
    timeoutSec: 0,
    extraArgs: [],
  });
  assert.equal(args[args.indexOf("--effort") + 1], "xhigh");
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
});

test("live Gemini API metadata parsing and dynamic fallback mapping", () => {
  const meta = parseGeminiApiModelsMetadata({
    models: [
      {
        name: "models/gemini-4-neon",
        displayName: "Gemini 4 Neon",
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
        thinking: true,
        supportedGenerationMethods: ["generateContent", "countTokens", "batchGenerateContent"],
      },
      {
        name: "models/gemini-4-live",
        displayName: "Gemini 4 Live",
        supportedGenerationMethods: ["bidiGenerateContent"],
      },
    ],
  });
  assert.equal(meta.get("gemini-4-neon")?.supportsBatch, true);
  assert.equal(meta.get("gemini-4-neon")?.inputTokenLimit, 1048576);
  assert.equal(meta.get("gemini-4-live")?.supportsBatch, false);

  const liveGeminiIds = new Set([
    "gemini-4-neon-low",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-carbon-high",
    "gemini-4-hydrogen-low",
    "gemini-4-argon-high",
  ]);
  assert.equal(isAccountOnlyModel("gemini-pro-orchestrator-neon", liveGeminiIds), true);
  assert.equal(isAccountOnlyModel("gemini-4-carbon-high", liveGeminiIds), false);

  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-pro-orchestrator-neon", liveGeminiIds),
    "gemini-4-neon-xhigh",
  );
  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-pro-orchestrator", liveGeminiIds),
    "gemini-4-carbon-high",
  );
  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-pro-orchestrator-argon", liveGeminiIds),
    "gemini-4-argon-high",
  );
  // A requested effort tier (here from the model suffix) is kept on the paid
  // fallback instead of jumping to the most expensive tier.
  assert.equal(
    pickLiveGeminiApiEquivalent("claude-opus-5-5-high", liveGeminiIds),
    "gemini-4-neon-high",
  );
  assert.equal(
    pickLiveGeminiApiEquivalent("claude-opus-5-5", liveGeminiIds),
    "gemini-4-neon-xhigh",
  );
  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-pro-orchestrator-neon", liveGeminiIds, undefined, "low"),
    "gemini-4-neon-low",
  );
  assert.equal(
    pickLiveGeminiApiEquivalent("gemini-pro-orchestrator-neon", liveGeminiIds, undefined, "medium"),
    "gemini-4-neon-xhigh",
    "falls back to the top tier when the requested tier is not live",
  );

  // Uses live picker inside resolveApiFallbackModel
  const resolved = resolveApiFallbackModel("gemini-pro-orchestrator-neon", {
    liveGeminiApiModelIds: liveGeminiIds,
    pickLiveEquivalent: (req) => pickLiveGeminiApiEquivalent(req, liveGeminiIds),
  });
  assert.deepEqual(resolved, { model: "gemini-4-neon-xhigh", remapped: true });
});

test("global defaults are fallback=disabled, synced across file -> env -> per-agent", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-global-cfg-"));
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    // 1. Built-in defaults
    const defaults = resolveEffectiveGlobalSettings({ hostEnv: {}, configPath: cfgPath });
    assert.equal(defaults.authMethod, "account");
    assert.equal(defaults.fallbackToGeminiApiKey, false);

    // 2. ~/.agy-paperclip/config.json file sets global defaults
    await fs.writeFile(
      cfgPath,
      JSON.stringify({ authMethod: "gemini", fallbackToGeminiApiKey: true }),
      "utf8",
    );
    const fromFile = resolveEffectiveGlobalSettings({ hostEnv: {}, configPath: cfgPath });
    assert.equal(fromFile.authMethod, "gemini");
    assert.equal(fromFile.fallbackToGeminiApiKey, true);

    // 3. Env var overrides config file
    const fromEnv = resolveEffectiveGlobalSettings({
      hostEnv: { AGY_FALLBACK_TO_GEMINI_API_KEY: "false" },
      configPath: cfgPath,
    });
    assert.equal(fromEnv.authMethod, "gemini");
    assert.equal(fromEnv.fallbackToGeminiApiKey, false);

    // 4. Per-agent UI overrides env & file; empty strings inherit global
    const perAgent = resolveEffectiveAgentPreferences(
      { modelProvider: "account", fallbackToGeminiApiKey: "enabled" },
      { hostEnv: {}, configPath: cfgPath },
    );
    assert.equal(perAgent.authMethod, "account");
    assert.equal(perAgent.fallbackToGeminiApiKey, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
