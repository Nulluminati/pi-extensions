/**
 * Worker model configuration.
 *
 * Mirrors the small-model config pattern: the JSON config file supplies the
 * model and thinking level, and environment variables override them on top.
 * Nothing is hardcoded. spawn_worker fails with a descriptive error when no
 * worker model is configured. The selected model and thinking level are passed
 * to every worker process as `--model` and `--thinking`; the child resolves its
 * own auth. `/worker-model` resolves the model before saving.
 */

import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isNodeError } from "./errors.ts";
import { writeJsonAtomic } from "./json-atomic.ts";
import { agentConfigPath } from "./paths.ts";
import { parseSmallModelSpec } from "./small-model.ts";
import { THINKING_LEVELS } from "./thinking-levels.ts";

// --- Constants ---

export const WORKER_MODEL_ENV_VAR = "PI_WORKER_MODEL";
export const WORKER_MODEL_THINKING_ENV_VAR = "PI_WORKER_MODEL_THINKING";
export const WORKER_MODEL_CONFIG_ENV_VAR = "PI_WORKER_MODEL_CONFIG";
export const DEFAULT_WORKER_THINKING_LEVEL: ThinkingLevel = "high";

/** API id pi assigns to a model registered with `registerVirtualModel`. */
const VIRTUAL_MODEL_API = "pi-virtual";

// --- Types ---

export interface WorkerModelConfig {
  provider: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

export interface WorkerModelSelection {
  /** `provider/model-id` string for the worker's --model flag. */
  model: string;
  thinkingLevel: ThinkingLevel;
  source: "environment" | "config";
}

interface ConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

// --- Config file ---

export function resolveWorkerModelConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  agentDir = getAgentDir(),
): string {
  const override = env[WORKER_MODEL_CONFIG_ENV_VAR]?.trim();
  return override || agentConfigPath("worker-model", agentDir);
}

/**
 * Load the configured worker model from the environment on top of the config
 * file. `PI_WORKER_MODEL` replaces the provider and model;
 * `PI_WORKER_MODEL_THINKING`, when set, replaces the thinking level. Both
 * variables together fully override the file, so the file is not read in that
 * case. Throws a descriptive error (including the config path) when
 * unconfigured or malformed.
 */
export function loadWorkerModelConfig(options: ConfigOptions = {}): {
  config: WorkerModelConfig;
  source: "environment" | "config";
} {
  const env = options.env ?? process.env;
  const environmentModel = parseEnvironmentModel(env);
  const environmentThinking = parseEnvironmentThinkingLevel(env);

  if (environmentModel && environmentThinking) {
    return {
      config: { ...environmentModel, thinkingLevel: environmentThinking },
      source: "environment",
    };
  }

  const configPath = options.configPath ?? resolveWorkerModelConfigPath(env);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      if (!environmentModel) {
        throw new Error(
          `Global worker model is not configured. Run /worker-model to select one or set ${WORKER_MODEL_ENV_VAR} (${configPath}).`,
        );
      }
      return {
        config: {
          ...environmentModel,
          thinkingLevel: environmentThinking ?? DEFAULT_WORKER_THINKING_LEVEL,
        },
        source: "environment",
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read global worker model config ${configPath}: ${message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid global worker model config ${configPath}: expected an object.`);
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.provider !== "string" ||
    !value.provider.trim() ||
    typeof value.model !== "string" ||
    !value.model.trim()
  ) {
    throw new Error(
      `Invalid global worker model config ${configPath}: provider and model must be non-empty strings.`,
    );
  }

  // Validate the saved level even when an environment override wins, like loadSmallModelConfig.
  const saved: WorkerModelConfig = {
    provider: value.provider.trim(),
    model: value.model.trim(),
    thinkingLevel: parseThinkingLevel(value.thinkingLevel, "thinkingLevel"),
  };

  return {
    config: {
      provider: environmentModel?.provider ?? saved.provider,
      model: environmentModel?.model ?? saved.model,
      thinkingLevel: environmentThinking ?? saved.thinkingLevel,
    },
    source: environmentModel ? "environment" : "config",
  };
}

function parseEnvironmentModel(
  env: NodeJS.ProcessEnv,
): Pick<WorkerModelConfig, "provider" | "model"> | undefined {
  const environmentSpec = env[WORKER_MODEL_ENV_VAR]?.trim();
  if (!environmentSpec) return undefined;
  const parsed = parseSmallModelSpec(environmentSpec);
  if (!parsed) {
    throw new Error(
      `Invalid ${WORKER_MODEL_ENV_VAR} value "${environmentSpec}". Expected provider/model-id.`,
    );
  }
  return parsed;
}

/** An empty variable counts as unset, like an empty PI_WORKER_MODEL. */
function parseEnvironmentThinkingLevel(env: NodeJS.ProcessEnv): ThinkingLevel | undefined {
  const value = env[WORKER_MODEL_THINKING_ENV_VAR]?.trim();
  if (!value) return undefined;
  return parseThinkingLevel(value, WORKER_MODEL_THINKING_ENV_VAR);
}

export async function saveWorkerModelConfig(
  config: WorkerModelConfig,
  configPath: string,
): Promise<void> {
  await writeJsonAtomic(configPath, config, { mode: 0o600 });
}

// --- Resolution ---

/**
 * Reject a worker model the session cannot use. `/worker-model` validates
 * before saving, so a typo cannot leave a config that breaks every later
 * spawn_worker. Throws a user-facing message, like
 * resolveSmallModelFromConfig.
 */
export async function assertWorkerModelUsable(
  config: WorkerModelConfig,
  ctx: ExtensionContext,
): Promise<void> {
  const label = `${config.provider}/${config.model}`;
  const replaceAdvice = "Run /worker-model to replace it.";
  const model = ctx.modelRegistry.find(config.provider, config.model);
  if (!model) throw new Error(`Global worker model not found: ${label}. ${replaceAdvice}`);
  if (!model.input.includes("text")) {
    throw new Error(`Global worker model ${label} does not accept text. ${replaceAdvice}`);
  }

  // A virtual model routes to physical models at request time, and pi resolves its auth as
  // `{ auth: {}, source: "virtual" }`, so it has no API key of its own. The router skips the
  // providers that have none.
  const virtual = model.api === VIRTUAL_MODEL_API;
  const authResult = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!authResult?.ok || (!virtual && !authResult.apiKey)) {
    throw new Error(
      `No credentials for global worker model ${label}. Configure its provider first.`,
    );
  }
}

/**
 * Resolve the configured model for a delegated worker. The environment layers
 * over the config file. Throws when neither source provides a valid model.
 */
export async function resolveWorkerModelSpec(
  options: ConfigOptions = {},
): Promise<WorkerModelSelection> {
  const loaded = loadWorkerModelConfig(options);
  return {
    model: `${loaded.config.provider}/${loaded.config.model}`,
    thinkingLevel: loaded.config.thinkingLevel,
    source: loaded.source,
  };
}

// --- Helpers ---

export function isWorkerThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.has(value as ThinkingLevel);
}

function parseThinkingLevel(value: unknown, source: string): ThinkingLevel {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_WORKER_THINKING_LEVEL;
  }
  if (typeof value === "string" && isWorkerThinkingLevel(value)) return value;
  throw new Error(
    `Invalid ${source} value "${String(value)}". Expected off, minimal, low, medium, high, xhigh, or max.`,
  );
}
