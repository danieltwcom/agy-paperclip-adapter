/**
 * Declarative config schema. Paperclip renders these fields in the agent
 * settings form and refreshes `getConfigSchema()` every 30s, so live models,
 * live `agy --help` parameter enums, and effective global settings stay
 * automatically in sync with the UI.
 */

import type { AdapterConfigSchema, ConfigFieldOption } from "@paperclipai/adapter-utils";

import {
  formatEffortLabel,
  formatModeLabel,
  getAgyCliCapabilities,
} from "./cli-capabilities.js";
import {
  formatAuthModeLabel,
  formatLowCostModeLabel,
  formatSwarmModeLabel,
  formatSwarmWorkspaceLabel,
  resolveEffectiveGlobalSettings,
} from "./global-config.js";
import { DEFAULT_AGY_MODEL, defaultAgyCommand, discoverAgyModelCatalog } from "./models.js";

export async function getConfigSchema(): Promise<AdapterConfigSchema> {
  const [catalog, caps] = await Promise.all([
    discoverAgyModelCatalog({ command: defaultAgyCommand() }),
    getAgyCliCapabilities(defaultAgyCommand()),
  ]);
  const globalDefaults = resolveEffectiveGlobalSettings();

  const modelOptions: ConfigFieldOption[] = catalog.models.map((model) => ({
    label: model.label,
    value: model.id,
  }));

  const effortOptions: ConfigFieldOption[] = [
    { label: "Adapter default (unset)", value: "" },
    ...caps.effortLevels.map((level) => ({
      label: formatEffortLabel(level),
      value: level,
    })),
  ];

  const modeOptions: ConfigFieldOption[] = [
    { label: "CLI default (unset)", value: "" },
    ...caps.modes.map((mode) => ({
      label: formatModeLabel(mode),
      value: mode,
    })),
  ];

  const globalFallbackLabel = globalDefaults.fallbackToGeminiApiKey ? "Enabled" : "Disabled";

  return {
    fields: [
      {
        key: "command",
        label: "agy command",
        type: "text",
        default: "agy",
        hint: "Executable name or absolute path to the Antigravity CLI.",
        group: "Runtime",
      },
      {
        key: "modelProvider",
        label: "Authentication method",
        type: "select",
        options: [
          {
            label: `Use global default (Currently: ${formatAuthModeLabel(globalDefaults.authMethod)})`,
            value: "",
          },
          { label: "Google account (local agy login)", value: "account" },
          { label: "Gemini API key (Google AI Studio)", value: "gemini" },
        ],
        default: "",
        hint:
          "Primary authentication backend for this agent. Set globally via AGY_AUTH_METHOD=account|gemini " +
          "(in ~/.paperclip/instances/default/.env or host env) or ~/.agy-paperclip/config.json.",
        group: "Runtime",
      },
      {
        // Not "fallbackToGeminiApiKey": Paperclip redacts config keys ending in
        // "ApiKey" in its revision history. The old key is still read.
        key: "quotaFallback",
        label: "Fallback to Gemini API key on quota exhaustion",
        type: "select",
        options: [
          {
            label: `Use global default (Currently: ${globalFallbackLabel})`,
            value: "",
          },
          { label: "Enabled — fall back to GEMINI_API_KEY when account quota is exhausted", value: "enabled" },
          { label: "Disabled — never fall back to GEMINI_API_KEY", value: "disabled" },
        ],
        default: "",
        hint:
          "Default is Disabled. Opt in per-agent here, or enable globally for all agents by setting " +
          "AGY_FALLBACK_TO_GEMINI_API_KEY=true in ~/.paperclip/instances/default/.env (or host env) " +
          "or {\"quotaFallback\": true} in ~/.agy-paperclip/config.json (hot-reloaded without restarting Paperclip).",
        group: "Runtime",
      },
      {
        key: "lowCostMode",
        label: "Low-cost mode (50% off Gemini API)",
        type: "select",
        options: [
          {
            label: `Use global default (Currently: ${formatLowCostModeLabel(globalDefaults.lowCostMode)})`,
            value: "",
          },
          { label: "Off — Standard pricing (fastest)", value: "off" },
          { label: "Auto — 50% off (Flex streaming, falls back to Batch API on 503)", value: "auto" },
          { label: "Flex — 50% off (synchronous streaming, retries on 503)", value: "flex" },
          { label: "Batch API — 50% off (async queue + cross-agent batching)", value: "batch" },
        ],
        default: "",
        hint:
          "Independent of auth method: strictly stays at 50% off whenever executing via Gemini API key " +
          "(never escalates to full-price Standard), and is preserved as a no-op on Google account subscription. " +
          "Batch (and Auto once Flex is shed) submits every model turn of a run as its own Batch API job; " +
          "each job can take minutes or longer, so a multi-turn run can take hours. Prefer Flex for interactive work. " +
          "Enable globally via AGY_LOW_COST_MODE=auto|flex|batch in ~/.paperclip/instances/default/.env or ~/.agy-paperclip/config.json.",
        group: "Runtime",
      },
      {
        key: "model",
        label: "Model",
        type: "combobox",
        options: modelOptions,
        default: DEFAULT_AGY_MODEL,
        hint:
          `Live-synced from installed agy${caps.version ? ` (${caps.version})` : ""} across available backends. ` +
          "Leave on the default to let agy choose.",
        group: "Runtime",
      },
      {
        key: "fallbackModel",
        label: "API fallback model (optional)",
        type: "text",
        hint:
          "Optional model id used when executing on Gemini API key (this is billed to the key). Leave blank to keep " +
          "supported Gemini models as-is and auto-resolve account-only models against the live Gemini API catalog: " +
          "the newest matching family, at the effort tier you set (or the model's own tier), else the highest tier.",
        group: "Runtime",
      },
      {
        key: "effort",
        label: "Reasoning effort",
        type: "select",
        options: effortOptions,
        default: "",
        hint:
          `Maps to agy --effort (${caps.effortLevels.join("|")}). Automatically suppressed for models whose id ` +
          "already encodes an effort tier.",
        group: "Runtime",
      },
      {
        key: "mode",
        label: "Execution mode",
        type: "select",
        options: modeOptions,
        default: "",
        hint: `Maps to agy --mode (${caps.modes.join(", ")}). Leave unset to use agy's default.`,
        group: "Runtime",
      },
      {
        key: "cwd",
        label: "Working directory",
        type: "text",
        hint: "Fallback absolute working directory when no Paperclip workspace is attached. Created if missing.",
        group: "Runtime",
      },
      {
        key: "agyAgent",
        label: "agy agent",
        type: "text",
        hint: "Optional named agy agent (agy --agent). Leave blank for the default agent.",
        group: "Runtime",
      },
      {
        key: "sandbox",
        label: "Run agy in its own sandbox",
        type: "toggle",
        default: false,
        hint: "Passes agy --sandbox. Off by default because Paperclip already controls the execution boundary.",
        group: "Runtime",
      },
      {
        key: "mcpPassthrough",
        label: "Pass Paperclip MCP servers to agy",
        type: "toggle",
        default: true,
        hint: "Writes this run's Paperclip MCP servers to a run-scoped .agents/mcp_config.json outside the workspace and removes it when the run ends. Local execution targets only.",
        group: "Runtime",
      },
      {
        key: "disableSlashCommands",
        label: "Disable slash commands and skill expansion",
        type: "toggle",
        default: false,
        hint: "Passes agy --disable-slash-commands. Enable when Paperclip prompt text should never be treated as an agy command.",
        group: "Runtime",
      },
      {
        key: "swarmMode",
        label: "Swarm orchestration (/swarm)",
        type: "select",
        options: [
          {
            label: `Use global default (Currently: ${formatSwarmModeLabel(globalDefaults.swarmMode)})`,
            value: "",
          },
          { label: "Off — single-agent execution", value: "off" },
          {
            label: "On demand — activate /swarm when task or wake message invokes /swarm",
            value: "on_demand",
          },
          {
            label: "Always — start new sessions as an agy /swarm coordinator",
            value: "always",
          },
        ],
        default: "",
        hint:
          "Enables agy native /swarm (coordinator + parallel workers on a shared board). " +
          "Set globally via AGY_SWARM_MODE=off|on_demand|always or ~/.agy-paperclip/config.json.",
        group: "Swarm",
      },
      {
        key: "swarmWorkerModel",
        label: "Default swarm worker model",
        type: "combobox",
        options: [{ label: "Coordinator default (same model)", value: "" }, ...modelOptions],
        default: "",
        hint:
          "Optional model constraint passed to the swarm coordinator for worker agents (e.g. a fast Flash/Hydrogen tier while the coordinator uses Orchestrator).",
        group: "Swarm",
      },
      {
        key: "swarmMaxWorkers",
        label: "Max parallel swarm workers",
        type: "number",
        hint: "Optional soft cap on concurrent workers the swarm coordinator should spawn (leave blank for coordinator default).",
        group: "Swarm",
      },
      {
        key: "swarmWorkspace",
        label: "Swarm worker workspace isolation",
        type: "select",
        options: [
          {
            label: `Use global default (Currently: ${formatSwarmWorkspaceLabel(globalDefaults.swarmWorkspace)})`,
            value: "",
          },
          { label: "Shared workspace (inherit)", value: "inherit" },
          { label: "Per-worker working copy (share)", value: "share" },
          { label: "Isolated git clone (branch)", value: "branch" },
        ],
        default: "",
        hint: "Default workspace mode instructed to the swarm coordinator when spawning editing workers.",
        group: "Swarm",
      },
      {
        key: "skillsScope",
        label: "Skills location",
        type: "select",
        default: "agent",
        options: [
          { value: "agent", label: "Per-agent (recommended)" },
          { value: "global", label: "Shared agy config (~/.gemini/config/skills)" },
        ],
        hint:
          "Per-agent keeps each agent's skills in its own directory, delivered with an extra --add-dir. " +
          "Shared writes into agy's global skills directory, visible to every agy agent on this host.",
        group: "Skills",
      },
      {
        key: "skillsRootPath",
        label: "Per-agent skills root",
        type: "text",
        hint:
          "Optional. Overrides the directory that holds this agent's skills; agy reads them from " +
          "<root>/.agents/skills. Ignored when Skills location is set to the shared agy config.",
        group: "Skills",
      },
      {
        key: "instructionsFilePath",
        label: "Instructions file",
        type: "text",
        hint: "Absolute path to a markdown instructions file prepended to every run prompt (AGENTS.md).",
        group: "Prompt",
      },
      {
        key: "promptTemplate",
        label: "Heartbeat prompt template",
        type: "textarea",
        hint: "Overrides the default Paperclip heartbeat prompt. Leave blank to use the standard template.",
        group: "Prompt",
      },
      {
        key: "bootstrapPromptTemplate",
        label: "Bootstrap prompt template",
        type: "textarea",
        hint: "Extra prompt text injected only on the first run of a new conversation.",
        group: "Prompt",
      },
      {
        key: "extraArgs",
        label: "Extra CLI arguments",
        type: "textarea",
        hint: "Additional agy arguments, one per line or space separated.",
        group: "Advanced",
      },
      {
        key: "env",
        label: "Environment variables",
        type: "textarea",
        hint: "KEY=VALUE per line, passed to the agy child process (e.g. GEMINI_API_KEY=... or Paperclip Secrets).",
        group: "Advanced",
      },
      {
        key: "batchTurnTimeoutSec",
        label: "Batch API per-turn wait cap (seconds)",
        type: "number",
        hint:
          `Maximum seconds the local Batch proxy waits for a single Batch API job before cancelling it ` +
          `(never escalates to Standard pricing). Leave blank to use the global default ` +
          `(currently ${globalDefaults.batchTurnTimeoutSec}s; AGY_BATCH_TURN_TIMEOUT_SEC).`,
        group: "Advanced",
      },
      {
        key: "batchCoalesceMs",
        label: "Batch API coalescing window (ms)",
        type: "number",
        hint:
          `How long to wait for other agents' turns to share one Batch API job. 0 submits immediately. ` +
          `Leave blank for the global default (currently ${globalDefaults.batchCoalesceMs}ms; AGY_BATCH_COALESCE_MS).`,
        group: "Advanced",
      },
      {
        key: "flexMaxRetries",
        label: "Flex retries when shed",
        type: "number",
        hint:
          `Retries (with backoff) when the Flex tier sheds a request (HTTP 503). ` +
          `Leave blank for the global default (currently ${globalDefaults.flexMaxRetries}; AGY_FLEX_MAX_RETRIES).`,
        group: "Advanced",
      },
      {
        key: "timeoutSec",
        label: "Run timeout (seconds)",
        type: "number",
        default: 3600,
        hint: "Paperclip kills the run after this long. agy --print-timeout is derived from it.",
        group: "Advanced",
      },
      {
        key: "graceSec",
        label: "SIGTERM grace period (seconds)",
        type: "number",
        default: 15,
        group: "Advanced",
      },
      {
        key: "repeatFailureLimit",
        label: "Pause after repeated identical failures",
        type: "number",
        hint:
          "After this many runs in a row fail the same way with the same config, new runs do not start agy " +
          "for a while (5 minutes, doubling, up to 6 hours). 0 turns it off. Default 3 (AGY_REPEAT_FAILURE_LIMIT).",
        group: "Advanced",
      },
    ],
  };
}
