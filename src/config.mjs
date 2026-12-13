/**
 * @import { AppConfig } from "./config";
 * @import { AllowedEffectConfig } from "./effect";
 * @import { ToolUsePattern } from "./tool";
 * @import { ModelDefinition } from "./model.definition";
 */

/**
 * @typedef {ToolUsePattern & { source?: string }} ToolUsePatternWithSource
 * @typedef {AllowedEffectConfig & { source?: string }} AllowedEffectConfigWithSource
 * @typedef {Pick<AppConfig, "models" | "platforms">} ModelCatalog
 * @typedef {{name: string, variant: string}} CatalogIdentity
 * @typedef {(entry: CatalogIdentity) => CatalogIdentity | undefined} ReadCatalogIdentity
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { styleText } from "node:util";
import { parseEffectTarget } from "./effectTarget.mjs";
import {
  AGENT_PROJECT_METADATA_DIR,
  AGENT_ROOT,
  AGENT_USER_CONFIG_DIR,
  TRUSTED_CONFIG_HASHES_DIR,
} from "./env.mjs";
import { evalJSONConfig } from "./utils/evalJSONConfig.mjs";

const predefinedConfigPath = path.join(
  AGENT_ROOT,
  "config/config.predefined.json",
);

/**
 * @typedef {Object} LoadAppConfigOptions
 * @property {boolean} [skipTrustCheck] - Skip trust check for config files
 * @property {string[]} [configFiles] - Additional config files to load (for batch mode)
 * @property {boolean} [skipUserConfig] - Skip default user config files (for batch mode)
 */

/**
 * @param {LoadAppConfigOptions} [options]
 * @returns {Promise<{appConfig: AppConfig, loadedConfigPath: string[]}>}
 */
export async function loadAppConfig(options = {}) {
  const {
    skipTrustCheck = false,
    configFiles = [],
    skipUserConfig = false,
  } = options;

  // Always load predefined config
  const paths = [predefinedConfigPath];

  if (!skipUserConfig) {
    paths.push(
      `${AGENT_USER_CONFIG_DIR}/config.json`,
      `${AGENT_USER_CONFIG_DIR}/config.local.json`,
      `${AGENT_PROJECT_METADATA_DIR}/config.json`,
      `${AGENT_PROJECT_METADATA_DIR}/config.local.json`,
    );
  }

  // Add explicitly specified config files
  paths.push(...configFiles);

  /** @type {string[]} */
  const loadedConfigPath = [];
  /** @type {AppConfig} */
  let merged = {};

  for (const filePath of paths) {
    const config = await loadConfigFile(path.resolve(filePath), skipTrustCheck);
    if (Object.keys(config).length) {
      loadedConfigPath.push(filePath);
    }
    merged = mergeAppConfig(merged, config, filePath);
  }

  return { appConfig: merged, loadedConfigPath };
}

/**
 * Load a model from the built-in catalog and the named config files. Resolve
 * names and variants first, then load settings for the selected entries. The
 * named files are read without the interactive trust check because the caller
 * selected them explicitly; this is intended for non-interactive runs such as
 * the effect-review benchmark.
 * @param {string} selector
 * @param {string[]} configFiles
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<ModelDefinition>}
 */
export async function loadConfiguredModel(
  selector,
  configFiles,
  env = process.env,
) {
  /** @type {ModelCatalog} */
  let catalog = {};
  for (const source of [predefinedConfigPath, ...configFiles]) {
    const file = path.resolve(source);
    const raw = await readConfigFile(file, true);
    if (!raw) throw new Error(`Config file not found: ${file}`);
    // Entries keep $env placeholders until the selected model is resolved.
    catalog = mergeModelCatalog(catalog, /** @type {ModelCatalog} */ (raw));
  }

  const selected = findModelDefinition(catalog, selector, (entry) =>
    readRawIdentity(entry, env),
  );
  try {
    return /** @type {ModelDefinition} */ (evalJSONConfig(selected, env));
  } catch (error) {
    throw new Error(
      "Could not load the selected model settings. Check its config and environment.",
      {
        cause: error,
      },
    );
  }
}

/**
 * Find a model and apply the matching platform settings.
 * @param {ModelCatalog} catalog
 * @param {string} selector
 * @returns {ModelDefinition}
 */
export function resolveModelDefinition(catalog, selector) {
  return findModelDefinition(catalog, selector, (entry) => entry);
}

/**
 * Merge a single config file's contents into the accumulated config.
 *
 * Arrays are concatenated with the current `config` items first, so the
 * last-processed file's values come first overall. Objects are merged with
 * later files overriding.
 *
 * @param {AppConfig} merged - The accumulated config so far.
 * @param {AppConfig} config - The config read from the current file.
 * @param {string} source - File path of the current config (used as the
 *   `source` tag on auto-approval patterns/tests).
 * @returns {AppConfig}
 */
export function mergeAppConfig(merged, config, source) {
  return {
    model: config.model || merged.model,
    ...mergeModelCatalog(merged, config),
    systemPrompt: {
      userPreferences: [
        ...(config.systemPrompt?.userPreferences ?? []),
        ...(merged.systemPrompt?.userPreferences ?? []),
      ],
    },
    autoApproval: {
      defaultAction:
        config.autoApproval?.defaultAction ??
        merged.autoApproval?.defaultAction,
      patterns: [
        ...(config.autoApproval?.patterns ?? []).map(
          (p) =>
            /** @type {ToolUsePatternWithSource} */ ({
              ...p,
              source,
            }),
        ),
        ...(merged.autoApproval?.patterns ?? []),
      ],
      maxApprovals:
        config.autoApproval?.maxApprovals ?? merged.autoApproval?.maxApprovals,
      allowedPaths: [
        ...(config.autoApproval?.allowedPaths ?? []),
        ...(merged.autoApproval?.allowedPaths ?? []),
      ],
      allowedEffects: [
        ...(config.autoApproval?.allowedEffects ?? []).map(
          (entry) =>
            /** @type {AllowedEffectConfigWithSource} */ ({
              ...entry,
              source,
            }),
        ),
        ...(merged.autoApproval?.allowedEffects ?? []),
      ],
      allowGitUnmanagedFiles:
        config.autoApproval?.allowGitUnmanagedFiles ??
        merged.autoApproval?.allowGitUnmanagedFiles,
      tests: [
        ...(config.autoApproval?.tests ?? []).map((t) => ({
          ...t,
          source,
        })),
        ...(merged.autoApproval?.tests ?? []),
      ],
    },
    sandbox: config.sandbox ?? merged.sandbox,
    tools: {
      webSearch: config.tools?.webSearch
        ? {
            ...(merged.tools?.webSearch ?? {}),
            ...config.tools.webSearch,
          }
        : merged.tools?.webSearch,
      webFetch: config.tools?.webFetch
        ? {
            ...(merged.tools?.webFetch ?? {}),
            ...config.tools.webFetch,
          }
        : merged.tools?.webFetch,
      tmux: config.tools?.tmux
        ? {
            ...(merged.tools?.tmux ?? {}),
            ...config.tools.tmux,
          }
        : merged.tools?.tmux,
      execCommand: config.tools?.execCommand
        ? {
            ...(merged.tools?.execCommand ?? {}),
            ...config.tools.execCommand,
          }
        : merged.tools?.execCommand,
    },
    mcpServers: {
      ...(merged.mcpServers ?? {}),
      ...(config.mcpServers ?? {}),
    },
    autoCompact: config.autoCompact
      ? {
          softLimit:
            config.autoCompact.softLimit ?? merged.autoCompact?.softLimit,
          softLimitPerModelPrefix: {
            ...(merged.autoCompact?.softLimitPerModelPrefix ?? {}),
            ...(config.autoCompact.softLimitPerModelPrefix ?? {}),
          },
        }
      : merged.autoCompact,
    notifyCmd: config.notifyCmd ?? merged.notifyCmd,
    claudeCodePlugins: [
      ...(merged.claudeCodePlugins ?? []),
      ...(config.claudeCodePlugins ?? []),
    ],
  };
}

const EFFECT_KINDS = new Set(["read", "write", "publish", "delete"]);

/**
 * Parse `autoApproval.allowedEffects` into comparable entries. Throws when an
 * entry can never match, so a broken config fails at startup instead of
 * silently approving nothing.
 * @param {AllowedEffectConfig[]} entries
 * @returns {import("./effect").AllowedEffect[]}
 */
export function resolveAllowedEffects(entries) {
  return entries.map((entry) => parseAllowedEffect(entry));
}

/**
 * @param {AllowedEffectConfig} entry
 * @returns {import("./effect").AllowedEffect}
 */
function parseAllowedEffect(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("Invalid autoApproval.allowedEffects entry.");
  }
  const source = /** @type {AllowedEffectConfigWithSource} */ (entry).source;
  const where = source ? ` in ${source}` : "";
  if (typeof entry.kind !== "string" || !EFFECT_KINDS.has(entry.kind)) {
    throw new Error(
      `Invalid autoApproval.allowedEffects kind "${entry.kind}"${where}. Use read, write, publish, or delete.`,
    );
  }
  const target = parseEffectTarget(entry.target);
  if (!target) {
    throw new Error(
      `Invalid autoApproval.allowedEffects target "${entry.target}"${where}.`,
    );
  }
  return { kind: entry.kind, target };
}

/**
 * @param {string} filePath
 * @param {boolean} [skipTrustCheck=false]
 * @returns {Promise<AppConfig>}
 */
export async function loadConfigFile(filePath, skipTrustCheck = false) {
  const raw = await readConfigFile(filePath, skipTrustCheck);
  if (!raw) return {};
  try {
    return /** @type {AppConfig} */ (evalJSONConfig(raw));
  } catch (error) {
    throw new Error(`Failed to parse JSON config at ${filePath}`, {
      cause: error,
    });
  }
}

/** @param {ModelCatalog} merged @param {ModelCatalog} config */
function mergeModelCatalog(merged, config) {
  return {
    models: [...(config.models ?? []), ...(merged.models ?? [])],
    platforms: [...(config.platforms ?? []), ...(merged.platforms ?? [])],
  };
}

/** @param {ModelCatalog} catalog @param {string} selector @param {ReadCatalogIdentity} readIdentity @returns {ModelDefinition} */
function findModelDefinition(catalog, selector, readIdentity) {
  const model = catalog.models?.find((entry) => {
    const identity = readIdentity(entry);
    return identity && `${identity.name}+${identity.variant}` === selector;
  });
  if (!model)
    throw new Error(`Model "${selector}" not found in configuration.`);
  const target = readIdentity(model.platform);
  if (!target) {
    throw new Error(
      `Could not resolve the platform name and variant for model "${selector}".`,
    );
  }
  const platform = catalog.platforms?.find((entry) => {
    const identity = readIdentity(entry);
    return (
      identity?.name === target.name && identity?.variant === target.variant
    );
  });
  if (!platform) {
    throw new Error(
      `Platform "${target.name}+${target.variant}" not found in configuration.`,
    );
  }
  return { ...model, platform: { ...model.platform, ...platform } };
}

/** @param {CatalogIdentity | null | undefined} entry @param {NodeJS.ProcessEnv} env */
function readRawIdentity(entry, env) {
  if (entry == null) return undefined;
  try {
    const resolvedName = evalJSONConfig(entry.name, env);
    const resolvedVariant = evalJSONConfig(entry.variant, env);
    if (
      typeof resolvedName === "string" &&
      typeof resolvedVariant === "string"
    ) {
      return { name: resolvedName, variant: resolvedVariant };
    }
  } catch {
    // An unrelated entry may depend on an unset environment variable.
  }
}

/** @param {string} filePath @param {boolean} skipTrustCheck @returns {Promise<unknown>} */
async function readConfigFile(filePath, skipTrustCheck) {
  let content;
  try {
    content = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }

  const hash = crypto.createHash("sha256").update(content).digest("hex");
  const isTrusted = skipTrustCheck || (await isConfigHashTrusted(hash));

  if (!isTrusted) {
    if (!process.stdout.isTTY) {
      console.error(
        styleText(
          "yellow",
          `WARNING: Config file found at '${filePath}' but cannot ask for approval without a TTY. Skipping.`,
        ),
      );
      return undefined;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const answer = await new Promise((resolve) => {
      console.log(styleText("blue", `\nFound a config file at ${filePath}`));
      rl.question(
        styleText("yellow", "Do you want to load this file? (y/N) "),
        (ans) => {
          rl.close();
          resolve(ans);
        },
      );
    });

    if (answer.toLowerCase() !== "y") {
      console.log(styleText("yellow", "Skipping local config file."));
      return undefined;
    }

    await trustConfigHash(hash);
  }

  try {
    const commentRemovedContent = content.replace(/^ *\/\/.+$/gm, "");
    return JSON.parse(commentRemovedContent);
  } catch (err) {
    throw new Error(`Failed to parse JSON config at ${filePath}`, {
      cause: err,
    });
  }
}

/**
 * @param {string} hash
 * @returns {Promise<boolean>}
 */
async function isConfigHashTrusted(hash) {
  try {
    await fs.access(path.join(TRUSTED_CONFIG_HASHES_DIR, hash));
    return true;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/**
 * @param {string} hash
 */
async function trustConfigHash(hash) {
  await fs.mkdir(TRUSTED_CONFIG_HASHES_DIR, { recursive: true });
  await fs.writeFile(path.join(TRUSTED_CONFIG_HASHES_DIR, hash), "");
}

/**
 * Check whether auto-compact is effectively disabled because the model
 * definition lacks `autoCompact.inputTokensKeys`.
 *
 * @param {number | undefined} contextSoftLimit
 * @param {string[] | undefined} inputTokensKeys
 * @returns {boolean}
 */
export function isAutoCompactMisconfigured(contextSoftLimit, inputTokensKeys) {
  return Boolean(
    contextSoftLimit && (!inputTokensKeys || inputTokensKeys.length === 0),
  );
}

/**
 * Resolve the effective context soft limit for the given model.
 *
 * @param {AppConfig["autoCompact"]} autoCompact
 * @param {string} modelNameWithVariant - e.g. "claude-sonnet-4-6+thinking-high"
 * @returns {number | undefined}
 */
export function resolveContextSoftLimit(autoCompact, modelNameWithVariant) {
  if (!autoCompact) return undefined;
  const perPrefix = autoCompact.softLimitPerModelPrefix;
  const matched = perPrefix
    ? Object.entries(perPrefix).find(([prefix]) =>
        modelNameWithVariant.startsWith(prefix),
      )?.[1]
    : undefined;
  return matched ?? autoCompact.softLimit ?? undefined;
}
