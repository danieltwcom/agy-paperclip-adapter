/**
 * Run one Paperclip heartbeat through the Antigravity CLI.
 *
 * Flow: resolve workspace cwd → build Paperclip env → resolve auth and
 * fallback preferences (per-agent overriding global defaults) → sync live CLI
 * parameters & models → spawn agy with `--input-format stream-json
 * --output-format stream-json` → parse NDJSON → map to an
 * AdapterExecutionResult.
 */

import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  readAdapterExecutionTarget,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import {
  applyPaperclipWorkspaceEnv,
  asBoolean,
  asNumber,
  asString,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  ensureAbsoluteDirectory,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import fs from "node:fs/promises";
import path from "node:path";

import { mergeAgySettings, parseAgySettings, readAgySettingsFile, usesAiCredits } from "./agy-settings.js";
import { buildAgyArgs, buildAgyStdinPayload, describeAgyArgs } from "./args.js";
import { describeAgyVersionProblem, getAgyCliCapabilities } from "./cli-capabilities.js";
import {
  applyConfiguredEnv,
  describeAgySettingsProblem,
  hasSettingsArg,
  parseExtraArgsWithWarnings,
  resolveApiFallbackModel,
  resolveEffectiveAgentPreferences,
  resolveGeminiApiKey,
  type AgyAuthMode,
} from "./config-env.js";
import { ADAPTER_TYPE } from "./constants.js";
import {
  DEFAULT_AGY_MODEL,
  defaultAgyCommand,
  discoverAgyModelCatalog,
  inferModelProvider,
  pickLiveGeminiApiEquivalent,
  type AgyModelCatalog,
} from "./models.js";
import {
  detectAgyAuthRequired,
  detectAgyQuotaExhausted,
  createAgyUsageTracker,
  extractAgyDiagnosticText,
  isAgyPrintTimeout,
  isAgySessionUnrecoverableError,
  isAgyTransientNetworkError,
  parseAgyJsonl,
  type AgyParsedStream,
} from "./parse.js";
import {
  checkRepeatFailureBreaker,
  hashAgentConfig,
  recordRepeatFailureOutcome,
  REPEAT_FAILURE_ERROR_CODE,
  repeatFailureBackoffMs,
  resolveRepeatFailureLimit,
  type FailureStreak,
} from "./breaker.js";
import { createRunCanceller, type StopReceipt } from "./cancel.js";
import { readGlobalConfigFile } from "./global-config.js";
import {
  findRejectedMcpServers,
  prepareRunMcpConfig,
  readRuntimeMcpServers,
  type RunMcpConfigLease,
} from "./mcp.js";
import { buildAgyPrompt } from "./prompt.js";
import {
  addUsage,
  applyWakeEnv,
  buildResultJson,
  describeAttemptFailure,
  resolveRunCounters,
  resolveRunUsage,
  type PreviousAttemptSummary,
} from "./result.js";
import {
  checkAccountQuotaBucket,
  classifyQuotaBucket,
  creditsMayCoverExhaustion,
  DEFAULT_REACTIVE_COOLDOWN_MS,
  formatQuotaBucketName,
  peekExhaustedQuotaBucket,
  recordRuntimeQuotaExhaustion,
  resolveResetFromRunOutput,
} from "./quota.js";
import { sessionCodec } from "./session.js";
import { describeRunSkillSync, resolveAgySkillRoot, syncSkillsForRun } from "./skills.js";

const DEFAULT_TIMEOUT_SEC = 3600;
const DEFAULT_GRACE_SEC = 15;
/** Minimum gap between streamed usage checkpoints while agy is running. */
const USAGE_CHECKPOINT_INTERVAL_MS = 10_000;

interface RunLeases {
  mcp: RunMcpConfigLease | null;
  dispose: Array<() => void>;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  // ── Repeated-failure breaker ──────────────────────────────────────────────
  const config = ctx.config ?? {};
  const breakerLimit = resolveRepeatFailureLimit(config);
  const configHash = hashAgentConfig(config);
  if (breakerLimit > 0) {
    const check = await checkRepeatFailureBreaker({
      agentId: ctx.agent.id,
      configHash,
      limit: breakerLimit,
    }).catch(() => null);
    if (check?.open && check.streak) return refuseRepeatedFailure(ctx, check.streak, check.retryNotBefore!);
  }

  const record = async (result: AdapterExecutionResult): Promise<void> => {
    if (breakerLimit <= 0) return;
    const streak = await recordRepeatFailureOutcome({ agentId: ctx.agent.id, configHash, result }).catch(
      () => null,
    );
    if (streak && streak.count >= breakerLimit) {
      const until = new Date(streak.lastAt + repeatFailureBackoffMs(streak.count, breakerLimit)).toISOString();
      await ctx.onLog(
        "stdout",
        `[paperclip] This failure has now repeated ${streak.count} times with the same agent config; ` +
          `runs for this agent will not start agy until ${until}. Fix the cause or change the agent's config to retry sooner.\n`,
      );
    }
  };

  // Run-scoped files (the MCP config holds bearer tokens) are removed however
  // the run ends, including when it throws.
  const leases: RunLeases = { mcp: null, dispose: [] };
  let result: AdapterExecutionResult;
  try {
    result = await executeRun(ctx, leases);
  } catch (err) {
    await record({
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: err instanceof Error ? err.message : String(err),
      errorCode: "agy_adapter_error",
    });
    throw err;
  } finally {
    for (const dispose of leases.dispose) dispose();
    await leases.mcp?.cleanup();
  }
  await record(result);
  return result;
}

/** The result for a run refused by the repeated-failure breaker. agy is not started. */
async function refuseRepeatedFailure(
  ctx: AdapterExecutionContext,
  streak: FailureStreak,
  retryNotBefore: string,
): Promise<AdapterExecutionResult> {
  const message =
    `Not started: the last ${streak.count} runs failed the same way` +
    (streak.errorSummary ? ` ("${streak.errorSummary}")` : "") +
    `. The next attempt is allowed after ${retryNotBefore}. Fix the cause or change the agent's config to retry sooner ` +
    "(deleting ~/.agy-paperclip/failure-streaks.json also clears it).";
  await ctx.onLog("stdout", `[paperclip] ${message}\n`);
  if (ctx.onEvent) {
    await ctx
      .onEvent({
        eventType: "agy.repeated_failure",
        stream: "system",
        level: "error",
        message,
        payload: { count: streak.count, errorCode: streak.errorCode, retryNotBefore },
      })
      .catch(() => undefined);
  }
  // Keep the stored conversation so the run after the fix resumes it.
  const storedParams = sessionCodec.deserialize(ctx.runtime.sessionParams ?? ctx.runtime.sessionId);
  const storedId = storedParams ? asString(storedParams.conversationId, "") : "";
  const model = asString(ctx.config?.model, DEFAULT_AGY_MODEL).trim() || DEFAULT_AGY_MODEL;
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: message,
    errorCode: REPEAT_FAILURE_ERROR_CODE,
    retryNotBefore,
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    usageBasis: "per_run",
    sessionId: storedId || null,
    sessionParams: storedParams,
    sessionDisplayId: storedId || null,
    provider: inferModelProvider(model),
    biller: "google",
    model,
    resultJson: {
      skipped: "repeated_failure",
      repeated_failures: streak.count,
      last_error_code: streak.errorCode,
      retry_not_before: retryNotBefore,
    },
  };
}

/** The result for a run whose agent settings cannot be used. agy is not started. */
async function refuseInvalidConfig(ctx: AdapterExecutionContext, message: string): Promise<AdapterExecutionResult> {
  await ctx.onLog("stdout", `[paperclip] Not started: ${message}\n`);
  // Keep the stored conversation so the run after the fix resumes it.
  const storedParams = sessionCodec.deserialize(ctx.runtime.sessionParams ?? ctx.runtime.sessionId);
  const storedId = storedParams ? asString(storedParams.conversationId, "") : "";
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: message,
    errorCode: "agy_config_invalid",
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    usageBasis: "per_run",
    sessionId: storedId || null,
    sessionParams: storedParams,
    sessionDisplayId: storedId || null,
    resultJson: { skipped: "config_invalid" },
  };
}

async function executeRun(ctx: AdapterExecutionContext, leases: RunLeases): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta } = ctx;

  /**
   * Structured runtime event for the Paperclip run view. The same text is
   * always logged too, so hosts without onEvent lose nothing.
   */
  const emitEvent = async (
    eventType: string,
    level: "info" | "warn" | "error",
    message: string,
    payload?: Record<string, unknown>,
  ): Promise<void> => {
    if (!ctx.onEvent) return;
    try {
      await ctx.onEvent({ eventType, stream: "system", level, message, ...(payload ? { payload } : {}) });
    } catch {
      // Events are advisory; never fail a run on them.
    }
  };

  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const command = asString(config.command, "").trim() || defaultAgyCommand();
  const configuredModel = asString(config.model, DEFAULT_AGY_MODEL).trim();
  const effort = asString(config.effort, "").trim();
  const mode = asString(config.mode, "").trim();
  const agyAgent = asString(config.agyAgent, "").trim();
  const sandbox = asBoolean(config.sandbox, false);
  const disableSlashCommands = asBoolean(config.disableSlashCommands, false);
  const extraArgsParse = parseExtraArgsWithWarnings(config.extraArgs);
  const extraArgs = extraArgsParse.args;
  const timeoutSec = asNumber(config.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const graceSec = asNumber(config.graceSec, DEFAULT_GRACE_SEC);

  for (const warning of extraArgsParse.warnings) {
    await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
  }

  // ── Extra agy settings ────────────────────────────────────────────────────
  const agySettingsParse = parseAgySettings(config.agySettings);
  const agySettingsProblem = describeAgySettingsProblem(agySettingsParse, extraArgs);
  if (agySettingsProblem) return refuseInvalidConfig(ctx, agySettingsProblem);
  const { modelProvider: ignoredProvider, ...agySettings } = mergeAgySettings(
    agySettingsParse.settings,
    executionTargetIsRemote ? {} : await readAgySettingsFile(),
  );
  if (ignoredProvider !== undefined) {
    await onLog(
      "stdout",
      '[paperclip] "modelProvider" in the extra agy settings is ignored; use the Authentication method field.\n',
    );
  }

  // ── Workspace resolution ──────────────────────────────────────────────────
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const configuredCwd = asString(config.cwd, "");

  const useConfiguredInsteadOfAgentHome =
    workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  const effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  if (!executionTargetIsRemote) {
    await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  }

  // ── Skills ────────────────────────────────────────────────────────────────
  let skillRoot = resolveAgySkillRoot({ config, agentId: agent.id });
  let skillsAddDir: string | null = null;
  if (skillRoot.addDir && !executionTargetIsRemote) {
    try {
      const runSync = await syncSkillsForRun({
        config,
        agentId: agent.id,
        companyId: agent.companyId,
      });
      skillRoot = runSync.root;
      for (const line of describeRunSkillSync(runSync)) {
        await onLog("stdout", `${line}\n`);
      }
      for (const warning of runSync.warnings) {
        await onLog("stdout", `[paperclip] skill sync: ${warning}\n`);
        await emitEvent("agy.skills.sync_warning", "warn", warning);
      }
    } catch (err) {
      await onLog(
        "stdout",
        `[paperclip] Skill sync failed; the run continues without freshly synced skills: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
    }
    const skillsHomeExists = await fs
      .stat(skillRoot.skillsHome)
      .then((stats) => stats.isDirectory())
      .catch(() => false);
    if (skillsHomeExists) skillsAddDir = skillRoot.addDir;
  } else if (skillRoot.addDir && executionTargetIsRemote) {
    await onLog(
      "stdout",
      `[paperclip] Skills synced to ${skillRoot.skillsHome} are not delivered to remote execution targets; ` +
        `set skillsScope to "global" and provision ~/.gemini/config/skills in the target instead.\n`,
    );
  }

  // ── Environment ───────────────────────────────────────────────────────────
  const env: Record<string, string> = { ...buildPaperclipEnv(agent) };
  env.PAPERCLIP_RUN_ID = runId;
  applyWakeEnv(env, context);
  if (ctx.authToken) env.PAPERCLIP_API_KEY = ctx.authToken;
  applyPaperclipWorkspaceEnv(env, {
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceStrategy: asString(workspaceContext.strategy, ""),
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceBranch: asString(workspaceContext.branch, ""),
    workspaceWorktreePath: asString(workspaceContext.worktreePath, ""),
    agentHome: asString(workspaceContext.agentHome, ""),
  });
  applyConfiguredEnv(env, config);

  // ── Operator settings that live only in ~/.agy-paperclip/config.json ──────
  const globalFile = readGlobalConfigFile();
  const mcpPassthrough = asBoolean(config.mcpPassthrough, globalFile.mcpPassthrough ?? true);

  // ── Paperclip runtime MCP servers ─────────────────────────────────────────
  const runtimeMcpServers = mcpPassthrough ? readRuntimeMcpServers(ctx.runtimeMcp) : [];
  // Paperclip's own run-scoped control tools (connections search/request) are
  // delivered as one more MCP server when the host provides them.
  const runtimeTools = mcpPassthrough && !executionTargetIsRemote ? ctx.runtimeTools : undefined;
  if (runtimeTools && /^https?:\/\//i.test(runtimeTools.mcpEndpoint ?? "")) {
    runtimeMcpServers.push({
      name: "paperclip",
      url: runtimeTools.mcpEndpoint,
      token: runtimeTools.bearerToken ?? "",
    });
  }
  let mcpLease: RunMcpConfigLease | null = null;
  if (runtimeMcpServers.length > 0 && executionTargetIsRemote) {
    await onLog(
      "stdout",
      `[paperclip] ${runtimeMcpServers.length} Paperclip MCP server(s) are not passed to remote execution targets.\n`,
    );
  } else if (runtimeMcpServers.length > 0) {
    try {
      mcpLease = await prepareRunMcpConfig({ runId, servers: runtimeMcpServers });
      if (mcpLease) {
        await onLog(
          "stdout",
          `[paperclip] Passing ${mcpLease.serverNames.length} Paperclip MCP server(s) to agy: ${mcpLease.serverNames.join(", ")}.\n`,
        );
        await emitEvent("agy.mcp.passthrough", "info", `MCP servers: ${mcpLease.serverNames.join(", ")}`, {
          servers: mcpLease.serverNames,
        });
      }
    } catch (err) {
      await onLog(
        "stdout",
        `[paperclip] Could not write the MCP config for this run; continuing without Paperclip MCP servers: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
    }
  }
  leases.mcp = mcpLease;
  const mcpAddDir = mcpLease?.addDir ?? null;
  const runtimeToolsGuidance =
    mcpLease && runtimeTools && typeof runtimeTools.guidance === "string" ? runtimeTools.guidance : null;

  // ── Orthogonal auth, fallback, and live CLI capability sync ──────────────
  const hostEnv = executionTargetIsRemote ? {} : process.env;
  const prefs = resolveEffectiveAgentPreferences(config, { env, hostEnv });
  const geminiApiKey = resolveGeminiApiKey(env, hostEnv);
  const hasGeminiApiKey = geminiApiKey !== null;
  const fallbackAllowed =
    prefs.authMethod === "account" &&
    prefs.fallbackToGeminiApiKey &&
    hasGeminiApiKey &&
    !hasSettingsArg(extraArgs);
  const quotaBucket = classifyQuotaBucket(configuredModel);

  const cliCaps = executionTargetIsRemote
    ? null
    : await getAgyCliCapabilities(command, { env: { ...hostEnv, ...env } });
  const versionProblem =
    cliCaps && skillRoot.scope === "global" ? describeAgyVersionProblem(cliCaps.version) : null;
  if (versionProblem) {
    await onLog("stdout", `[paperclip] Warning: ${versionProblem} Run \`agy update\`.\n`);
    await emitEvent("agy.skills.version_warning", "warn", versionProblem);
  }

  let cachedCatalog: AgyModelCatalog | null = null;
  const getLiveCatalog = async (): Promise<AgyModelCatalog | null> => {
    if (executionTargetIsRemote) return null;
    if (!cachedCatalog) {
      cachedCatalog = await discoverAgyModelCatalog({
        command,
        geminiApiKey,
        env: { ...hostEnv, ...env },
      }).catch(() => null);
    }
    return cachedCatalog;
  };

  let initialAuthMode: AgyAuthMode = prefs.authMethod;
  let proactiveFallbackReason: string | null = null;

  // With "Use AI Credits" on, agy keeps going on purchased credits after the
  // plan quota is used up, so an empty plan is no reason to skip the account.
  const creditsEnabled =
    prefs.authMethod === "account" && !executionTargetIsRemote && (await usesAiCredits({ extraArgs, agySettings }));
  const noteCreditsRun = async (reason: string | null): Promise<void> => {
    await onLog(
      "stdout",
      `[paperclip] ${reason ?? "Google account quota is exhausted"}; AI credits are on in agy, so this run uses them.\n`,
    );
  };

  if (fallbackAllowed && !executionTargetIsRemote) {
    const quotaState = await checkAccountQuotaBucket({
      bucket: quotaBucket,
      command,
      env: { ...process.env, ...env },
    });
    if (quotaState?.exhausted && creditsEnabled && creditsMayCoverExhaustion(quotaState)) {
      await noteCreditsRun(quotaState.reason);
    } else if (quotaState?.exhausted) {
      initialAuthMode = "gemini";
      proactiveFallbackReason = quotaState.reason ?? "Google account quota is exhausted";
    }
  }

  const resolveModelForMode = async (
    targetMode: AgyAuthMode,
  ): Promise<{ model: string; remapped: boolean }> => {
    if (targetMode === "account") {
      return { model: configuredModel, remapped: false };
    }
    const catalog = await getLiveCatalog();
    return resolveApiFallbackModel(configuredModel, {
      configuredFallbackModel: asString(config.fallbackModel, "").trim(),
      envFallbackModel: prefs.fallbackModel,
      liveGeminiApiModelIds: catalog?.geminiApiModelIds,
      pickLiveEquivalent: catalog
        ? (requested) =>
            pickLiveGeminiApiEquivalent(
              requested,
              catalog.geminiApiModelIds,
              catalog.effortLevels,
              effort,
            )
        : undefined,
    });
  };

  const initialModelChoice = await resolveModelForMode(initialAuthMode);
  if (proactiveFallbackReason) {
    await emitEvent("agy.quota.fallback", "warn", `${proactiveFallbackReason}; using the Gemini API key.`, {
      trigger: "proactive",
      bucket: quotaBucket,
      model: initialModelChoice.model,
    });
    await onLog(
      "stdout",
      `[paperclip] ${proactiveFallbackReason}; routing run directly to Gemini API key fallback` +
        (initialModelChoice.remapped
          ? ` (model ${configuredModel} -> ${initialModelChoice.model})`
          : "") +
        ".\n",
    );
  } else if (initialAuthMode === "gemini" && initialModelChoice.remapped) {
    await onLog(
      "stdout",
      `[paperclip] Model "${configuredModel}" is unavailable on the live Gemini API catalog; using "${initialModelChoice.model}".\n`,
    );
  }

  for (const removed of ["lowCostMode", "apiPricing", "batchTurnTimeoutSec", "batchCoalesceMs", "flexMaxRetries"]) {
    if (config[removed] !== undefined && config[removed] !== null && config[removed] !== "") {
      await onLog(
        "stdout",
        `[paperclip] "${removed}" is set on this agent but is no longer supported (the Flex/Batch proxy and cost estimates were removed); it is ignored.\n`,
      );
    }
  }

  /** Why a quota-exhausted run cannot use the Gemini API key, as a log line. */
  const fallbackUnavailableNote = (): string => {
    if (!prefs.fallbackToGeminiApiKey) {
      return (
        "[paperclip] Google account quota exhausted and Gemini API key fallback is disabled. " +
        'Opt in per-agent ("Fallback to Gemini API key on quota exhaustion") or globally via ' +
        "AGY_FALLBACK_TO_GEMINI_API_KEY=true in ~/.paperclip/instances/default/.env or ~/.agy-paperclip/config.json.\n"
      );
    }
    if (!hasGeminiApiKey) {
      return "[paperclip] Google account quota exhausted and fallback is enabled, but GEMINI_API_KEY is not set in agent config/Secrets or host env.\n";
    }
    return "";
  };

  // ── Fail fast on a known-empty account ────────────────────────────────────
  // With no fallback, a run started while the bucket is recorded as exhausted
  // can only fail after agy's cold start. Only the cached record is read here
  // (no `agy usage` probe), so this adds nothing to a healthy run.
  if (initialAuthMode === "account" && !fallbackAllowed && !executionTargetIsRemote) {
    const knownExhausted = await peekExhaustedQuotaBucket({ bucket: quotaBucket }).catch(() => null);
    if (knownExhausted && creditsEnabled && creditsMayCoverExhaustion(knownExhausted)) {
      await noteCreditsRun(knownExhausted.reason);
    } else if (knownExhausted) {
      const retryNotBefore =
        knownExhausted.resetAt ?? new Date(knownExhausted.checkedAt + DEFAULT_REACTIVE_COOLDOWN_MS).toISOString();
      const reason = knownExhausted.reason ?? `${formatQuotaBucketName(quotaBucket)} quota is exhausted`;
      const message = `${reason}; not starting agy until ${retryNotBefore}.`;
      await emitEvent("agy.quota.exhausted", "error", message, {
        bucket: quotaBucket,
        resetAt: retryNotBefore,
        trigger: "cached",
      });
      await onLog("stdout", `[paperclip] ${message}\n`);
      const note = fallbackUnavailableNote();
      if (note) await onLog("stdout", note);
      // Keep the stored conversation so the next run after the reset resumes it.
      const storedParams = sessionCodec.deserialize(runtime.sessionParams ?? runtime.sessionId);
      const storedId = storedParams ? asString(storedParams.conversationId, "") : "";
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: message,
        errorCode: "agy_quota_exhausted",
        errorFamily: "provider_quota",
        retryNotBefore,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        usageBasis: "per_run",
        sessionId: storedId || null,
        sessionParams: storedParams,
        sessionDisplayId: storedId || null,
        provider: inferModelProvider(configuredModel),
        biller: "google",
        model: configuredModel,
        billingType: "subscription",
        resultJson: { skipped: "quota_exhausted", bucket: quotaBucket, retry_not_before: retryNotBefore },
      };
    }
  }

  // ── Session resume decision ───────────────────────────────────────────────
  const runtimeSessionParams =
    sessionCodec.deserialize(runtime.sessionParams ?? runtime.sessionId) ?? {};
  const storedConversationId = asString(runtimeSessionParams.conversationId, "");
  const storedCwd = asString(runtimeSessionParams.cwd, "");
  const storedAuthMode = asString(runtimeSessionParams.authMode, "");
  const storedSwarmActive = asString(runtimeSessionParams.swarmActive, "") === "true";
  const storedInstructionsHash = asString(runtimeSessionParams.instructionsHash, "");
  const storedRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
  const storedConversationUsage = runtimeSessionParams.conversationUsage;
  const storedConversationTotals = runtimeSessionParams.conversationTotals;

  const effectiveStoredAuthMode: AgyAuthMode | "" =
    storedAuthMode === "gemini" || storedAuthMode === "account"
      ? storedAuthMode
      : prefs.authMethod === "gemini"
        ? ""
        : "account";
  const authModeMatches =
    effectiveStoredAuthMode.length === 0 || effectiveStoredAuthMode === initialAuthMode;

  const cwdMatches =
    storedCwd.length === 0 ||
    path.resolve(storedCwd) === path.resolve(effectiveExecutionCwd);
  const canResume =
    storedConversationId.length > 0 &&
    cwdMatches &&
    authModeMatches &&
    adapterExecutionTargetSessionMatches(storedRemoteExecution, executionTarget);
  const conversationId = canResume ? storedConversationId : null;

  if (storedConversationId.length > 0 && !canResume) {
    if (!cwdMatches) {
      await onLog(
        "stdout",
        `[paperclip] agy conversation "${storedConversationId}" was saved for cwd "${storedCwd || "(unset)"}" and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh conversation.\n`,
      );
    } else if (!authModeMatches) {
      await onLog(
        "stdout",
        `[paperclip] agy conversation "${storedConversationId}" was saved under "${effectiveStoredAuthMode}" auth and will not be resumed under "${initialAuthMode}". Starting a fresh conversation.\n`,
      );
    }
  }

  // ── Prompt & Args ─────────────────────────────────────────────────────────
  // Remote targets may not be Windows even when Paperclip is, so only a local
  // Windows host gets the PowerShell recipe.
  const promptShell: "posix" | "powershell" =
    !executionTargetIsRemote && process.platform === "win32" ? "powershell" : "posix";

  // Paperclip builds the fresh-session handoff lazily; ask for it only when an
  // attempt really starts a new conversation and the wake carries none.
  let freshHandoffPromise: Promise<string | null> | null = null;
  const getFreshHandoff = (): Promise<string | null> => {
    if (asString(context.paperclipSessionHandoffMarkdown, "").trim()) return Promise.resolve(null);
    const fetchHandoff = ctx.getFreshSessionHandoff;
    if (typeof fetchHandoff !== "function") return Promise.resolve(null);
    if (!freshHandoffPromise) {
      freshHandoffPromise = fetchHandoff().catch(async (err: unknown) => {
        await onLog(
          "stdout",
          `[paperclip] Could not load the fresh-session handoff: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return null;
      });
    }
    return freshHandoffPromise;
  };
  const initialBuilt = await buildAgyPrompt({
    config,
    context,
    env,
    agent: { id: agent.id, companyId: agent.companyId },
    runId,
    conversationId,
    onLog,
    shell: promptShell,
    previousInstructionsHash: conversationId ? storedInstructionsHash || null : null,
    freshSessionHandoff: conversationId ? null : await getFreshHandoff(),
    runtimeToolsGuidance,
    swarm: {
      mode: prefs.swarmMode,
      workerModel: prefs.swarmWorkerModel,
      maxWorkers: prefs.swarmMaxWorkers,
      workspace: prefs.swarmWorkspace,
      alreadyInSwarm: Boolean(conversationId && storedSwarmActive),
    },
  });

  // ── Cancellation (hosts that pass ctx.signal) ─────────────────────────────
  const canceller = createRunCanceller({
    signal: executionTargetIsRemote ? null : ctx.signal,
    graceSec,
    hostOnSpawn: ctx.onSpawn,
    onCancel: () => {
      void onLog("stdout", "[paperclip] Run cancelled by operator; stopping agy.\n");
    },
  });
  leases.dispose.push(() => canceller.dispose());
  if (ctx.signal && !executionTargetIsRemote && typeof ctx.onCancellationReady === "function") {
    await ctx.onCancellationReady();
  }

  // ── Usage checkpoints (hosts that pass ctx.onUsage) ───────────────────────
  let attemptSeq = 0;
  const reportUsage = async (
    attemptId: string,
    usage: AdapterExecutionResult["usage"],
    attemptAuthMode: AgyAuthMode,
    attemptModel: string,
    complete: boolean,
  ): Promise<void> => {
    if (!ctx.onUsage || !usage) return;
    try {
      await ctx.onUsage({
        attemptId,
        usage,
        usageBasis: "per_run",
        provider: inferModelProvider(attemptModel || "gemini"),
        biller: "google",
        model: attemptModel && attemptModel !== DEFAULT_AGY_MODEL ? attemptModel : null,
        billingType: attemptAuthMode === "gemini" ? "api" : "subscription",
        complete,
      });
    } catch {
      // Checkpoints are advisory; the final result stays authoritative.
    }
  };

  const runAttempt = async (
    resumeConversationId: string | null,
    attemptAuthMode: AgyAuthMode,
    attemptModel: string,
    built: Awaited<ReturnType<typeof buildAgyPrompt>>,
  ) => {
    const attemptEnv: Record<string, string> = { ...env };
    if (attemptAuthMode === "account") {
      // Keep GEMINI_API_KEY out of child process env during Google-account runs
      // so an active Paperclip secret or host env var cannot be billed while fallback is disabled.
      if (hostEnv.GEMINI_API_KEY) {
        attemptEnv.GEMINI_API_KEY = "";
      } else {
        delete attemptEnv.GEMINI_API_KEY;
      }
    }
    const effectiveDisableSlashCommands =
      built.swarmActivated && built.swarmTriggerReason !== "resumed"
        ? false
        : disableSlashCommands;

    if (built.swarmActivated) {
      const details: string[] = [`trigger=${built.swarmTriggerReason}`];
      if (prefs.swarmWorkerModel) details.push(`workerModel=${prefs.swarmWorkerModel}`);
      if (prefs.swarmMaxWorkers !== null) details.push(`maxWorkers=${prefs.swarmMaxWorkers}`);
      if (prefs.swarmWorkspace) details.push(`workspace=${prefs.swarmWorkspace}`);
      await onLog("stdout", `[paperclip] Swarm active (${details.join(", ")}).\n`);
    }

    if (disableSlashCommands && !effectiveDisableSlashCommands) {
      await onLog(
        "stdout",
        "[paperclip] Suppressing --disable-slash-commands for this turn so agy expands /swarm.\n",
      );
    }

    const commandNotes = [
      ...describeAgyArgs({
        cwd: effectiveExecutionCwd,
        sandbox,
        timeoutSec,
        skillsAddDir,
        mcpAddDir,
        useStdin: true,
        authMode: attemptAuthMode,
        agySettings,
      }),
      ...(disableSlashCommands && !effectiveDisableSlashCommands
        ? ["Suppressed --disable-slash-commands for this turn so agy expands /swarm."]
        : []),
      ...built.notes,
    ];

    const args = buildAgyArgs({
      prompt: built.prompt,
      conversationId: resumeConversationId,
      model: attemptModel,
      effort,
      mode,
      validEffortLevels: cliCaps?.effortLevels,
      validModes: cliCaps?.modes,
      cwd: effectiveExecutionCwd,
      skillsAddDir,
      mcpAddDir,
      sandbox,
      disableSlashCommands: effectiveDisableSlashCommands,
      agyAgent,
      timeoutSec,
      authMode: attemptAuthMode,
      agySettings,
      extraArgs,
      useStdin: true,
    });
    const stdinPayload = buildAgyStdinPayload(built.prompt);

    if (onMeta) {
      await onMeta({
        adapterType: ADAPTER_TYPE,
        command,
        cwd: effectiveExecutionCwd,
        commandNotes,
        commandArgs: args,
        env: buildInvocationEnvForLogs(attemptEnv),
        prompt: built.prompt,
        promptMetrics: built.promptMetrics,
        context,
      });
    }

    attemptSeq += 1;
    const attemptId = `${runId}:${attemptSeq}`;
    const liveUsage = createAgyUsageTracker();
    let lastCheckpointAt = Date.now();
    const attemptOnLog = ctx.onUsage
      ? async (stream: "stdout" | "stderr", chunk: string) => {
          await onLog(stream, chunk);
          if (stream !== "stdout") return;
          liveUsage.push(chunk);
          if (Date.now() - lastCheckpointAt < USAGE_CHECKPOINT_INTERVAL_MS) return;
          lastCheckpointAt = Date.now();
          await reportUsage(
            attemptId,
            liveUsage.usage({ resumed: resumeConversationId !== null }),
            attemptAuthMode,
            attemptModel,
            false,
          );
        }
      : onLog;

    const attemptStartedAt = Date.now();
    const proc = await runAdapterExecutionTargetProcess(runId, executionTarget, command, args, {
      cwd,
      env: attemptEnv,
      stdin: stdinPayload,
      timeoutSec,
      graceSec,
      onSpawn: canceller.onSpawn,
      onLog: attemptOnLog,
      onRuntimeProgress: ctx.onRuntimeProgress,
    });
    canceller.clearProcess();

    const parsedAttempt = parseAgyJsonl(proc.stdout);
    // agy totals the whole conversation on a resumed run; bill this run only.
    const runUsage = resolveRunUsage({
      resumed: resumeConversationId !== null,
      resultUsage: parsedAttempt.resultUsage,
      stepUsage: parsedAttempt.stepUsage,
      baseline:
        resumeConversationId !== null && resumeConversationId === storedConversationId
          ? storedConversationUsage
          : null,
    });
    parsedAttempt.usage = runUsage.usage;
    const resumedStored =
      resumeConversationId !== null && resumeConversationId === storedConversationId;
    const runCounters = resolveRunCounters({
      resumed: resumeConversationId !== null,
      numTurns: parsedAttempt.numTurns,
      durationSeconds: parsedAttempt.durationSeconds,
      baseline: resumedStored ? storedConversationTotals : null,
      wallSeconds: (Date.now() - attemptStartedAt) / 1000,
    });
    await reportUsage(attemptId, parsedAttempt.usage, attemptAuthMode, attemptModel, true);

    return {
      proc,
      parsed: parsedAttempt,
      conversationUsage: runUsage.conversationUsage,
      usageBasis: runUsage.basis,
      runCounters,
      authMode: attemptAuthMode,
      model: attemptModel,
      swarmActivated: built.swarmActivated,
      instructionsHash: built.instructionsHash,
      resumeConversationId,
      built,
    };
  };

  type Attempt = Awaited<ReturnType<typeof runAttempt>>;

  const isAttemptFailed = (attempt: Attempt): boolean => {
    const exitFailed = (attempt.proc.exitCode ?? 0) !== 0;
    const statusFailed = attempt.parsed.status !== null && attempt.parsed.status !== "SUCCESS";
    const missingResult = attempt.parsed.resultEvent === null;
    // With stream-json input agy can exit 0 after a turn that ended early.
    const endedEarly = attempt.parsed.finishedReason !== null;
    return exitFailed || statusFailed || missingResult || endedEarly;
  };

  let stopReceipt: StopReceipt | null = null;
  const toResult = (
    attempt: Attempt,
    isRetry: boolean,
    carriedUsage: AdapterExecutionResult["usage"],
    previousAttempts: PreviousAttemptSummary[],
  ): AdapterExecutionResult => {
    const { proc, parsed } = attempt;
    // On a resumed conversation agy's own result totals (usage, num_turns,
    // duration_seconds) cover the whole conversation. Keep them under
    // conversation_totals and put this run's usage where readers expect it.
    const resultJsonFor = (a: Attempt): Record<string, unknown> => {
      const json = buildResultJson(a.parsed, a.proc.stdout, a.proc.stderr, previousAttempts);
      if (a.usageBasis === "result" || !a.parsed.resultEvent) return json;
      const runUsage = a.parsed.usage;
      return {
        ...json,
        // Per-run figures; the conversation's running totals stay below.
        num_turns: a.runCounters.numTurns,
        duration_seconds: a.runCounters.durationSeconds,
        conversation_totals: {
          usage: a.parsed.resultEvent.usage ?? null,
          num_turns: a.parsed.numTurns,
          duration_seconds: a.parsed.durationSeconds,
        },
        run_usage_basis: a.usageBasis,
        ...(runUsage
          ? {
              usage: {
                input_tokens: runUsage.inputTokens,
                output_tokens: runUsage.outputTokens,
                ...(typeof runUsage.cachedInputTokens === "number"
                  ? { cache_read_tokens: runUsage.cachedInputTokens }
                  : {}),
              },
            }
          : {}),
      };
    };
    const usage = addUsage(carriedUsage, parsed.usage);
    const requiresAuth = detectAgyAuthRequired({
      stdout: proc.stdout,
      stderr: proc.stderr,
      parsed,
    }).requiresAuth;
    const quotaExhausted = detectAgyQuotaExhausted({
      stdout: proc.stdout,
      stderr: proc.stderr,
      parsed,
    });
    const printTimedOut = isAgyPrintTimeout({ stdout: proc.stdout, stderr: proc.stderr, parsed });
    const interrupted = parsed.finishedReason === "interrupted";
    const networkUnavailable =
      !printTimedOut && !interrupted && isAgyTransientNetworkError(proc.stdout, proc.stderr);

    const resolvedModel =
      attempt.model && attempt.model !== DEFAULT_AGY_MODEL ? attempt.model : null;
    const provider = inferModelProvider(resolvedModel ?? "gemini");

    const resolvedConversationId =
      parsed.conversationId ?? (isRetry ? null : conversationId || null);
    const isSwarmSession =
      attempt.swarmActivated ||
      Boolean(parsed.swarm?.active) ||
      (!isRetry && canResume && storedSwarmActive);
    const sessionParams = resolvedConversationId
      ? {
          conversationId: resolvedConversationId,
          cwd: effectiveExecutionCwd,
          authMode: attempt.authMode,
          ...(isSwarmSession ? { swarmActive: "true" } : {}),
          ...(attempt.instructionsHash
            ? { instructionsHash: attempt.instructionsHash }
            : !isRetry && canResume && storedInstructionsHash
              ? { instructionsHash: storedInstructionsHash }
              : {}),
          ...(attempt.conversationUsage ? { conversationUsage: { ...attempt.conversationUsage } } : {}),
          ...(attempt.runCounters.conversationTotals
            ? { conversationTotals: { ...attempt.runCounters.conversationTotals } }
            : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          ...(executionTargetIsRemote
            ? { remoteExecution: adapterExecutionTargetSessionIdentity(executionTarget) }
            : {}),
        }
      : null;

    // A 429 that the live quota reading showed was only a rate limit, not an
    // empty bucket. Paperclip should retry it shortly, not wait for a reset.
    const rateLimited = quotaRateLimited && quotaExhausted;
    const classifyErrorCode = (): string | null => {
      if (proc.errorCode) return proc.errorCode;
      if (requiresAuth) return "agy_auth_required";
      if (rateLimited) return "agy_rate_limited";
      if (quotaExhausted) return "agy_quota_exhausted";
      if (printTimedOut) return "agy_print_timeout";
      if (interrupted) return "agy_interrupted";
      if (networkUnavailable) return "agy_network_unavailable";
      return null;
    };

    const errorFamily = rateLimited
      ? ("transient_upstream" as const)
      : quotaExhausted
      ? ("provider_quota" as const)
      : networkUnavailable
        ? ("transient_upstream" as const)
        : null;

    const billingType = attempt.authMode === "gemini" ? ("api" as const) : ("subscription" as const);
    // API key runs are billed at the Gemini API's standard tier.
    const pricingContext = attempt.authMode === "gemini" ? { serviceTier: "standard" } : undefined;

    if (canceller.cancelled) {
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: false,
        errorMessage: "Cancelled by operator",
        errorCode: "cancelled",
        usage,
        usageBasis: "per_run",
        sessionId: resolvedConversationId,
        sessionParams,
        sessionDisplayId: resolvedConversationId,
        provider,
        biller: "google",
        model: resolvedModel,
        billingType,
        ...(pricingContext ? { pricingContext } : {}),
        resultJson: {
          ...resultJsonFor(attempt),
          ...(stopReceipt ? { executionCancellation: stopReceipt } : {}),
        },
      };
    }

    if (proc.timedOut) {
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: true,
        errorMessage: `Timed out after ${timeoutSec}s`,
        errorCode: classifyErrorCode(),
        errorFamily,
        usage,
        usageBasis: "per_run",
        sessionId: resolvedConversationId,
        sessionParams,
        sessionDisplayId: resolvedConversationId,
        provider,
        biller: "google",
        model: resolvedModel,
        billingType,
        ...(pricingContext ? { pricingContext } : {}),
        resultJson: resultJsonFor(attempt),
      };
    }

    const missingResult = parsed.resultEvent === null;
    const failed = isAttemptFailed(attempt);

    const errorMessage = failed
      ? describeAttemptFailure({
          parsedErrorMessage: parsed.errorMessage,
          stderr: proc.stderr,
          missingResult,
          exitCode: proc.exitCode,
          finishedReason: parsed.finishedReason,
        })
      : null;

    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage: errorMessage || null,
      errorCode: failed ? classifyErrorCode() : null,
      errorFamily: failed ? errorFamily : null,
      usage,
      usageBasis: "per_run",
      sessionId: resolvedConversationId,
      sessionParams,
      sessionDisplayId: resolvedConversationId,
      provider,
      biller: "google",
      model: resolvedModel,
      billingType,
      ...(pricingContext ? { pricingContext } : {}),
      ...(failed && quotaExhausted && quotaRetryNotBefore ? { retryNotBefore: quotaRetryNotBefore } : {}),
      resultJson: resultJsonFor(attempt),
      summary: parsed.summary,
      clearSession: failed && resolvedConversationId === null && storedConversationId.length > 0,
    };
  };

  let latest = await runAttempt(
    conversationId,
    initialAuthMode,
    initialModelChoice.model,
    initialBuilt,
  );
  let didRetry = false;
  // Same-backend retries bill the same plan, so their usage is summed into the
  // result. A retry on another backend (account -> API key) is recorded under
  // previous_attempts instead, so subscription tokens are not billed as API.
  let carriedUsage: AdapterExecutionResult["usage"] = undefined;
  const previousAttempts: PreviousAttemptSummary[] = [];
  const recordPrevious = (attempt: Attempt, reason: string, nextAuthMode: AgyAuthMode) => {
    previousAttempts.push({
      authMode: attempt.authMode,
      model: attempt.model,
      exitCode: attempt.proc.exitCode,
      reason,
      ...(attempt.parsed.usage ? { usage: attempt.parsed.usage } : {}),
    });
    carriedUsage =
      nextAuthMode === attempt.authMode ? addUsage(carriedUsage, attempt.parsed.usage) : undefined;
  };
  let freshBuiltCache: Awaited<ReturnType<typeof buildAgyPrompt>> | null =
    conversationId === null ? initialBuilt : null;

  const getFreshBuilt = async () => {
    if (!freshBuiltCache) {
      freshBuiltCache = await buildAgyPrompt({
        config,
        context,
        env,
        agent: { id: agent.id, companyId: agent.companyId },
        runId,
        conversationId: null,
        onLog,
        shell: promptShell,
        freshSessionHandoff: await getFreshHandoff(),
        runtimeToolsGuidance,
        swarm: {
          mode: prefs.swarmMode,
          workerModel: prefs.swarmWorkerModel,
          maxWorkers: prefs.swarmMaxWorkers,
          workspace: prefs.swarmWorkspace,
          alreadyInSwarm: false,
        },
      });
    }
    return freshBuiltCache;
  };

  let quotaRetryNotBefore: string | null = null;
  let quotaRateLimited = false;

  // One bad MCP server (for example a connector whose tool schema agy
  // rejects) makes agy refuse the run. Drop the server(s) agy named and try
  // once more, rather than failing every run of this agent on one connector.
  if (
    mcpLease &&
    mcpLease.serverNames.length > 0 &&
    !canceller.cancelled &&
    !latest.proc.timedOut &&
    isAttemptFailed(latest)
  ) {
    const rejected = findRejectedMcpServers(
      mcpLease.serverNames,
      `${extractAgyDiagnosticText(latest.proc.stdout)}\n${latest.proc.stderr ?? ""}\n${latest.parsed.errorMessage ?? ""}`,
    );
    if (rejected.length > 0) {
      await mcpLease.dropServers(rejected);
      const message = `agy rejected MCP server(s) ${rejected.join(", ")}; retrying this run without them.`;
      await onLog("stdout", `[paperclip] ${message} Check that connector's tools in Paperclip.\n`);
      await emitEvent("agy.mcp.server_dropped", "warn", message, { servers: rejected });
      didRetry = true;
      recordPrevious(latest, "mcp_server_rejected", latest.authMode);
      latest = await runAttempt(
        latest.resumeConversationId,
        latest.authMode,
        latest.model,
        latest.resumeConversationId ? latest.built : await getFreshBuilt(),
      );
    }
  }

  if (
    conversationId &&
    !canceller.cancelled &&
    !latest.proc.timedOut &&
    (latest.proc.exitCode ?? 0) !== 0 &&
    isAgySessionUnrecoverableError(latest.proc.stdout, latest.proc.stderr)
  ) {
    await onLog(
      "stdout",
      `[paperclip] agy conversation "${conversationId}" is unavailable; retrying with a fresh conversation.\n`,
    );
    didRetry = true;
    recordPrevious(latest, "conversation_unavailable", initialAuthMode);
    latest = await runAttempt(null, initialAuthMode, initialModelChoice.model, await getFreshBuilt());
  }

  // Reactive fallback: when Google account quota is exhausted during a run and
  // fallbackToGeminiApiKey is enabled, record cooldown and retry once on Gemini API key.
  const latestQuotaExhausted = detectAgyQuotaExhausted({
    stdout: latest.proc.stdout,
    stderr: latest.proc.stderr,
    parsed: latest.parsed,
  });

  if (
    latest.authMode === "account" &&
    !canceller.cancelled &&
    !latest.proc.timedOut &&
    isAttemptFailed(latest) &&
    latestQuotaExhausted
  ) {
    // The live `agy usage` reading decides whether this was a real exhaustion
    // (reset time from that reading, else the run output or a 15-minute
    // cooldown) or only a rate limit with quota left. Remote targets have their own
    // agy account, so the local quota cache is left alone for them.
    const recorded = executionTargetIsRemote
      ? {
          reason: null,
          resetAt: resolveResetFromRunOutput(latest.proc.stdout, latest.proc.stderr),
          remainingPct: null,
          rateLimited: false,
        }
      : await recordRuntimeQuotaExhaustion({
          bucket: quotaBucket,
          command,
          env: { ...process.env, ...env },
          stdout: latest.proc.stdout,
          stderr: latest.proc.stderr,
          creditsEnabled,
        });
    if (recorded.rateLimited) {
      // Google sends the same 429 for a short rate limit and an empty bucket.
      // The live reading says quota is left, so this is not worth paid usage
      // and must not park other agents on the API key.
      quotaRateLimited = true;
      quotaRetryNotBefore = recorded.resetAt;
      await emitEvent("agy.rate_limited", "warn", `${recorded.reason}.`, {
        bucket: quotaBucket,
        remainingPct: recorded.remainingPct,
        retryAt: recorded.resetAt,
      });
      await onLog(
        "stdout",
        `[paperclip] ${recorded.reason}. Not treating this as quota exhaustion` +
          (fallbackAllowed ? " and not falling back to the Gemini API key" : "") +
          ".\n",
      );
    } else if (fallbackAllowed) {
      await emitEvent(
        "agy.quota.fallback",
        "warn",
        `${recorded.reason ?? "Google account quota exhausted"}; retrying on the Gemini API key.`,
        { trigger: "reactive", bucket: quotaBucket, resetAt: recorded.resetAt },
      );
      const fallbackChoice = await resolveModelForMode("gemini");
      await onLog(
        "stdout",
        `[paperclip] ${recorded.reason ?? "Google account quota exhausted"}; retrying run on Gemini API key fallback` +
          (fallbackChoice.remapped
            ? ` (model ${configuredModel} -> ${fallbackChoice.model})`
            : "") +
          ".\n",
      );
      didRetry = true;
      recordPrevious(latest, "account_quota_exhausted", "gemini");
      latest = await runAttempt(null, "gemini", fallbackChoice.model, await getFreshBuilt());
    } else {
      quotaRetryNotBefore = recorded.resetAt;
      await emitEvent(
        "agy.quota.exhausted",
        "error",
        `Google account quota exhausted; Paperclip can retry after ${recorded.resetAt ?? "the reset"}.`,
        { bucket: quotaBucket, resetAt: recorded.resetAt },
      );
      const note = fallbackUnavailableNote();
      if (note) await onLog("stdout", note);
    }
  }

  if (canceller.cancelled) {
    stopReceipt = await canceller.confirmStopped();
    if (!stopReceipt) {
      await onLog("stderr", "[paperclip] agy was told to stop, but its process could not be confirmed gone.\n");
    }
  }
  return toResult(latest, didRetry, carriedUsage, previousAttempts);
}
