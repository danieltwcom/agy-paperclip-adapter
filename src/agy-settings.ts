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

function parseSettingsObject(text: string): Record<string, unknown> {
  try {
    // agy accepts files saved with a byte order mark (Notepad, PowerShell).
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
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
 * (`useG1Credits`, shown as "Use AI Credits" in agy's `/config`). A run's own
 * `--settings`, which is inline JSON or a file path, wins over settings.json.
 */
export async function usesAiCredits(opts: {
  extraArgs: readonly string[];
  settingsPath?: string;
}): Promise<boolean> {
  const inline = findSettingsValue(opts.extraArgs)?.trim() ?? "";
  if (inline) {
    const override = inline.startsWith("{") ? parseSettingsObject(inline) : await readAgySettingsFile(inline);
    if (typeof override.useG1Credits === "boolean") return override.useG1Credits;
  }
  return (await readAgySettingsFile(opts.settingsPath)).useG1Credits === true;
}
