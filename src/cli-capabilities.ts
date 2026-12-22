/**
 * Dynamic Antigravity CLI (`agy`) capability discovery.
 *
 * Parses `agy --version` and `agy --help` so the adapter's UI dropdowns,
 * argument validation, and effort-suffix detection stay automatically in sync
 * whenever `agy` adds new reasoning effort tiers, execution modes, or flags.
 */

import { execAgyFile, getLastAgyProbeFailure } from "./exec.js";

export interface AgyCliCapabilities {
  version: string | null;
  effortLevels: string[];
  modes: string[];
  flags: Set<string>;
  fetchedAt: number;
  /**
   * Why probing failed, when it did. The capability lists then hold built-in
   * defaults rather than what the installed agy supports.
   */
  probeError: string | null;
}

export const DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_AGY_MODES = ["accept-edits", "auto", "plan"] as const;

const CAPABILITIES_TTL_MS = 5 * 60 * 1000;
const capabilityCache = new Map<string, AgyCliCapabilities>();
const agentListCache = new Map<string, { names: string[]; fetchedAt: number }>();

function uniqueLowercase(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const val = raw.trim().toLowerCase();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

/**
 * Parse `agy --help` output into supported effort levels, execution modes, and
 * CLI flag names.
 */
export function parseAgyHelpOutput(helpText: string): {
  effortLevels: string[];
  modes: string[];
  flags: Set<string>;
} {
  const flags = new Set<string>();
  for (const match of helpText.matchAll(/(?:^|\s)(--[a-z][a-z0-9-]*)/gi)) {
    flags.add(match[1]!.toLowerCase());
  }

  let effortLevels: string[] = [...DEFAULT_EFFORT_LEVELS];
  const effortMatch = helpText.match(
    /--effort\b[^\n]*\(([a-z0-9_-]+(?:\s*[|,]\s*[a-z0-9_-]+)+)\)/i,
  );
  if (effortMatch) {
    const parsed = uniqueLowercase(effortMatch[1]!.split(/\s*[|,]\s*/));
    if (parsed.length > 0) effortLevels = parsed;
  }

  let modes: string[] = [...DEFAULT_AGY_MODES];
  const modeMatch = helpText.match(
    /--mode\b[^\n]*\(([a-z0-9_-]+(?:\s*[|,]\s*[a-z0-9_-]+)+)\)/i,
  );
  if (modeMatch) {
    const parsed = uniqueLowercase(modeMatch[1]!.split(/\s*[|,]\s*/));
    if (parsed.length > 0) modes = parsed;
  }

  return { effortLevels, modes, flags };
}

/** Format an effort id like `"xhigh"` into a UI label like `"XHigh"`. */
export function formatEffortLabel(level: string): string {
  const lower = level.trim().toLowerCase();
  if (lower === "xhigh") return "XHigh";
  if (lower.length === 0) return "";
  return lower[0]!.toUpperCase() + lower.slice(1);
}

/** Format a CLI mode like `"accept-edits"` into a UI label like `"Accept edits"`. */
export function formatModeLabel(mode: string): string {
  const cleaned = mode.trim().replace(/[-_]+/g, " ");
  if (!cleaned) return "";
  return cleaned[0]!.toUpperCase() + cleaned.slice(1);
}

/**
 * Strip a trailing effort suffix (derived from the live `effortLevels` list)
 * from an `agy` model id to recover its Gemini API base model id, e.g.
 * `"gemini-4-neon-xhigh"` -> `"gemini-4-neon"`.
 */
export function stripEffortSuffix(
  model: string,
  effortLevels: readonly string[] = DEFAULT_EFFORT_LEVELS,
): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  const escaped = effortLevels
    .map((level) => level.trim().toLowerCase())
    .filter(Boolean)
    .map((level) => level.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return trimmed;
  const re = new RegExp(`-(?:${escaped.join("|")})$`, "i");
  return trimmed.replace(re, "");
}

async function safeExecFile(
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string } | null> {
  try {
    return await execAgyFile(file, args, options);
  } catch {
    return null;
  }
}

/**
 * Probe `agy --version` and `agy --help`, caching per command with a 5-minute TTL.
 */
export async function getAgyCliCapabilities(
  command = process.env.AGY_COMMAND?.trim() || "agy",
  opts?: { forceRefresh?: boolean; env?: NodeJS.ProcessEnv },
): Promise<AgyCliCapabilities> {
  const key = command.trim() || "agy";
  const now = Date.now();
  const cached = capabilityCache.get(key);
  if (!opts?.forceRefresh && cached && now - cached.fetchedAt < CAPABILITIES_TTL_MS) {
    return cached;
  }

  // `--version` / `--help` never need credentials; keep the API key out.
  const childEnv: NodeJS.ProcessEnv = { ...(opts?.env ?? process.env) };
  delete childEnv.GEMINI_API_KEY;
  const [verResult, helpResult] = await Promise.all([
    safeExecFile(key, ["--version"], { env: childEnv, timeout: 10_000 }),
    safeExecFile(key, ["--help"], { env: childEnv, timeout: 10_000, maxBuffer: 1024 * 1024 }),
  ]);

  const version = verResult ? verResult.stdout.trim().split(/\r?\n/)[0]?.trim() || null : null;
  const helpText = helpResult ? `${helpResult.stdout}\n${helpResult.stderr}` : "";

  const parsed = helpText ? parseAgyHelpOutput(helpText) : {
    effortLevels: [...DEFAULT_EFFORT_LEVELS],
    modes: [...DEFAULT_AGY_MODES],
    flags: new Set<string>(),
  };

  const result: AgyCliCapabilities = {
    version,
    effortLevels: parsed.effortLevels,
    modes: parsed.modes,
    flags: parsed.flags,
    fetchedAt: now,
    probeError: verResult && helpResult ? null : getLastAgyProbeFailure(key) ?? "agy could not be probed",
  };
  capabilityCache.set(key, result);
  return result;
}

export function clearCliCapabilitiesCache(): void {
  capabilityCache.clear();
  agentListCache.clear();
}

function parseAgyVersion(text: string): number[] | null {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

/** Negative when `a` is older than `b`, 0 when equal, null when either has no x.y.z version. */
export function compareAgyVersions(a: string, b: string): number | null {
  const left = parseAgyVersion(a);
  const right = parseAgyVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return 0;
}

/** First agy that follows Windows directory junctions in its own skills folder. */
export const AGY_JUNCTION_SKILLS_VERSION = "1.6.2";

/**
 * Why this agy version will not see skills in the shared folder
 * (`skillsScope: "global"`), or null when it will (or the version is unknown).
 * On Windows the adapter links them there with directory junctions, which agy
 * silently skipped before 1.6.2 according to its changelog. Per-agent skills
 * are copied, so the version does not matter for them.
 */
export function describeAgyVersionProblem(
  version: string | null,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32" || !version) return null;
  const order = compareAgyVersions(version, AGY_JUNCTION_SKILLS_VERSION);
  if (order === null || order >= 0) return null;
  return (
    `agy ${version} is older than ${AGY_JUNCTION_SKILLS_VERSION}. On Windows it silently skips linked skills, and ` +
    'skillsScope "global" installs Paperclip skills as links, so the agent does not see them.'
  );
}

/**
 * Parse `agy agents`: one agent name per line, nothing at all when there are
 * none. A line with spaces is a message, not a name.
 */
export function parseAgyAgentsOutput(stdout: string): string[] {
  const names = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\S+$/.test(line));
  return [...new Set(names)];
}

/**
 * The custom agents agy knows outside any workspace (from `~/.gemini/config`
 * and plugins), for the settings form. Cached like the other CLI probes.
 */
export async function listAgyAgents(command: string): Promise<string[]> {
  const cached = agentListCache.get(command);
  if (cached && Date.now() - cached.fetchedAt < CAPABILITIES_TTL_MS) return cached.names;
  // Listing agents never needs credentials; keep the API key out.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GEMINI_API_KEY;
  const result = await safeExecFile(command, ["agents"], { env, timeout: 10_000 });
  const names = result ? parseAgyAgentsOutput(result.stdout) : [];
  agentListCache.set(command, { names, fetchedAt: Date.now() });
  return names;
}
