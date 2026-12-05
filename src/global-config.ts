/**
 * Adapter-wide global settings reader and precedence resolver.
 *
 * Paperclip's built-in Adapters settings tab currently stores only enable/disable
 * toggles (`disabledTypes`) rather than per-adapter global forms. To keep global
 * defaults effortless *and* visibly in sync with every agent's UI form, the
 * adapter reads global settings from:
 *
 *   1. Environment variables (`AGY_AUTH_METHOD`, `AGY_FALLBACK_TO_GEMINI_API_KEY`,
 *      `AGY_LOW_COST_MODE`, `AGY_FALLBACK_MODEL`, `AGY_BATCH_TURN_TIMEOUT_SEC`,
 *      `AGY_BATCH_COALESCE_MS`, `AGY_FLEX_MAX_RETRIES`) — set in host env or
 *      `~/.paperclip/instances/default/.env`
 *   2. Optional hot-reloaded JSON file `~/.agy-paperclip/config.json` (no
 *      Paperclip restart required when edited)
 *   3. Safe built-in defaults (`authMethod: "account"`,
 *      `fallbackToGeminiApiKey: false`, `lowCostMode: "off"`)
 *
 * Per-agent UI settings always override global defaults when explicitly set;
 * when left on "Use global default", `getConfigSchema()` dynamically renders the
 * current effective global value right inside the dropdown label.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AgyAuthMode = "account" | "gemini";
export type AgyLowCostMode = "off" | "auto" | "flex" | "batch";

export interface AgyGlobalConfigFile {
  authMethod?: AgyAuthMode;
  fallbackToGeminiApiKey?: boolean;
  lowCostMode?: AgyLowCostMode;
  fallbackModel?: string;
  batchTurnTimeoutSec?: number;
  batchCoalesceMs?: number;
  flexMaxRetries?: number;
}

export interface AgyEffectiveGlobalSettings {
  authMethod: AgyAuthMode;
  fallbackToGeminiApiKey: boolean;
  lowCostMode: AgyLowCostMode;
  fallbackModel: string;
  batchTurnTimeoutSec: number;
  batchCoalesceMs: number;
  flexMaxRetries: number;
  sources: {
    authMethod: "env" | "file" | "default";
    fallbackToGeminiApiKey: "env" | "file" | "default";
    lowCostMode: "env" | "file" | "default";
  };
}

export const DEFAULT_BATCH_TURN_TIMEOUT_SEC = 1800;
export const DEFAULT_BATCH_COALESCE_MS = 2000;
export const DEFAULT_FLEX_MAX_RETRIES = 5;

export function defaultGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_GLOBAL_CONFIG_PATH?.trim();
  if (override && override.length > 0) return override;
  return path.join(os.homedir(), ".agy-paperclip", "config.json");
}

function parseBoolString(raw: string | undefined): boolean | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "enabled" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "disabled" || normalized === "off") {
    return false;
  }
  return null;
}

export function normalizeAuthMode(raw: unknown): AgyAuthMode | null {
  if (typeof raw !== "string") return null;
  const val = raw.trim().toLowerCase();
  if (val === "gemini" || val === "api" || val === "gemini_api") return "gemini";
  if (val === "account" || val === "google" || val === "oauth") return "account";
  return null;
}

export function normalizeLowCostMode(raw: unknown): AgyLowCostMode | null {
  if (typeof raw !== "string") return null;
  const val = raw.trim().toLowerCase();
  if (val === "off" || val === "standard" || val === "none") return "off";
  if (val === "auto") return "auto";
  if (val === "flex") return "flex";
  if (val === "batch") return "batch";
  return null;
}

function parsePositiveNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function parseNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return null;
}

/**
 * Synchronously read `~/.agy-paperclip/config.json` (best-effort; returns `{}`
 * if missing or invalid).
 */
export function readGlobalConfigFile(configPath?: string): AgyGlobalConfigFile {
  const filePath = configPath ?? defaultGlobalConfigPath();
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const out: AgyGlobalConfigFile = {};
    const auth = normalizeAuthMode(rec.authMethod ?? rec.modelProvider);
    if (auth) out.authMethod = auth;
    if (typeof rec.fallbackToGeminiApiKey === "boolean") {
      out.fallbackToGeminiApiKey = rec.fallbackToGeminiApiKey;
    } else if (typeof rec.fallbackToGeminiApiKey === "string") {
      const b = parseBoolString(rec.fallbackToGeminiApiKey);
      if (b !== null) out.fallbackToGeminiApiKey = b;
    }
    const lowCost = normalizeLowCostMode(rec.lowCostMode ?? rec.apiTier);
    if (lowCost) out.lowCostMode = lowCost;
    if (typeof rec.fallbackModel === "string" && rec.fallbackModel.trim().length > 0) {
      out.fallbackModel = rec.fallbackModel.trim();
    }
    const batchTimeout = parsePositiveNumber(rec.batchTurnTimeoutSec);
    if (batchTimeout !== null) out.batchTurnTimeoutSec = batchTimeout;
    const coalesce = parseNonNegativeInt(rec.batchCoalesceMs);
    if (coalesce !== null) out.batchCoalesceMs = coalesce;
    const retries = parseNonNegativeInt(rec.flexMaxRetries);
    if (retries !== null) out.flexMaxRetries = retries;
    return out;
  } catch {
    return {};
  }
}

/**
 * Resolve effective global defaults across env vars -> `~/.agy-paperclip/config.json` -> built-in defaults.
 */
export function resolveEffectiveGlobalSettings(opts?: {
  env?: Record<string, string | undefined>;
  hostEnv?: NodeJS.ProcessEnv;
  configPath?: string;
  fileConfig?: AgyGlobalConfigFile;
}): AgyEffectiveGlobalSettings {
  const hostEnv = opts?.hostEnv ?? process.env;
  const env = opts?.env ?? {};
  const readEnv = (key: string): string | undefined => {
    const local = env[key];
    if (typeof local === "string" && local.trim().length > 0) return local;
    const host = hostEnv[key];
    if (typeof host === "string" && host.trim().length > 0) return host;
    return undefined;
  };

  const fileCfg = opts?.fileConfig ?? readGlobalConfigFile(opts?.configPath ?? defaultGlobalConfigPath(hostEnv));

  // 1. Auth method (default: "account")
  const envAuth = normalizeAuthMode(readEnv("AGY_AUTH_METHOD"));
  let authMethod: AgyAuthMode = "account";
  let authSource: "env" | "file" | "default" = "default";
  if (envAuth) {
    authMethod = envAuth;
    authSource = "env";
  } else if (fileCfg.authMethod) {
    authMethod = fileCfg.authMethod;
    authSource = "file";
  }

  // 2. Fallback to Gemini API key (default: false — explicit opt-in)
  const legacyDisable = parseBoolString(readEnv("AGY_DISABLE_API_FALLBACK"));
  const envFallback = parseBoolString(readEnv("AGY_FALLBACK_TO_GEMINI_API_KEY"));
  let fallbackToGeminiApiKey = false;
  let fallbackSource: "env" | "file" | "default" = "default";
  if (legacyDisable === true) {
    fallbackToGeminiApiKey = false;
    fallbackSource = "env";
  } else if (envFallback !== null) {
    fallbackToGeminiApiKey = envFallback;
    fallbackSource = "env";
  } else if (typeof fileCfg.fallbackToGeminiApiKey === "boolean") {
    fallbackToGeminiApiKey = fileCfg.fallbackToGeminiApiKey;
    fallbackSource = "file";
  }

  // 3. Low-cost mode (default: "off" — Standard pricing)
  const envLowCost = normalizeLowCostMode(readEnv("AGY_LOW_COST_MODE") ?? readEnv("AGY_GEMINI_API_TIER"));
  let lowCostMode: AgyLowCostMode = "off";
  let lowCostSource: "env" | "file" | "default" = "default";
  if (envLowCost) {
    lowCostMode = envLowCost;
    lowCostSource = "env";
  } else if (fileCfg.lowCostMode) {
    lowCostMode = fileCfg.lowCostMode;
    lowCostSource = "file";
  }

  const fallbackModel = (readEnv("AGY_FALLBACK_MODEL") ?? fileCfg.fallbackModel ?? "").trim();
  const batchTurnTimeoutSec =
    parsePositiveNumber(readEnv("AGY_BATCH_TURN_TIMEOUT_SEC")) ??
    fileCfg.batchTurnTimeoutSec ??
    DEFAULT_BATCH_TURN_TIMEOUT_SEC;
  const batchCoalesceMs =
    parseNonNegativeInt(readEnv("AGY_BATCH_COALESCE_MS")) ??
    fileCfg.batchCoalesceMs ??
    DEFAULT_BATCH_COALESCE_MS;
  const flexMaxRetries =
    parseNonNegativeInt(readEnv("AGY_FLEX_MAX_RETRIES")) ??
    fileCfg.flexMaxRetries ??
    DEFAULT_FLEX_MAX_RETRIES;

  return {
    authMethod,
    fallbackToGeminiApiKey,
    lowCostMode,
    fallbackModel,
    batchTurnTimeoutSec,
    batchCoalesceMs,
    flexMaxRetries,
    sources: {
      authMethod: authSource,
      fallbackToGeminiApiKey: fallbackSource,
      lowCostMode: lowCostSource,
    },
  };
}

export function formatLowCostModeLabel(mode: AgyLowCostMode): string {
  switch (mode) {
    case "auto":
      return "Auto — 50% off (Flex -> Batch on 503)";
    case "flex":
      return "Flex — 50% off";
    case "batch":
      return "Batch API — 50% off";
    default:
      return "Off (Standard)";
  }
}

export function formatAuthModeLabel(mode: AgyAuthMode): string {
  return mode === "gemini" ? "Gemini API key" : "Google account";
}
