/**
 * @import { CallModel } from "./model";
 * @import { Tool, SandboxModeProvider } from "./tool";
 * @import { SessionState } from "./sessionStore.mjs";
 */

import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { styleText } from "node:util";
import { createAgent } from "./agent.mjs";
import {
  installClaudeCodePlugins,
  resolvePluginPaths,
} from "./claudeCodePlugin.mjs";
import { parseCliArgs, printHelp } from "./cli/args.mjs";
import { runAuthCommand } from "./cli/auth.mjs";
import { startBatchSession } from "./cli/batch.mjs";
import { runCostCommand } from "./cli/cost.mjs";
import { startInteractiveSession } from "./cli/interactive.mjs";
import { runTestApprovalCommand } from "./cli/testApproval.mjs";
import {
  isAutoCompactMisconfigured,
  loadAppConfig,
  resolveContextSoftLimit,
} from "./config.mjs";
import { loadAgentRoles } from "./context/loadAgentRoles.mjs";
import { loadPrompts } from "./context/loadPrompts.mjs";
import { AGENT_PROJECT_METADATA_DIR, USER_NAME } from "./env.mjs";
import { createFileAccess } from "./fileAccess.mjs";
import { setupMCPServer } from "./mcp/integration.mjs";
import { createCostTracker } from "./metrics/costTracker.mjs";
import { createModelCaller } from "./model.mjs";
import { createPrompt } from "./prompt.mjs";
import { listSessions, loadSession } from "./sessionStore.mjs";
import { createCompactContextTool } from "./tools/compactContext.mjs";
import { createExecCommandTool } from "./tools/execCommand.mjs";
import { createPatchFileTool } from "./tools/patchFile.mjs";
import { createReadFileTool, readFileToolName } from "./tools/readFile.mjs";
import { createReadImageTool } from "./tools/readImage.mjs";
import { createSwitchToMainAgentTool } from "./tools/switchToMainAgent.mjs";
import { createSwitchToSubagentTool } from "./tools/switchToSubagent.mjs";
import { createTmuxCommandTool } from "./tools/tmuxCommand.mjs";
import { createWebFetchTool } from "./tools/webFetch.mjs";
import { createWebSearchTool } from "./tools/webSearch.mjs";
import { createWriteFileTool } from "./tools/writeFile.mjs";
import { createToolUseApprover } from "./toolUseApprover.mjs";

/**
 * CLI entry point. Separated from top-level so that importing this module
 * does not start the application — required for code-coverage smoke tests.
 *
 * @param {string[]} argv - Typically `process.argv`.
 */
export async function main(argv = process.argv) {
  const cliArgs = parseCliArgs(argv);
  if (cliArgs instanceof Error) {
    console.error(cliArgs.message);
    process.exit(1);
  }

  // Ensure PLAIN_AGENT_SESSION_ID is set for $env resolution in config files.
  process.env.PLAIN_AGENT_SESSION_ID = generateSessionId();

  if (cliArgs.subcommand.type === "help") {
    printHelp();
    process.exit(0);
  }

  if (cliArgs.subcommand.type === "auth") {
    try {
      const exitCode = await runAuthCommand(cliArgs.subcommand);
      process.exit(exitCode);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message);
      process.exit(1);
    }
  }

  if (cliArgs.subcommand.type === "models") {
    const { appConfig } = await loadAppConfig({ skipTrustCheck: true });
    if (!appConfig.models || appConfig.models.length === 0) {
      console.error("No models found in configuration.");
      process.exit(1);
    }
    for (const model of appConfig.models) {
      const platform = model.platform;
      console.log(
        `${model.name}+${model.variant}\t(platform: ${platform.name}+${platform.variant})`,
      );
    }
    process.exit(0);
  }

  if (cliArgs.subcommand.type === "sessions") {
    const sessions = await listSessions();
    if (sessions.length === 0) {
      console.log("No resumable sessions in .plain-agent/sessions/.");
      process.exit(0);
    }
    for (const s of sessions) {
      console.log(
        `${s.sessionId}\t${s.modelName}\t(updated ${formatLocalDateTime(s.lastUpdatedAt)})`,
      );
    }
    process.exit(0);
  }

  if (cliArgs.subcommand.type === "install-claude-code-plugins") {
    await installClaudeCodePlugins();
    process.exit(0);
  }

  if (cliArgs.subcommand.type === "cost") {
    try {
      const exitCode = await runCostCommand({
        from: cliArgs.subcommand.from,
        to: cliArgs.subcommand.to,
      });
      process.exit(exitCode);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message);
      process.exit(1);
    }
  }

  if (cliArgs.subcommand.type === "test-approval") {
    const { appConfig } = await loadAppConfig({
      skipTrustCheck: true,
      configFiles: cliArgs.subcommand.config,
    });
    const exitCode = runTestApprovalCommand(appConfig);
    process.exit(exitCode);
  }

  if (cliArgs.subcommand.type === "sandbox") {
    const { appConfig } = await loadAppConfig({
      configFiles: cliArgs.subcommand.config,
    });
    if (!appConfig.sandbox) {
      console.error(
        "sandbox setting not found in config. Define a sandbox section in your config or specify one with -c.",
      );
      process.exit(1);
    }
    const sandbox = appConfig.sandbox;
    const argsToRun = [
      ...(sandbox.args || []),
      ...cliArgs.subcommand.passthroughArgs,
    ];
    const child = spawn(sandbox.command, argsToRun, { stdio: "inherit" });
    child.on("error", (err) => {
      console.error(`Failed to start sandbox: ${err.message}`);
      process.exit(1);
    });
    child.on("exit", (code) => {
      process.exit(code ?? 0);
    });
    return;
  }

  /** @type {SessionState | undefined} */
  let resumedState;
  if (
    ["interactive", "batch"].includes(cliArgs.subcommand.type) &&
    cliArgs.subcommand.session
  ) {
    const requestedId = cliArgs.subcommand.session;
    if (requestedId === "-") {
      const sessions = await listSessions();
      if (sessions.length === 0) {
        console.error(
          styleText(
            "red",
            "No resumable sessions found in .plain-agent/sessions/.",
          ),
        );
        process.exit(1);
      }
      resumedState = await loadSession(sessions[0].sessionId);
      if (!resumedState) {
        console.error(
          styleText(
            "red",
            `Failed to load latest session: ${sessions[0].sessionId}`,
          ),
        );
        process.exit(1);
      }
    } else {
      resumedState = await loadSession(requestedId);
      if (!resumedState) {
        console.error(
          styleText("red", `No saved session found for id: ${requestedId}`),
        );
        process.exit(1);
      }
    }
  }

  const startTime = resumedState
    ? new Date(resumedState.startTime)
    : new Date();
  const sessionId = resumedState
    ? resumedState.sessionId
    : process.env.PLAIN_AGENT_SESSION_ID;
  process.env.PLAIN_AGENT_SESSION_ID = sessionId;

  const isBatchMode = cliArgs.subcommand.type === "batch";
  /** @type {string[]} */
  const configFiles =
    cliArgs.subcommand.type === "batch" ||
    cliArgs.subcommand.type === "interactive"
      ? cliArgs.subcommand.config
      : [];

  const { appConfig, loadedConfigPath } = await loadAppConfig({
    skipUserConfig: isBatchMode,
    skipTrustCheck: isBatchMode,
    configFiles,
  });

  // In batch mode, skip human-readable output
  if (!isBatchMode) {
    if (loadedConfigPath.length > 0) {
      console.log(styleText("green", "\n⚡ Loaded configuration files"));
      console.log(loadedConfigPath.map((p) => `  ⤷ ${p}`).join("\n"));
    }

    if (appConfig.sandbox) {
      const sandboxStr = [
        appConfig.sandbox.command,
        ...(appConfig.sandbox.args || []),
        ...(appConfig.sandbox.separator ? [appConfig.sandbox.separator] : []),
      ].join(" ");
      console.log(styleText("green", "\n📦 Sandbox: on"));
      console.log(`  ⤷ ${sandboxStr}`);
    } else {
      console.log(styleText("yellow", "\n📦 Sandbox: off"));
    }

    if (resumedState) {
      console.log(
        styleText("green", `\n⏯  Resuming session: ${resumedState.sessionId}`),
      );
      if (resumedState.workingDir !== process.cwd()) {
        console.log(
          styleText(
            "yellow",
            `  ⚠️ workingDir differs (saved: ${resumedState.workingDir}, current: ${process.cwd()})`,
          ),
        );
      }
    }
  }

  /** @type {(() => Promise<void>)[]} */
  const mcpCleanups = [];

  /** @type {Tool[]} */
  const mcpTools = [];
  const mcpServerEntries = Object.entries(appConfig.mcpServers ?? {});
  if (mcpServerEntries.length > 0) {
    if (!isBatchMode) {
      console.log();
      for (const [serverName] of mcpServerEntries) {
        console.log(
          styleText("blue", `🔌 Connecting to MCP server: ${serverName}...`),
        );
      }
    }

    const mcpResults = await Promise.all(
      mcpServerEntries.map(async ([serverName, serverConfig]) => {
        const result = await setupMCPServer(serverName, serverConfig);
        return { serverName, ...result };
      }),
    );

    for (const { serverName, tools, stderrLogPath, cleanup } of mcpResults) {
      mcpTools.push(...tools);
      mcpCleanups.push(cleanup);
      if (!isBatchMode) {
        console.log(
          styleText(
            "green",
            `✅ Successfully connected to MCP server: ${serverName}`,
          ),
        );
        console.log(`  ⤷ stderr log: ${stderrLogPath}`);
      }
    }
  }

  const modelFromConfig = appConfig.model || "";
  const modelFromArgs =
    cliArgs.subcommand.type === "batch" ||
    cliArgs.subcommand.type === "interactive"
      ? cliArgs.subcommand.model
      : undefined;
  let modelNameWithVariant = modelFromArgs || modelFromConfig;

  if (resumedState) {
    // Switching models on resume is not supported. The model from the saved
    // session always wins. If config disagrees, warn and continue.
    if (
      modelNameWithVariant &&
      modelNameWithVariant !== resumedState.modelName
    ) {
      console.error(
        styleText(
          "yellow",
          [
            `⚠️ Model mismatch for session ${resumedState.sessionId}.`,
            `  saved model:   ${resumedState.modelName}`,
            `  current model: ${modelNameWithVariant}`,
            "Resuming with the saved model.",
          ].join("\n"),
        ),
      );
    }
    modelNameWithVariant = resumedState.modelName;
  }

  const [modelName, modelVariant] = modelNameWithVariant.split("+");
  const modelDef = (appConfig.models ?? []).find(
    (entry) => entry.name === modelName && entry.variant === modelVariant,
  );
  if (!modelDef) {
    throw new Error(
      `Model "${modelNameWithVariant}" not found in configuration.`,
    );
  }

  const platform = (appConfig.platforms ?? []).find(
    (entry) =>
      entry.name === modelDef.platform.name &&
      entry.variant === modelDef.platform.variant,
  );
  if (!platform) {
    throw new Error(
      `Platform ${modelDef.platform.name} variant=${modelDef.platform.variant} not found in configuration.`,
    );
  }

  const pluginPaths = resolvePluginPaths(appConfig.claudeCodePlugins ?? []);
  const [prompts, agentRoles] = await Promise.all([
    loadPrompts(pluginPaths),
    loadAgentRoles(pluginPaths),
  ]);

  const prompt = createPrompt({
    username: USER_NAME,
    modelName,
    workingDir: process.cwd(),
    today: new Date().toISOString().split("T")[0],
    sessionId,
    projectMetadataDir: AGENT_PROJECT_METADATA_DIR,
    agentRoles,
    skills: Array.from(prompts.values()).filter((p) => p.isSkill),
    userPreferences: appConfig.systemPrompt?.userPreferences ?? [],
  });

  /** @type {(Tool & SandboxModeProvider)[]} */
  const sandboxedTools = [];

  const execCommandTool = createExecCommandTool({
    env: appConfig.tools?.execCommand?.env,
    secrets: appConfig.tools?.execCommand?.secrets,
    sandbox: appConfig.sandbox,
  });
  sandboxedTools.push(execCommandTool);

  const fileAccess = createFileAccess(
    appConfig.sandbox,
    appConfig.tools?.execCommand?.env,
  );
  const patchFileTool = createPatchFileTool(undefined, {
    fileAccess,
    canReadPreview:
      cliArgs.subcommand.type === "batch"
        ? undefined
        : (filePath, target) =>
            toolUseApprover.canAutoApproveToolUse(
              { toolName: readFileToolName, input: { filePath } },
              target && { ...target, inputPath: filePath },
            ),
  });
  const builtinTools = [
    execCommandTool,
    createReadFileTool(fileAccess),
    createReadImageTool(fileAccess),
    createWriteFileTool(fileAccess),
    patchFileTool,
    createCompactContextTool(fileAccess),
    createSwitchToSubagentTool(fileAccess),
    createSwitchToMainAgentTool(fileAccess),
  ];

  if (appConfig.tools?.tmux?.enabled) {
    const tmuxCommandTool = createTmuxCommandTool({
      sandbox: appConfig.sandbox,
    });
    builtinTools.push(tmuxCommandTool);
    sandboxedTools.push(tmuxCommandTool);
  }

  if (appConfig.tools?.webSearch) {
    const webSearchConfig = appConfig.tools.webSearch;
    if (
      webSearchConfig.provider === "command" ||
      webSearchConfig.provider === "bedrock-agentcore"
    ) {
      const webSearchCallModel = createModelCaller({
        ...modelDef,
        platform: {
          ...modelDef.platform,
          ...platform,
        },
      });
      builtinTools.push(
        createWebSearchTool({
          ...webSearchConfig,
          modelCaller: webSearchCallModel,
        }),
      );
    } else {
      builtinTools.push(createWebSearchTool(webSearchConfig));
    }
  }

  if (appConfig.tools?.webFetch) {
    const webFetchConfig = appConfig.tools.webFetch;
    if (webFetchConfig.provider === "command") {
      const webFetchCallModel = createModelCaller({
        ...modelDef,
        platform: {
          ...modelDef.platform,
          ...platform,
        },
      });
      builtinTools.push(
        createWebFetchTool({
          ...webFetchConfig,
          modelCaller: webFetchCallModel,
        }),
      );
    } else {
      builtinTools.push(createWebFetchTool(webFetchConfig));
    }
  }

  const tools = [...builtinTools, ...mcpTools];
  const toolByName = new Map(tools.map((tool) => [tool.def.name, tool]));

  const toolUseApprover = createToolUseApprover({
    maxApprovals: appConfig.autoApproval?.maxApprovals ?? 50,
    defaultAction: appConfig.autoApproval?.defaultAction || "ask",
    patterns: appConfig.autoApproval?.patterns || [],
    allowedPaths: appConfig.autoApproval?.allowedPaths ?? [],
    resolveFileTarget: ({ toolName, input }) =>
      toolByName.get(toolName)?.resolveFileTarget?.(input),
    allowGitUnmanagedFiles:
      appConfig.autoApproval?.allowGitUnmanagedFiles ?? false,
    maskApprovalInput: (toolName, input) =>
      toolByName.get(toolName)?.maskApprovalInput?.(input) ?? input,
    findAutoApprovalBlocker: (toolName, input) =>
      toolByName.get(toolName)?.findAutoApprovalBlocker?.(input),
    shouldSkipPathValidation: appConfig.sandbox
      ? (toolName, input) =>
          sandboxedTools.some(
            (tool) =>
              toolName === tool.def.name &&
              tool.getSandboxMode(input)?.mode === "sandbox",
          )
      : undefined,
  });

  const sessionModelDef = {
    ...modelDef,
    platform: {
      ...modelDef.platform,
      ...platform,
    },
  };

  const contextSoftLimit = resolveContextSoftLimit(
    appConfig.autoCompact,
    modelNameWithVariant,
  );

  const inputTokensKeys = modelDef.autoCompact?.inputTokensKeys;
  if (isAutoCompactMisconfigured(contextSoftLimit, inputTokensKeys)) {
    console.error(
      styleText(
        "yellow",
        `⚠️ autoCompact.softLimit is set but model "${modelNameWithVariant}" has no autoCompact.inputTokensKeys.`,
      ),
    );
  }

  const costTracker = createCostTracker(modelDef.cost);
  if (resumedState?.tokenUsageHistory) {
    costTracker.restoreUsageHistory(resumedState.tokenUsageHistory);
  }

  /** @param {CallModel} callModel @returns {CallModel} */
  const withCostTracking = (callModel) => async (input) => {
    let usageReported = false;
    const output = await callModel({
      ...input,
      onUsage(usage) {
        usageReported = true;
        costTracker.recordUsage(usage);
        input.onUsage?.(usage);
      },
    });
    if (
      !usageReported &&
      !(output instanceof Error) &&
      output.providerTokenUsage
    ) {
      costTracker.recordUsage(output.providerTokenUsage);
    }
    return output;
  };

  const budgetSoftLimit =
    cliArgs.subcommand.type === "batch" && cliArgs.subcommand.budgetSoftLimit
      ? cliArgs.subcommand.budgetSoftLimit
      : undefined;

  const agent = createAgent({
    callModel: withCostTracking(createModelCaller(sessionModelDef)),
    reviewCallModel: withCostTracking(
      createModelCaller(sessionModelDef, { explicitCaching: false }),
    ),
    prompt,
    tools,
    toolUseApprover,
    agentRoles,
    sessionMetadata: {
      sessionId,
      modelName: modelNameWithVariant,
      workingDir: process.cwd(),
      startTime,
    },
    initialState: resumedState,
    contextSoftLimit,
    inputTokensKeys,
    budget: budgetSoftLimit
      ? {
          softLimits: [
            budgetSoftLimit.type === "time"
              ? { type: "time", seconds: budgetSoftLimit.seconds }
              : { type: "turns", turns: budgetSoftLimit.turns },
          ],
          promptOnSoftLimitExceeded: budgetSoftLimit.promptOnExceed,
        }
      : undefined,
  });

  const sessionOptions = {
    agent,
    sessionId,
    modelName: modelNameWithVariant,
    sandbox: Boolean(appConfig.sandbox),
    startTime,
    costTracker,
    onStop: async () => {
      for (const cleanup of mcpCleanups) {
        await cleanup();
      }
    },
  };

  if (cliArgs.subcommand.type === "batch") {
    const prompt = cliArgs.subcommand.prompt;
    if (!prompt) {
      throw new Error("Batch task is required in batch mode");
    }
    await startBatchSession({
      ...sessionOptions,
      prompt,
    });
    return;
  }

  startInteractiveSession({
    ...sessionOptions,
    execCommandTool,
    readPatchPreview: patchFileTool.readPreview,
    notifyCmd: appConfig.notifyCmd,
    claudeCodePlugins: resolvePluginPaths(appConfig.claudeCodePlugins ?? []),
  });
}

/**
 * Generate a session id of the form `YYYY-MM-DD-HHMM-<3 random base36 chars>`.
 * The random suffix avoids collisions when multiple `plain` processes start
 * within the same minute. `randomInt` is uniform over `[0, 36 ** 3)`, so
 * each suffix character is unbiased.
 *
 * @param {Date} [now]
 * @returns {string}
 */
function generateSessionId(now = new Date()) {
  const date = [
    `${now.getFullYear()}-${`0${now.getMonth() + 1}`.slice(-2)}-${`0${now.getDate()}`.slice(-2)}`,
    `0${now.getHours()}`.slice(-2) + `0${now.getMinutes()}`.slice(-2),
  ].join("-");
  const suffix = randomInt(36 ** 3)
    .toString(36)
    .padStart(3, "0");
  return `${date}-${suffix}`;
}

/**
 * Format an ISO 8601 timestamp as `YYYY-MM-DD HH:MM:SS` in the local timezone.
 *
 * @param {string} iso
 * @returns {string}
 */
function formatLocalDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const y = d.getFullYear();
  const mo = `${d.getMonth() + 1}`.padStart(2, "0");
  const da = `${d.getDate()}`.padStart(2, "0");
  const h = `${d.getHours()}`.padStart(2, "0");
  const mi = `${d.getMinutes()}`.padStart(2, "0");
  const s = `${d.getSeconds()}`.padStart(2, "0");
  return `${y}-${mo}-${da} ${h}:${mi}:${s}`;
}
