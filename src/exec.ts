/**
 * Probe-process helper for short `agy` invocations (`--version`, `--help`,
 * `models`, `usage`).
 *
 * `child_process.execFile` without a shell can only start real executables.
 * On Windows that excludes `.cmd` / `.bat` shims (Node refuses them with
 * EINVAL, or reports ENOENT because PATH lookup only tries `.com` / `.exe`).
 * Before this helper every probe swallowed that error, so a shim-installed agy
 * silently fell back to built-in model lists, effort levels and "quota
 * unknown". This helper:
 *
 *   1. tries a plain `execFile` first (the native `.exe` path stays unchanged),
 *   2. on Windows, retries through `cmd.exe` with cross-spawn-style escaping
 *      when the command is a shim or could not be started directly,
 *   3. remembers one human-readable failure per command so callers such as
 *      `testEnvironment` can surface it instead of failing silently.
 */

import { execFile, type ExecFileOptions } from "node:child_process";
import path from "node:path";

/**
 * execFile that closes the child's stdin immediately. Probes never send input,
 * and a child that reads stdin (as some shims and wrappers do) would otherwise
 * block until the timeout kills it.
 */
function execFileAsync(
  file: string,
  args: string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end();
  });
}

export interface ExecAgyOptions {
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  cwd?: string;
}

export interface ExecAgyResult {
  stdout: string;
  stderr: string;
}

const lastProbeFailure = new Map<string, string>();

/** Last probe failure recorded for `command`, if its most recent probe failed. */
export function getLastAgyProbeFailure(command: string): string | null {
  return lastProbeFailure.get(command.trim() || "agy") ?? null;
}

export function clearAgyProbeFailures(): void {
  lastProbeFailure.clear();
}

const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

/** Escape the command (program) part for cmd.exe. */
function escapeCmdCommand(arg: string): string {
  return arg.replace(CMD_META_CHARS, "^$1");
}

/**
 * Escape one argument for `cmd.exe /d /s /c "<line>"`, following the
 * algorithm cross-spawn uses: first quote for the MSVC argv parser the target
 * program uses, then caret-escape cmd metacharacters. Batch-file shims parse
 * their arguments twice, so their metacharacters are escaped twice.
 */
export function escapeCmdArgument(arg: string, doubleEscape: boolean): string {
  let escaped = `${arg}`;
  escaped = escaped.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  escaped = escaped.replace(/(?=(\\+?)?)\1$/, "$1$1");
  escaped = `"${escaped}"`;
  escaped = escaped.replace(CMD_META_CHARS, "^$1");
  if (doubleEscape) escaped = escaped.replace(CMD_META_CHARS, "^$1");
  return escaped;
}

function isWindowsShim(command: string): boolean {
  return /\.(?:cmd|bat)$/i.test(command);
}

function shouldRetryViaShell(err: unknown, command: string): boolean {
  if (process.platform !== "win32") return false;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "EINVAL" || code === "ENOENT") return true;
  return isWindowsShim(command);
}

async function execViaCmd(
  command: string,
  args: string[],
  options: ExecFileOptions,
): Promise<ExecAgyResult> {
  // Without an extension the resolved target is unknown; assume it may be a
  // shim, since double-escaping is harmless for the plain-word args we send.
  const doubleEscape = isWindowsShim(command) || path.extname(command) === "";
  const line = [
    escapeCmdCommand(path.normalize(command)),
    ...args.map((arg) => escapeCmdArgument(arg, doubleEscape)),
  ].join(" ");
  const comspec = process.env.ComSpec || "cmd.exe";
  const { stdout, stderr } = await execFileAsync(comspec, ["/d", "/s", "/c", `"${line}"`], {
    ...options,
    windowsVerbatimArguments: true,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

/**
 * Run a short-lived `agy` probe. Resolves with stdout/stderr or rejects with
 * the underlying error; the failure is also recorded for diagnostics.
 */
export async function execAgyFile(
  command: string,
  args: string[],
  opts: ExecAgyOptions = {},
): Promise<ExecAgyResult> {
  const key = command.trim() || "agy";
  const options: ExecFileOptions = {
    env: opts.env ?? process.env,
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer ?? 1024 * 1024,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    windowsHide: true,
  };
  try {
    let result: ExecAgyResult;
    if (process.platform === "win32" && isWindowsShim(key)) {
      result = await execViaCmd(key, args, options);
    } else {
      try {
        const { stdout, stderr } = await execFileAsync(key, args, options);
        result = { stdout: String(stdout), stderr: String(stderr) };
      } catch (err) {
        if (!shouldRetryViaShell(err, key)) throw err;
        result = await execViaCmd(key, args, options);
      }
    }
    lastProbeFailure.delete(key);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastProbeFailure.set(key, `\`${key} ${args.join(" ")}\` failed: ${message}`);
    throw err;
  }
}
