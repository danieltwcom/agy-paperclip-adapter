/**
 * Helpers for parsing operator-configured environment variables, extra CLI
 * arguments, orthogonal authentication / fallback preferences, and
 * live API-fallback model resolution from Paperclip's `adapterConfig`.
 */

import { buildAdapterEnvConfig } from "@paperclipai/adapter-utils";
import {
  asString,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";

import {
  normalizeAuthMode,
  normalizeSwarmMode,
  normalizeSwarmWorkspace,
  resolveEffectiveGlobalSettings,
  type AgyAuthMode,
  type AgyGlobalConfigFile,
  type AgySwarmMode,
  type AgySwarmWorkspace,
} from "./global-config.js";

export type { AgyAuthMode, AgySwarmMode, AgySwarmWorkspace } from "./global-config.js";

/**
 * Raw per-agent value stored in `config.modelProvider`:
 * - `""`: inherit global default (`AGY_AUTH_METHOD` / `~/.agy-paperclip/config.json`, built-in `"account"`).
 * - `"account"`: Google account plan.
 * - `"gemini"`: Gemini API key (Google AI Studio).
 */
export type AgyModelProvider = "" | "account" | "gemini";

export const AGY_GEMINI_SETTINGS_JSON = '{"modelProvider":"gemini"}';
export const AGY_ACCOUNT_SETTINGS_JSON = '{"modelProvider":""}';

/**
 * The `--settings` value for one run: the account choice plus the agent's extra
 * settings. The account choice always wins, so extra settings can never move a
 * run onto a paid API key.
 */
export function buildSettingsJson(authMode: AgyAuthMode, agySettings: Record<string, unknown> = {}): string {
  const { modelProvider: _ignored, ...extra } = agySettings;
  return JSON.stringify({ modelProvider: authMode === "gemini" ? "gemini" : "", ...extra });
}

const DEFAULT_FALLBACK_MODEL_FOR_UNSUPPORTED = "gemini-4-neon-xhigh";

export interface AgyResolvedAgentPreferences {
  authMethod: AgyAuthMode;
  fallbackToGeminiApiKey: boolean;
  fallbackModel: string;
  swarmMode: AgySwarmMode;
  swarmWorkerModel: string;
  swarmMaxWorkers: number | null;
  swarmWorkspace: AgySwarmWorkspace;
}

/**
 * Resolve the raw per-agent `modelProvider` field (`""` means inherit global).
 */
export function resolveAgyModelProvider(config: Record<string, unknown>): AgyModelProvider {
  const raw = asString(config.modelProvider, "").trim().toLowerCase();
  if (raw === "gemini") return "gemini";
  if (raw === "account") return "account";
  return "";
}

/**
 * Resolve per-agent + global effective preferences cleanly so per-agent UI
 * selections override global env / `~/.agy-paperclip/config.json`, while unset
 * fields stay in sync with the global defaults.
 */
/** Read a per-agent fallback toggle: true / false, or null to inherit the global default. */
function parseFallbackToggle(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "enabled" || lower === "true" || lower === "yes" || lower === "1") return true;
  if (lower === "disabled" || lower === "false" || lower === "no" || lower === "0") return false;
  return null;
}

export function resolveEffectiveAgentPreferences(
  config: Record<string, unknown>,
  opts?: {
    env?: Record<string, string | undefined>;
    hostEnv?: NodeJS.ProcessEnv;
    configPath?: string;
    fileConfig?: AgyGlobalConfigFile;
  },
): AgyResolvedAgentPreferences {
  const globalSettings = resolveEffectiveGlobalSettings(opts);

  const perAgentAuth = normalizeAuthMode(config.modelProvider ?? config.authMethod);
  const authMethod: AgyAuthMode = perAgentAuth ?? globalSettings.authMethod;

  // Resolve the per-agent quota fallback:
  // quotaFallback > legacy fallbackToGeminiApiKey > legacy modelProvider="account" > global default.
  // The field was renamed because Paperclip redacts config keys ending in
  // "ApiKey": its config revisions stored "***REDACTED***" for the old name, and
  // a rollback wrote that string back. An unrecognized value (including that
  // marker) means "inherit", so the old name still works where it is readable.
  let fallbackToGeminiApiKey = globalSettings.fallbackToGeminiApiKey;
  const explicitFallback =
    parseFallbackToggle(config.quotaFallback) ?? parseFallbackToggle(config.fallbackToGeminiApiKey);
  if (explicitFallback !== null) {
    fallbackToGeminiApiKey = explicitFallback;
  } else if (
    config.quotaFallback === undefined &&
    config.fallbackToGeminiApiKey === undefined &&
    typeof config.modelProvider === "string" &&
    config.modelProvider.trim().toLowerCase() === "account"
  ) {
    // Preserve backward compatibility with agents pinned to "account" (Google account only)
    fallbackToGeminiApiKey = false;
  }

  const perAgentFallbackModel = asString(config.fallbackModel, "").trim();
  const fallbackModel = perAgentFallbackModel || globalSettings.fallbackModel;

  const perAgentSwarmMode = normalizeSwarmMode(config.swarmMode);
  const swarmMode: AgySwarmMode = perAgentSwarmMode ?? globalSettings.swarmMode;

  const perAgentWorkerModel = asString(config.swarmWorkerModel, "").trim();
  const swarmWorkerModel = perAgentWorkerModel || globalSettings.swarmWorkerModel;

  let perAgentMaxWorkers: number | null = null;
  const rawMaxWorkers = config.swarmMaxWorkers;
  if (typeof rawMaxWorkers === "number" && Number.isInteger(rawMaxWorkers) && rawMaxWorkers > 0) {
    perAgentMaxWorkers = rawMaxWorkers;
  } else if (typeof rawMaxWorkers === "string" && rawMaxWorkers.trim().length > 0) {
    const n = Number(rawMaxWorkers.trim());
    if (Number.isInteger(n) && n > 0) perAgentMaxWorkers = n;
  }
  const swarmMaxWorkers = perAgentMaxWorkers ?? globalSettings.swarmMaxWorkers;

  const perAgentSwarmWorkspace = normalizeSwarmWorkspace(config.swarmWorkspace);
  const swarmWorkspace: AgySwarmWorkspace =
    perAgentSwarmWorkspace !== null ? perAgentSwarmWorkspace : globalSettings.swarmWorkspace;

  return {
    authMethod,
    fallbackToGeminiApiKey,
    fallbackModel,
    swarmMode,
    swarmWorkerModel,
    swarmMaxWorkers,
    swarmWorkspace,
  };
}

/**
 * True when an argument list already passes `--settings` (either as two tokens
 * or `--settings=...`), so the adapter does not duplicate or clobber it.
 */
export function hasSettingsArg(args: string[]): boolean {
  return args.some((arg) => arg === "--settings" || arg.startsWith("--settings="));
}

/** Why the agent's extra agy settings cannot be used, or null when they can. */
export function describeAgySettingsProblem(
  parsed: { settings: Record<string, unknown>; error: string | null },
  extraArgs: string[],
): string | null {
  if (parsed.error) return `Extra agy settings are ${parsed.error}`;
  if (Object.keys(parsed.settings).length > 0 && hasSettingsArg(extraArgs)) {
    return "Extra agy settings and a --settings extra argument are both set. Keep one of them.";
  }
  return null;
}

/**
 * Check whether API fallback has been globally disabled via `AGY_DISABLE_API_FALLBACK`.
 */
export function isApiFallbackDisabled(
  env: Record<string, string | undefined>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.AGY_DISABLE_API_FALLBACK ?? hostEnv.AGY_DISABLE_API_FALLBACK ?? "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Resolve `GEMINI_API_KEY` from per-agent configured env (Paperclip Secrets /
 * env textarea) first, then the host environment (`process.env`).
 */
export function resolveGeminiApiKey(
  env: Record<string, string | undefined>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): string | null {
  const perAgent = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";
  if (perAgent.length > 0) return perAgent;
  const host = typeof hostEnv.GEMINI_API_KEY === "string" ? hostEnv.GEMINI_API_KEY.trim() : "";
  return host.length > 0 ? host : null;
}

/**
 * Static fallback heuristic for models that only exist on the Google account
 * backend. Prefer checking live `catalog.geminiApiModelIds` when available.
 */
export function isAccountOnlyModel(
  model: string,
  liveGeminiApiModelIds?: ReadonlySet<string>,
): boolean {
  const m = model.trim();
  if (m.length === 0 || m.toLowerCase() === "auto") return false;
  if (liveGeminiApiModelIds && liveGeminiApiModelIds.size > 0) {
    return !liveGeminiApiModelIds.has(m);
  }
  const lower = m.toLowerCase();
  return (
    /^gemini-pro-orchestrator(?:$|-)/i.test(lower) ||
    lower.startsWith("claude") ||
    lower.startsWith("gpt") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3")
  );
}

/**
 * Resolve which model to pass to `agy` when running on the Gemini API key
 * backend. Uses live `geminiApiModelIds` when available so model mappings stay
 * in sync with current model availability.
 */
export function resolveApiFallbackModel(
  model: string,
  opts?: {
    configuredFallbackModel?: string;
    envFallbackModel?: string;
    liveGeminiApiModelIds?: ReadonlySet<string>;
    pickLiveEquivalent?: (requested: string) => string | null;
  },
): { model: string; remapped: boolean } {
  const trimmed = model.trim();
  const explicit = opts?.configuredFallbackModel?.trim() ?? "";
  if (explicit.length > 0) {
    return { model: explicit, remapped: explicit !== trimmed };
  }

  if (!isAccountOnlyModel(trimmed, opts?.liveGeminiApiModelIds)) {
    return { model: trimmed, remapped: false };
  }

  const envOverride = opts?.envFallbackModel?.trim() ?? "";
  if (envOverride.length > 0) {
    return { model: envOverride, remapped: envOverride !== trimmed };
  }

  const liveMatch = opts?.pickLiveEquivalent?.(trimmed);
  if (liveMatch && liveMatch.trim().length > 0) {
    return { model: liveMatch.trim(), remapped: liveMatch.trim() !== trimmed };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "gemini-pro-orchestrator-neon") {
    return { model: "gemini-4-neon-xhigh", remapped: true };
  }
  if (lower === "gemini-pro-orchestrator") {
    return { model: "gemini-4-carbon-high", remapped: true };
  }
  if (lower === "gemini-pro-orchestrator-argon") {
    return { model: "gemini-4-argon-high", remapped: true };
  }

  return { model: DEFAULT_FALLBACK_MODEL_FOR_UNSUPPORTED, remapped: true };
}

/**
 * Parse `config.extraArgs` whether it arrives as a `string[]` (from JSON/API
 * configs) or a newline/space-separated string (from the WebUI textarea).
 *
 * Respects single- and double-quoted segments so JSON arguments like
 * `--settings '{"modelProvider":"gemini"}'` stay intact, while keeping
 * unquoted Windows backslashes (`C:\path\to\dir`) literal.
 */
export function parseExtraArgs(raw: unknown): string[] {
  return parseExtraArgsWithWarnings(raw).args;
}

/**
 * parseExtraArgs plus operator-facing warnings, currently for an unterminated
 * quote (the rest of the line is then taken as one argument, which is rarely
 * what was meant).
 */
export function parseExtraArgsWithWarnings(raw: unknown): { args: string[]; warnings: string[] } {
  if (Array.isArray(raw)) {
    return {
      args: raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
      warnings: [],
    };
  }
  if (typeof raw !== "string") return { args: [], warnings: [] };

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) tokens.push(current);
  const warnings =
    quote !== null
      ? [
          `Extra arguments have an unterminated ${quote === '"' ? "double" : "single"} quote; ` +
            `the last argument was read as ${JSON.stringify(current)}.`,
        ]
      : [];
  return { args: tokens, warnings };
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseEnvTextarea(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ") && line.length > 7) {
      line = line.slice(7).trim();
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    result[key] = stripOuterQuotes(line.slice(eq + 1));
  }
  return result;
}

function unwrapEnvValue(rawValue: unknown): string | null {
  if (rawValue === null || rawValue === undefined) return null;
  if (typeof rawValue === "string") return rawValue;
  if (typeof rawValue === "number" || typeof rawValue === "boolean") {
    return String(rawValue);
  }
  if (typeof rawValue === "object" && !Array.isArray(rawValue)) {
    const record = rawValue as Record<string, unknown>;
    if (record.type === "plain" && typeof record.value === "string") {
      return record.value;
    }
  }
  return null;
}

/**
 * Merge operator-configured env vars from `config.env` (either `KEY=VALUE`
 * lines from the WebUI textarea or a resolved/binding map) and
 * `config.envBindings` into `env`.
 */
export function applyConfiguredEnv(
  env: Record<string, string>,
  config: Record<string, unknown>,
): void {
  const textareaEnv = typeof config.env === "string" ? parseEnvTextarea(config.env) : {};
  const objectEnv = typeof config.env === "string" ? {} : parseObject(config.env);
  const bindings = buildAdapterEnvConfig(config.envBindings, null);
  for (const [key, rawValue] of Object.entries({ ...textareaEnv, ...objectEnv, ...bindings })) {
    if (isForbiddenConfigEnvKey(key)) continue;
    if (isPaperclipRuntimeEnvKey(key) && key in env) continue;
    const resolved = unwrapEnvValue(rawValue);
    if (resolved === null) continue;
    env[key] = resolved;
  }
}
