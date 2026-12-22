/**
 * "Test Connection" probe for the agy adapter.
 *
 * Verifies CLI availability, live CLI parameter sync, primary auth method
 * (Google account or Gemini API key), optional quota fallback readiness, and
 * the live model catalog.
 */

import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
  AdapterEnvironmentTestStatus,
} from "@paperclipai/adapter-utils";
import { asBoolean, asNumber, asString } from "@paperclipai/adapter-utils/server-utils";

import { mergeAgySettings, parseAgySettings, readAgySettingsFile, usesAiCredits } from "./agy-settings.js";
import { describeAgyVersionProblem, getAgyCliCapabilities } from "./cli-capabilities.js";
import {
  AGY_ACCOUNT_SETTINGS_JSON,
  AGY_GEMINI_SETTINGS_JSON,
  applyConfiguredEnv,
  buildSettingsJson,
  describeAgySettingsProblem,
  parseExtraArgsWithWarnings,
  resolveApiFallbackModel,
  resolveEffectiveAgentPreferences,
  resolveGeminiApiKey,
} from "./config-env.js";
import { ADAPTER_TYPE, AGY_INSTALL_HINT } from "./constants.js";
import { execAgyFile } from "./exec.js";
import {
  defaultGlobalConfigPath,
  formatAuthModeLabel,
  formatSwarmModeLabel,
  readGlobalConfigFileDiagnostics,
} from "./global-config.js";
import {
  defaultAgyCommand,
  discoverAgyModelCatalog,
  parseAgyModelsOutput,
  pickLiveGeminiApiEquivalent,
} from "./models.js";
import {
  classifyQuotaBucket,
  formatQuotaBucketName,
  probeAccountUsage,
} from "./quota.js";
import { resolveAgySkillRoot } from "./skills.js";


function extractSettingsArgs(extraArgs: string[]): string[] {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i]!;
    if (token === "--settings" && i + 1 < extraArgs.length) {
      return ["--settings", extraArgs[i + 1]!];
    }
    if (token.startsWith("--settings=")) {
      return [token];
    }
  }
  return [];
}

function worstStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestStatus {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export type AgyLoginStatus = "signed_in" | "signed_out" | "unknown";

/**
 * `agy login --status` (agy 1.5.x) exits 0 when signed in and 1 otherwise.
 * Older builds reject the flag, so an "unknown flag" error, a missing command,
 * or any other failure reads as "unknown" and the caller falls back to
 * `agy models`.
 */
export async function probeAgyLoginStatus(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: AgyLoginStatus; detail: string | null }> {
  try {
    const { stdout } = await execAgyFile(command, ["login", "--status"], { env, timeout: 15_000 });
    return { status: "signed_in", detail: stdout.trim().split(/\r?\n/)[0] ?? null };
  } catch (err) {
    const rec = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
    const output = `${typeof rec.stdout === "string" ? rec.stdout : ""}\n${typeof rec.stderr === "string" ? rec.stderr : ""}`;
    if (/flags? provided but not defined|unknown (?:flag|option)/i.test(output)) {
      return { status: "unknown", detail: null };
    }
    // A missing command run through cmd.exe also exits 1; that says nothing
    // about sign-in, and the version check reports it separately.
    if (/is not recognized as an internal or external command|cannot find the (?:path|file)|command not found/i.test(output)) {
      return { status: "unknown", detail: describeError(err) };
    }
    if (rec.code === 1) {
      return { status: "signed_out", detail: output.trim().split(/\r?\n/)[0] || null };
    }
    return { status: "unknown", detail: describeError(err) };
  }
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const command = asString(ctx.config.command, "").trim() || defaultAgyCommand();
  const configuredModel = asString(ctx.config.model, "").trim();
  const configuredFallbackModel = asString(ctx.config.fallbackModel, "").trim();
  const timeoutSec = asNumber(ctx.config.timeoutSec, 3600);
  const extraArgsParse = parseExtraArgsWithWarnings(ctx.config.extraArgs);
  const extraArgs = extraArgsParse.args;
  const agySettingsParse = parseAgySettings(ctx.config.agySettings);
  const { modelProvider: ignoredProvider, ...agySettings } = mergeAgySettings(
    agySettingsParse.settings,
    await readAgySettingsFile(),
  );
  const configuredEnv: Record<string, string> = {};
  applyConfiguredEnv(configuredEnv, ctx.config);
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...configuredEnv };

  const prefs = resolveEffectiveAgentPreferences(ctx.config, {
    env: configuredEnv,
    hostEnv: process.env,
  });
  const explicitSettings = extractSettingsArgs(extraArgs);
  const geminiApiKey = resolveGeminiApiKey(configuredEnv, process.env);
  const hasGeminiKey = geminiApiKey !== null;

  if (ctx.executionTarget && ctx.executionTarget.kind !== "local") {
    checks.push({
      code: "agy_remote_target_unverified",
      level: "warn",
      message: `This adapter only probes the Paperclip host. The configured ${ctx.environmentName ?? "remote"} environment was not tested.`,
      hint: "Confirm agy is installed and authenticated inside the remote environment, or run this agent on the local target.",
    });
  }

  const globalConfigPath = defaultGlobalConfigPath();
  const globalConfigError = readGlobalConfigFileDiagnostics(globalConfigPath).error;
  if (globalConfigError) {
    checks.push({
      code: "agy_global_config_invalid",
      level: "warn",
      message: `Ignoring ${globalConfigPath}: ${globalConfigError}`,
      hint: "Fix the JSON so global defaults (auth method, fallback, swarm) apply.",
    });
  }

  for (const warning of extraArgsParse.warnings) {
    checks.push({
      code: "agy_extra_args_suspicious",
      level: "warn",
      message: warning,
      hint: "Check quoting in Extra arguments.",
    });
  }

  const agySettingsProblem = describeAgySettingsProblem(agySettingsParse, extraArgs);
  if (agySettingsProblem) {
    checks.push({
      code: "agy_extra_settings_invalid",
      level: "error",
      message: agySettingsProblem,
      hint: 'Use a JSON object with keys of agy\'s settings.json, for example {"verbosity":"low"}.',
    });
  }

  if (ignoredProvider !== undefined) {
    checks.push({
      code: "agy_extra_settings_ignored",
      level: "warn",
      message: '"modelProvider" in the extra agy settings is ignored.',
      hint: "Use the Authentication method field instead.",
    });
  }

  let versionOk = false;
  try {
    const { stdout } = await execAgyFile(command, ["--version"], { timeout: 20_000 });
    const version = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    versionOk = version.length > 0;
    const caps = await getAgyCliCapabilities(command, { env: probeEnv, forceRefresh: true });
    checks.push({
      code: "agy_command_found",
      level: "info",
      message: `Found ${command}${version ? ` (version ${version})` : ""}.`,
      detail: `Synced CLI options — effort: ${caps.effortLevels.join("|")}; mode: ${caps.modes.join(", ")}`,
    });
    const sharedSkills = resolveAgySkillRoot({ config: ctx.config, agentId: "" }).scope === "global";
    const versionProblem = sharedSkills ? describeAgyVersionProblem(version) : null;
    if (versionProblem) {
      checks.push({
        code: "agy_version_skips_linked_skills",
        level: "warn",
        message: versionProblem,
        hint: "Run `agy update` on this machine, then re-test.",
      });
    }
    if (caps.probeError) {
      checks.push({
        code: "agy_cli_probe_failed",
        level: "warn",
        message: "Could not read `agy --help`; effort levels and modes fall back to built-in defaults.",
        detail: caps.probeError,
      });
    }
  } catch (err) {
    checks.push({
      code: "agy_command_missing",
      level: "error",
      message: `Could not run "${command} --version".`,
      detail: describeError(err),
      hint: AGY_INSTALL_HINT,
    });
  }

  const extraSettingsKeys = Object.keys(agySettings);
  if (versionOk && !agySettingsProblem && extraSettingsKeys.length > 0) {
    // agy checks every key and value of --settings before it does anything, so
    // the cheapest offline command is enough to validate them.
    try {
      await execAgyFile(command, ["--settings", buildSettingsJson(prefs.authMethod, agySettings), "agents"], {
        env: probeEnv,
        timeout: 20_000,
      });
      checks.push({
        code: "agy_extra_settings_ok",
        level: "info",
        message: `agy accepts the extra settings: ${extraSettingsKeys.join(", ")}.`,
      });
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      checks.push({
        code: "agy_extra_settings_invalid",
        level: "error",
        message: "agy rejects the extra agy settings.",
        detail: (typeof stderr === "string" && stderr.trim()) || describeError(err),
        hint: "Fix Extra agy settings; runs fail with the same message until then.",
      });
    }
  }

  if (versionOk) {
    checks.push({
      code: "agy_effective_settings",
      level: "info",
      message:
        `Auth: ${formatAuthModeLabel(prefs.authMethod)} | ` +
        `API fallback: ${prefs.fallbackToGeminiApiKey ? "Enabled" : "Disabled"} | ` +
        `Swarm: ${formatSwarmModeLabel(prefs.swarmMode)}.`,
    });

    if (prefs.swarmMode !== "off" && asBoolean(ctx.config.disableSlashCommands, false)) {
      checks.push({
        code: "agy_swarm_slash_commands_disabled",
        level: "warn",
        message:
          "Disable slash commands is enabled, which would normally block /swarm; the adapter automatically suppresses --disable-slash-commands on Swarm activation turns.",
        hint: "Turn off Disable slash commands in the agent config unless required for non-Swarm turns.",
      });
    }

    if (prefs.swarmMode === "always" && timeoutSec > 0 && timeoutSec < 600) {
      checks.push({
        code: "agy_swarm_short_timeout",
        level: "warn",
        message: `Run timeout (${timeoutSec}s) is short for multi-worker Antigravity Swarm coordination.`,
        hint: "Consider setting Run timeout >= 1800s so swarm workers and verifiers can finish before Paperclip aborts the coordinator.",
      });
    }

    const catalog = await discoverAgyModelCatalog({
      command,
      geminiApiKey,
      env: probeEnv,
    }).catch(() => null);

    if (prefs.authMethod === "gemini") {
      if (hasGeminiKey) {
        checks.push({
          code: "agy_gemini_api_key_present",
          level: "info",
          message: "GEMINI_API_KEY is set for Gemini API key authentication.",
        });
      } else {
        checks.push({
          code: "agy_gemini_api_key_missing",
          level: "error",
          message: 'Authentication method is set to "Gemini API key", but GEMINI_API_KEY is not set.',
          hint: "Bind GEMINI_API_KEY in Paperclip Secrets / Environment variables or set it in your host environment.",
        });
      }

      const settingsArgs =
        explicitSettings.length > 0 ? explicitSettings : ["--settings", AGY_GEMINI_SETTINGS_JSON];
      try {
        const { stdout } = await execAgyFile(command, [...settingsArgs, "models"], {
          env: probeEnv,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        const discovered = parseAgyModelsOutput(stdout);
        if (discovered.length > 0) {
          checks.push({
            code: "agy_models_listed",
            level: "info",
            message: `Gemini API authenticated — agy reports ${discovered.length} live models.`,
            detail: discovered
              .slice(0, 5)
              .map((model) => model.id)
              .join(", "),
          });
        } else {
          checks.push({
            code: "agy_models_empty",
            level: "warn",
            message: "agy ran but returned no Gemini API models.",
            hint: "Verify your GEMINI_API_KEY in Google AI Studio.",
          });
        }
      } catch (err) {
        checks.push({
          code: "agy_models_failed",
          level: "error",
          message: "agy could not list models using GEMINI_API_KEY.",
          detail: describeError(err),
          hint: "Verify GEMINI_API_KEY is valid in Google AI Studio.",
        });
      }
    } else {
      // Primary auth: Google account
      const accountSettingsArgs =
        explicitSettings.length > 0 ? explicitSettings : ["--settings", AGY_ACCOUNT_SETTINGS_JSON];
      let accountAuthOk = false;
      const login = explicitSettings.length === 0 ? await probeAgyLoginStatus(command, probeEnv) : null;
      if (login?.status === "signed_out") {
        checks.push({
          code: "agy_login_required",
          level: prefs.fallbackToGeminiApiKey && hasGeminiKey ? "warn" : "error",
          message: "agy is not signed in to a Google account (`agy login --status`).",
          ...(login.detail ? { detail: login.detail } : {}),
          hint: "Run `agy login` on this machine (or `agy login --no-browser` over SSH), then re-test.",
        });
      } else if (login?.status === "signed_in") {
        checks.push({
          code: "agy_login_ok",
          level: "info",
          message: "agy is signed in to a Google account.",
        });
      }
      try {
        const { stdout } = await execAgyFile(command, [...accountSettingsArgs, "models"], {
          env: probeEnv,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        const discovered = parseAgyModelsOutput(stdout);
        if (discovered.length > 0) {
          accountAuthOk = true;
          checks.push({
            code: "agy_models_listed",
            level: "info",
            message: `Google account authenticated — agy reports ${discovered.length} live models.`,
            detail: discovered
              .slice(0, 5)
              .map((model) => model.id)
              .join(", "),
          });
        } else {
          checks.push({
            code: "agy_models_empty",
            level: "warn",
            message: "agy ran but returned no Google account models.",
            hint: "Run `agy` interactively once and complete Google account login.",
          });
        }
      } catch (err) {
        checks.push({
          code: "agy_models_failed",
          level: prefs.fallbackToGeminiApiKey && hasGeminiKey ? "warn" : "error",
          message: "agy could not list Google account models.",
          detail: describeError(err),
          hint: "Run `agy` interactively on this machine and complete the Antigravity login, then re-test.",
        });
      }

      if (accountAuthOk && explicitSettings.length === 0) {
        const snapshot = await probeAccountUsage({ command, env: probeEnv });
        const bucket = classifyQuotaBucket(configuredModel);
        const bucketState = snapshot?.buckets[bucket];
        if (bucketState) {
          if (bucketState.exhausted) {
            const onCredits = await usesAiCredits({ extraArgs, agySettings });
            const canFallback = prefs.fallbackToGeminiApiKey && hasGeminiKey;
            checks.push({
              code: "agy_account_quota_exhausted",
              level: onCredits || canFallback ? "info" : "warn",
              message:
                `${bucketState.reason ?? `${formatQuotaBucketName(bucket)} quota is 0%`}` +
                (onCredits
                  ? " — AI credits are on in agy, so runs use them until the reset."
                  : canFallback
                    ? " — Gemini API key fallback is enabled and active until reset."
                    : "."),
              ...(onCredits || canFallback
                ? {}
                : {
                    hint:
                      'Enable "Fallback to Gemini API key on quota exhaustion" per-agent in UI, or globally via ' +
                      "AGY_FALLBACK_TO_GEMINI_API_KEY=true in ~/.paperclip/instances/default/.env or ~/.agy-paperclip/config.json.",
                  }),
            });
          } else {
            checks.push({
              code: "agy_account_quota_ok",
              level: "info",
              message:
                `Google account quota (${formatQuotaBucketName(bucket)}): ${bucketState.remainingPct ?? "?"}% remaining` +
                (bucketState.resetAt ? ` (resets ${bucketState.resetAt})` : "") +
                ".",
            });
          }
        }
      }

      if (prefs.fallbackToGeminiApiKey && explicitSettings.length === 0) {
        if (!hasGeminiKey) {
          checks.push({
            code: "agy_api_fallback_key_missing",
            level: "warn",
            message: "Gemini API key fallback is enabled, but GEMINI_API_KEY is not set.",
            hint: "Bind GEMINI_API_KEY in Paperclip Secrets / Environment variables or host env.",
          });
        } else {
          try {
            const { stdout } = await execAgyFile(
              command,
              ["--settings", AGY_GEMINI_SETTINGS_JSON, "models"],
              {
                env: probeEnv,
                timeout: 30_000,
                maxBuffer: 4 * 1024 * 1024,
              },
            );
            const apiModels = parseAgyModelsOutput(stdout);
            checks.push({
              code: "agy_api_fallback_ready",
              level: apiModels.length > 0 ? "info" : "warn",
              message:
                apiModels.length > 0
                  ? `Gemini API fallback ready — GEMINI_API_KEY authenticated (${apiModels.length} live models).`
                  : "GEMINI_API_KEY is set, but Gemini API returned no models.",
            });
          } catch (err) {
            checks.push({
              code: "agy_api_fallback_failed",
              level: "warn",
              message: "GEMINI_API_KEY is set, but Gemini API fallback probe failed.",
              detail: describeError(err),
              hint: "Verify GEMINI_API_KEY in Google AI Studio so fallback works when account quota runs out.",
            });
          }
        }
      }
    }

    // Model diagnostics
    const effectiveGeminiModel =
      configuredModel.length > 0 && configuredModel !== "auto"
        ? resolveApiFallbackModel(configuredModel, {
            configuredFallbackModel,
            envFallbackModel: prefs.fallbackModel,
            liveGeminiApiModelIds: catalog?.geminiApiModelIds,
            pickLiveEquivalent: catalog
              ? (req) =>
                  pickLiveGeminiApiEquivalent(
                    req,
                    catalog.geminiApiModelIds,
                    catalog.effortLevels,
                    asString(ctx.config.effort, ""),
                  )
              : undefined,
          })
        : null;

    if (effectiveGeminiModel) {
      const showGeminiTarget =
        effectiveGeminiModel.remapped &&
        (prefs.authMethod === "gemini" || prefs.fallbackToGeminiApiKey);
      checks.push({
        code: "agy_model_configured",
        level: "info",
        message: showGeminiTarget
          ? `Agent is pinned to model "${configuredModel}" (Gemini API live mapping: "${effectiveGeminiModel.model}").`
          : `Agent is pinned to model "${configuredModel}".`,
      });
    }
  }

  return {
    adapterType: ADAPTER_TYPE,
    status: worstStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
