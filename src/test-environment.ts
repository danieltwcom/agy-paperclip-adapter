/**
 * "Test Connection" probe for the agy adapter.
 *
 * Checks, in order: agy is on PATH, it reports a version, and authentication /
 * quota / Gemini API key fallback are ready for the configured provider mode.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
  AdapterEnvironmentTestStatus,
} from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";

import {
  AGY_ACCOUNT_SETTINGS_JSON,
  AGY_GEMINI_SETTINGS_JSON,
  applyConfiguredEnv,
  isApiFallbackDisabled,
  parseExtraArgs,
  resolveAgyModelProvider,
  resolveApiFallbackModel,
  resolveGeminiApiKey,
} from "./config-env.js";
import { ADAPTER_TYPE, AGY_INSTALL_HINT } from "./constants.js";
import { parseAgyModelsOutput } from "./models.js";
import {
  classifyQuotaBucket,
  formatQuotaBucketName,
  probeAccountUsage,
} from "./quota.js";

const execFileAsync = promisify(execFile);

/** Pull an explicit --settings flag out of extraArgs so `agy models` honors it. */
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

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const command = asString(ctx.config.command, "agy");
  const modelProvider = resolveAgyModelProvider(ctx.config);
  const configuredModel = asString(ctx.config.model, "").trim();
  const configuredFallbackModel = asString(ctx.config.fallbackModel, "").trim();
  const extraArgs = parseExtraArgs(ctx.config.extraArgs);
  const configuredEnv: Record<string, string> = {};
  applyConfiguredEnv(configuredEnv, ctx.config);
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...configuredEnv };

  const explicitSettings = extractSettingsArgs(extraArgs);
  const hasGeminiKey = resolveGeminiApiKey(configuredEnv, process.env) !== null;
  const fallbackDisabled = isApiFallbackDisabled(configuredEnv, process.env);
  const envFallbackModel = asString(probeEnv.AGY_FALLBACK_MODEL, "").trim();

  if (ctx.executionTarget && ctx.executionTarget.kind !== "local") {
    checks.push({
      code: "agy_remote_target_unverified",
      level: "warn",
      message: `This adapter only probes the Paperclip host. The configured ${ctx.environmentName ?? "remote"} environment was not tested.`,
      hint: "Confirm agy is installed and authenticated inside the remote environment, or run this agent on the local target.",
    });
  }

  let versionOk = false;
  try {
    const { stdout } = await execFileAsync(command, ["--version"], { timeout: 20_000 });
    const version = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    versionOk = version.length > 0;
    checks.push({
      code: "agy_command_found",
      level: "info",
      message: `Found ${command}${version ? ` (version ${version})` : ""}.`,
    });
  } catch (err) {
    checks.push({
      code: "agy_command_missing",
      level: "error",
      message: `Could not run "${command} --version".`,
      detail: describeError(err),
      hint: AGY_INSTALL_HINT,
    });
  }

  if (versionOk) {
    if (modelProvider === "gemini") {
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
          message: 'Model provider is set to "gemini", but GEMINI_API_KEY is not set.',
          hint: "Set GEMINI_API_KEY in host environment, Paperclip Secrets, or Environment variables, then re-test.",
        });
      }

      const settingsArgs =
        explicitSettings.length > 0 ? explicitSettings : ["--settings", AGY_GEMINI_SETTINGS_JSON];
      try {
        const { stdout } = await execFileAsync(command, [...settingsArgs, "models"], {
          env: probeEnv,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        const discovered = parseAgyModelsOutput(stdout);
        if (discovered.length > 0) {
          checks.push({
            code: "agy_models_listed",
            level: "info",
            message: `Authenticated (Gemini API key) — agy reports ${discovered.length} available models.`,
            detail: discovered
              .slice(0, 5)
              .map((model) => model.id)
              .join(", "),
          });
        } else {
          checks.push({
            code: "agy_models_empty",
            level: "warn",
            message: "agy ran but returned no models.",
            hint: "Verify your GEMINI_API_KEY in Google AI Studio.",
          });
        }
      } catch (err) {
        checks.push({
          code: "agy_models_failed",
          level: "error",
          message: "agy could not list models using GEMINI_API_KEY.",
          detail: describeError(err),
          hint: "Verify GEMINI_API_KEY is set and valid in Google AI Studio.",
        });
      }
    } else {
      // Auto mode ("") or Google-account-only ("account")
      const accountSettingsArgs =
        explicitSettings.length > 0 ? explicitSettings : ["--settings", AGY_ACCOUNT_SETTINGS_JSON];
      let accountAuthOk = false;
      try {
        const { stdout } = await execFileAsync(command, [...accountSettingsArgs, "models"], {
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
            message: `Google account authenticated — agy reports ${discovered.length} available models.`,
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
          level: modelProvider === "" && hasGeminiKey && !fallbackDisabled ? "warn" : "error",
          message: "agy could not list Google account models.",
          detail: describeError(err),
          hint: "Run `agy` interactively on this machine and complete the Antigravity login, then re-test.",
        });
      }

      // Check live Google account quota
      if (accountAuthOk && explicitSettings.length === 0) {
        const snapshot = await probeAccountUsage({ command, env: probeEnv });
        const bucket = classifyQuotaBucket(configuredModel);
        const bucketState = snapshot?.buckets[bucket];
        if (bucketState) {
          if (bucketState.exhausted) {
            const canFallback = modelProvider === "" && hasGeminiKey && !fallbackDisabled;
            checks.push({
              code: "agy_account_quota_exhausted",
              level: canFallback ? "info" : "warn",
              message:
                `${bucketState.reason ?? `${formatQuotaBucketName(bucket)} quota is 0%`}` +
                (canFallback
                  ? " — automatic Gemini API key fallback is active until reset."
                  : "."),
              ...(canFallback
                ? {}
                : {
                    hint: "Set GEMINI_API_KEY in host env (or switch to Auto mode) to fall back to Google AI Studio automatically.",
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

      // In Auto mode, also verify Gemini API key fallback readiness
      if (modelProvider === "" && explicitSettings.length === 0) {
        if (fallbackDisabled) {
          checks.push({
            code: "agy_api_fallback_disabled",
            level: "info",
            message: "Automatic Gemini API key fallback is disabled via AGY_DISABLE_API_FALLBACK.",
          });
        } else if (!hasGeminiKey) {
          checks.push({
            code: "agy_api_fallback_unconfigured",
            level: "info",
            message: "Gemini API key fallback is inactive (GEMINI_API_KEY not set in host env or agent config).",
            hint: "Set GEMINI_API_KEY in your host environment to enable automatic fallback for all agents.",
          });
        } else {
          try {
            const { stdout } = await execFileAsync(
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
                  ? `Gemini API fallback ready — GEMINI_API_KEY authenticated (${apiModels.length} models available).`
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

    if (configuredModel.length > 0 && configuredModel !== "auto") {
      const fallbackChoice = resolveApiFallbackModel(configuredModel, {
        configuredFallbackModel,
        envFallbackModel,
      });
      checks.push({
        code: "agy_model_configured",
        level: "info",
        message:
          fallbackChoice.remapped && modelProvider !== "account"
            ? `Agent is pinned to model "${configuredModel}" (Gemini API fallback: "${fallbackChoice.model}").`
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
