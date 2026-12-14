/**
 * Operator-configured cost estimates for Gemini API key runs.
 *
 * Gemini API prices change and differ by model, so the adapter ships no price
 * table of its own. When `apiPricing` is set in `~/.agy-paperclip/config.json`
 * (or per-agent `apiPricing`), API-key runs report an estimated `costUsd` with
 * `costStatus: "estimated"` and `pricingProvenance.source: "operator"`. Without
 * a matching rate the cost stays unset, and Paperclip's own rate card applies.
 *
 * Google-account runs bill against the plan, so they never get a cost here.
 */

import type { UsageSummary } from "@paperclipai/adapter-utils";

export interface AgyApiRate {
  /** USD per million input tokens. */
  inputPerMTokUsd: number;
  /** USD per million output tokens. */
  outputPerMTokUsd: number;
  /** USD per million cached input tokens. Defaults to the input rate. */
  cachedInputPerMTokUsd?: number;
}

export type AgyApiPricingTable = Record<string, AgyApiRate>;

/** Batch and Flex are both billed at half the standard rate. */
export const DISCOUNTED_SERVICE_TIERS: ReadonlySet<string> = new Set(["batch", "flex"]);
const DISCOUNT_FACTOR = 0.5;

function toRate(raw: unknown): AgyApiRate | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const num = (value: unknown): number | null => {
    const n = typeof value === "string" ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
  };
  const input = num(rec.inputPerMTokUsd);
  const output = num(rec.outputPerMTokUsd);
  if (input === null || output === null) return null;
  const cached = num(rec.cachedInputPerMTokUsd);
  return {
    inputPerMTokUsd: input,
    outputPerMTokUsd: output,
    ...(cached !== null ? { cachedInputPerMTokUsd: cached } : {}),
  };
}

/** Parse a raw `apiPricing` object, dropping entries that are not valid rates. */
export function parseApiPricingTable(raw: unknown): { table: AgyApiPricingTable; invalid: string[] } {
  const table: AgyApiPricingTable = {};
  const invalid: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { table, invalid };
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    const rate = toRate(value);
    if (rate) table[model.trim().toLowerCase()] = rate;
    else invalid.push(model);
  }
  return { table, invalid };
}

/**
 * Find the rate for a model id: exact match first, then the longest table key
 * that is a prefix of the model id (so `gemini-4-neon` covers `gemini-4-neon-high`).
 */
export function resolveApiRate(
  model: string | null | undefined,
  table: AgyApiPricingTable,
): { key: string; rate: AgyApiRate } | null {
  const id = (model ?? "").trim().toLowerCase().replace(/^models\//, "");
  if (!id) return null;
  const exact = table[id];
  if (exact) return { key: id, rate: exact };
  let best: { key: string; rate: AgyApiRate } | null = null;
  for (const [key, rate] of Object.entries(table)) {
    if (id.startsWith(key) && (best === null || key.length > best.key.length)) best = { key, rate };
  }
  return best;
}

function centsPerMillion(usdPerMTok: number, factor: number): string {
  return String(Math.round(usdPerMTok * factor * 100 * 10_000) / 10_000);
}

export interface AgyCostEstimate {
  costUsd: number;
  costStatus: "estimated";
  pricingProvenance: {
    source: "operator";
    evidence: string;
    inputCentsPerMillion: string;
    cachedInputCentsPerMillion: string;
    outputCentsPerMillion: string;
    serviceTier?: string;
  };
}

/**
 * Estimate the cost of one API-key run. agy reports cache reads separately
 * from `input_tokens` (a cache read count larger than the input count is
 * normal), so cached tokens are billed on top at the cached rate.
 */
export function estimateApiCost(input: {
  usage: UsageSummary | undefined;
  model: string | null | undefined;
  table: AgyApiPricingTable;
  serviceTier?: string | null;
}): AgyCostEstimate | null {
  if (!input.usage) return null;
  const match = resolveApiRate(input.model, input.table);
  if (!match) return null;
  const { rate } = match;
  const factor = input.serviceTier && DISCOUNTED_SERVICE_TIERS.has(input.serviceTier) ? DISCOUNT_FACTOR : 1;
  const cachedRate = rate.cachedInputPerMTokUsd ?? rate.inputPerMTokUsd;
  const cached = Math.max(0, input.usage.cachedInputTokens ?? 0);
  const costUsd =
    ((input.usage.inputTokens * rate.inputPerMTokUsd + cached * cachedRate + input.usage.outputTokens * rate.outputPerMTokUsd) /
      1_000_000) *
    factor;
  return {
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    costStatus: "estimated",
    pricingProvenance: {
      source: "operator",
      evidence: `apiPricing["${match.key}"]${factor !== 1 ? ` x${factor} (${input.serviceTier})` : ""}`,
      inputCentsPerMillion: centsPerMillion(rate.inputPerMTokUsd, factor),
      cachedInputCentsPerMillion: centsPerMillion(cachedRate, factor),
      outputCentsPerMillion: centsPerMillion(rate.outputPerMTokUsd, factor),
      ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    },
  };
}
