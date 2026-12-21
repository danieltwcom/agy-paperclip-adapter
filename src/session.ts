/**
 * Session codec for agy conversations.
 *
 * Paperclip persists whatever `sessionParams` the adapter returns and hands it
 * back on the next heartbeat. The stored shape is:
 *
 *   { conversationId: string, cwd: string, workspaceId?, repoUrl?, repoRef?,
 *     authMode?, swarmActive?, instructionsHash?, remoteExecution?: object }
 *
 * `cwd` is part of the identity because an agy conversation is bound to the
 * directory it was created in; resuming it elsewhere would give the model a
 * transcript describing files that are not there.
 */

import type { AdapterSessionCodec, AdapterSessionManagement } from "@paperclipai/adapter-utils";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Read a conversation id out of stored params, tolerating both this adapter's
 * `conversationId` key and the generic `sessionId` key that older Paperclip
 * rows (and the legacy single-session view) use.
 */
const STRING_KEYS = [
  "cwd",
  "workspaceId",
  "repoUrl",
  "repoRef",
  "authMode",
  "swarmActive",
  "instructionsHash",
] as const;

/**
 * Object-valued keys kept verbatim. `remoteExecution` is the execution-target
 * identity `execute` compares before resuming; dropping it (as a string-only
 * allowlist did) made every remote resume compare against `{}`.
 */
// conversationUsage: agy's running usage total for the conversation after the
// last run, used to turn the next resumed run's cumulative total into a per-run
// figure.
// conversationTotals: agy's running num_turns / duration_seconds for the
// conversation, used the same way for per-run turns and duration.
const OBJECT_KEYS = ["remoteExecution", "conversationUsage", "conversationTotals"] as const;

function copyKnownKeys(from: Record<string, unknown>, to: Record<string, unknown>): void {
  for (const key of STRING_KEYS) {
    const value = asTrimmedString(from[key]);
    if (value.length > 0) to[key] = value;
  }
  for (const key of OBJECT_KEYS) {
    const value = asRecord(from[key]);
    if (value && Object.keys(value).length > 0) to[key] = { ...value };
  }
}

function readConversationId(params: Record<string, unknown>): string {
  return asTrimmedString(params.conversationId) || asTrimmedString(params.sessionId);
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown): Record<string, unknown> | null {
    // A bare string is the legacy single-session representation.
    if (typeof raw === "string") {
      const conversationId = raw.trim();
      return conversationId.length > 0 ? { conversationId } : null;
    }
    const record = asRecord(raw);
    if (!record) return null;
    const conversationId = readConversationId(record);
    if (conversationId.length === 0) return null;
    const params: Record<string, unknown> = { conversationId };
    copyKnownKeys(record, params);
    return params;
  },

  serialize(params: Record<string, unknown> | null): Record<string, unknown> | null {
    if (!params) return null;
    const conversationId = readConversationId(params);
    if (conversationId.length === 0) return null;
    const serialized: Record<string, unknown> = { conversationId };
    copyKnownKeys(params, serialized);
    return serialized;
  },

  getDisplayId(params: Record<string, unknown> | null): string | null {
    if (!params) return null;
    const conversationId = readConversationId(params);
    return conversationId.length > 0 ? conversationId : null;
  },
};

/**
 * agy resumes conversations natively and auto-compacts long ones (the
 * threshold follows the model's context window, or AGY_CLI_AUTO_COMPACT_OVERRIDE
 * when set through the agent's `env`). Its print-mode behaviour on very long
 * conversations has not been verified here, so `nativeContextManagement`
 * stays "unknown" and Paperclip keeps its threshold-based session rotation as
 * a backstop. These are the same defaults Paperclip applies to the
 * gemini_local lane this replaces.
 */
export const sessionManagement: AdapterSessionManagement = {
  supportsSessionResume: true,
  nativeContextManagement: "unknown",
  defaultSessionCompaction: {
    enabled: true,
    maxSessionRuns: 200,
    maxRawInputTokens: 2_000_000,
    maxSessionAgeHours: 72,
  },
};
