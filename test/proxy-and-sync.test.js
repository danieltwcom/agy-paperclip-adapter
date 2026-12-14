import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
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
import { startGeminiLowCostProxy } from "../dist/gemini-proxy.js";
import { resolveEffectiveGlobalSettings } from "../dist/global-config.js";
import {
  parseGeminiApiModelsMetadata,
  pickCheapestModelFromCatalog,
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

test("live Gemini API metadata parsing, dynamic fallback mapping, and cheapest model selection", () => {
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

  const cheap = pickCheapestModelFromCatalog([
    { id: "auto", label: "Auto", availableOnAccount: true, availableOnGeminiApi: true, baseModelId: "auto", supportsBatch: null },
    { id: "gemini-4-neon-high", label: "Neon High", availableOnAccount: true, availableOnGeminiApi: true, baseModelId: "gemini-4-neon", supportsBatch: true },
    { id: "gemini-4-hydrogen-low", label: "Hydrogen Low", availableOnAccount: true, availableOnGeminiApi: true, baseModelId: "gemini-4-hydrogen", supportsBatch: true },
  ]);
  assert.equal(cheap?.id, "gemini-4-hydrogen-low");
});

test("global defaults are fallback=disabled & lowCostMode=off, synced across file -> env -> per-agent", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-global-cfg-"));
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    // 1. Built-in defaults
    const defaults = resolveEffectiveGlobalSettings({ hostEnv: {}, configPath: cfgPath });
    assert.equal(defaults.authMethod, "account");
    assert.equal(defaults.fallbackToGeminiApiKey, false);
    assert.equal(defaults.lowCostMode, "off");

    // 2. ~/.agy-paperclip/config.json file sets global defaults
    await fs.writeFile(
      cfgPath,
      JSON.stringify({ authMethod: "gemini", fallbackToGeminiApiKey: true, lowCostMode: "flex" }),
      "utf8",
    );
    const fromFile = resolveEffectiveGlobalSettings({ hostEnv: {}, configPath: cfgPath });
    assert.equal(fromFile.authMethod, "gemini");
    assert.equal(fromFile.fallbackToGeminiApiKey, true);
    assert.equal(fromFile.lowCostMode, "flex");

    // 3. Env var overrides config file
    const fromEnv = resolveEffectiveGlobalSettings({
      hostEnv: { AGY_FALLBACK_TO_GEMINI_API_KEY: "false", AGY_LOW_COST_MODE: "auto" },
      configPath: cfgPath,
    });
    assert.equal(fromEnv.authMethod, "gemini");
    assert.equal(fromEnv.fallbackToGeminiApiKey, false);
    assert.equal(fromEnv.lowCostMode, "auto");

    // 4. Per-agent UI overrides env & file; empty strings inherit global
    const perAgent = resolveEffectiveAgentPreferences(
      { modelProvider: "account", fallbackToGeminiApiKey: "enabled", lowCostMode: "" },
      { hostEnv: { AGY_LOW_COST_MODE: "batch" }, configPath: cfgPath },
    );
    assert.equal(perAgent.authMethod, "account");
    assert.equal(perAgent.fallbackToGeminiApiKey, true);
    assert.equal(perAgent.lowCostMode, "batch");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function startMockGeminiUpstream(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let json = null;
    try {
      json = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      json = null;
    }
    await handler(req, res, json);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("local proxy flex mode injects serviceTier='flex', retries 503, and NEVER escalates to Standard", async () => {
  const seenTiers = [];
  let failCount = 0;
  const upstream = await startMockGeminiUpstream((req, res, body) => {
    seenTiers.push(body?.serviceTier);
    if (failCount < 2) {
      failCount += 1;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 503, message: "Flex shed", status: "UNAVAILABLE" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "FLEX_OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, serviceTier: "flex" },
      })}\n\n`,
    );
  });

  const proxy = await startGeminiLowCostProxy({
    mode: "flex",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 30,
    batchCoalesceMs: 0,
    flexMaxRetries: 3,
    flexRetryBaseMs: 5,
  });

  try {
    const r1 = await fetch(`${proxy.baseUrl}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "test-key" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    assert.equal(r1.status, 200);
    const bodyText = await r1.text();
    assert.ok(bodyText.includes("FLEX_OK"));
    assert.deepEqual(seenTiers, ["flex", "flex", "flex"]);
    assert.equal(proxy.stats.flexRetries, 2);
    assert.equal(proxy.stats.flexTurns, 1);

    // Exhaust retries: must fail with 503, NEVER send standard tier
    failCount = 0;
    const strictProxy = await startGeminiLowCostProxy({
      mode: "flex",
      upstreamBaseUrl: upstream.baseUrl,
      batchTurnTimeoutSec: 30,
      batchCoalesceMs: 0,
      flexMaxRetries: 1,
      flexRetryBaseMs: 5,
    });
    try {
      const r2 = await fetch(`${strictProxy.baseUrl}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": "test-key" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      });
      assert.equal(r2.status, 503);
      assert.ok(seenTiers.every((t) => t === "flex"), "must NEVER escalate to standard tier");
    } finally {
      await strictProxy.close();
    }
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("local proxy batch mode coalesces concurrent agent turns into 1 batchGenerateContent job and delivers SSE", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-batch-proxy-"));
  const jobsFile = path.join(tmpDir, "batch-jobs.json");
  let batchCreateCalls = 0;
  let pollCalls = 0;
  let storedRequests = [];

  const upstream = await startMockGeminiUpstream((req, res, body) => {
    if (req.method === "POST" && req.url?.includes(":batchGenerateContent")) {
      batchCreateCalls += 1;
      storedRequests = body.batch.input_config.requests.requests;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "batches/job-coalesced-1",
          metadata: { state: "BATCH_STATE_PENDING" },
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/v1beta/batches/job-coalesced-1") {
      pollCalls += 1;
      if (pollCalls === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "batches/job-coalesced-1", metadata: { state: "BATCH_STATE_RUNNING" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "batches/job-coalesced-1",
          done: true,
          metadata: { state: "BATCH_STATE_SUCCEEDED" },
          response: {
            inlinedResponses: {
              inlinedResponses: storedRequests.map((entry) => ({
                metadata: entry.metadata,
                response: {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [{ text: `REPLY_FOR_${entry.request.contents[0].parts[0].text}` }],
                      },
                      finishReason: "STOP",
                    },
                  ],
                  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4 },
                },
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

  const proxyA = await startGeminiLowCostProxy({
    mode: "batch",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 30,
    batchCoalesceMs: 40,
    flexMaxRetries: 1,
    batchPollIntervalsMs: [10],
    batchJobsFilePath: jobsFile,
  });
  const proxyB = await startGeminiLowCostProxy({
    mode: "batch",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 30,
    batchCoalesceMs: 40,
    flexMaxRetries: 1,
    batchPollIntervalsMs: [10],
    batchJobsFilePath: jobsFile,
  });

  try {
    const [resA, resB] = await Promise.all([
      fetch(`${proxyA.baseUrl}/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": "shared-key" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "AGENT_A" }] }] }),
      }),
      fetch(`${proxyB.baseUrl}/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": "shared-key" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "AGENT_B" }] }] }),
      }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const [textA, textB] = await Promise.all([resA.text(), resB.text()]);
    assert.ok(textA.startsWith("data: ") && textA.includes("REPLY_FOR_AGENT_A"));
    assert.ok(textB.startsWith("data: ") && textB.includes("REPLY_FOR_AGENT_B"));
    assert.equal(batchCreateCalls, 1, "two concurrent agent turns should coalesce into ONE batch job");
    assert.equal(storedRequests.length, 2);
    assert.equal(proxyA.stats.batchTurns, 1);
    assert.equal(proxyB.stats.batchTurns, 1);
  } finally {
    await proxyA.close();
    await proxyB.close();
    await upstream.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("local proxy auto mode starts on flex and degrades to batch on persistent 503 (never standard)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-auto-proxy-"));
  const jobsFile = path.join(tmpDir, "batch-jobs.json");
  let flexCalls = 0;
  let batchCalls = 0;

  const upstream = await startMockGeminiUpstream((req, res, body) => {
    if (req.url?.includes(":streamGenerateContent")) {
      flexCalls += 1;
      assert.equal(body.serviceTier, "flex");
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 503, message: "Flex congested", status: "UNAVAILABLE" } }));
      return;
    }
    if (req.url?.includes(":batchGenerateContent")) {
      batchCalls += 1;
      const reqItem = body.batch.input_config.requests.requests[0];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "batches/auto-fallback-1",
          done: true,
          metadata: { state: "BATCH_STATE_SUCCEEDED" },
          response: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  metadata: reqItem.metadata,
                  response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "AUTO_BATCH_OK" }] }, finishReason: "STOP" }],
                  },
                },
              ],
            },
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/v1beta/batches/auto-fallback-1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "batches/auto-fallback-1",
          done: true,
          metadata: { state: "BATCH_STATE_SUCCEEDED" },
          response: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "AUTO_BATCH_OK" }] }, finishReason: "STOP" }],
                  },
                },
              ],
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
    mode: "auto",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 30,
    batchCoalesceMs: 0,
    flexMaxRetries: 1,
    flexRetryBaseMs: 5,
    batchPollIntervalsMs: [5],
    batchJobsFilePath: jobsFile,
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "key-1" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("AUTO_BATCH_OK"));
    assert.equal(flexCalls, 2); // initial + 1 retry
    assert.equal(batchCalls, 1);
    assert.equal(proxy.stats.autoFallbacksToBatch, 1);
    assert.equal(proxy.stats.batchTurns, 1);
  } finally {
    await proxy.close();
    await upstream.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("local proxy batch mode cancels orphaned job and returns 504 on timeout without escalating to Standard", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-batch-timeout-"));
  const jobsFile = path.join(tmpDir, "batch-jobs.json");
  let cancelCalled = false;

  const upstream = await startMockGeminiUpstream((req, res) => {
    if (req.url?.includes(":batchGenerateContent")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "batches/slow-job-1", metadata: { state: "BATCH_STATE_RUNNING" } }));
      return;
    }
    if (req.url?.includes(":cancel")) {
      cancelCalled = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.method === "GET" && req.url === "/v1beta/batches/slow-job-1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "batches/slow-job-1", metadata: { state: "BATCH_STATE_RUNNING" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const proxy = await startGeminiLowCostProxy({
    mode: "batch",
    upstreamBaseUrl: upstream.baseUrl,
    batchTurnTimeoutSec: 1,
    batchCoalesceMs: 0,
    flexMaxRetries: 0,
    batchPollIntervalsMs: [100],
    batchJobsFilePath: jobsFile,
  });

  try {
    const res = await fetch(`${proxy.baseUrl}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "key-1" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "slow" }] }] }),
    });
    assert.equal(res.status, 504);
    // Give the background poll loop a tick to fire cancel
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(cancelCalled, true);
  } finally {
    await proxy.close();
    await upstream.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
