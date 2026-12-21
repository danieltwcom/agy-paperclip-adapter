/**
 * `agy-paperclip-adapter` — Paperclip adapter for the Antigravity CLI.
 *
 * Paperclip's external adapter loader imports this module's default entry and
 * calls `createServerAdapter()`, expecting a `ServerAdapterModule` back. See
 * `@paperclipai/server/dist/adapters/plugin-loader.js`.
 */

import type {
  AdapterEnvironmentTestContext,
  AdapterExecutionContext,
  AdapterRuntimeCommandSpec,
  ServerAdapterModule,
} from "@paperclipai/adapter-utils";
import { asBoolean, asString } from "@paperclipai/adapter-utils/server-utils";

import { agentConfigurationDoc } from "./agent-configuration-doc.js";
import { getConfigSchema } from "./config-schema.js";
import { ADAPTER_LABEL, ADAPTER_TYPE } from "./constants.js";
import { execute } from "./execute.js";
import {
  DEFAULT_AGY_MODEL,
  defaultAgyCommand,
  detectAgyModel,
  listAgyModels,
  modelProfiles,
  models,
  refreshAgyModels,
} from "./models.js";
import { readGlobalConfigFile } from "./global-config.js";
import { getAgyQuotaWindows } from "./quota.js";
import { sessionCodec, sessionManagement } from "./session.js";
import { listSkills, syncSkills } from "./skills.js";
import { testEnvironment } from "./test-environment.js";

/** Whether a run passes Paperclip's MCP servers and tools to agy (the default). */
export function mcpPassthroughEnabled(config: Record<string, unknown>): boolean {
  return asBoolean(config.mcpPassthrough, readGlobalConfigFile().mcpPassthrough ?? true);
}

function getRuntimeCommandSpec(config: Record<string, unknown>): AdapterRuntimeCommandSpec {
  const command = asString(config.command, "").trim() || defaultAgyCommand();
  return {
    command,
    detectCommand: command,
    installCommand: null,
  };
}

/**
 * Factory the Paperclip external adapter loader calls. It must be exported from
 * the package's main entry under exactly this name.
 */
export function createServerAdapter(): ServerAdapterModule {
  // Partial hot reload. Each createServerAdapter() call (Paperclip does this
  // when it reloads the adapter) gets a new token, so the three *entry*
  // modules below (execute.js, test-environment.js, config-schema.js) are
  // re-imported fresh. ESM has no way to evict their dependencies (args.js,
  // parse.js, gemini-proxy.js, ...) from the module cache, so edits to those
  // still need a Paperclip restart. That is also what keeps shared state such
  // as the batch coalescer and the quota cache single per process.
  const reloadToken = Date.now();
  const adapter = {
    type: ADAPTER_TYPE,
    execute: async (ctx: AdapterExecutionContext) => {
      const mod = await import(new URL(`./execute.js?v=${reloadToken}`, import.meta.url).href);
      return mod.execute(ctx);
    },
    testEnvironment: async (ctx: AdapterEnvironmentTestContext) => {
      const mod = await import(
        new URL(`./test-environment.js?v=${reloadToken}`, import.meta.url).href
      );
      return mod.testEnvironment(ctx);
    },
    sessionCodec,
    sessionManagement,
    models,
    listModels: () => listAgyModels(),
    refreshModels: () => refreshAgyModels(),
    getQuotaWindows: () => getAgyQuotaWindows(),
    // Paperclip SDKs up to 2026.8xx read model profiles; 2026.12+ dropped them
    // and ignores these two keys, so they are kept only for older hosts.
    modelProfiles,
    listModelProfiles: async () => {
      await listAgyModels().catch(() => undefined);
      return modelProfiles;
    },
    detectModel: () => detectAgyModel(),
    getConfigSchema: async () => {
      const mod = await import(
        new URL(`./config-schema.js?v=${reloadToken}`, import.meta.url).href
      );
      return mod.getConfigSchema();
    },
    getRuntimeCommandSpec,
    agentConfigurationDoc,
    listSkills,
    // listSkills reads no env keys, so Paperclip (2026.1221+) can list skills
    // without decrypting the agent's secrets. Older hosts ignore this field.
    skillListingEnvKeys: [],
    syncSkills,
    supportsLocalAgentJwt: true,
    // Every run writes a fresh run-scoped MCP config, so a resumed agy
    // conversation already sees the current tools. Without this, Paperclip
    // drops the conversation and starts fresh whenever an agent is granted
    // tool access (a wake with refreshTools). With passthrough off there is
    // nothing to refresh, so keep Paperclip's fresh-session behaviour.
    supportsToolRefreshOnResume: (config: Record<string, unknown>) => mcpPassthroughEnabled(config),
    // Paperclip's run-scoped control tools arrive as an MCP server in the
    // run's .agents/mcp_config.json (verified against agy 1.5.30: a headless
    // run loads that file from any --add-dir root and sends its headers).
    runtimeToolDelivery: "native_mcp",
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    requiresMaterializedRuntimeSkills: true,
  };
  return adapter as ServerAdapterModule;
}

export default createServerAdapter;

export { ADAPTER_LABEL, ADAPTER_TYPE, DEFAULT_AGY_MODEL, agentConfigurationDoc, models, modelProfiles };
export { execute } from "./execute.js";
export { testEnvironment } from "./test-environment.js";
export { getConfigSchema } from "./config-schema.js";
export { sessionCodec, sessionManagement } from "./session.js";
export {
  listSkills,
  syncSkills,
  describeRunSkillSync,
  resolveAgySkillRoot,
  sanitizeAgentIdSegment,
  normalizeSkillLinkPath,
  AGY_WORKSPACE_SKILL_SUBPATH,
  SKILL_SYNC_LOG_PREFIX,
} from "./skills.js";
export type { AgySkillRoot, AgySkillScope, RunSkillSync } from "./skills.js";
export { buildAgyArgs, buildAgyStdinPayload, describeAgyArgs, resolveAgyPrintTimeoutSec } from "./args.js";
export {
  clearCliCapabilitiesCache,
  DEFAULT_AGY_MODES,
  DEFAULT_EFFORT_LEVELS,
  formatEffortLabel,
  formatModeLabel,
  getAgyCliCapabilities,
  parseAgyHelpOutput,
  stripEffortSuffix,
} from "./cli-capabilities.js";
export type { AgyCliCapabilities } from "./cli-capabilities.js";
export {
  DEFAULT_BATCH_COALESCE_MS,
  DEFAULT_BATCH_TURN_TIMEOUT_SEC,
  DEFAULT_FLEX_MAX_RETRIES,
  defaultGlobalConfigPath,
  formatAuthModeLabel,
  formatLowCostModeLabel,
  formatSwarmModeLabel,
  formatSwarmWorkspaceLabel,
  normalizeAuthMode,
  normalizeLowCostMode,
  normalizeSwarmMode,
  normalizeSwarmWorkspace,
  readGlobalConfigFile,
  readGlobalConfigFileDiagnostics,
  resolveEffectiveGlobalSettings,
} from "./global-config.js";
export type {
  AgyAuthMode,
  AgyEffectiveGlobalSettings,
  AgyGlobalConfigFile,
  AgyLowCostMode,
  AgySwarmMode,
  AgySwarmWorkspace,
} from "./global-config.js";
export {
  AGY_ACCOUNT_SETTINGS_JSON,
  AGY_GEMINI_SETTINGS_JSON,
  applyConfiguredEnv,
  hasSettingsArg,
  isAccountOnlyModel,
  isApiFallbackDisabled,
  parseExtraArgs,
  parseExtraArgsWithWarnings,
  resolveAgyModelProvider,
  resolveApiFallbackModel,
  resolveEffectiveAgentPreferences,
  resolveGeminiApiKey,
} from "./config-env.js";
export type { AgyModelProvider, AgyResolvedAgentPreferences } from "./config-env.js";
export {
  extractBatchInlinedResponses,
  startGeminiLowCostProxy,
  sweepOrphanedBatchJobs,
} from "./gemini-proxy.js";
export type {
  GeminiProxyLease,
  GeminiProxyLeaseOptions,
  GeminiProxyStats,
  ProxyActiveLowCostMode,
} from "./gemini-proxy.js";
export {
  clearModelCatalogCache,
  defaultAgyCommand,
  discoverAgyModelCatalog,
  fetchGeminiApiModelsMetadata,
  inferModelProvider,
  listAgyModels,
  parseAgyModelsOutput,
  parseGeminiApiModelsMetadata,
  pickCheapestModelFromCatalog,
  pickLiveGeminiApiEquivalent,
  refreshAgyModels,
} from "./models.js";
export type { AgyModelCatalog, AgyModelEntry, GeminiApiModelMeta } from "./models.js";
export {
  checkAccountQuotaBucket,
  classifyQuotaBucket,
  clearMemoryQuotaCache,
  extractResetTimestampFromText,
  getAgyQuotaWindows,
  MAX_SCRAPED_RESET_MS,
  peekExhaustedQuotaBucket,
  isBucketStateFresh,
  parseAgyUsageOutput,
  probeAccountUsage,
  recordRuntimeQuotaExhaustion,
  summarizeQuotaWindows,
} from "./quota.js";
export type {
  AgyBucketQuotaState,
  AgyQuotaBucket,
  AgyQuotaSnapshot,
  AgyQuotaWindow,
} from "./quota.js";
export {
  clearAgyProbeFailures,
  escapeCmdArgument,
  execAgyFile,
  getLastAgyProbeFailure,
} from "./exec.js";
export {
  addUsage,
  describeAttemptFailure,
  firstNonEmptyLine,
  resolveReportedServiceTier,
} from "./result.js";
export type { PreviousAttemptSummary } from "./result.js";
export {
  extractAgyDiagnosticText,
  parseAgyJsonl,
  isAgySuccessResult,
  detectAgyAuthRequired,
  detectAgyQuotaExhausted,
  isAgyTransientNetworkError,
  isAgySessionUnrecoverableError,
  describeAgyFailure,
} from "./parse.js";
export type {
  AgyParsedStream,
  AgySwarmMemberSummary,
  AgySwarmSummary,
  AgyToolInvocation,
} from "./parse.js";
export {
  buildAgyPrompt,
  detectSwarmTrigger,
  hashInstructions,
  renderApiAccessNote,
  renderSwarmGuidanceNote,
} from "./prompt.js";
export type {
  AgySwarmPromptConfig,
  AgySwarmTriggerReason,
  BuildPromptInput,
  BuiltPrompt,
} from "./prompt.js";
export {
  parseAgyUsageJson,
  readAgyUsageWindows,
  resolveResetFromRunOutput,
} from "./quota.js";
export {
  DISCOUNTED_SERVICE_TIERS,
  estimateApiCost,
  parseApiPricingTable,
  resolveApiRate,
} from "./cost.js";
export type { AgyApiPricingTable, AgyApiRate, AgyCostEstimate } from "./cost.js";
export {
  buildAgyMcpConfig,
  defaultMcpRunsRoot,
  prepareRunMcpConfig,
  readRuntimeMcpServers,
  sanitizeMcpServerName,
  STALE_MCP_RUN_DIR_MS,
} from "./mcp.js";
export type { AgyMcpConfig, PaperclipMcpServer, RunMcpConfigLease } from "./mcp.js";
export { createRunCanceller } from "./cancel.js";
export type { KillOps, RunCanceller, SpawnMeta } from "./cancel.js";
export { agyDisplayNameToModelId, defaultAgySettingsPath, detectAgyModel } from "./models.js";
export { probeAgyLoginStatus } from "./test-environment.js";
export type { AgyLoginStatus } from "./test-environment.js";
