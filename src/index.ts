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
import { asString } from "@paperclipai/adapter-utils/server-utils";

import { agentConfigurationDoc } from "./agent-configuration-doc.js";
import { getConfigSchema } from "./config-schema.js";
import { ADAPTER_LABEL, ADAPTER_TYPE } from "./constants.js";
import { execute } from "./execute.js";
import {
  DEFAULT_AGY_MODEL,
  defaultAgyCommand,
  listAgyModels,
  modelProfiles,
  models,
  refreshAgyModels,
} from "./models.js";
import { getAgyQuotaWindows } from "./quota.js";
import { sessionCodec, sessionManagement } from "./session.js";
import { listSkills, syncSkills } from "./skills.js";
import { testEnvironment } from "./test-environment.js";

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
    modelProfiles,
    getConfigSchema: async () => {
      const mod = await import(
        new URL(`./config-schema.js?v=${reloadToken}`, import.meta.url).href
      );
      return mod.getConfigSchema();
    },
    getRuntimeCommandSpec,
    agentConfigurationDoc,
    listSkills,
    syncSkills,
    supportsLocalAgentJwt: true,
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
