/**
 * @import { ToolUseApprover, ToolUseApproverConfig, ToolUseCheckResult, ToolUseDecision, ToolUsePattern } from './tool'
 * @import { FileTargetPath } from "./fileAccess.mjs"
 * @import { MessageContentToolUse } from './model'
 */

import path from "node:path";
import {
  findUnsafeResolvedToolPath,
  findUnsafeToolInput,
} from "./toolInputValidator.mjs";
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

  /** @returns {void} */
  function resetApprovalCount() {
    state.approvalCount = 0;
  }

  /**
   * @param {MessageContentToolUse} toolUse
   * @param {{ forModelReview?: boolean }} [options]
   * @returns {Promise<ToolUseCheckResult>}
   */
  async function isAllowedToolUse(toolUse, { forModelReview = false } = {}) {
    const ruleDecision = decideApprovalRule(toolUse);
    if (ruleDecision?.action === "deny") return ruleDecision;

    const target = await noThrow(async () => resolveFileTarget?.(toolUse));
    if (target instanceof Error) {
      return { action: "path_resolution_error", reason: target.message };
    }

    if (ruleDecision?.action === "model_review:auto" && !forModelReview) {
      const decision = decideAllow(toolUse, { target, consume: true });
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

    return decideAllow(toolUse, {
      target,
      consume: !forModelReview,
      forModelReview,
    });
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
      decideApprovalRule(toolUse) ?? decideAllow(toolUse, { target });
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
   * @param {{ target?: FileTargetPath, consume?: boolean, forModelReview?: boolean }} options
   * @returns {ToolUseDecision}
   */
  function decideAllow(toolUse, { target, consume, forModelReview }) {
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
    if (blocker !== undefined) {
      return { action: fallbackAction, reason: blocker };
    }

    const nextApprovalCount = state.approvalCount + 1;
    if (forModelReview || nextApprovalCount <= max) {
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
    isAllowedToolUse,
    canAutoApproveToolUse,
    resetApprovalCount,
  };
}

/** @param {unknown} action */
export function isModelReviewAction(action) {
  return action === "model_review:auto" || action === "model_review:ask";
}
