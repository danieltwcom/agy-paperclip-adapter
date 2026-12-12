/**
 * Run one Paperclip heartbeat through the Antigravity CLI.
 *
 * Flow: resolve workspace cwd → build Paperclip env → resolve orthogonal auth,
 * fallback, and low-cost preferences (per-agent overriding global defaults) →
 * sync live CLI parameters & models → start local loopback Gemini proxy when
 * low-cost mode (`flex` / `batch` / `auto`) is active on a Gemini API turn →
 * spawn agy with `--input-format stream-json --output-format stream-json` →
 * parse NDJSON → map to an AdapterExecutionResult.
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
  readPaperclipIssueWorkModeFromContext,
  stringifyPaperclipWakePayload,
} from "@paperclipai/adapter-utils/server-utils";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
} from "@paperclipai/adapter-utils";
import fs from "node:fs/promises";
import path from "node:path";

import { buildAgyArgs, buildAgyStdinPayload, describeAgyArgs } from "./args.js";
import { getAgyCliCapabilities, stripEffortSuffix } from "./cli-capabilities.js";
import {
  applyConfiguredEnv,
  hasSettingsArg,
  parseExtraArgs,
  resolveApiFallbackModel,
  resolveEffectiveAgentPreferences,
  resolveGeminiApiKey,
  type AgyAuthMode,
  type AgyLowCostMode,
} from "./config-env.js";
import { ADAPTER_TYPE } from "./constants.js";
import {
  startGeminiLowCostProxy,
  type GeminiProxyLease,
  type GeminiProxyStats,
} from "./gemini-proxy.js";
import {
  DEFAULT_AGY_MODEL,
  discoverAgyModelCatalog,
  inferModelProvider,
  pickLiveGeminiApiEquivalent,
  type AgyModelCatalog,
} from "./models.js";
import {
  detectAgyAuthRequired,
  detectAgyQuotaExhausted,
  isAgySessionUnrecoverableError,
  isAgyTransientNetworkError,
  parseAgyJsonl,
  type AgyParsedStream,
} from "./parse.js";
import { buildAgyPrompt } from "./prompt.js";
import {
  checkAccountQuotaBucket,
  classifyQuotaBucket,
  recordRuntimeQuotaExhaustion,
} from "./quota.js";
import { sessionCodec } from "./session.js";
import { describeRunSkillSync, resolveAgySkillRoot, syncSkillsForRun } from "./skills.js";

const DEFAULT_TIMEOUT_SEC = 3600;
const DEFAULT_GRACE_SEC = 15;

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

/**
 * Copy the wake/issue identifiers from the run context into the child env so a
 * shell inside agy can call the Paperclip API for the right issue.
 */
function applyWakeEnv(env: Record<string, string>, context: Record<string, unknown>): void {
  const readTrimmed = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = context[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return null;
  };

  const taskId = readTrimmed("taskId", "issueId");
  if (taskId) env.PAPERCLIP_TASK_ID = taskId;

  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;

  const wakeReason = readTrimmed("wakeReason");
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;

  const wakeCommentId = readTrimmed("wakeCommentId", "commentId");
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;

  const approvalId = readTrimmed("approvalId");
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;

  const approvalStatus = readTrimmed("approvalStatus");
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;

  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");

  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  if (wakePayloadJson) env.PAPERCLIP_WAKE_PAYLOAD_JSON = wakePayloadJson;
}

function resolveReportedServiceTier(
  authMode: AgyAuthMode,
  lowCostMode: AgyLowCostMode,
  proxyStats: GeminiProxyStats | null,
): string | undefined {
  if (authMode !== "gemini") return undefined;
  if (proxyStats) {
    if (proxyStats.batchTurns > 0) return "batch";
    if (proxyStats.flexTurns > 0) return "flex";
  }
  if (lowCostMode === "batch") return "batch";
  if (lowCostMode === "flex" || lowCostMode === "auto") return "flex";
  return "standard";
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn } = ctx;

  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const command = asString(config.command, "agy");
  const configuredModel = asString(config.model, DEFAULT_AGY_MODEL).trim();
  const effort = asString(config.effort, "").trim();
  const mode = asString(config.mode, "").trim();
  const agyAgent = asString(config.agyAgent, "").trim();
  const sandbox = asBoolean(config.sandbox, false);
  const disableSlashCommands = asBoolean(config.disableSlashCommands, false);
  const extraArgs = parseExtraArgs(config.extraArgs);
  const timeoutSec = asNumber(config.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const graceSec = asNumber(config.graceSec, DEFAULT_GRACE_SEC);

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

  // ── Orthogonal auth, fallback, low-cost, and live CLI capability sync ─────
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

  if (fallbackAllowed && !executionTargetIsRemote) {
    const quotaState = await checkAccountQuotaBucket({
      bucket: quotaBucket,
      command,
      env: { ...process.env, ...env },
    });
    if (quotaState?.exhausted) {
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
            pickLiveGeminiApiEquivalent(requested, catalog.geminiApiModelIds, catalog.effortLevels)
        : undefined,
    });
  };

  const initialModelChoice = await resolveModelForMode(initialAuthMode);
  if (proactiveFallbackReason) {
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

  if (initialAuthMode === "account" && prefs.lowCostMode !== "off") {
    await onLog(
      "stdout",
      `[paperclip] Low-cost mode "${prefs.lowCostMode}" is configured (applies automatically whenever executing via Gemini API key; Google account subscription runs on plan quota).\n`,
    );
  }

  // ── Session resume decision ───────────────────────────────────────────────
  const runtimeSessionParams =
    sessionCodec.deserialize(runtime.sessionParams ?? runtime.sessionId) ?? {};
  const storedConversationId = asString(runtimeSessionParams.conversationId, "");
  const storedCwd = asString(runtimeSessionParams.cwd, "");
  const storedAuthMode = asString(runtimeSessionParams.authMode, "");
  const storedSwarmActive = asString(runtimeSessionParams.swarmActive, "") === "true";
  const storedRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);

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
  const initialBuilt = await buildAgyPrompt({
    config,
    context,
    env,
    agent: { id: agent.id, companyId: agent.companyId },
    runId,
    conversationId,
    onLog,
    swarm: {
      mode: prefs.swarmMode,
      workerModel: prefs.swarmWorkerModel,
      maxWorkers: prefs.swarmMaxWorkers,
      workspace: prefs.swarmWorkspace,
      alreadyInSwarm: Boolean(conversationId && storedSwarmActive),
    },
  });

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
    let proxyLease: GeminiProxyLease | null = null;

    if (attemptAuthMode === "gemini" && prefs.lowCostMode !== "off") {
      if (executionTargetIsRemote) {
        await onLog(
          "stdout",
          `[paperclip] Low-cost mode "${prefs.lowCostMode}" requires local loopback proxying and is skipped on remote execution targets.\n`,
        );
      } else {
        // Warn if Batch mode is requested for a model whose live metadata lacks batchGenerateContent
        if (prefs.lowCostMode === "batch") {
          const catalog = await getLiveCatalog();
          const baseId = stripEffortSuffix(
            attemptModel,
            cliCaps?.effortLevels ?? catalog?.effortLevels,
          ).toLowerCase();
          const meta = catalog?.apiMetadataByBaseId.get(baseId);
          if (meta && !meta.supportsBatch) {
            await onLog(
              "stdout",
              `[paperclip] Warning: live Gemini API metadata indicates "${meta.id}" does not advertise batchGenerateContent support.\n`,
            );
          }
        }

        const upstreamBaseUrl =
          attemptEnv.GOOGLE_GEMINI_BASE_URL?.trim() ||
          hostEnv.GOOGLE_GEMINI_BASE_URL?.trim() ||
          undefined;
        proxyLease = await startGeminiLowCostProxy({
          mode: prefs.lowCostMode,
          upstreamBaseUrl,
          batchTurnTimeoutSec: prefs.batchTurnTimeoutSec,
          batchCoalesceMs: prefs.batchCoalesceMs,
          flexMaxRetries: prefs.flexMaxRetries,
          onLog: (msg) => onLog("stdout", msg),
        });
        attemptEnv.GOOGLE_GEMINI_BASE_URL = proxyLease.baseUrl;
        await onLog(
          "stdout",
          `[paperclip] Gemini low-cost mode "${prefs.lowCostMode}" (strictly 50% off) active via local proxy ${proxyLease.baseUrl}.\n`,
        );
      }
    }

    try {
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
          useStdin: true,
          authMode: attemptAuthMode,
        }),
        ...(disableSlashCommands && !effectiveDisableSlashCommands
          ? ["Suppressed --disable-slash-commands for this turn so agy expands /swarm."]
          : []),
        ...(proxyLease
          ? [
              `Routed Gemini API calls through local low-cost proxy (${prefs.lowCostMode}, strictly 50% off).`,
            ]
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
        sandbox,
        disableSlashCommands: effectiveDisableSlashCommands,
        agyAgent,
        timeoutSec,
        authMode: attemptAuthMode,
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

      const proc = await runAdapterExecutionTargetProcess(runId, executionTarget, command, args, {
        cwd,
        env: attemptEnv,
        stdin: stdinPayload,
        timeoutSec,
        graceSec,
        onSpawn,
        onLog,
        onRuntimeProgress: ctx.onRuntimeProgress,
      });

      const statsSnapshot: GeminiProxyStats | null = proxyLease ? { ...proxyLease.stats } : null;
      return {
        proc,
        parsed: parseAgyJsonl(proc.stdout),
        authMode: attemptAuthMode,
        model: attemptModel,
        proxyStats: statsSnapshot,
        swarmActivated: built.swarmActivated,
      };
    } finally {
      if (proxyLease) {
        await proxyLease.close();
      }
    }
  };

  type Attempt = Awaited<ReturnType<typeof runAttempt>>;

  const isAttemptFailed = (attempt: Attempt): boolean => {
    const exitFailed = (attempt.proc.exitCode ?? 0) !== 0;
    const statusFailed = attempt.parsed.status !== null && attempt.parsed.status !== "SUCCESS";
    const missingResult = attempt.parsed.resultEvent === null;
    return exitFailed || statusFailed || missingResult;
  };

  const toResult = (attempt: Attempt, isRetry: boolean): AdapterExecutionResult => {
    const { proc, parsed } = attempt;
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
    const networkUnavailable = isAgyTransientNetworkError(proc.stdout, proc.stderr);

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
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          ...(executionTargetIsRemote
            ? { remoteExecution: adapterExecutionTargetSessionIdentity(executionTarget) }
            : {}),
        }
      : null;

    const classifyErrorCode = (): string | null => {
      if (proc.errorCode) return proc.errorCode;
      if (requiresAuth) return "agy_auth_required";
      if (quotaExhausted) return "agy_quota_exhausted";
      if (networkUnavailable) return "agy_network_unavailable";
      return null;
    };

    const errorFamily = quotaExhausted
      ? ("provider_quota" as const)
      : networkUnavailable
        ? ("transient_upstream" as const)
        : null;

    const billingType = attempt.authMode === "gemini" ? ("api" as const) : ("subscription" as const);
    const serviceTier = resolveReportedServiceTier(
      attempt.authMode,
      prefs.lowCostMode,
      attempt.proxyStats,
    );
    const pricingContext = serviceTier ? { serviceTier } : undefined;

    if (proc.timedOut) {
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: true,
        errorMessage: `Timed out after ${timeoutSec}s`,
        errorCode: classifyErrorCode(),
        errorFamily,
        usage: parsed.usage,
        usageBasis: "per_run",
        sessionId: resolvedConversationId,
        sessionParams,
        sessionDisplayId: resolvedConversationId,
        provider,
        biller: "google",
        model: resolvedModel,
        billingType,
        ...(pricingContext ? { pricingContext } : {}),
        resultJson: buildResultJson(parsed, proc.stdout, proc.stderr),
      };
    }

    const missingResult = parsed.resultEvent === null;
    const failed = isAttemptFailed(attempt);

    const errorMessage = failed
      ? parsed.errorMessage ??
        firstNonEmptyLine(proc.stderr) ??
        (missingResult
          ? "agy exited without emitting a result event; the stream-json output was truncated."
          : `agy exited with code ${proc.exitCode ?? -1}`)
      : null;

    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage: errorMessage || null,
      errorCode: failed ? classifyErrorCode() : null,
      errorFamily: failed ? errorFamily : null,
      usage: parsed.usage,
      usageBasis: "per_run",
      sessionId: resolvedConversationId,
      sessionParams,
      sessionDisplayId: resolvedConversationId,
      provider,
      biller: "google",
      model: resolvedModel,
      billingType,
      ...(pricingContext ? { pricingContext } : {}),
      resultJson: buildResultJson(parsed, proc.stdout, proc.stderr),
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

  if (
    conversationId &&
    !latest.proc.timedOut &&
    (latest.proc.exitCode ?? 0) !== 0 &&
    isAgySessionUnrecoverableError(latest.proc.stdout, latest.proc.stderr)
  ) {
    await onLog(
      "stdout",
      `[paperclip] agy conversation "${conversationId}" is unavailable; retrying with a fresh conversation.\n`,
    );
    didRetry = true;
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
    !latest.proc.timedOut &&
    isAttemptFailed(latest) &&
    latestQuotaExhausted
  ) {
    if (fallbackAllowed) {
      const recorded = await recordRuntimeQuotaExhaustion({
        bucket: quotaBucket,
        command,
        env: { ...process.env, ...env },
        stdout: latest.proc.stdout,
        stderr: latest.proc.stderr,
      });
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
      latest = await runAttempt(null, "gemini", fallbackChoice.model, await getFreshBuilt());
    } else if (!prefs.fallbackToGeminiApiKey) {
      await onLog(
        "stdout",
        "[paperclip] Google account quota exhausted and Gemini API key fallback is disabled. " +
          'Opt in per-agent ("Fallback to Gemini API key on quota exhaustion") or globally via ' +
          "AGY_FALLBACK_TO_GEMINI_API_KEY=true in ~/.paperclip/instances/default/.env or ~/.agy-paperclip/config.json.\n",
      );
    } else if (!hasGeminiApiKey) {
      await onLog(
        "stdout",
        "[paperclip] Google account quota exhausted and fallback is enabled, but GEMINI_API_KEY is not set in agent config/Secrets or host env.\n",
      );
    }
  }

  return toResult(latest, didRetry);
}

function buildResultJson(
  parsed: AgyParsedStream,
  stdout: string,
  stderr: string,
): Record<string, unknown> {
  if (parsed.resultEvent) {
    return {
      conversationContinuation: "continue_conversation_v1",
      ...parsed.resultEvent,
      ...(parsed.thinkingTokens !== null ? { thinking_tokens: parsed.thinkingTokens } : {}),
      ...(parsed.tools.length > 0
        ? { tool_invocations: parsed.tools.map((tool) => tool.name) }
        : {}),
      ...(parsed.swarm ? { swarm: parsed.swarm } : {}),
      ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
    };
  }
  return {
    conversationContinuation: "continue_conversation_v1",
    stdout,
    stderr,
    ...(parsed.swarm ? { swarm: parsed.swarm } : {}),
    ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
  };
}
