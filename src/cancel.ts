/**
 * Operator cancellation for Paperclip hosts that pass `ctx.signal`.
 *
 * Paperclip's newer SDK hands adapters a run-scoped AbortSignal and expects
 * them to settle before returning. The process runner from adapter-utils does
 * not take a signal, so the adapter tracks the spawned agy process through
 * `onSpawn` and stops it itself: SIGTERM to the process group, then SIGKILL
 * after the grace period (`taskkill /T`, then `/T /F`, on Windows). Killing agy
 * also closes its requests to the low-cost proxy, which cancels any in-flight
 * Gemini Batch job.
 */

import { execFile } from "node:child_process";

export interface SpawnMeta {
  pid: number;
  processGroupId: number | null;
  startedAt: string;
}

export interface RunCanceller {
  readonly cancelled: boolean;
  /** Wrap the host's onSpawn so the canceller knows which process to stop. */
  onSpawn: (meta: SpawnMeta) => Promise<void>;
  /** Forget the current process once its attempt has finished. */
  clearProcess: () => void;
  dispose: () => void;
}

export interface KillOps {
  kill: (pid: number, signal: NodeJS.Signals) => void;
  taskkill: (pid: number, force: boolean) => void;
  platform: NodeJS.Platform;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const defaultKillOps: KillOps = {
  kill: (pid, signal) => process.kill(pid, signal),
  taskkill: (pid, force) => {
    const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
    execFile("taskkill", args, { windowsHide: true }, () => undefined);
  },
  platform: process.platform,
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

function safeKill(ops: KillOps, target: number, signal: NodeJS.Signals): void {
  try {
    ops.kill(target, signal);
  } catch {
    // ESRCH: already gone.
  }
}

export function createRunCanceller(input: {
  signal?: AbortSignal | null;
  graceSec: number;
  hostOnSpawn?: (meta: SpawnMeta) => Promise<void>;
  onCancel?: () => void;
  ops?: Partial<KillOps>;
}): RunCanceller {
  const ops: KillOps = { ...defaultKillOps, ...(input.ops ?? {}) };
  let current: SpawnMeta | null = null;
  let cancelled = false;
  let escalation: unknown = null;

  const stop = (meta: SpawnMeta) => {
    if (ops.platform === "win32") {
      ops.taskkill(meta.pid, false);
      escalation = ops.setTimeout(() => ops.taskkill(meta.pid, true), Math.max(1, input.graceSec) * 1000);
      return;
    }
    const target = meta.processGroupId ? -meta.processGroupId : meta.pid;
    safeKill(ops, target, "SIGTERM");
    escalation = ops.setTimeout(() => safeKill(ops, target, "SIGKILL"), Math.max(1, input.graceSec) * 1000);
  };

  const onAbort = () => {
    if (cancelled) return;
    cancelled = true;
    input.onCancel?.();
    if (current) stop(current);
  };

  const signal = input.signal ?? null;
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    get cancelled() {
      return cancelled;
    },
    onSpawn: async (meta) => {
      current = meta;
      if (cancelled) stop(meta);
      await input.hostOnSpawn?.(meta);
    },
    clearProcess: () => {
      current = null;
    },
    dispose: () => {
      signal?.removeEventListener("abort", onAbort);
      if (escalation !== null) ops.clearTimeout(escalation);
      escalation = null;
    },
  };
}
