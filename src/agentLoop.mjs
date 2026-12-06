/**
 * @import { AgentEventSink, AgentBudgetConfig, ToolApprovalDecision } from "./agent"
 * @import { StateManager } from "./agentState.mjs"
 * @import { CallModel, MessageContentText, MessageContentImage, MessageContentToolResult, PartialMessageContent, MessageContentToolUse, ProviderTokenUsage } from "./model"
 * @import { ToolDefinition, ToolUseApprover, ToolUseCheckResult } from "./tool"
 * @import { ToolExecutor } from "./toolExecutor.mjs";
 * @import { SubagentManager } from "./subagent.mjs"
 * @import { CompactContextInput } from "./tools/compactContext"
 */

import { styleText } from "node:util";
import { reviewToolBatch } from "./modelReview.mjs";
import { buildCompactPrompt } from "./prompt.mjs";
import { compactContextToolName } from "./tools/compactContext.mjs";
import { isModelReviewAction } from "./toolUseApprover.mjs";

/**
 * @typedef {Object} PauseSignal
 * @property {() => boolean} isPaused - Returns true if auto-approve should be paused
 * @property {() => void} reset - Resets the paused state
 */

/**
 * @typedef {Object} AgentLoopConfig
 * @property {CallModel} callModel - Function to call the language model
 * @property {StateManager} stateManager - State manager for message handling
 * @property {ToolDefinition[]} toolDefs - Tool definitions for the model
 * @property {ToolExecutor} toolExecutor - Tool executor instance
 * @property {AgentEventSink} emitEvent - Sink that pushes agent events onto the output stream
 * @property {ToolUseApprover} toolUseApprover - Tool use approval checker
 * @property {SubagentManager} subagentManager - Subagent manager instance
 * @property {PauseSignal} pauseSignal - Signal to pause auto-approve after current tool completes
 * @property {number} [contextSoftLimit] - Soft limit on input tokens for auto-compact
 * @property {string[]} [inputTokensKeys] - Keys in providerTokenUsage to sum for input token count
 * @property {AgentBudgetConfig} [budget]
 */

/**
 * @typedef {ReturnType<typeof createAgentLoop>} AgentLoop
 */

/**
 * Create an agent loop handler
 * @param {AgentLoopConfig} config
 */
export function createAgentLoop({
  callModel,
  stateManager,
  toolDefs,
  toolExecutor,
  emitEvent,
  toolUseApprover,
  subagentManager,
  pauseSignal,
  contextSoftLimit,
  inputTokensKeys,
  budget,
}) {
  const loopCreatedAt = new Date();
  const state = {
    turns: 0,
    turnsAfterBudgetSoftLimitPrompt: -1,
  };

  /** @param {ProviderTokenUsage | undefined} usage */
  function recordTokenUsage(usage) {
    if (usage) emitEvent({ timestamp: new Date(), type: "token_usage", usage });
  }

  /**
   * Reset per-turn signals, apply a state mutation, then run the turn loop.
   * @param {() => void | Promise<void>} mutate
   * @param {boolean} [continueTurn]
   * @returns {Promise<void>}
   */
  async function runTurn(mutate, continueTurn = true) {
    pauseSignal.reset();
    toolUseApprover.resetApprovalCount();
    await mutate();
    if (continueTurn) await runTurnLoop();
    emitEvent({ timestamp: new Date(), type: "turn_end" });
  }

  /**
   * Append user input and run the agent turn loop
   * @param {(MessageContentText | MessageContentImage)[]} input - User input content
   * @returns {Promise<void>}
   */
  async function handleUserInput(input) {
    await runTurn(() => {
      stateManager.appendMessages([{ role: "user", content: input }]);
    });
  }

  /**
   * Answer a pending tool-approval request and run the agent turn loop.
   * @param {ToolApprovalDecision} decision
   * @returns {Promise<void>}
   */
  async function respondToToolApproval(decision) {
    await runTurn(
      () =>
        applyToolApprovalDecision(
          { stateManager, toolExecutor, subagentManager },
          decision,
        ),
      decision.action === "allow" || !decision.stop,
    );
  }

  /**
   * Resume the conversation without adding new user input.
   * @returns {Promise<void>}
   */
  async function resume() {
    await runTurn(() => {});
  }

  /**
   * Run the main agent turn loop
   * @returns {Promise<void>}
   */
  async function runTurnLoop() {
    const maxThinkingLoops = 5;
    const turnLoopState = {
      thinkingLoops: 0,
      turnsAfterCompactPrompt: -1,
      turnsSinceSubagentReminder: 0,
    };

    while (true) {
      // Check if auto-approve was paused by Ctrl-C during tool execution
      if (pauseSignal.isPaused()) {
        pauseSignal.reset();
        break;
      }

      state.turns++;

      // Cache the prefix that survives the switch back to the main agent.
      const switchMessageIndex =
        subagentManager.getActiveSubagent()?.switchMessageIndex;
      const additionalCacheBreakpointIndices =
        switchMessageIndex !== undefined && switchMessageIndex > 0
          ? [switchMessageIndex - 1]
          : undefined;

      const modelOutput = await callModel({
        messages: stateManager.getMessages(),
        tools: toolDefs,
        additionalCacheBreakpointIndices,
        /**
         * @param {PartialMessageContent} partialContent
         */
        onPartialMessageContent: (partialContent) => {
          emitEvent({
            timestamp: new Date(),
            type: "partial_message_content",
            partialContent,
          });
        },
      });

      if (modelOutput instanceof Error) {
        emitEvent({ timestamp: new Date(), type: "error", error: modelOutput });
        break;
      }

      const { message: assistantMessage, providerTokenUsage } = modelOutput;
      stateManager.appendMessages([assistantMessage]);
      recordTokenUsage(providerTokenUsage);

      // Gemini may stop with "thinking" -> continue
      const lastContent = assistantMessage.content.at(-1);
      if (lastContent?.type === "thinking") {
        turnLoopState.thinkingLoops += 1;
        if (turnLoopState.thinkingLoops > maxThinkingLoops) {
          break;
        }

        stateManager.appendMessages([
          {
            role: "user",
            content: [{ type: "text", text: "System: Continue" }],
          },
        ]);
        console.error(
          styleText(
            "yellow",
            `\nModel is thinking. Sending "System: Continue" (Loop: ${turnLoopState.thinkingLoops}/${maxThinkingLoops})`,
          ),
        );
        continue;
      }

      const toolUseParts = assistantMessage.content.filter(
        (part) => part.type === "tool_use",
      );

      // No tool use -> turn end
      if (toolUseParts.length === 0) {
        break;
      }

      const validation = toolExecutor.validateBatch(toolUseParts);
      if (!validation.isValid) {
        stateManager.appendMessages([
          {
            role: "user",
            content: validation.toolResults,
          },
        ]);
        continue;
      }

      // Consume auto-approvals in request order, including sandbox checks.
      /** @type {ToolUseCheckResult[]} */
      const decisions = [];
      /** @type {"deny" | "path_resolution_error" | undefined} */
      let blockedBy;
      for (const toolUse of toolUseParts) {
        const decision = await toolUseApprover.isAllowedToolUse(toolUse);
        decisions.push(decision);
        if (
          decision.action === "deny" ||
          decision.action === "path_resolution_error"
        ) {
          blockedBy = decision.action;
          break;
        }
      }

      if (blockedBy) {
        const skippedMessage =
          blockedBy === "path_resolution_error"
            ? "Skipped because a file path could not be resolved for another tool call in the same batch."
            : "Tool call skipped because another call in the batch was denied";
        const toolResults = toolUseParts.map((toolUse, index) => {
          const decision = decisions.at(index);
          if (decision?.action === "path_resolution_error") {
            return toolExecutor.createErrorResult(
              toolUse,
              `Could not resolve file path: ${decision.reason}`,
            );
          }
          if (decision?.action === "deny") {
            return toolExecutor.createErrorResult(
              toolUse,
              `Tool call rejected. ${decision.reason || ""}`.trim(),
            );
          }

          return toolExecutor.createErrorResult(toolUse, skippedMessage);
        });
        stateManager.appendMessages([{ role: "user", content: toolResults }]);
        continue;
      }

      const modelReview = decisions.some(({ action }) =>
        isModelReviewAction(action),
      )
        ? await reviewToolBatch(
            {
              callModel: async (input) => {
                const output = await callModel(input);
                if (!(output instanceof Error)) {
                  recordTokenUsage(output.providerTokenUsage);
                }
                return output;
              },
              toolDefs,
              toolExecutor,
              toolUseApprover,
            },
            toolUseParts,
            decisions,
          )
        : undefined;
      if (modelReview)
        modelReview.reason = toolExecutor.maskSecrets(modelReview.reason);

      const manualApprovals = decisions.flatMap((decision, index) =>
        decision.action === "ask" ||
        decision.action === "model_review:ask" ||
        (decision.action === "model_review:auto" &&
          modelReview?.verdict !== "safe")
          ? [
              {
                callNumber: index + 1,
                toolName: toolUseParts[index].toolName,
                reason: decision.reason,
                path: decision.path,
              },
            ]
          : [],
      );
      if (manualApprovals.length > 0) {
        emitEvent({
          timestamp: new Date(),
          type: "tool_use_request",
          toolUseCount: toolUseParts.length,
          manualApprovals,
          ...(modelReview && { modelReview }),
        });
        break;
      }

      // Ctrl-C during model call: skip execution and ask for approval
      if (pauseSignal.isPaused()) {
        pauseSignal.reset();
        emitEvent({
          timestamp: new Date(),
          type: "tool_use_request",
          toolUseCount: toolUseParts.length,
          manualApprovals,
          ...(modelReview && { modelReview }),
        });
        break;
      }

      const executionResult = await toolExecutor.executeBatch(toolUseParts);

      if (!executionResult.success) {
        stateManager.appendMessages([
          {
            role: "user",
            content: executionResult.errors,
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: executionResult.errorMessage,
              },
            ],
          },
        ]);
        console.error(styleText("yellow", executionResult.errorMessage));
        continue;
      }

      if (
        applyToolResults(
          { stateManager, subagentManager },
          toolUseParts,
          executionResult.results,
          { recordBeforeCompaction: true },
        )
      ) {
        continue;
      }

      // Insert compact prompt if input tokens exceed the soft limit
      if (contextSoftLimit && inputTokensKeys && providerTokenUsage) {
        const inputTokens = extractInputTokenCount(
          providerTokenUsage,
          inputTokensKeys,
        );
        if (inputTokens !== undefined && inputTokens > contextSoftLimit) {
          if (
            0 <= turnLoopState.turnsAfterCompactPrompt &&
            turnLoopState.turnsAfterCompactPrompt < 3
          ) {
            turnLoopState.turnsAfterCompactPrompt += 1;
          } else {
            stateManager.appendMessages([
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: buildCompactPrompt({
                      isSubagent: subagentManager.isSubagentActive(),
                    }),
                  },
                ],
              },
            ]);
            turnLoopState.turnsAfterCompactPrompt = 0;
            console.error(
              styleText(
                "yellow",
                `\nContext exceeded soft limit (${inputTokens.toLocaleString()} / ${contextSoftLimit.toLocaleString()} tokens). Auto-compact prompt inserted.`,
              ),
            );
          }
          continue;
        }
        // Input tokens do not exceed soft limit
        turnLoopState.turnsAfterCompactPrompt = -1;
      }

      if (budget) {
        const exceededSoftLimit = budget.softLimits.find((b) => {
          return (
            (b.type === "time" &&
              Date.now() - loopCreatedAt.getTime() > b.seconds * 1000) ||
            (b.type === "turns" && state.turns > b.turns)
          );
        });

        if (exceededSoftLimit) {
          if (
            0 <= state.turnsAfterBudgetSoftLimitPrompt &&
            state.turnsAfterBudgetSoftLimitPrompt < 3
          ) {
            state.turnsAfterBudgetSoftLimitPrompt += 1;
          } else {
            stateManager.appendMessages([
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: budget.promptOnSoftLimitExceeded,
                  },
                ],
              },
            ]);
            state.turnsAfterBudgetSoftLimitPrompt = 0;
            console.error(
              styleText(
                "yellow",
                `\nBudget exceeded soft limit (${JSON.stringify(exceededSoftLimit)}). Prompt inserted.`,
              ),
            );
          }
          continue;
        }
        // Budget soft limit not exceeded
        state.turnsAfterBudgetSoftLimitPrompt = -1;
      }

      // Subagent reminder: every 5 turns, remind the model of its subagent role
      if (subagentManager.isSubagentActive()) {
        turnLoopState.turnsSinceSubagentReminder += 1;
        if (turnLoopState.turnsSinceSubagentReminder % 5 === 0) {
          const activeSubagent = subagentManager.getActiveSubagent();
          stateManager.appendMessages([
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `System: You are subagent "${activeSubagent?.name}". Call "switch_to_main_agent" when your goal is done.`,
                },
              ],
            },
          ]);
        }
      } else {
        // Not in subagent mode
        turnLoopState.turnsSinceSubagentReminder = 0;
      }
    }
  }

  return {
    handleUserInput,
    respondToToolApproval,
    resume,
  };
}

/**
 * @typedef {Object} ToolApprovalContext
 * @property {StateManager} stateManager
 * @property {ToolExecutor} toolExecutor
 * @property {SubagentManager} subagentManager
 */

/**
 * Apply a tool-approval decision to the pending tool uses on the last message.
 *
 * On approval, execute the batch and feed the results back into the
 * conversation (including compact/subagent handling). On denial, reject the
 * tool uses and append the decision's content as a user message.
 *
 * @param {ToolApprovalContext} context
 * @param {ToolApprovalDecision} decision
 * @returns {Promise<void>}
 */
async function applyToolApprovalDecision(context, decision) {
  const { stateManager, toolExecutor } = context;

  /** @type {MessageContentToolUse[]} */
  const toolUseParts = (stateManager.getMessageAt(-1)?.content ?? []).filter(
    (part) => part.type === "tool_use",
  );
  if (toolUseParts.length === 0) {
    throw new Error("No pending tool uses found");
  }

  if (decision.action === "deny") {
    /** @type {MessageContentToolResult[]} */
    const toolResults = toolUseParts.map((toolUse) => ({
      type: "tool_result",
      toolUseId: toolUse.toolUseId,
      toolName: toolUse.toolName,
      content: [{ type: "text", text: "Tool call rejected" }],
      isError: true,
    }));
    stateManager.appendMessages([
      { role: "user", content: toolResults },
      { role: "user", content: decision.content },
    ]);
    return;
  }

  const executionResult = await toolExecutor.executeBatch(toolUseParts);
  if (!executionResult.success) {
    stateManager.appendMessages([
      { role: "user", content: executionResult.errors },
    ]);
    return;
  }

  applyToolResults(context, toolUseParts, executionResult.results);
}

/**
 * @param {Omit<ToolApprovalContext, "toolExecutor">} context
 * @param {MessageContentToolUse[]} toolUseParts
 * @param {MessageContentToolResult[]} toolResults
 * @param {{recordBeforeCompaction?: boolean}} [options] Keep the original tool results in the event stream before resetting the conversation.
 */
function applyToolResults(
  { stateManager, subagentManager },
  toolUseParts,
  toolResults,
  { recordBeforeCompaction = false } = {},
) {
  const report = subagentManager.completeSubagentReport(
    toolUseParts,
    toolResults,
    stateManager.getMessages(),
  );
  if (report) {
    stateManager.replaceMessages(report.messages);
    stateManager.appendMessage(report.newMessage, {
      kind: "subagent_report",
      memoryPath: report.memoryPath,
    });
    return true;
  }

  const compactToolUses = toolUseParts.filter(
    (toolUse) => toolUse.toolName === compactContextToolName,
  );
  const systemMessage = stateManager.getMessageAt(0);
  const firstCompaction = compactToolUses.at(0);
  const firstResult = toolResults.find(
    (result) => result.toolUseId === firstCompaction?.toolUseId,
  );
  const compacted =
    firstCompaction && systemMessage && firstResult && !firstResult.isError;

  if (recordBeforeCompaction || !compacted) {
    const results = compactToolUses.flatMap((toolUse) => {
      const result = toolResults.find(
        (candidate) => candidate.toolUseId === toolUse.toolUseId,
      );
      if (!result || result.isError) return [];
      return [
        {
          toolUseId: toolUse.toolUseId,
          memoryPath: getMemoryPath(toolUse),
          applied: Boolean(compacted && result === firstResult),
        },
      ];
    });
    stateManager.appendMessage(
      { role: "user", content: toolResults },
      results.length ? { kind: "compaction_results", results } : undefined,
    );
  }

  if (!compacted) return false;
  stateManager.replaceMessages([systemMessage]);
  stateManager.appendMessage(
    { role: "user", content: firstResult.content },
    {
      kind: "compaction",
      memoryPath: getMemoryPath(firstCompaction),
    },
  );
  return true;
}

/** @param {MessageContentToolUse} toolUse */
function getMemoryPath(toolUse) {
  return /** @type {CompactContextInput} */ (toolUse.input).memoryPath;
}

/**
 * Extract the input (prompt/context) token count from a single turn's
 * provider token usage object by summing the values of the specified keys.
 *
 * Returns `undefined` when no specified key yields a positive number.
 *
 * @param {ProviderTokenUsage} usage
 * @param {string[]} inputTokensKeys - Keys whose numeric values are summed.
 * @returns {number | undefined}
 */
export function extractInputTokenCount(usage, inputTokensKeys) {
  let total = 0;
  let found = false;

  for (const key of inputTokensKeys) {
    const value = usage[key];
    if (typeof value === "number" && value > 0) {
      total += value;
      found = true;
    }
  }

  return found ? total : undefined;
}
