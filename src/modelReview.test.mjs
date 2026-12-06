/**
 * @import { CallModel, MessageContentToolUse } from "./model"
 * @import { Tool, ToolUseCheckResult } from "./tool"
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewToolBatch } from "./modelReview.mjs";
import { createToolExecutor } from "./toolExecutor.mjs";
import { createToolUseApprover } from "./toolUseApprover.mjs";
import { createSecretMasker } from "./utils/maskSecrets.mjs";

/** @type {MessageContentToolUse} */
const command = {
  type: "tool_use",
  toolName: "exec_command",
  toolUseId: "run",
  input: { command: "sh", args: ["script.sh"] },
};
/** @type {ToolUseCheckResult[]} */
const decisions = [{ action: "model_review:auto" }];

for (const scenario of ["read failed", "file changed", "different sandbox"]) {
  test(`model review requires manual approval: ${scenario}`, async () => {
    // given:
    let modelCalls = 0;
    let fileReads = 0;
    const { readTool, execTool, toolExecutor, toolUseApprover } = reviewTools();
    readTool.impl = async () => {
      fileReads++;
      return scenario === "read failed"
        ? new Error("File is missing")
        : scenario === "file changed" && fileReads > 1
          ? "updated contents"
          : "original contents";
    };
    if (scenario === "different sandbox") {
      execTool.getSandboxMode = () => ({ mode: "unsandboxed" });
    }
    /** @type {CallModel} */
    const callModel = async () => {
      modelCalls++;
      return modelCalls === 1
        ? {
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  toolName: "read_file",
                  toolUseId: "inspect",
                  input: { filePath: "script.sh" },
                },
              ],
            },
          }
        : verdict("The script prints a line.");
    };

    // when:
    const review = await reviewToolBatch(
      {
        callModel,
        toolDefs: [readTool.def],
        toolExecutor,
        toolUseApprover,
        isPaused: () => false,
      },
      [command],
      decisions,
    );

    // then:
    assert.equal(review?.verdict, "needs_approval");
    if (scenario === "read failed") {
      assert.match(review.reason, /could not read "script.sh"/);
      assert.equal(modelCalls, 1);
    } else if (scenario === "file changed") {
      assert.match(review.reason, /could not be verified again/);
      assert.equal(fileReads, 2);
    } else {
      assert.match(review.reason, /could not verify that environment/);
    }
  });
}

test("masks the full approval hint before limiting its length", async () => {
  // given:
  const secret = "sentinel-secret";
  const { execTool, toolExecutor, toolUseApprover } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });

  // when:
  const review = await reviewToolBatch(
    {
      callModel: async () => verdict(`${"a".repeat(1995)}${secret} more text`),
      toolDefs: [],
      toolExecutor,
      toolUseApprover,
      isPaused: () => false,
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(review?.verdict, "safe");
  assert.equal(review.reason.length, 2000);
  assert.match(review.reason, /\*\*\* m$/);
  assert.doesNotMatch(review.reason, /senti/);
});

function reviewTools() {
  /** @type {Tool} */
  const readTool = {
    def: { name: "read_file", description: "", inputSchema: {} },
    impl: async () => "",
  };
  /** @type {Tool} */
  const execTool = {
    def: { name: "exec_command", description: "", inputSchema: {} },
    impl: async () => {
      throw new Error("Unexpected execution");
    },
  };
  return {
    readTool,
    execTool,
    toolExecutor: createToolExecutor(
      new Map([
        [readTool.def.name, readTool],
        [execTool.def.name, execTool],
      ]),
    ),
    toolUseApprover: createToolUseApprover({
      patterns: [{ toolName: "read_file", action: "allow" }],
      defaultAction: "ask",
      maxApprovals: 1,
      allowGitUnmanagedFiles: true,
      maskApprovalInput: (_name, input) => input,
    }),
  };
}

/** @param {string} reason @returns {import("./model").ModelOutput} */
function verdict(reason) {
  return {
    message: {
      role: "assistant",
      content: [
        { type: "text", text: JSON.stringify({ verdict: "safe", reason }) },
      ],
    },
  };
}
