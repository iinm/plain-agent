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
  const fallbackAction = defaultAction === "deny" ? "deny" : "ask";
  const state = {
    approvalCount: 0,
  };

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

    return decideAllow(toolUse, true, target);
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
      decideApprovalRule(toolUse) ?? decideAllow(toolUse, false, target);
    return decision.action === "allow";
  }

  /**
   * Return a final decision for denied, unmatched or manual rules. A matching
   * allow rule still requires validation and an available approval.
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @returns {ToolUseDecision | undefined}
   */
  function decideApprovalRule(toolUse) {
    for (const pattern of patterns) {
      if (!matchesToolUse(toolUse.toolName, toolUse.input, pattern)) {
        continue;
      }

      const action = pattern.action ?? fallbackAction;

      if (!["allow", "deny", "ask"].includes(action)) {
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

    return { action: fallbackAction };
  }

  /**
   * @param {Pick<MessageContentToolUse, "toolName" | "input">} toolUse
   * @param {boolean} consumeApproval
   * @param {FileTargetPath} [fileTarget]
   * @returns {ToolUseDecision}
   */
  function decideAllow(toolUse, consumeApproval, fileTarget) {
    const maskedInput = maskApprovalInput(toolUse.toolName, toolUse.input);
    const failure = fileTarget
      ? findUnsafeResolvedToolPath(
          fileTarget.inputPath,
          fileTarget,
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
      if (fallbackAction === "ask") {
        return { action: "ask", reason: failure.reason, path: failure.path };
      }
      const reason = `Path validation failed: ${failure.reason}`;
      return {
        action: fallbackAction,
        reason: failure.path ? `${reason}: ${failure.path.input}` : reason,
      };
    }

    const blocker = findAutoApprovalBlocker(toolUse.toolName, maskedInput);
    if (blocker !== undefined) {
      return { action: fallbackAction, reason: blocker };
    }

    const nextApprovalCount = state.approvalCount + 1;
    if (nextApprovalCount <= max) {
      if (consumeApproval) state.approvalCount = nextApprovalCount;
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
