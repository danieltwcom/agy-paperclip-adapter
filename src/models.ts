/**
 * Live dual-backend model catalogue for the Antigravity CLI (`agy`).
 *
 * Discovers currently available models from BOTH the Google account backend
 * (`agy --settings '{"modelProvider":""}' models`) and the Gemini API key
 * backend (`agy --settings '{"modelProvider":"gemini"}' models`, when
 * `GEMINI_API_KEY` is available), enriched with live Gemini REST API metadata
 * (`GET /v1beta/models`) for `batchGenerateContent` support and token limits.
 *
 * Cache automatically invalidates when `agy --version` changes, `GEMINI_API_KEY`
 * availability changes, `refreshModels()` is invoked, or the 5-minute TTL expires.
 */

import type { AdapterModel } from "@paperclipai/adapter-utils";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_EFFORT_LEVELS,
  getAgyCliCapabilities,
  stripEffortSuffix,
} from "./cli-capabilities.js";
import { AGY_ACCOUNT_SETTINGS_JSON, AGY_GEMINI_SETTINGS_JSON } from "./config-env.js";
import { execAgyFile } from "./exec.js";

export interface AdapterModelProfileDefinition {
  key: string;
  label: string;
  description?: string;
  adapterConfig: Record<string, unknown>;
  source?: string;
}

export interface GeminiApiModelMeta {
  /** Base model id without `"models/"`, e.g. `"gemini-4-hydrogen"`. */
  id: string;
  displayName: string;
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  thinking: boolean | null;
  supportedGenerationMethods: string[];
  supportsBatch: boolean;
}

export interface AgyModelEntry extends AdapterModel {
  availableOnAccount: boolean;
  availableOnGeminiApi: boolean;
  baseModelId: string;
  supportsBatch: boolean | null;
  inputTokenLimit?: number | null;
  outputTokenLimit?: number | null;
  thinking?: boolean | null;
}

export interface AgyModelCatalog {
  models: AgyModelEntry[];
  accountModelIds: Set<string>;
  geminiApiModelIds: Set<string>;
  apiMetadataByBaseId: Map<string, GeminiApiModelMeta>;
  effortLevels: string[];
  cliVersion: string | null;
  fetchedAt: number;
}

/** Sentinel meaning "let agy pick" — the adapter omits --model entirely. */
export const DEFAULT_AGY_MODEL = "auto";

/** Minimal offline fallback used only when `agy` cannot be executed at all. */
export const models: AdapterModel[] = [
  { id: DEFAULT_AGY_MODEL, label: "Antigravity default (agy chooses)" },
];

export const modelProfiles: AdapterModelProfileDefinition[] = [
  {
    key: "cheap",
    label: "Gemini 4 Hydrogen (Low)",
    description: "Cheapest Antigravity lane — use for mechanical or high-volume subtasks.",
    adapterConfig: { model: "gemini-4-hydrogen-low" },
    source: "adapter_default",
  },
];

/** Parse the tab-separated `agy models` table, ignoring the progress banner. */
export function parseAgyModelsOutput(stdout: string): AdapterModel[] {
  const parsed: AdapterModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (!line.includes("\t")) continue;
    const [rawId, ...labelParts] = rawLine.split("\t");
    const id = (rawId ?? "").trim();
    if (id.length === 0 || seen.has(id)) continue;
    const label = labelParts.join(" ").trim();
    seen.add(id);
    parsed.push({ id, label: label.length > 0 ? label : id });
  }
  return parsed;
}

/**
 * Parse `GET /v1beta/models` JSON response into base-model capability metadata.
 */
export function parseGeminiApiModelsMetadata(payload: unknown): Map<string, GeminiApiModelMeta> {
  const map = new Map<string, GeminiApiModelMeta>();
  if (typeof payload !== "object" || payload === null) return map;
  const rawModels = (payload as { models?: unknown }).models;
  if (!Array.isArray(rawModels)) return map;

  for (const item of rawModels) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!rawName) continue;
    const id = rawName.replace(/^models\//i, "");
    const methods = Array.isArray(rec.supportedGenerationMethods)
      ? rec.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
      : [];
    map.set(id.toLowerCase(), {
      id,
      displayName: typeof rec.displayName === "string" ? rec.displayName : id,
      inputTokenLimit: typeof rec.inputTokenLimit === "number" ? rec.inputTokenLimit : null,
      outputTokenLimit: typeof rec.outputTokenLimit === "number" ? rec.outputTokenLimit : null,
      thinking: typeof rec.thinking === "boolean" ? rec.thinking : null,
      supportedGenerationMethods: methods,
      supportsBatch: methods.includes("batchGenerateContent"),
    });
  }
  return map;
}

export async function fetchGeminiApiModelsMetadata(opts: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}): Promise<Map<string, GeminiApiModelMeta>> {
  const baseUrl = (opts.baseUrl?.trim() || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  try {
    const res = await fetch(`${baseUrl}/v1beta/models?pageSize=200`, {
      headers: { "x-goog-api-key": opts.apiKey },
      signal: controller.signal,
    });
    if (!res.ok) return new Map();
    const json = (await res.json()) as unknown;
    return parseGeminiApiModelsMetadata(json);
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

async function runAgyModels(
  command: string,
  settingsJson: string,
  env: NodeJS.ProcessEnv,
): Promise<AdapterModel[]> {
  try {
    const { stdout } = await execAgyFile(command, ["--settings", settingsJson, "models"], {
      env,
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseAgyModelsOutput(stdout);
  } catch {
    return [];
  }
}

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
let catalogCache: {
  key: string;
  catalog: AgyModelCatalog;
} | null = null;
let inflightCatalog: Promise<AgyModelCatalog> | null = null;

/**
 * Discover and merge live model catalogs from both Google account and Gemini API
 * backends, enriched with live CLI capabilities and `/v1beta/models` metadata.
 */
export async function discoverAgyModelCatalog(opts?: {
  command?: string;
  geminiApiKey?: string | null;
  upstreamBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  forceRefresh?: boolean;
}): Promise<AgyModelCatalog> {
  const command = opts?.command?.trim() || defaultAgyCommand();
  const baseEnv = opts?.env ?? process.env;
  const geminiApiKey =
    (opts?.geminiApiKey !== undefined ? opts.geminiApiKey : baseEnv.GEMINI_API_KEY)?.trim() || null;
  const upstreamBaseUrl =
    opts?.upstreamBaseUrl?.trim() || baseEnv.GOOGLE_GEMINI_BASE_URL?.trim() || "";
  const now = Date.now();

  const caps = await getAgyCliCapabilities(command, {
    forceRefresh: opts?.forceRefresh,
    env: baseEnv,
  });
  const cacheKey = `${command}|${caps.version ?? ""}|${Boolean(geminiApiKey)}|${upstreamBaseUrl}`;

  if (
    !opts?.forceRefresh &&
    catalogCache &&
    catalogCache.key === cacheKey &&
    now - catalogCache.catalog.fetchedAt < MODEL_CACHE_TTL_MS
  ) {
    return catalogCache.catalog;
  }

  const runDiscovery = async (): Promise<AgyModelCatalog> => {
    // The account-plan listing never needs the API key; only the Gemini API
    // listing gets it.
    const accountEnv: NodeJS.ProcessEnv = { ...baseEnv };
    delete accountEnv.GEMINI_API_KEY;
    const geminiEnv: NodeJS.ProcessEnv = { ...baseEnv };
    if (geminiApiKey) geminiEnv.GEMINI_API_KEY = geminiApiKey;

    const [accountList, geminiList, apiMeta] = await Promise.all([
      runAgyModels(command, AGY_ACCOUNT_SETTINGS_JSON, accountEnv),
      geminiApiKey ? runAgyModels(command, AGY_GEMINI_SETTINGS_JSON, geminiEnv) : Promise.resolve([]),
      geminiApiKey
        ? fetchGeminiApiModelsMetadata({ apiKey: geminiApiKey, baseUrl: upstreamBaseUrl || undefined })
        : Promise.resolve(new Map<string, GeminiApiModelMeta>()),
    ]);

    const accountModelIds = new Set(accountList.map((m) => m.id));
    const geminiApiModelIds = new Set(geminiList.map((m) => m.id));
    const hasBothBackends = accountModelIds.size > 0 && geminiApiModelIds.size > 0;

    const merged = new Map<string, AgyModelEntry>();
    const addEntry = (item: AdapterModel, onAccount: boolean, onGemini: boolean) => {
      const existing = merged.get(item.id);
      if (existing) {
        existing.availableOnAccount = existing.availableOnAccount || onAccount;
        existing.availableOnGeminiApi = existing.availableOnGeminiApi || onGemini;
        return;
      }
      const baseModelId = stripEffortSuffix(item.id, caps.effortLevels);
      const meta = apiMeta.get(baseModelId.toLowerCase()) ?? apiMeta.get(item.id.toLowerCase());
      merged.set(item.id, {
        id: item.id,
        label: item.label,
        availableOnAccount: onAccount,
        availableOnGeminiApi: onGemini,
        baseModelId,
        supportsBatch: meta ? meta.supportsBatch : null,
        inputTokenLimit: meta?.inputTokenLimit ?? null,
        outputTokenLimit: meta?.outputTokenLimit ?? null,
        thinking: meta?.thinking ?? null,
      });
    };

    for (const item of accountList) addEntry(item, true, false);
    for (const item of geminiList) addEntry(item, false, true);

    // Annotate backend-exclusive models when both catalogs are active so users
    // see live availability in the Paperclip model selector.
    const entries: AgyModelEntry[] = [
      {
        id: DEFAULT_AGY_MODEL,
        label: "Antigravity default (agy chooses)",
        availableOnAccount: true,
        availableOnGeminiApi: true,
        baseModelId: DEFAULT_AGY_MODEL,
        supportsBatch: null,
      },
    ];
    for (const entry of merged.values()) {
      let label = entry.label;
      if (hasBothBackends && entry.availableOnAccount && !entry.availableOnGeminiApi) {
        label = `${entry.label} [Google account]`;
      } else if (hasBothBackends && !entry.availableOnAccount && entry.availableOnGeminiApi) {
        label = `${entry.label} [Gemini API]`;
      }
      entries.push({ ...entry, label });
    }

    const catalog: AgyModelCatalog = {
      models: entries,
      accountModelIds,
      geminiApiModelIds,
      apiMetadataByBaseId: apiMeta,
      effortLevels: caps.effortLevels,
      cliVersion: caps.version,
      fetchedAt: Date.now(),
    };

    // Keep the exported `models` and `modelProfiles` arrays refreshed in-place
    // so any Paperclip host code inspecting `adapter.models` sees the live list.
    if (entries.length > 1) {
      models.splice(
        0,
        models.length,
        ...entries.map(({ id, label }) => ({ id, label })),
      );
      const cheap = pickCheapestModelFromCatalog(entries);
      if (cheap) {
        modelProfiles[0] = {
          key: "cheap",
          label: cheap.label.replace(/\s*\[(?:Google account|Gemini API)\]$/, ""),
          description: "Cheapest live Antigravity model — use for mechanical or high-volume subtasks.",
          adapterConfig: { model: cheap.id },
          source: "adapter_default",
        };
      }
    }

    catalogCache = { key: cacheKey, catalog };
    return catalog;
  };

  if (!opts?.forceRefresh && !opts?.geminiApiKey && !opts?.env && inflightCatalog) {
    return inflightCatalog;
  }

  const promise = runDiscovery();
  if (!opts?.geminiApiKey && !opts?.env) {
    inflightCatalog = promise.finally(() => {
      inflightCatalog = null;
    });
  }
  return promise;
}

/** Pick the lowest-cost live model from a discovered catalog (prefers low-tier Hydrogen/Flash). */
export function pickCheapestModelFromCatalog(entries: AgyModelEntry[]): AgyModelEntry | null {
  const candidates = entries.filter((e) => e.id !== DEFAULT_AGY_MODEL);
  if (candidates.length === 0) return null;
  const preferredOrder = [
    (e: AgyModelEntry) => /hydrogen.*-low$/i.test(e.id),
    (e: AgyModelEntry) => /flash-lite.*-low$/i.test(e.id),
    (e: AgyModelEntry) => /flash.*-low$/i.test(e.id),
    (e: AgyModelEntry) => /-low$/i.test(e.id),
  ];
  for (const predicate of preferredOrder) {
    const found = candidates.find(predicate);
    if (found) return found;
  }
  return candidates[candidates.length - 1] ?? null;
}

/** Rank effort suffix from highest to lowest for selecting the best live fallback tier. */
function effortTierRank(modelId: string, effortLevels: readonly string[]): number {
  const lower = modelId.toLowerCase();
  const ordered = effortLevels.length > 0 ? effortLevels : DEFAULT_EFFORT_LEVELS;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (lower.endsWith(`-${ordered[i]!.toLowerCase()}`)) {
      return i + 1;
    }
  }
  return 0;
}

/** Extract major.minor Gemini generation score (e.g., gemini-4 -> 4.0, gemini-3.8 -> 3.8). */
function geminiVersionScore(modelId: string): number {
  const match = modelId.toLowerCase().match(/gemini-(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

/**
 * Pick the highest-capability matching model from a live set of Gemini API
 * model IDs (preferring matching family name, newest generation, highest effort).
 */
export function pickLiveGeminiApiEquivalent(
  requestedModel: string,
  liveGeminiApiModelIds: ReadonlySet<string>,
  effortLevels: readonly string[] = DEFAULT_EFFORT_LEVELS,
  preferredEffort?: string,
): string | null {
  if (liveGeminiApiModelIds.size === 0) return null;
  const ids = [...liveGeminiApiModelIds];
  const lower = requestedModel.trim().toLowerCase();

  // Extract family hint from orchestrator names:
  //   gemini-pro-orchestrator-neon  -> "neon"
  //   gemini-pro-orchestrator-argon -> "argon"
  //   gemini-pro-orchestrator       -> "carbon"
  let familyHint: string | null = null;
  const orchMatch = lower.match(/^gemini-pro-orchestrator-([a-z0-9]+)$/);
  if (orchMatch) {
    familyHint = orchMatch[1]!;
  } else if (lower === "gemini-pro-orchestrator") {
    familyHint = "carbon";
  }

  const sortBest = (list: string[]): string[] =>
    [...list].sort((a, b) => {
      const verDiff = geminiVersionScore(b) - geminiVersionScore(a);
      if (verDiff !== 0) return verDiff;
      // Prefer neon > argon > carbon > hydrogen > pro > flash when picking flagship
      const familyRank = (id: string) => {
        const s = id.toLowerCase();
        if (s.includes("-neon")) return 5;
        if (s.includes("-argon")) return 4;
        if (s.includes("-carbon")) return 3;
        if (s.includes("-pro")) return 2;
        if (s.includes("-hydrogen")) return 1;
        return 0;
      };
      const famDiff = familyRank(b) - familyRank(a);
      if (famDiff !== 0) return famDiff;
      return effortTierRank(b, effortLevels) - effortTierRank(a, effortLevels);
    });

  // This choice runs on a paid key, so when the agent asked for a specific
  // effort tier (via the model suffix or the effort setting) keep that tier
  // instead of silently jumping to the most expensive one.
  const requestedEffort = (() => {
    const explicit = preferredEffort?.trim().toLowerCase() ?? "";
    if (explicit && effortLevels.some((level) => level.toLowerCase() === explicit)) return explicit;
    for (const level of effortLevels) {
      if (lower.endsWith(`-${level.toLowerCase()}`)) return level.toLowerCase();
    }
    return "";
  })();
  const pickFrom = (list: string[]): string | null => {
    const sorted = sortBest(list);
    if (requestedEffort) {
      const top = sorted[0];
      if (top) {
        const topBase = stripEffortSuffix(top, effortLevels).toLowerCase();
        const sameTier = sorted.find(
          (id) =>
            stripEffortSuffix(id, effortLevels).toLowerCase() === topBase &&
            id.toLowerCase().endsWith(`-${requestedEffort}`),
        );
        if (sameTier) return sameTier;
      }
    }
    return sorted[0] ?? null;
  };

  if (familyHint) {
    const familyMatches = ids.filter((id) =>
      id.toLowerCase().includes(`-${familyHint}-`) || id.toLowerCase().endsWith(`-${familyHint}`),
    );
    if (familyMatches.length > 0) {
      return pickFrom(familyMatches);
    }
  }

  return pickFrom(ids);
}

/**
 * Command used by entry points Paperclip calls without an agent config
 * (`listModels`, `refreshModels`, `getConfigSchema`, `getQuotaWindows`).
 * `AGY_COMMAND` lets an operator point those at a non-PATH install.
 */
export function defaultAgyCommand(): string {
  return process.env.AGY_COMMAND?.trim() || "agy";
}

export async function listAgyModels(command = defaultAgyCommand()): Promise<AdapterModel[]> {
  try {
    const catalog = await discoverAgyModelCatalog({ command });
    if (catalog.models.length > 1) {
      return catalog.models.map(({ id, label }) => ({ id, label }));
    }
  } catch {
    // Fall through to minimal static fallback.
  }
  return models;
}

export async function refreshAgyModels(command = defaultAgyCommand()): Promise<AdapterModel[]> {
  catalogCache = null;
  try {
    const catalog = await discoverAgyModelCatalog({ command, forceRefresh: true });
    if (catalog.models.length > 1) {
      return catalog.models.map(({ id, label }) => ({ id, label }));
    }
  } catch {
    // Fall through to minimal static fallback.
  }
  return models;
}

export function clearModelCatalogCache(): void {
  catalogCache = null;
}

/**
 * Map a model id to the upstream model provider, for cost attribution.
 * Antigravity fronts several vendors, so the provider is not always Google.
 */
export function inferModelProvider(model: string): string {
  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("claude")) return "anthropic";
  if (normalized.startsWith("gpt") || normalized.startsWith("o1") || normalized.startsWith("o3")) {
    return "openai";
  }
  return "google";
}

/** agy's own user settings file (holds the model picked in the TUI). */
export function defaultAgySettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_SETTINGS_PATH?.trim();
  return override || path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/**
 * agy saves the model by display name with the effort in brackets, e.g.
 * "Gemini 4 Neon (XHigh)". Match it against the live model labels first, then
 * fall back to the id agy's naming implies ("gemini-4-neon-xhigh").
 */
export function agyDisplayNameToModelId(displayName: string, known: AdapterModel[] = models): string {
  const name = displayName.trim();
  if (!name) return "";
  const normalized = name.toLowerCase();
  for (const entry of known) {
    const label = entry.label.replace(/\s*\[[^\]]*\]\s*$/, "").trim().toLowerCase();
    if (label === normalized || entry.id.toLowerCase() === normalized) return entry.id;
  }
  return normalized
    .replace(/[()]/g, " ")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Paperclip `detectModel()`: the model currently selected in agy's settings. */
export async function detectAgyModel(opts?: {
  settingsPath?: string;
}): Promise<{ model: string; provider: string; source: string; candidates?: string[] } | null> {
  const settingsPath = opts?.settingsPath ?? defaultAgySettingsPath();
  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const rec = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const displayName = typeof rec.model === "string" ? rec.model : "";
  const model = agyDisplayNameToModelId(displayName);
  if (!model) return null;
  const candidates = models.filter((m) => m.id !== DEFAULT_AGY_MODEL).map((m) => m.id);
  return {
    model,
    provider: inferModelProvider(model),
    source: settingsPath,
    ...(candidates.length > 0 ? { candidates } : {}),
  };
}
