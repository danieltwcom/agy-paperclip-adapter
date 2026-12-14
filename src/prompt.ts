/**
 * Prompt assembly for an agy run.
 *
 * The section order mirrors the first-party local adapters so an agent behaves
 * the same whichever harness runs it:
 *
 *   instructions → bootstrap (new conversation only) → wake payload →
 *   session handoff → runtime env note → API access note → heartbeat prompt
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  asString,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  renderPaperclipWakePrompt,
  renderTemplate,
} from "@paperclipai/adapter-utils/server-utils";

import type { AgySwarmMode, AgySwarmWorkspace } from "./global-config.js";

export type AgySwarmTriggerReason = "always" | "on_demand" | "resumed" | "none";

export interface AgySwarmPromptConfig {
  mode: AgySwarmMode;
  workerModel?: string;
  maxWorkers?: number | null;
  workspace?: AgySwarmWorkspace;
  alreadyInSwarm?: boolean;
}

export interface BuildPromptInput {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  env: Record<string, string>;
  agent: { id: string; companyId: string };
  runId: string;
  /** The conversation being resumed, or null for a fresh conversation. */
  conversationId: string | null;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  /** Optional Swarm orchestration configuration. */
  swarm?: AgySwarmPromptConfig;
  /**
   * Hash of the instructions already sent in the conversation being resumed
   * (from session params). When it matches the current file, the instructions
   * are not re-sent: they are already in agy's transcript, and repeating them
   * on every heartbeat only grows the conversation.
   */
  previousInstructionsHash?: string | null;
  /**
   * Shell flavour for the API access recipe. "powershell" on a local Windows
   * host, where agy runs commands in PowerShell and the bash recipe fails.
   */
  shell?: "posix" | "powershell";
  /**
   * Bounded history from Paperclip's `ctx.getFreshSessionHandoff()`, used only
   * when this turn starts a fresh conversation and the wake context carries no
   * `paperclipSessionHandoffMarkdown` of its own.
   */
  freshSessionHandoff?: string | null;
  /**
   * Paperclip's guidance for its run-scoped control tools, added when those
   * tools were delivered to agy as an MCP server for this run.
   */
  runtimeToolsGuidance?: string | null;
}

export interface BuiltPrompt {
  prompt: string;
  promptMetrics: Record<string, number>;
  /** Operator-facing notes about what went into the prompt. */
  notes: string[];
  /** True when Swarm mode is active for this turn (fresh or resumed). */
  swarmActivated: boolean;
  /** Reason Swarm mode was activated (or "none"). */
  swarmTriggerReason: AgySwarmTriggerReason;
  /** sha256 (truncated) of the instructions file content, or null when none was loaded. */
  instructionsHash: string | null;
}

export function hashInstructions(contents: string): string {
  return crypto.createHash("sha256").update(contents).digest("hex").slice(0, 16);
}

const SWARM_LINE_RE = /^\s*\/swarm(?:\s|$)/im;

function hasSwarmSlashCommandInValue(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return SWARM_LINE_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSwarmSlashCommandInValue(item, depth + 1));
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      if (hasSwarmSlashCommandInValue(entry, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Detect whether an on-demand wake payload explicitly requests `/swarm`.
 * Deliberately ignores `AGENTS.md` / `instructionsPrefix` and runtime notes so
 * documenting `/swarm` in agent instructions never triggers Swarm unexpectedly.
 */
export function detectSwarmTrigger(input: {
  wakePrompt: string;
  context: Record<string, unknown>;
}): boolean {
  const { wakePrompt, context } = input;
  const rawFlag = context.swarm;
  if (rawFlag === true) return true;
  if (typeof rawFlag === "string" && rawFlag.trim().toLowerCase() === "true") return true;
  if (SWARM_LINE_RE.test(wakePrompt)) return true;
  if (hasSwarmSlashCommandInValue(context.paperclipWake, 0)) return true;
  return false;
}

/**
 * Coordinator instructions appended when `/swarm` is expanded in headless mode.
 */
export function renderSwarmGuidanceNote(opts: {
  workerModel?: string;
  maxWorkers?: number | null;
  workspace?: AgySwarmWorkspace;
}): string {
  const lines = [
    "Antigravity Swarm coordinator note (headless Paperclip run):",
    "- There is no interactive `/swarm board` TUI in headless mode; never direct the user to `/swarm board` or `sidecar://` links.",
    "- Brief every worker to post a status report mentioning `@coordinator` when finished, and wait on board updates before concluding your final response.",
    "- If any worker uses an isolated workspace (`share` or `branch`), verify and land/merge its changes before calling `swarm(action=\"kill\")`.",
  ];
  const workerModel = opts.workerModel?.trim() ?? "";
  if (workerModel.length > 0) {
    lines.push(`- Default worker model preference: pass \`model: "${workerModel}"\` when adding workers unless a task requires another model.`);
  }
  if (typeof opts.maxWorkers === "number" && Number.isInteger(opts.maxWorkers) && opts.maxWorkers > 0) {
    lines.push(`- Worker concurrency cap: keep at most ${opts.maxWorkers} active workers running concurrently.`);
  }
  if (opts.workspace) {
    lines.push(`- Default worker workspace mode: pass \`workspace: "${opts.workspace}"\` for parallel editing workers unless read-only.`);
  }
  return lines.join("\n");
}

/**
 * Tell the model which PAPERCLIP_* variables it can actually use. Without this
 * the agent has to guess whether control-plane access exists in this run.
 */
function renderPaperclipEnvNote(env: Record<string, string>): string {
  const keys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (keys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${keys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
  ].join("\n");
}

/** Spell out the curl recipe for the control plane, including base-URL normalization. */
export function renderApiAccessNote(
  env: Record<string, string>,
  shell: "posix" | "powershell" = "posix",
): string {
  if (!env.PAPERCLIP_API_URL || !env.PAPERCLIP_API_KEY) return "";
  if (shell === "powershell") {
    return [
      "Paperclip API access note:",
      "Commands run in PowerShell on this host. Use Invoke-RestMethod (in Windows PowerShell 5.1 `curl` is an alias for Invoke-WebRequest, not real curl).",
      "Normalize the base URL before adding API paths:",
      "  $PaperclipApiBase = $env:PAPERCLIP_API_URL.TrimEnd('/') -replace '/api$', ''",
      "  $PaperclipHeaders = @{ Authorization = \"Bearer $env:PAPERCLIP_API_KEY\"; 'X-Paperclip-Run-Id' = $env:PAPERCLIP_RUN_ID }",
      "GET example:",
      '  Invoke-RestMethod -Headers $PaperclipHeaders -Uri "$PaperclipApiBase/api/agents/me"',
      "Scoped issue comment example:",
      "  Invoke-RestMethod -Method Post -Headers $PaperclipHeaders -ContentType 'application/json'" +
        " -Body (@{ body = 'Status update from agent.' } | ConvertTo-Json)" +
        ' -Uri "$PaperclipApiBase/api/issues/$env:PAPERCLIP_TASK_ID/comments"',
    ].join("\n");
  }
  return [
    "Paperclip API access note:",
    "Use terminal commands with curl to make Paperclip API requests.",
    "Normalize the base URL before adding API paths:",
    '  PAPERCLIP_API_BASE="${PAPERCLIP_API_URL%/}"; PAPERCLIP_API_BASE="${PAPERCLIP_API_BASE%/api}"',
    "GET example:",
    '  curl -s -H "Authorization: Bearer $PAPERCLIP_API_KEY" "$PAPERCLIP_API_BASE/api/agents/me"',
    "Scoped issue comment example:",
    '  curl -s -X POST -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "Content-Type: application/json"' +
      ' -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -d \'{"body":"Status update from agent."}\'' +
      ' "$PAPERCLIP_API_BASE/api/issues/$PAPERCLIP_TASK_ID/comments"',
  ].join("\n");
}

export async function buildAgyPrompt(input: BuildPromptInput): Promise<BuiltPrompt> {
  const { config, context, env, agent, runId, conversationId, onLog } = input;
  const notes: string[] = [];

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  let instructionsPrefix = "";
  let instructionsHash: string | null = null;
  if (instructionsFilePath) {
    const instructionsDir = `${path.dirname(instructionsFilePath)}/`;
    try {
      const contents = await fs.readFile(instructionsFilePath, "utf8");
      instructionsHash = hashInstructions(contents);
      const alreadyInConversation =
        Boolean(conversationId) &&
        Boolean(input.previousInstructionsHash) &&
        input.previousInstructionsHash === instructionsHash;
      if (alreadyInConversation) {
        notes.push(
          `Agent instructions from ${instructionsFilePath} are unchanged since they were sent in this conversation; not re-sending them.`,
        );
      } else {
        instructionsPrefix =
          `${contents}\n\n` +
          `The above agent instructions were loaded from ${instructionsFilePath}. ` +
          `Resolve any relative file references from ${instructionsDir}.\n\n`;
        notes.push(
          `Loaded agent instructions from ${instructionsFilePath}`,
          `Prepended instructions + path directive to prompt (relative references from ${instructionsDir}).`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stdout",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
      notes.push(
        `Configured instructionsFilePath ${instructionsFilePath}, but the file could not be read; continuing without injected instructions.`,
      );
    }
  }

  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };

  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const renderedBootstrapPrompt =
    !conversationId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";

  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, {
    resumedSession: Boolean(conversationId),
  });

  // On a resumed conversation the wake payload is the whole delta — repeating
  // the full heartbeat template would re-send context agy already has. Recovery
  // wakes likewise carry their own instructions.
  const promptTemplate = asString(config.promptTemplate, DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
  const suppressHeartbeatTemplate =
    (Boolean(conversationId) && wakePrompt.length > 0) ||
    isPaperclipRecoveryWakePayload(context.paperclipWake);
  const renderedPrompt = suppressHeartbeatTemplate
    ? ""
    : renderTemplate(promptTemplate, templateData);

  const contextHandoff = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const freshHandoff = !conversationId ? (input.freshSessionHandoff ?? "").trim() : "";
  const sessionHandoffNote = contextHandoff || freshHandoff;
  if (!contextHandoff && freshHandoff) {
    notes.push("Added Paperclip's fresh-session handoff (history from the previous session) to the prompt.");
  }
  const paperclipEnvNote = renderPaperclipEnvNote(env);
  const apiAccessNote = renderApiAccessNote(env, input.shell ?? "posix");

  let swarmActivated = false;
  let swarmTriggerReason: AgySwarmTriggerReason = "none";
  let prependSlashSwarm = false;
  let swarmGuidanceNote = "";

  const swarmCfg = input.swarm;
  if (swarmCfg?.mode === "always") {
    swarmActivated = true;
    if (swarmCfg.alreadyInSwarm) {
      swarmTriggerReason = "resumed";
    } else {
      swarmTriggerReason = "always";
      prependSlashSwarm = true;
      swarmGuidanceNote = renderSwarmGuidanceNote({
        workerModel: swarmCfg.workerModel,
        maxWorkers: swarmCfg.maxWorkers,
        workspace: swarmCfg.workspace,
      });
    }
  } else if (swarmCfg?.mode === "on_demand") {
    if (detectSwarmTrigger({ wakePrompt, context })) {
      swarmActivated = true;
      if (swarmCfg.alreadyInSwarm) {
        swarmTriggerReason = "resumed";
      } else {
        swarmTriggerReason = "on_demand";
        prependSlashSwarm = true;
        swarmGuidanceNote = renderSwarmGuidanceNote({
          workerModel: swarmCfg.workerModel,
          maxWorkers: swarmCfg.maxWorkers,
          workspace: swarmCfg.workspace,
        });
      }
    } else if (swarmCfg.alreadyInSwarm) {
      swarmActivated = true;
      swarmTriggerReason = "resumed";
    }
  }

  if (prependSlashSwarm) {
    notes.push(`Prepended /swarm at byte 0 (trigger: ${swarmTriggerReason}) to start a native Antigravity Swarm coordinator.`);
  } else if (swarmTriggerReason === "resumed") {
    notes.push("Resuming an active Antigravity Swarm conversation without re-sending /swarm.");
  }

  const runtimeToolsNote = (input.runtimeToolsGuidance ?? "").trim();

  const joined = joinPromptSections([
    instructionsPrefix,
    renderedBootstrapPrompt,
    wakePrompt,
    sessionHandoffNote,
    paperclipEnvNote,
    apiAccessNote,
    runtimeToolsNote,
    swarmGuidanceNote,
    renderedPrompt,
  ]);
  const prompt = prependSlashSwarm
    ? joined.trimStart().length > 0
      ? `/swarm\n\n${joined.trimStart()}`
      : "/swarm"
    : joined;

  return {
    prompt,
    promptMetrics: {
      promptChars: prompt.length,
      instructionsChars: instructionsPrefix.length,
      bootstrapPromptChars: renderedBootstrapPrompt.length,
      wakePromptChars: wakePrompt.length,
      sessionHandoffChars: sessionHandoffNote.length,
      runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length + runtimeToolsNote.length + swarmGuidanceNote.length,
      heartbeatPromptChars: renderedPrompt.length,
    },
    notes,
    swarmActivated,
    swarmTriggerReason,
    instructionsHash,
  };
}
