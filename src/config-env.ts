/**
 * Helpers for parsing operator-configured environment variables, extra CLI
 * arguments, authentication mode, and API-fallback model mapping from
 * Paperclip's `adapterConfig`.
 */

import { buildAdapterEnvConfig } from "@paperclipai/adapter-utils";
import {
  asString,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  parseObject,
} from "@paperclipai/adapter-utils/server-utils";

/**
 * Operator preference in agent config:
 * - `""` (default): Auto — use Google account plan, automatically fall back to
 *   Gemini API key when account quota is exhausted (if GEMINI_API_KEY is set).
 * - `"account"`: Google account plan only (never fall back to API key).
 * - `"gemini"`: Always use Gemini API key (Google AI Studio).
 */
export type AgyModelProvider = "" | "account" | "gemini";

/** Effective backend for a single `agy` invocation. */
export type AgyAuthMode = "account" | "gemini";

export const AGY_GEMINI_SETTINGS_JSON = '{"modelProvider":"gemini"}';
export const AGY_ACCOUNT_SETTINGS_JSON = '{"modelProvider":""}';

const DEFAULT_FALLBACK_MODEL_FOR_UNSUPPORTED = "gemini-4-neon-xhigh";

/**
 * Resolve the configured agy authentication preference.
 * Empty string / `"auto"` selects automatic Google-account-with-API-fallback.
 */
export function resolveAgyModelProvider(config: Record<string, unknown>): AgyModelProvider {
  const raw = asString(config.modelProvider, "").trim().toLowerCase();
  if (raw === "gemini") return "gemini";
  if (raw === "account") return "account";
  return "";
}

/**
 * True when an argument list already passes `--settings` (either as two tokens
 * or `--settings=...`), so the adapter does not duplicate or clobber it.
 */
export function hasSettingsArg(args: string[]): boolean {
  return args.some((arg) => arg === "--settings" || arg.startsWith("--settings="));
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
 * True for models that only exist on the Google account backend and are absent
 * from the Google AI Studio (`modelProvider: "gemini"`) model catalog.
 */
export function isAccountOnlyModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (m.length === 0 || m === "auto") return false;
  return (
    /^gemini-pro-orchestrator(?:$|-)/i.test(m) ||
    m.startsWith("claude") ||
    m.startsWith("gpt") ||
    m.startsWith("o1") ||
    m.startsWith("o3")
  );
}

/**
 * Resolve which model to pass to `agy` when running on the Gemini API key
 * fallback backend.
 *
 * - An explicit per-agent `fallbackModel` always wins during fallback.
 * - Shared Gemini models (`gemini-4-carbon-high`, `gemini-4-hydrogen-high`,
 *   `gemini-4-neon-*`, `auto`) are kept unchanged.
 * - Account-only models (`gemini-pro-orchestrator-*`, `claude-*`, `gpt-*`) are
 *   mapped to their closest Gemini API equivalent (or `AGY_FALLBACK_MODEL`).
 */
export function resolveApiFallbackModel(
  model: string,
  opts?: {
    configuredFallbackModel?: string;
    envFallbackModel?: string;
  },
): { model: string; remapped: boolean } {
  const trimmed = model.trim();
  const explicit = opts?.configuredFallbackModel?.trim() ?? "";
  if (explicit.length > 0) {
    return { model: explicit, remapped: explicit !== trimmed };
  }

  if (!isAccountOnlyModel(trimmed)) {
    return { model: trimmed, remapped: false };
  }

  const envOverride = opts?.envFallbackModel?.trim() ?? "";
  if (envOverride.length > 0) {
    return { model: envOverride, remapped: envOverride !== trimmed };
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
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (typeof raw !== "string") return [];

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
  return tokens;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Strip one pair of matching surrounding single or double quotes from a value. */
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

/**
 * Parse a multiline `KEY=VALUE` textarea string, forgiving optional `export `
 * prefixes and matching outer quotes around values (common when copy-pasting
 * from CLI docs).
 */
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

/**
 * Unwrap a single configured env entry to a string, or null when it is an
 * unresolved secret reference or unsupported object.
 */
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
 *
 * Guardrails matching the first-party adapters: `PAPERCLIP_API_KEY` may never
 * come from config, and config may not shadow any `PAPERCLIP_*` key the
 * runtime has already assigned for this run.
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
