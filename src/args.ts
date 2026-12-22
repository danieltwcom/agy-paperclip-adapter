/**
 * Argument construction for `agy`.
 *
 * The one non-obvious requirement: agy does **not** treat its process cwd as
 * the workspace. In a probe, a run launched with cwd set to a scratch directory
 * wrote its output to `~/.gemini/antigravity-cli/scratch/` instead. Passing
 * `--add-dir <cwd>` binds the run to the intended directory, so this adapter
 * always passes it. Dropping that flag silently sends agent edits somewhere the
 * Paperclip workspace will never see.
 */

import path from "node:path";

import { DEFAULT_AGY_MODES, DEFAULT_EFFORT_LEVELS } from "./cli-capabilities.js";
import {
  buildSettingsJson,
  hasSettingsArg,
  type AgyAuthMode,
  type AgyModelProvider,
} from "./config-env.js";

export interface BuildAgyArgsInput {
  prompt: string;
  /** Conversation to resume, or null to start fresh. */
  conversationId: string | null;
  /** Resolved model id, or "" / "auto" to let agy choose. */
  model: string;
  /** Reasoning effort tier (live-synced from `agy --help`), or "" to leave unset. */
  effort: string;
  /** Optional CLI execution mode (live-synced from `agy --help`), or "" to leave unset. */
  mode?: string;
  /** Optional live effort levels parsed from `agy --help`. */
  validEffortLevels?: readonly string[];
  /** Optional live modes parsed from `agy --help`. */
  validModes?: readonly string[];
  /** Absolute working directory the run must operate in. */
  cwd: string;
  /**
   * Extra directory holding this agent's synced skills (`<root>/.agents/skills`),
   * or null when skills live somewhere agy scans unconditionally. agy reads a
   * `.agents/skills` tree under *every* `--add-dir` root, which is what lets
   * Paperclip deliver skills without writing into the workspace repo.
   */
  skillsAddDir: string | null;
  /**
   * Run-scoped directory holding `.agents/mcp_config.json` with Paperclip's
   * runtime MCP servers, or null/undefined when there are none.
   */
  mcpAddDir?: string | null;
  sandbox: boolean;
  disableSlashCommands: boolean;
  /** Named agy agent, or "" for the default. */
  agyAgent: string;
  /** Paperclip's run timeout, used to derive agy's own --print-timeout. */
  timeoutSec: number;
  /** Optional agy auth mode for this invocation ("account" or "gemini"). */
  authMode?: AgyAuthMode;
  /** Legacy alias for authMode when callers only specify modelProvider. */
  modelProvider?: AgyModelProvider;
  /** Extra agy settings for this run, sent together with the auth mode in --settings. */
  agySettings?: Record<string, unknown>;
  extraArgs: string[];
  /** When true, deliver prompt on stdin as stream-json instead of --print argv. */
  useStdin?: boolean;
}

export function buildAgyStdinPayload(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt, text: prompt } })}\n`;
}

export const AGY_AUTO_MODEL = "auto";

/**
 * Detect whether a model id already bakes a reasoning effort tier into its
 * suffix (derived dynamically from the live `effortLevels` list) or is an
 * orchestrator model that rejects `--effort`.
 */
export function modelHasEffortSuffix(
  model: string,
  effortLevels: readonly string[] = DEFAULT_EFFORT_LEVELS,
): boolean {
  const m = model.trim();
  if (!m) return false;
  if (/^gemini-pro-orchestrator(?:-|$)/i.test(m)) return true;
  const escaped = effortLevels
    .map((level) => level.trim().toLowerCase())
    .filter(Boolean)
    .map((level) => level.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return false;
  return new RegExp(`-(?:${escaped.join("|")})$`, "i").test(m);
}

/**
 * agy's own print timeout is set slightly *below* Paperclip's run timeout so
 * agy exits on its own and still emits a result event, rather than being killed
 * mid-stream by Paperclip and losing the conversation id.
 */
export function resolveAgyPrintTimeoutSec(timeoutSec: number): number {
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return 0;
  const margin = Math.max(10, Math.floor(timeoutSec * 0.05));
  return Math.max(30, timeoutSec - margin);
}

export function buildAgyArgs(input: BuildAgyArgsInput): string[] {
  const args: string[] = input.useStdin
    ? ["--input-format", "stream-json", "--output-format", "stream-json"]
    : ["--output-format", "stream-json"];

  if (input.conversationId) args.push("--conversation", input.conversationId);

  const model = input.model.trim();
  if (model.length > 0 && model !== AGY_AUTO_MODEL) args.push("--model", model);

  const allowedEfforts = (
    input.validEffortLevels && input.validEffortLevels.length > 0
      ? input.validEffortLevels
      : DEFAULT_EFFORT_LEVELS
  ).map((level) => level.trim().toLowerCase());
  const effort = input.effort.trim().toLowerCase();
  // Never pass --effort alongside a model id that already encodes it — agy
  // rejects the run outright unless the two happen to match.
  if (
    effort.length > 0 &&
    allowedEfforts.includes(effort) &&
    !modelHasEffortSuffix(model, allowedEfforts)
  ) {
    args.push("--effort", effort);
  }

  const allowedModes = (
    input.validModes && input.validModes.length > 0 ? input.validModes : DEFAULT_AGY_MODES
  ).map((m) => m.trim().toLowerCase());
  const mode = (input.mode ?? "").trim().toLowerCase();
  if (mode.length > 0 && allowedModes.includes(mode)) {
    args.push("--mode", mode);
  }

  const agyAgent = input.agyAgent.trim();
  if (agyAgent.length > 0) args.push("--agent", agyAgent);

  // Unattended runs must never block on a permission prompt.
  args.push("--dangerously-skip-permissions");

  if (input.sandbox) args.push("--sandbox");
  if (input.disableSlashCommands) args.push("--disable-slash-commands");

  // See the module comment: this is what actually binds agy to the workspace.
  // It must come first — agy treats the first added directory as the primary
  // workspace, and a skill root promoted to that position would relocate the run.
  if (input.cwd.trim().length > 0) args.push("--add-dir", input.cwd);

  const skillsAddDir = input.skillsAddDir?.trim() ?? "";
  if (skillsAddDir.length > 0 && path.resolve(skillsAddDir) !== path.resolve(input.cwd)) {
    args.push("--add-dir", skillsAddDir);
  }

  const mcpAddDir = input.mcpAddDir?.trim() ?? "";
  if (mcpAddDir.length > 0 && path.resolve(mcpAddDir) !== path.resolve(input.cwd)) {
    args.push("--add-dir", mcpAddDir);
  }

  const printTimeoutSec = resolveAgyPrintTimeoutSec(input.timeoutSec);
  if (printTimeoutSec > 0) args.push("--print-timeout", `${printTimeoutSec}s`);

  const effectiveAuthMode: AgyAuthMode | null =
    input.authMode ??
    (input.modelProvider === "gemini"
      ? "gemini"
      : input.modelProvider === "account"
        ? "account"
        : null);
  if (effectiveAuthMode && !hasSettingsArg(input.extraArgs)) {
    args.push("--settings", buildSettingsJson(effectiveAuthMode, input.agySettings));
  }

  if (input.extraArgs.length > 0) args.push(...input.extraArgs);

  if (!input.useStdin) {
    // --print carries the prompt and must stay last so the redacted log view can
    // replace exactly the final argument.
    args.push("--print", input.prompt);
  }
  return args;
}

/** Operator-facing notes explaining the non-obvious flags. */
export function describeAgyArgs(
  input: Pick<BuildAgyArgsInput, "cwd" | "sandbox" | "timeoutSec"> &
    Partial<Pick<BuildAgyArgsInput, "skillsAddDir" | "mcpAddDir" | "useStdin" | "authMode" | "modelProvider" | "agySettings">>,
): string[] {
  const notes = [
    input.useStdin
      ? "Prompt is delivered to agy over stdin via --input-format stream-json (avoids OS CLI length limits)."
      : "Prompt is passed to agy via --print for non-interactive execution.",
    "Added --dangerously-skip-permissions so unattended runs never block on a permission prompt.",
    `Added --add-dir ${input.cwd} — agy does not treat its process cwd as the workspace, so this binds the run to the Paperclip workspace.`,
  ];
  const skillsAddDir = input.skillsAddDir?.trim() ?? "";
  if (skillsAddDir.length > 0 && path.resolve(skillsAddDir) !== path.resolve(input.cwd)) {
    notes.push(
      `Added --add-dir ${skillsAddDir} so agy loads the Paperclip skills synced to ${skillsAddDir}/.agents/skills.`,
    );
  }
  const mcpAddDir = input.mcpAddDir?.trim() ?? "";
  if (mcpAddDir.length > 0) {
    notes.push(
      `Added --add-dir ${mcpAddDir} so agy loads Paperclip's runtime MCP servers from ${mcpAddDir}/.agents/mcp_config.json (removed after the run).`,
    );
  }
  const printTimeoutSec = resolveAgyPrintTimeoutSec(input.timeoutSec);
  if (printTimeoutSec > 0) {
    notes.push(
      `Set --print-timeout ${printTimeoutSec}s, just under the ${input.timeoutSec}s Paperclip timeout, so agy exits cleanly and still reports its conversation id.`,
    );
  }
  notes.push(
    input.sandbox
      ? "Added --sandbox because the agent config requested agy's own sandbox."
      : "Left agy's sandbox off; Paperclip owns the execution boundary.",
  );
  const effectiveAuthMode =
    input.authMode ??
    (input.modelProvider === "gemini"
      ? "gemini"
      : input.modelProvider === "account"
        ? "account"
        : null);
  if (effectiveAuthMode === "gemini") {
    notes.push(
      `Added --settings '${buildSettingsJson("gemini")}' so agy uses the Google AI Studio API via GEMINI_API_KEY.`,
    );
  } else if (effectiveAuthMode === "account") {
    notes.push(
      `Added --settings '${buildSettingsJson("account")}' so agy uses the local Google account plan.`,
    );
  }
  const extraKeys = Object.keys(input.agySettings ?? {});
  if (extraKeys.length > 0) notes.push(`Added this agent's extra agy settings to --settings: ${extraKeys.join(", ")}.`);
  return notes;
}
