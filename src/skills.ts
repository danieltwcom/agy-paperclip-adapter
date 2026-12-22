/**
 * Skill delivery for agy.
 *
 * agy has a first-class skill loader with the same on-disk shape as Claude Code
 * (`<name>/SKILL.md` with `name` / `description` frontmatter), so Paperclip
 * skills need no transformation — only to land in a directory agy actually
 * scans. Which directories those are was established by probing agy 1.1.28 with
 * uniquely-tokened skills and asking the model to enumerate/use them:
 *
 *   scanned      ~/.gemini/config/skills/<name>/SKILL.md
 *   scanned      <any --add-dir root>/.agents/skills/<name>/SKILL.md
 *   NOT scanned  ~/.gemini/skills/<name>/SKILL.md (current agy does scan it)
 *   NOT scanned  <workspace>/.claude/skills, <workspace>/.gemini/skills
 *
 * `~/.gemini/skills` is where the deprecated `gemini_local` lane linked
 * Paperclip's skills. agy 1.1.28 ignored it, so a skill "synced" there was
 * silently invisible; current agy loads it for every agent on the host. Either
 * way it is wrong for per-agent skills, so nothing here may ever target it.
 *
 * That `--add-dir` roots each contribute their own `.agents/skills` is what
 * makes per-agent isolation possible: the adapter already passes
 * `--add-dir <cwd>` to bind the workspace (see args.ts), and a *second*
 * `--add-dir` pointed at a Paperclip-owned directory delivers skills without
 * writing into the user's repository and without a host-wide shared root.
 *
 * Symlinked skill directories resolve correctly inside a scanned root, so sync
 * links rather than copies — the agent always reads the live skill version and
 * `buildPersistentSkillSnapshot` can detect drift by comparing link targets.
 * On Windows the links are directory junctions, which agy silently skipped
 * before 1.6.2 (see describeAgyVersionProblem in cli-capabilities.ts).
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  asString,
  buildPersistentSkillSnapshot,
  ensurePaperclipSkillSymlink,
  isPaperclipSkillSourceMissing,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  type InstalledSkillTarget,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";

import { ADAPTER_TYPE } from "./constants.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** Path segment agy scans for skills beneath every `--add-dir` root. */
export const AGY_WORKSPACE_SKILL_SUBPATH = path.join(".agents", "skills");

/** agy's global customization root. Always scanned, shared by every agy run on the host. */
export const AGY_GLOBAL_SKILLS_HOME_SEGMENTS = [".gemini", "config", "skills"] as const;

/** Root for the per-agent skill trees this adapter owns. */
export const AGY_AGENT_SKILL_ROOT_SEGMENTS = [".agy-paperclip", "agents"] as const;

export type AgySkillScope = "agent" | "global";

export interface AgySkillRoot {
  scope: AgySkillScope;
  /**
   * Directory to pass to agy as an extra `--add-dir`, or null when the skills
   * home is a root agy scans unconditionally.
   */
  addDir: string | null;
  /** Directory holding `<runtimeName>/SKILL.md`. */
  skillsHome: string;
  /** Human-readable location for the Paperclip skills UI. */
  locationLabel: string;
}

export interface ResolveAgySkillRootInput {
  config: Record<string, unknown>;
  agentId: string;
  /** Overridable for tests; defaults to the process user's home directory. */
  homeDir?: string;
}

function normalizeScope(value: unknown): AgySkillScope {
  return asString(value, "agent").trim().toLowerCase() === "global" ? "global" : "agent";
}

/**
 * Sanitize an agent id into a single path segment.
 *
 * Agent ids are UUIDs in practice, but this is the only caller-controlled part
 * of a path the adapter creates and deletes symlinks in, so it is not left to
 * trust: anything outside `[A-Za-z0-9._-]` is replaced, and `.` / `..` can
 * never survive as a whole segment.
 */
export function sanitizeAgentIdSegment(agentId: string): string {
  const cleaned = agentId.trim().replace(/[^A-Za-z0-9._-]/g, "-");
  if (cleaned.length === 0 || /^\.+$/.test(cleaned)) return "unknown-agent";
  return cleaned;
}

/**
 * Decide where this agent's skills live.
 *
 * Both branches are pure functions of the adapter config plus the agent id,
 * which is what lets `execute` derive the same `--add-dir` that `syncSkills`
 * wrote to without any shared state between them.
 */
export function resolveAgySkillRoot(input: ResolveAgySkillRootInput): AgySkillRoot {
  const { config, agentId } = input;
  const homeDir = input.homeDir ?? os.homedir();
  const scope = normalizeScope(config.skillsScope);

  if (scope === "global") {
    const skillsHome = path.join(homeDir, ...AGY_GLOBAL_SKILLS_HOME_SEGMENTS);
    return {
      scope,
      // agy scans its global customization root with no flag, and adding it as a
      // workspace directory would hand the agent write access to the operator's
      // whole agy config.
      addDir: null,
      skillsHome,
      locationLabel: skillsHome,
    };
  }

  const configuredRoot = asString(config.skillsRootPath, "").trim();
  const addDir = configuredRoot
    ? path.resolve(configuredRoot)
    : path.join(homeDir, ...AGY_AGENT_SKILL_ROOT_SEGMENTS, sanitizeAgentIdSegment(agentId));

  return {
    scope,
    addDir,
    skillsHome: path.join(addDir, AGY_WORKSPACE_SKILL_SUBPATH),
    locationLabel: path.join(addDir, AGY_WORKSPACE_SKILL_SUBPATH),
  };
}

async function readAvailableEntries(
  config: Record<string, unknown>,
): Promise<PaperclipSkillEntry[]> {
  return readPaperclipRuntimeSkillEntries(config, moduleDir);
}

function buildSnapshot(options: {
  availableEntries: PaperclipSkillEntry[];
  desiredSkills: string[];
  installed: Map<string, InstalledSkillTarget>;
  root: AgySkillRoot;
  warnings: string[];
}): AdapterSkillSnapshot {
  const { availableEntries, desiredSkills, installed, root, warnings } = options;
  return buildPersistentSkillSnapshot({
    adapterType: ADAPTER_TYPE,
    availableEntries,
    desiredSkills,
    installed,
    skillsHome: root.skillsHome,
    locationLabel: root.locationLabel,
    installedDetail:
      root.scope === "global"
        ? "Linked into agy's global skills directory."
        : "Linked into this agent's agy skill root and passed to the run with --add-dir.",
    missingDetail: "Not linked into an agy skills directory yet; run a skill sync.",
    externalConflictDetail:
      "A different skill directory already occupies this name in agy's skills directory. Paperclip will not overwrite it.",
    externalDetail: "Installed in agy's skills directory outside Paperclip management.",
    warnings,
  });
}

export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const root = resolveAgySkillRoot({ config: ctx.config, agentId: ctx.agentId });
  const availableEntries = await readAvailableEntries(ctx.config);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(ctx.config, availableEntries);
  const installed = await readInstalledSkillTargets(root.skillsHome);
  return buildSnapshot({
    availableEntries,
    desiredSkills,
    installed,
    root,
    warnings: warningsForRoot(root),
  });
}

function warningsForRoot(root: AgySkillRoot): string[] {
  if (root.scope !== "global") return [];
  return [
    "skillsScope is \"global\": every agy agent on this host shares " +
      `${root.skillsHome}, so skills synced for one agent are visible to all of them.`,
  ];
}

export interface RunSkillSync {
  root: AgySkillRoot;
  /** Null when the run performed no sync (global scope, or nothing to deliver). */
  snapshot: AdapterSkillSnapshot | null;
  /** Skill keys this run expected to be present. */
  desiredSkills: string[];
  warnings: string[];
}

/**
 * Reconcile this agent's skill root from the entries Paperclip put in the run
 * config, before the run starts.
 *
 * This exists because the heartbeat runner never calls `syncSkills`: it resolves
 * the agent's runtime skill entries, puts them in `config.paperclipRuntimeSkills`
 * and hands that to `execute`, expecting the adapter to materialize them for the
 * run (the same contract `requiresMaterializedRuntimeSkills` describes). Without
 * this, skills only reached agy after somebody hit "sync" in the skills UI, and
 * run-scoped skills — the ones the runner adds because a skill was mentioned in
 * the issue thread — never reached it at all. Both are the silent-omission
 * failure mode this module exists to prevent.
 *
 * Only "agent" scope syncs per run: that root belongs to this agent alone, so
 * reconciling it is safe. The "global" root is shared by every agy agent on the
 * host, and pruning it on each run would let agents delete each other's skills,
 * so it stays under explicit `syncSkills` control.
 */
export async function syncSkillsForRun(input: {
  config: Record<string, unknown>;
  agentId: string;
  companyId: string;
}): Promise<RunSkillSync> {
  const { config, agentId, companyId } = input;
  const root = resolveAgySkillRoot({ config, agentId });
  const availableEntries = await readAvailableEntries(config);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(config, availableEntries);

  if (root.scope === "global") {
    return { root, snapshot: null, desiredSkills, warnings: [] };
  }
  if (desiredSkills.length === 0 && availableEntries.length === 0) {
    return { root, snapshot: null, desiredSkills, warnings: [] };
  }

  const snapshot = await syncSkills(
    { agentId, companyId, adapterType: ADAPTER_TYPE, config },
    desiredSkills,
  );
  return { root, snapshot, desiredSkills, warnings: snapshot.warnings };
}

/** Prefix every skill-sync receipt line carries, so a run log can be grepped for it. */
export const SKILL_SYNC_LOG_PREFIX = "[paperclip] skill sync:";

function shortVersion(versionId: string | null | undefined): string {
  const value = (versionId ?? "").trim();
  if (!value) return "unpinned";
  return value.length > 8 ? value.slice(0, 8) : value;
}

/**
 * Render a per-run receipt for what skill sync actually did.
 *
 * The control plane cannot show this: `usedByAgents[].actualState` on
 * `GET /api/companies/{c}/skills/{id}` is hardcoded `null` server-side
 * (`@paperclipai/server` `services/company-skills.js`, `usage()`), and the
 * `ServerAdapterModule` surface has no write-back hook — `listSkills` and
 * `syncSkills` only *return* a snapshot to whoever called the HTTP route. So
 * the adapter's snapshot is correct and simply never persisted anywhere an
 * operator looks.
 *
 * Until that changes upstream, the run log is the only place this adapter can
 * put the signal. Before this, a successful sync logged *nothing* — the happy
 * path and the silent-omission failure this module exists to prevent produced
 * byte-identical output, which is why HEA-49 had to be verified by grepping a
 * transcript for the agent's own `view_file` call. Every branch below emits at
 * least one line, so "synced nothing on purpose" and "never ran" stay
 * distinguishable.
 */
export function describeRunSkillSync(sync: RunSkillSync): string[] {
  const { root, snapshot, desiredSkills } = sync;

  if (root.scope === "global") {
    return [
      `${SKILL_SYNC_LOG_PREFIX} skipped — skillsScope is "global"; ${root.skillsHome} is ` +
        "shared host-wide and is only reconciled by an explicit sync, never per run.",
    ];
  }
  if (!snapshot) {
    return [
      `${SKILL_SYNC_LOG_PREFIX} nothing to deliver — no skills are assigned to this agent. ` +
        `Root: ${root.skillsHome}`,
    ];
  }

  const desiredSet = new Set(desiredSkills);
  const delivered = snapshot.entries.filter((entry) => entry.desired && entry.state === "installed");
  const undelivered = snapshot.entries.filter(
    (entry) => entry.desired && entry.state !== "installed",
  );
  // Installed skills go on the summary line as name@version: one line per run
  // instead of one per skill, which made up most of the adapter's log output.
  const installedList = delivered
    .map((entry) => `${entry.runtimeName ?? "(unnamed)"}@${shortVersion(entry.versionId)}`)
    .join(", ");
  const lines = [
    `${SKILL_SYNC_LOG_PREFIX} ${delivered.length}/${desiredSet.size} desired skill(s) installed` +
      `${undelivered.length > 0 ? `, ${undelivered.length} not installed` : ""}` +
      `${installedList ? `: ${installedList}` : ""}. ` +
      `Root: ${root.skillsHome}`,
  ];
  for (const entry of undelivered) {
    // A desired skill Paperclip never provided a runtime entry for arrives here
    // with no runtimeName — it is only identifiable by key, and naming it is the
    // whole point, since silent omission is how this adapter has failed twice.
    lines.push(
      `${SKILL_SYNC_LOG_PREFIX}   ${entry.state}` +
        `${entry.runtimeName ? ` ${entry.runtimeName}` : ""} key=${entry.key}`,
    );
  }
  return lines;
}

/**
 * Normalize a link target for comparison: Windows junctions read back with a
 * `\\?\` prefix, relative links resolve against their directory, and Windows
 * paths compare case-insensitively.
 */
export function normalizeSkillLinkPath(value: string, baseDir?: string): string {
  let out = value.replace(/^\\\\\?\\/, "").replace(/^\\\?\?\\/, "");
  out = baseDir ? path.resolve(baseDir, out) : path.resolve(out);
  out = out.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? out.toLowerCase() : out;
}

async function readLinkTarget(linkPath: string): Promise<string | null> {
  const stat = await fs.lstat(linkPath).catch(() => null);
  if (!stat?.isSymbolicLink()) return null;
  const raw = await fs.readlink(linkPath).catch(() => null);
  return raw ? normalizeSkillLinkPath(raw, path.dirname(linkPath)) : null;
}

async function removeLink(linkPath: string): Promise<void> {
  await fs.unlink(linkPath).catch(() => fs.rmdir(linkPath)).catch(() => {});
}

export async function syncSkills(
  ctx: AdapterSkillContext,
  desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  const root = resolveAgySkillRoot({ config: ctx.config, agentId: ctx.agentId });
  const availableEntries = await readAvailableEntries(ctx.config);
  const desiredSet = new Set(desiredSkills);
  const warnings = warningsForRoot(root);

  await fs.mkdir(root.skillsHome, { recursive: true });

  // Link everything desired.
  for (const entry of availableEntries) {
    if (!desiredSet.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) {
      // The version snapshot never materialized; linking would create a dangling
      // link that agy surfaces as a broken skill rather than an absent one.
      warnings.push(`Skipped "${entry.runtimeName}": its skill files are not available on disk.`);
      continue;
    }
    const target = path.join(root.skillsHome, entry.runtimeName);
    const link = (src: string, dst: string) =>
      fs.symlink(path.resolve(src), dst, process.platform === "win32" ? "junction" : "dir");
    try {
      // In the agent's own root every link is ours, so a link still pointing at
      // an older (but still existing) skill version is re-pointed. The shared
      // helper leaves such links alone, which pinned agents to stale versions.
      if (root.scope === "agent") {
        const current = await readLinkTarget(target);
        if (current && current !== normalizeSkillLinkPath(entry.source)) {
          await removeLink(target);
        }
      }
      const outcome = await ensurePaperclipSkillSymlink(entry.source, target, link);
      if (outcome === "skipped") {
        const existing = await fs.lstat(target).catch(() => null);
        if (existing && !existing.isSymbolicLink()) {
          warnings.push(
            `Left "${entry.runtimeName}" alone: ${target} exists and is not a Paperclip-managed link.`,
          );
        }
      }
    } catch (err) {
      warnings.push(
        `Failed to link "${entry.runtimeName}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Remove links for skills that are no longer desired. Real directories are
  // never touched: they belong to the operator.
  //  - "agent" scope: the root is owned by this adapter for this agent alone,
  //    so any symlink that is not a desired skill is stale, including links to
  //    skills that were removed from the company entirely (and so no longer
  //    appear in availableEntries).
  //  - "global" scope: shared with hand-installed skills, so only links that
  //    point at a Paperclip skill source are removed.
  const installedBefore = await readInstalledSkillTargets(root.skillsHome);
  const managedSources = new Set(
    availableEntries.map((entry) => normalizeSkillLinkPath(entry.source)),
  );
  const desiredRuntimeNames = new Set(
    availableEntries
      .filter((entry) => desiredSet.has(entry.key))
      .map((entry) => entry.runtimeName),
  );
  for (const [runtimeName, installedEntry] of installedBefore) {
    if (installedEntry.kind !== "symlink") continue;
    if (desiredRuntimeNames.has(runtimeName)) continue;
    if (root.scope === "global") {
      const target = installedEntry.targetPath
        ? normalizeSkillLinkPath(installedEntry.targetPath, root.skillsHome)
        : null;
      if (!target || !managedSources.has(target)) continue;
    }
    await removeLink(path.join(root.skillsHome, runtimeName));
  }

  const installed = await readInstalledSkillTargets(root.skillsHome);
  return buildSnapshot({ availableEntries, desiredSkills, installed, root, warnings });
}
