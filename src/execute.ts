/**
 * Run one Paperclip heartbeat through the Antigravity CLI.
 *
 * Flow: resolve workspace cwd → build the Paperclip env → decide auth mode
 * (Google account with proactive + reactive Gemini API key fallback in Auto
 * mode) → decide whether the stored conversation can be resumed → assemble the
 * prompt → spawn agy with `--output-format stream-json` → parse the NDJSON →
 * map to an AdapterExecutionResult.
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
import {
  applyConfiguredEnv,
  hasSettingsArg,
  isApiFallbackDisabled,
  parseExtraArgs,
  resolveAgyModelProvider,
  resolveApiFallbackModel,
  resolveGeminiApiKey,
  type AgyAuthMode,
} from "./config-env.js";
import { ADAPTER_TYPE } from "./constants.js";
import { inferModelProvider, DEFAULT_AGY_MODEL } from "./models.js";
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

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn } = ctx;

  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const command = asString(config.command, "agy");
  const modelProvider = resolveAgyModelProvider(config);
  const configuredModel = asString(config.model, DEFAULT_AGY_MODEL).trim();
  const configuredFallbackModel = asString(config.fallbackModel, "").trim();
  const effort = asString(config.effort, "").trim();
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

  // An explicit config cwd wins over the bare agent-home fallback, matching the
  // first-party local adapters.
  const useConfiguredInsteadOfAgentHome =
    workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  const effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  if (!executionTargetIsRemote) {
    await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  }

  // ── Skills ────────────────────────────────────────────────────────────────
  // The heartbeat runner does not call syncSkills before a run; it puts the
  // agent's runtime skill entries in config.paperclipRuntimeSkills and expects
  // the adapter to materialize them here. So reconcile the skill root first,
  // then decide whether to pass it to agy.
  //
  // In "agent" scope the skills live outside the workspace, so the run needs a
  // second --add-dir to see them. The directory is only added when it actually
  // exists: agy rejects an --add-dir pointing at nothing, and an agent with no
  // skills at all has no such directory.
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

  // ── Auth mode & proactive quota fallback ──────────────────────────────────
  const hostEnv = executionTargetIsRemote ? {} : process.env;
  const hasGeminiApiKey = resolveGeminiApiKey(env, hostEnv) !== null;
  const envFallbackModel = asString(
    env.AGY_FALLBACK_MODEL ?? hostEnv.AGY_FALLBACK_MODEL,
    "",
  ).trim();
  const fallbackAllowed =
    modelProvider === "" &&
    hasGeminiApiKey &&
    !isApiFallbackDisabled(env, hostEnv) &&
    !hasSettingsArg(extraArgs);
  const quotaBucket = classifyQuotaBucket(configuredModel);

  let initialAuthMode: AgyAuthMode = modelProvider === "gemini" ? "gemini" : "account";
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

  const resolveModelForMode = (mode: AgyAuthMode): { model: string; remapped: boolean } => {
    if (mode === "account") {
      return { model: configuredModel, remapped: false };
    }
    return resolveApiFallbackModel(configuredModel, {
      configuredFallbackModel,
      envFallbackModel,
    });
  };

  const initialModelChoice = resolveModelForMode(initialAuthMode);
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
      `[paperclip] Model "${configuredModel}" is unavailable on the Gemini API key backend; using "${initialModelChoice.model}".\n`,
    );
  }

  // ── Session resume decision ───────────────────────────────────────────────
  const runtimeSessionParams =
    sessionCodec.deserialize(runtime.sessionParams ?? runtime.sessionId) ?? {};
  const storedConversationId = asString(runtimeSessionParams.conversationId, "");
  const storedCwd = asString(runtimeSessionParams.cwd, "");
  const storedAuthMode = asString(runtimeSessionParams.authMode, "");
  const storedRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);

  // An agy conversation is bound to both the directory and backend auth mode it
  // was created under. Legacy rows without authMode were created under Google
  // account auth (when modelProvider wasn't explicitly "gemini").
  const effectiveStoredAuthMode: AgyAuthMode | "" =
    storedAuthMode === "gemini" || storedAuthMode === "account"
      ? storedAuthMode
      : modelProvider === "gemini"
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
  });

  const runAttempt = async (
    resumeConversationId: string | null,
    attemptAuthMode: AgyAuthMode,
    attemptModel: string,
    built: Awaited<ReturnType<typeof buildAgyPrompt>>,
  ) => {
    const commandNotes = [
      ...describeAgyArgs({
        cwd: effectiveExecutionCwd,
        sandbox,
        timeoutSec,
        skillsAddDir,
        useStdin: true,
        authMode: attemptAuthMode,
      }),
      ...built.notes,
    ];

    const args = buildAgyArgs({
      prompt: built.prompt,
      conversationId: resumeConversationId,
      model: attemptModel,
      effort,
      cwd: effectiveExecutionCwd,
      skillsAddDir,
      sandbox,
      disableSlashCommands,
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
        env: buildInvocationEnvForLogs(env),
        prompt: built.prompt,
        promptMetrics: built.promptMetrics,
        context,
      });
    }

    const proc = await runAdapterExecutionTargetProcess(runId, executionTarget, command, args, {
      cwd,
      env,
      stdin: stdinPayload,
      timeoutSec,
      graceSec,
      onSpawn,
      onLog,
      onRuntimeProgress: ctx.onRuntimeProgress,
    });

    return {
      proc,
      parsed: parseAgyJsonl(proc.stdout),
      authMode: attemptAuthMode,
      model: attemptModel,
    };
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

    // Resume falls back to the stored conversation id only on a first attempt;
    // after a retry the old id is known-stale.
    const resolvedConversationId =
      parsed.conversationId ?? (isRetry ? null : conversationId || null);
    const sessionParams = resolvedConversationId
      ? {
          conversationId: resolvedConversationId,
          cwd: effectiveExecutionCwd,
          authMode: attempt.authMode,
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
      // agy's result event totals the whole invocation, so these are per-run
      // numbers and must not be deltaed against the previous run.
      usageBasis: "per_run",
      sessionId: resolvedConversationId,
      sessionParams,
      sessionDisplayId: resolvedConversationId,
      provider,
      biller: "google",
      model: resolvedModel,
      billingType,
      resultJson: buildResultJson(parsed, proc.stdout, proc.stderr),
      summary: parsed.summary,
      // Drop a conversation id that could not be recovered so the next
      // heartbeat starts clean instead of retrying a dead handle.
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
      });
    }
    return freshBuiltCache;
  };

  // A resume that failed because the conversation is gone is worth exactly one
  // retry from scratch; anything else is a real failure to report.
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

  // Reactive fallback: if the Google account run failed due to quota/rate limit,
  // record the cooldown (so all other agents skip the exhausted plan) and retry
  // once on the Gemini API key backend.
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
      const fallbackChoice = resolveModelForMode("gemini");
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
    } else if (modelProvider === "" && !hasGeminiApiKey) {
      await onLog(
        "stdout",
        "[paperclip] Google account quota exhausted, and GEMINI_API_KEY is not set in host env or agent config for API fallback.\n",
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
      ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
    };
  }
  return {
    conversationContinuation: "continue_conversation_v1",
    stdout,
    stderr,
    ...(parsed.malformedLines > 0 ? { malformed_stream_lines: parsed.malformedLines } : {}),
  };
}
