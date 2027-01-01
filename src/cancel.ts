/**
 * Operator cancellation for Paperclip hosts that pass `ctx.signal`.
 *
 * Paperclip's newer SDK hands adapters a run-scoped AbortSignal and expects
 * them to settle before returning. The process runner from adapter-utils does
 * not take a signal, so the adapter tracks the spawned agy process through
 * `onSpawn` and stops it itself: SIGTERM to the process group, then SIGKILL
 * after the grace period (`taskkill /T`, then `/T /F`, on Windows).
 *
 * A host that passes a signal leaves the stop to the adapter, so it also needs
 * the adapter's word that agy is gone (`resultJson.executionCancellation`).
 * Without it Paperclip answers 409 to the request that caused the stop, and an
 * agent that hands its task to someone else loses the handover.
 */

import { execFile } from "node:child_process";

export interface SpawnMeta {
  pid: number;
  processGroupId: number | null;
  startedAt: string;
}

/** Paperclip's receipt for a confirmed stop. */
export interface StopReceipt {
  state: "acknowledged";
  acknowledgedAt: string;
  /** True when agy had to be killed after the grace period. */
  forced: boolean;
}

export interface RunCanceller {
  readonly cancelled: boolean;
  /** Wrap the host's onSpawn so the canceller knows which process to stop. */
  onSpawn: (meta: SpawnMeta) => Promise<void>;
  /** Forget the current process once its attempt has finished. */
  clearProcess: () => void;
  /** Wait for a cancelled agy to be gone. Null when that can't be confirmed. */
  confirmStopped: () => Promise<StopReceipt | null>;
  dispose: () => void;
}

export interface KillOps {
  kill: (pid: number, signal: NodeJS.Signals) => void;
  taskkill: (pid: number, force: boolean) => void;
  /** Whether the process (or, for a negative id, its group) still exists. */
  isAlive: (target: number) => boolean;
  platform: NodeJS.Platform;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/** How often and how long past the grace period to look for a stopped agy. */
const STOP_POLL_MS = 50;
const STOP_CONFIRM_MARGIN_MS = 2_000;

const defaultKillOps: KillOps = {
  kill: (pid, signal) => process.kill(pid, signal),
  taskkill: (pid, force) => {
    const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
    execFile("taskkill", args, { windowsHide: true }, () => undefined);
  },
  isAlive: (target) => {
    try {
      process.kill(target, 0);
      return true;
    } catch (err) {
      // Anything but "no such process" (EPERM, say) means it may still run.
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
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
  let stopping: SpawnMeta | null = null;
  let cancelled = false;
  let forced = false;
  let escalation: unknown = null;
  const graceMs = Math.max(1, input.graceSec) * 1000;

  const targetOf = (meta: SpawnMeta) =>
    ops.platform !== "win32" && meta.processGroupId ? -meta.processGroupId : meta.pid;

  const stop = (meta: SpawnMeta) => {
    stopping = meta;
    const target = targetOf(meta);
    const send = (force: boolean) => {
      if (ops.platform === "win32") ops.taskkill(meta.pid, force);
      else safeKill(ops, target, force ? "SIGKILL" : "SIGTERM");
    };
    send(false);
    escalation = ops.setTimeout(() => {
      forced = ops.isAlive(target);
      send(true);
    }, graceMs);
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
    confirmStopped: async () => {
      if (!cancelled) return null;
      if (stopping) {
        const target = targetOf(stopping);
        const deadline = Date.now() + graceMs + STOP_CONFIRM_MARGIN_MS;
        while (ops.isAlive(target)) {
          if (Date.now() >= deadline) return null;
          await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
        }
      }
      return { state: "acknowledged", acknowledgedAt: new Date().toISOString(), forced };
    },
    dispose: () => {
      signal?.removeEventListener("abort", onAbort);
      if (escalation !== null) ops.clearTimeout(escalation);
      escalation = null;
    },
  };
}
