/**
 * Paperclip runtime MCP passthrough.
 *
 * Paperclip hands each run its MCP servers through `ctx.runtimeMcp.getServers()`
 * (name, Streamable HTTP url, bearer token). agy reads per-workspace MCP servers
 * from `<workspace>/.agents/mcp_config.json` under every `--add-dir` root, so the
 * adapter writes a run-scoped config into its own state directory (never into
 * the user's repo), adds that directory with `--add-dir`, and deletes it when
 * the run ends because the file holds bearer tokens.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface PaperclipMcpServer {
  name: string;
  url: string;
  token: string;
}

export interface AgyMcpServerEntry {
  serverUrl: string;
  headers?: Record<string, string>;
}

export interface AgyMcpConfig {
  mcpServers: Record<string, AgyMcpServerEntry>;
}

/** Runs whose MCP dir is older than this are treated as crashed and swept. */
export const STALE_MCP_RUN_DIR_MS = 24 * 60 * 60 * 1000;

export function defaultMcpRunsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_PAPERCLIP_STATE_DIR?.trim();
  return path.join(override || path.join(os.homedir(), ".agy-paperclip"), "mcp-runs");
}

/** agy server names: keep letters, digits, `-` and `_`. */
export function sanitizeMcpServerName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "paperclip";
}

/** Read servers from a Paperclip runtime MCP accessor, tolerating hosts without it. */
export function readRuntimeMcpServers(runtimeMcp: unknown): PaperclipMcpServer[] {
  const accessor = runtimeMcp as { getServers?: () => unknown } | null | undefined;
  if (!accessor || typeof accessor.getServers !== "function") return [];
  let raw: unknown;
  try {
    raw = accessor.getServers();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: PaperclipMcpServer[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({
      name: typeof rec.name === "string" ? rec.name : "paperclip",
      url,
      token: typeof rec.token === "string" ? rec.token : "",
    });
  }
  return out;
}

export function buildAgyMcpConfig(servers: PaperclipMcpServer[]): AgyMcpConfig {
  const mcpServers: Record<string, AgyMcpServerEntry> = {};
  for (const server of servers) {
    const base = sanitizeMcpServerName(server.name);
    let name = base;
    for (let i = 2; mcpServers[name]; i += 1) name = `${base}-${i}`;
    mcpServers[name] = {
      serverUrl: server.url,
      ...(server.token ? { headers: { Authorization: `Bearer ${server.token}` } } : {}),
    };
  }
  return { mcpServers };
}

export interface RunMcpConfigLease {
  /** Directory to pass with `--add-dir`. */
  addDir: string;
  filePath: string;
  /** Servers currently in the file (shrinks after `dropServers`). */
  serverNames: string[];
  /** Rewrite the file without these servers, e.g. after agy rejected one. */
  dropServers: (names: string[]) => Promise<void>;
  cleanup: () => Promise<void>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Servers that agy's own diagnostics blame for a failed run: a line that names
 * the server and also talks about MCP, a tool or a schema and reads as an
 * error. agy refuses to start a run when one MCP tool's schema is invalid, so
 * one bad connector would otherwise fail every run of the agent.
 */
export function findRejectedMcpServers(serverNames: string[], diagnosticText: string): string[] {
  const lines = diagnosticText
    .split(/\r?\n/)
    .filter((line) => /\bmcp\b|\bschema\b|\btools?\b/i.test(line))
    .filter((line) => /error|invalid|reject|fail|unsupported|not\s+allowed|cannot|could\s+not/i.test(line));
  if (lines.length === 0) return [];
  return serverNames.filter((name) => {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(name)}([^A-Za-z0-9_-]|$)`, "i");
    return lines.some((line) => re.test(line));
  });
}

async function sweepStaleRunDirs(root: string, now: number): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (entry) => {
      const dir = path.join(root, entry);
      try {
        const stats = await fs.stat(dir);
        if (stats.isDirectory() && now - stats.mtimeMs > STALE_MCP_RUN_DIR_MS) {
          await fs.rm(dir, { recursive: true, force: true });
        }
      } catch {
        // Best effort: another run may be removing it.
      }
    }),
  );
}

/**
 * Write a run-scoped `.agents/mcp_config.json` (owner-only) and return a lease
 * whose `cleanup()` removes it. Returns null when there are no servers.
 */
export async function prepareRunMcpConfig(input: {
  runId: string;
  servers: PaperclipMcpServer[];
  root?: string;
  now?: number;
}): Promise<RunMcpConfigLease | null> {
  if (input.servers.length === 0) return null;
  const root = input.root ?? defaultMcpRunsRoot();
  await sweepStaleRunDirs(root, input.now ?? Date.now());
  const runDir = path.join(root, input.runId.replace(/[^A-Za-z0-9_-]+/g, "_") || "run");
  const agentsDir = path.join(runDir, ".agents");
  await fs.mkdir(agentsDir, { recursive: true, mode: 0o700 });
  const config = buildAgyMcpConfig(input.servers);
  const filePath = path.join(agentsDir, "mcp_config.json");
  await fs.writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // writeFile keeps an existing file's mode, so tighten it explicitly.
  await fs.chmod(filePath, 0o600).catch(() => undefined);
  const lease: RunMcpConfigLease = {
    addDir: runDir,
    filePath,
    serverNames: Object.keys(config.mcpServers),
    dropServers: async (names: string[]) => {
      for (const name of names) delete config.mcpServers[name];
      await fs.writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      lease.serverNames = Object.keys(config.mcpServers);
    },
    cleanup: async () => {
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  return lease;
}
