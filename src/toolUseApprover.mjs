/**
 * @import { ToolBatchApproval, ToolBatchApprovalContext, ToolUseApprover, ToolUseApproverConfig, ToolUseCheckResult, ToolUseDecision, ToolUsePattern } from './tool'
 * @import { FileTargetPath } from "./fileAccess.mjs"
 * @import { MessageContentToolUse } from './model'
 */

import path from "node:path";
import { reviewToolBatch } from "./modelReview.mjs";
import { describeFileAccess } from "./toolExecutor.mjs";
import {
  findUnsafeResolvedToolPath,
  findUnsafeToolInput,
} from "./toolInputValidator.mjs";
import { readFileToolName } from "./tools/readFile.mjs";
import { matchValue } from "./utils/matchValue.mjs";
import { noThrow } from "./utils/noThrow.mjs";

/**
 * @param {ToolUseApproverConfig} config
 * @returns {ToolUseApprover}
 */
export function createToolUseApprover({
  patterns,
  maxApprovals: max,
  defaultAction,
  maskApprovalInput,
  findAutoApprovalBlocker = () => undefined,
  allowedPaths = [],
  allowGitUnmanagedFiles = false,
  trustedFacts = [],
  inspectGit,
  resolveFileTarget,
  shouldSkipPathValidation = () => false,
}) {
  const unmatchedAction =
    defaultAction === "deny" || isModelReviewAction(defaultAction)
      ? defaultAction
      : "ask";
  const fallbackAction = isModelReviewAction(unmatchedAction)
    ? "model_review:ask"
    : unmatchedAction;
  const state = {
    approvalCount: 0,
  };

  /**
   * @param {MessageContentToolUse[]} toolUses
   * @param {ToolBatchApprovalContext} context
   * @returns {Promise<ToolBatchApproval>}
   */
  async function approveBatch(toolUses, context) {
    const initialApprovalCount = state.approvalCount;
    /** @type {ToolUseDecision[]} */
    const decisions = [];
    for (const [index, toolUse] of toolUses.entries()) {
      const decision = await isAllowedToolUse(toolUse);
      if (
        decision.action === "deny" ||
        decision.action === "path_resolution_error"
      ) {
        const pathError = decision.action === "path_resolution_error";
        const failure = pathError
          ? `Could not resolve file path: ${decision.reason}`
          : `Tool call rejected. ${decision.reason || ""}`.trim();
        const skipped = pathError
          ? "Skipped because a file path could not be resolved for another tool call in the same batch."
          : "Tool call skipped because another call in the batch was denied";
        state.approvalCount = initialApprovalCount;
        return {
          action: "deny",
          toolResults: toolUses.map((call, callIndex) =>
            context.toolExecutor.createErrorResult(
              call,
              callIndex === index ? failure : skipped,
            ),
          ),
        };
      }
      decisions.push(decision);
    }

    const reviewsRequested = decisions.some(({ action }) =>
      isModelReviewAction(action),
    );
    const fileAccessLabels = reviewsRequested
      ? toolUses.map((call) =>
          describeFileAccess(context.toolExecutor.getSandboxMode(call)),
        )
      : [];
    const requiresManualApproval = decisions.map(
      ({ action }, index) =>
        action === "ask" ||
        action === "model_review:ask" ||
        (action === "model_review:allow" &&
          fileAccessLabels[index] !== undefined),
    );
    const modelReview = reviewsRequested
      ? await reviewToolBatch(
          {
            ...context,
            canReadForModelReview,
            inspectGit,
            verifyFileReads: !requiresManualApproval.includes(true),
            trustedFacts,
            permittedReads: allowedPaths,
          },
          toolUses,
          decisions,
        )
      : undefined;
    const manualApprovals = decisions.flatMap(
      ({ action, reason, path }, index) => {
        const accessCaveat =
          isModelReviewAction(action) && fileAccessLabels[index]
            ? `Uses ${fileAccessLabels[index]} file access that the model review cannot verify.`
            : undefined;
        const needsApproval =
          requiresManualApproval[index] ||
          (action === "model_review:allow" && modelReview?.verdict !== "pass");
        if (!needsApproval) return [];
        return [
          {
            callNumber: index + 1,
            toolName: toolUses[index].toolName,
            reason:
              [reason, accessCaveat].filter(Boolean).join(" ") || undefined,
            path,
          },
        ];
      },
    );
    if (manualApprovals.length > 0 || context.pauseSignal?.aborted) {
      state.approvalCount = initialApprovalCount;
      return { action: "ask", manualApprovals, modelReview };
    }
    return { action: "allow", modelReview };
  }

  /** @returns {void} */
  function resetApprovalCount() {
    state.approvalCount = 0;
  }

  /**
   * @param {MessageContentToolUse} toolUse
   * @returns {Promise<ToolUseCheckResult>}
   */
  async function isAllowedToolUse(toolUse) {
    const ruleDecision = decideApprovalRule(toolUse);
    if (ruleDecision?.action === "deny") return ruleDecision;

    const target = await noThrow(async () => resolveFileTarget?.(toolUse));
    if (target instanceof Error) {
      return { action: "path_resolution_error", reason: target.message };
    }

    if (ruleDecision?.action === "model_review:allow") {
      const decision = decideAllow(toolUse, target, true);
      if (decision.action !== "allow") {
        return {
          ...decision,
          action: decision.action === "deny" ? "deny" : "model_review:ask",
        };
      }
    }

    if (ruleDecision) {
      if (
        target &&
        target.realPath !== path.resolve(target.workingDir, target.inputPath)
      ) {
        return {
          ...ruleDecision,
          path: { input: target.inputPath, resolved: target.realPath },
        };
      }
      return ruleDecision;
    }

    return decideAllow(toolUse, target, true);
  }

  /**
   * @param {MessageContentToolUse} toolUse
   * @returns {Promise<boolean>}
   */
  async function canReadForModelReview(toolUse) {
    // decideApprovalRule returns undefined only when an allow rule matches.
    if (
      toolUse.toolName !== readFileToolName ||
      typeof toolUse.input?.filePath !== "string" ||
      decideApprovalRule(toolUse) !== undefined
    ) {
      return false;
    }
    const target = await noThrow(async () => resolveFileTarget?.(toolUse));
    return !(target instanceof Error) && !checkAutoApproval(toolUse, target);
  }

  /**
   * Check whether a tool use would be auto-approved without consuming an
   * approval, using sandbox facts when supplied.
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @param {FileTargetPath} [target]
   * @returns {boolean}
   */
  function canAutoApproveToolUse(toolUse, target) {
    const decision =
      decideApprovalRule(toolUse) ?? decideAllow(toolUse, target);
    return decision.action === "allow";
  }

  /**
   * Match the first rule. Automatic actions are validated separately.
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @returns {ToolUseDecision | undefined}
   */
  function decideApprovalRule(toolUse) {
    for (const pattern of patterns) {
      if (!matchesToolUse(toolUse.toolName, toolUse.input, pattern)) {
        continue;
      }

      const action = pattern.action ?? unmatchedAction;

      if (
        !["allow", "deny", "ask"].includes(action) &&
        !isModelReviewAction(action)
      ) {
        return fallbackAction === "ask"
          ? {
              action: "ask",
              reason: "Invalid approval rule action (default: ask)",
            }
          : { action: fallbackAction };
      }

      if (action === "deny") {
        return {
          action: "deny",
          reason: pattern.reason,
        };
      }

      if (action === "allow") return undefined;

      return pattern.reason ? { action, reason: pattern.reason } : { action };
    }

    return { action: unmatchedAction };
  }

  /**
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @param {FileTargetPath} [target]
   * @returns {ToolUseDecision | undefined}
   */
  function checkAutoApproval(toolUse, target) {
    const maskedInput = maskApprovalInput(toolUse.toolName, toolUse.input);
    const failure = target
      ? findUnsafeResolvedToolPath(
          target.inputPath,
          target,
          allowedPaths,
          allowGitUnmanagedFiles,
        )
      : shouldSkipPathValidation(toolUse.toolName, toolUse.input)
        ? undefined
        : findUnsafeToolInput(
            maskedInput,
            allowedPaths,
            allowGitUnmanagedFiles,
          );
    if (failure !== undefined) {
      if (fallbackAction !== "deny") {
        return {
          action: fallbackAction,
          reason: failure.reason,
          path: failure.path,
        };
      }
      const reason = `Path validation failed: ${failure.reason}`;
      return {
        action: "deny",
        reason: failure.path ? `${reason}: ${failure.path.input}` : reason,
      };
    }

    const blocker = findAutoApprovalBlocker(toolUse.toolName, maskedInput);
    return blocker === undefined
      ? undefined
      : { action: fallbackAction, reason: blocker };
  }

  /**
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @param {FileTargetPath} [target]
   * @param {boolean} [consume]
   * @returns {ToolUseDecision}
   */
  function decideAllow(toolUse, target, consume = false) {
    const blocker = checkAutoApproval(toolUse, target);
    if (blocker) return blocker;

    const nextApprovalCount = state.approvalCount + 1;
    if (nextApprovalCount <= max) {
      if (consume) state.approvalCount = nextApprovalCount;
      return { action: "allow" };
    }
    return {
      action: fallbackAction,
      reason: `Auto-approval limit exceeded (${max})`,
    };
  }

  /**
   * @param {string} toolName
   * @param {Record<string, unknown>} input
   * @param {ToolUsePattern} pattern
   * @returns {boolean}
   */
  function matchesToolUse(toolName, input, pattern) {
    return matchValue(
      { toolName, input },
      {
        toolName: pattern.toolName,
        ...(pattern.input !== undefined && { input: pattern.input }),
      },
    );
  }
  return {
    approveBatch,
    isAllowedToolUse,
    canReadForModelReview,
    canAutoApproveToolUse,
    resetApprovalCount,
  };
}

/** @param {unknown} action */
function isModelReviewAction(action) {
  return action === "model_review:allow" || action === "model_review:ask";
}
