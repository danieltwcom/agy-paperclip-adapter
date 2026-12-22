/**
 * Read-only access to agy's own settings: `settings.json` plus the `--settings`
 * argument that overrides it for one run. The adapter never writes either.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** agy's own user settings file (holds the model picked in the TUI). */
export function defaultAgySettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_SETTINGS_PATH?.trim();
  return override || path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseSettingsObject(text: string): Record<string, unknown> {
  try {
    // agy accepts files saved with a byte order mark (Notepad, PowerShell).
    return asObject(JSON.parse(text.replace(/^\uFEFF/, ""))) ?? {};
  } catch {
    return {};
  }
}

/** Parse an agy settings file. A missing or invalid file reads as `{}`. */
export async function readAgySettingsFile(
  filePath: string = defaultAgySettingsPath(),
): Promise<Record<string, unknown>> {
  try {
    return parseSettingsObject(await fs.readFile(filePath, "utf8"));
  } catch {
    return {};
  }
}

/** The value of `--settings` in an argument list (the last one wins), or null. */
function findSettingsValue(args: readonly string[]): string | null {
  let value: string | null = null;
  args.forEach((arg, i) => {
    if (arg === "--settings") value = args[i + 1] ?? null;
    else if (arg.startsWith("--settings=")) value = arg.slice("--settings=".length);
  });
  return value;
}

/**
 * Whether agy will use purchased AI credits once the plan quota is used up
 * (`useG1Credits`, shown as "Use AI Credits" in agy's `/config`). The agent's
 * extra settings win over settings.json, and so does a `--settings` argument
 * (inline JSON or a file path).
 */
export async function usesAiCredits(opts: {
  extraArgs: readonly string[];
  agySettings?: Record<string, unknown>;
  settingsPath?: string;
}): Promise<boolean> {
  if (typeof opts.agySettings?.useG1Credits === "boolean") return opts.agySettings.useG1Credits;
  const inline = findSettingsValue(opts.extraArgs)?.trim() ?? "";
  if (inline) {
    const override = inline.startsWith("{") ? parseSettingsObject(inline) : await readAgySettingsFile(inline);
    if (typeof override.useG1Credits === "boolean") return override.useG1Credits;
  }
  return (await readAgySettingsFile(opts.settingsPath)).useG1Credits === true;
}

/**
 * Parse the per-agent `agySettings` field: JSON text from the settings form, or
 * an object from the API. A value that cannot be read is an error rather than
 * an empty setting, because it may hold deny rules.
 */
export function parseAgySettings(raw: unknown): { settings: Record<string, unknown>; error: string | null } {
  let value = raw;
  if (typeof raw === "string") {
    if (raw.trim() === "") return { settings: {}, error: null };
    try {
      value = JSON.parse(raw);
    } catch (err) {
      return { settings: {}, error: `not a JSON object: ${err instanceof Error ? err.message : String(err)}` };
    }
  } else if (raw === undefined || raw === null) {
    return { settings: {}, error: null };
  }
  const settings = asObject(value);
  return settings ? { settings, error: null } : { settings: {}, error: "not a JSON object" };
}

/**
 * Prepare the extra settings for `--settings`. There, a `permissions` object
 * replaces the saved one as a whole (checked on agy 1.6.2), which would drop the
 * operator's deny rules without a word. Those are added back.
 */
export function mergeAgySettings(
  settings: Record<string, unknown>,
  saved: Record<string, unknown>,
): Record<string, unknown> {
  const own = asObject(settings.permissions);
  const savedDeny = asObject(saved.permissions)?.deny;
  if (!own || !Array.isArray(savedDeny) || savedDeny.length === 0) return settings;
  // agy rejects a malformed list with a clear message, so leave it to agy.
  if (own.deny !== undefined && !Array.isArray(own.deny)) return settings;
  const deny = [...new Set([...savedDeny, ...((own.deny as unknown[] | undefined) ?? [])])];
  return { ...settings, permissions: { ...own, deny } };
}
