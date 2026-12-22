/**
 * Skill delivery for agy.
 *
 * agy has a first-class skill loader with the same on-disk shape as Claude Code
 * (`<name>/SKILL.md` with `name` / `description` frontmatter), so Paperclip
 * skills need no transformation — only to land in a directory agy actually
 * scans. The two this adapter uses:
 *
 *   ~/.gemini/config/skills/<name>/SKILL.md
 *   <any --add-dir root>/.agents/skills/<name>/SKILL.md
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
 * Under an `--add-dir` root, skills are COPIED, never linked. agy silently
 * ignores a link there whose target lies outside every added directory, and
 * Paperclip's skill sources always lie outside. The skill is then missing from
 * the list agy gives the model, with no error anywhere. (Checked on agy 1.6.1
 * and 1.6.2 by reading the request agy sends; agy 1.1.28 still followed such
 * links.) The copy is refreshed before every run, so it stays current.
 *
 * agy does follow links in its own `~/.gemini/config/skills`, so the shared
 * "global" scope still links. On Windows those links are directory junctions,
 * which need agy 1.6.2 (see describeAgyVersionProblem in cli-capabilities.ts).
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
  materializePaperclipSkillCopy,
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
 * of a path the adapter creates and deletes skills in, so it is not left to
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
        : "Copied into this agent's agy skill root and passed to the run with --add-dir.",
    missingDetail: "Not in an agy skills directory yet; run a skill sync.",
    externalConflictDetail:
      "A different skill directory already occupies this name in agy's skills directory. Paperclip will not overwrite it.",
    externalDetail: "Installed in agy's skills directory outside Paperclip management.",
    warnings,
  });
}

/** Marker file the Paperclip SDK writes into every skill folder it copies. */
const MANAGED_COPY_MARKER = ".paperclip-materialized-skill.json";

/** True for a skill folder this adapter copied, as opposed to one the operator put there. */
async function isManagedCopy(skillDir: string): Promise<boolean> {
  const stat = await fs.lstat(path.join(skillDir, MANAGED_COPY_MARKER)).catch(() => null);
  return stat?.isFile() ?? false;
}

/**
 * What is in the skills home, in the shape the SDK's snapshot expects. The SDK
 * recognizes a managed skill by a link to its source, so a copy is reported as
 * pointing at the source it was copied from.
 */
async function readInstalledSkills(
  root: AgySkillRoot,
  availableEntries: PaperclipSkillEntry[],
): Promise<Map<string, InstalledSkillTarget>> {
  const installed = await readInstalledSkillTargets(root.skillsHome);
  if (root.scope === "global") return installed;
  for (const entry of availableEntries) {
    const current = installed.get(entry.runtimeName);
    if (current?.kind === "directory" && (await isManagedCopy(path.join(root.skillsHome, entry.runtimeName)))) {
      installed.set(entry.runtimeName, { ...current, targetPath: entry.source });
    }
  }
  return installed;
}

export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const root = resolveAgySkillRoot({ config: ctx.config, agentId: ctx.agentId });
  const availableEntries = await readAvailableEntries(ctx.config);
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(ctx.config, availableEntries);
  const installed = await readInstalledSkills(root, availableEntries);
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

async function removeLink(linkPath: string): Promise<void> {
  await fs.unlink(linkPath).catch(() => fs.rmdir(linkPath)).catch(() => {});
}

/** Bring this agent's copy of one skill up to date. Returns a warning, or null. */
async function copySkill(entry: PaperclipSkillEntry, target: string): Promise<string | null> {
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) {
    // Left by an adapter version that linked skills.
    await removeLink(target);
  } else if (existing && !(await isManagedCopy(target))) {
    return `Left "${entry.runtimeName}" alone: ${target} exists and is not managed by Paperclip.`;
  }
  // The SDK refuses a source that is itself a link, so resolve it first. It
  // skips the copy when the source has not changed, and locks against another
  // run of the same agent.
  const { skippedSymlinks } = await materializePaperclipSkillCopy(await fs.realpath(entry.source), target);
  return skippedSymlinks.length > 0
    ? `"${entry.runtimeName}" contains links that were not copied: ${skippedSymlinks.join(", ")}.`
    : null;
}

/** Link one skill into agy's shared skills directory. Returns a warning, or null. */
async function linkSkill(entry: PaperclipSkillEntry, target: string): Promise<string | null> {
  const outcome = await ensurePaperclipSkillSymlink(entry.source, target, (src, dst) =>
    fs.symlink(path.resolve(src), dst, process.platform === "win32" ? "junction" : "dir"),
  );
  if (outcome !== "skipped") return null;
  const existing = await fs.lstat(target).catch(() => null);
  return existing && !existing.isSymbolicLink()
    ? `Left "${entry.runtimeName}" alone: ${target} exists and is not a Paperclip-managed link.`
    : null;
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

  // Deliver everything desired.
  for (const entry of availableEntries) {
    if (!desiredSet.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) {
      // The version snapshot never materialized, so there is nothing to deliver.
      warnings.push(`Skipped "${entry.runtimeName}": its skill files are not available on disk.`);
      continue;
    }
    const target = path.join(root.skillsHome, entry.runtimeName);
    try {
      const warning = root.scope === "agent" ? await copySkill(entry, target) : await linkSkill(entry, target);
      if (warning) warnings.push(warning);
    } catch (err) {
      warnings.push(
        `Failed to install "${entry.runtimeName}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Remove skills that are no longer desired. Directories without the copy
  // marker are never touched: they belong to the operator.
  //  - "agent" scope: the root is owned by this adapter for this agent alone,
  //    so any managed copy or link that is not a desired skill is stale,
  //    including skills that were removed from the company entirely (and so no
  //    longer appear in availableEntries).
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
    if (desiredRuntimeNames.has(runtimeName)) continue;
    const installedPath = path.join(root.skillsHome, runtimeName);
    if (installedEntry.kind !== "symlink") {
      if (root.scope === "agent" && (await isManagedCopy(installedPath))) {
        await fs.rm(installedPath, { recursive: true, force: true }).catch((err: unknown) => {
          warnings.push(`Could not remove "${runtimeName}": ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      continue;
    }
    if (root.scope === "global") {
      const target = installedEntry.targetPath
        ? normalizeSkillLinkPath(installedEntry.targetPath, root.skillsHome)
        : null;
      if (!target || !managedSources.has(target)) continue;
    }
    await removeLink(installedPath);
  }

  const installed = await readInstalledSkills(root, availableEntries);
  return buildSnapshot({ availableEntries, desiredSkills, installed, root, warnings });
}
