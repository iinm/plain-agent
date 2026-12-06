/**
 * @import { CallModel, MessageContentToolUse } from "./model"
 * @import { Tool, ToolUseDecision } from "./tool"
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { styleText } from "node:util";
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
/** @type {ToolUseDecision[]} */
const decisions = [{ action: "model_review:auto" }];

for (const scenario of ["file changed", "different sandbox"]) {
  test(`model review requires manual approval: ${scenario}`, async () => {
    // given:
    let modelCalls = 0;
    let fileReads = 0;
    const { readTool, execTool, reviewContext } = reviewTools();
    readTool.impl = async () => {
      fileReads++;
      return scenario === "file changed" && fileReads > 1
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
        ...reviewContext,
      },
      [command],
      decisions,
    );

    // then:
    assert.equal(review.verdict, "needs_approval");
    if (scenario === "file changed") {
      assert.match(review.reason, /could not be verified again/);
      assert.equal(fileReads, 2);
    } else {
      assert.match(review.reason, /could not verify that environment/);
    }
  });
}

test("continues after a review read fails", async () => {
  // given:
  let modelCalls = 0;
  let fileReads = 0;
  /** @type {import("./model").Message[] | undefined} */
  let messagesAfterRead;
  const { readTool, reviewContext } = reviewTools();
  readTool.impl = async () => {
    fileReads++;
    return new Error("File is missing");
  };
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    modelCalls++;
    if (modelCalls === 1) {
      return {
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
      };
    }
    messagesAfterRead = messages;
    return verdict("The batch creates the script it runs.");
  };
  /** @type {MessageContentToolUse} */
  const writeCommand = {
    type: "tool_use",
    toolName: "write_file",
    toolUseId: "write",
    input: { filePath: "script.sh", content: "printf 'hi'\n" },
  };

  // when:
  const review = await reviewToolBatch(
    { callModel, toolDefs: [readTool.def], ...reviewContext },
    [writeCommand, command],
    [{ action: "model_review:auto" }, { action: "model_review:auto" }],
  );

  // then:
  assert.deepEqual(review, {
    verdict: "safe",
    reason: "The batch creates the script it runs.",
  });
  assert.equal(modelCalls, 2);
  assert.equal(fileReads, 1);
  assert.ok(messagesAfterRead);
  const lastMessage = messagesAfterRead.at(-1);
  assert.ok(lastMessage);
  const readResult = lastMessage.content[0];
  assert.ok(readResult.type === "tool_result");
  assert.equal(readResult.isError, true);
  const readText = readResult.content[0];
  assert.ok(readText.type === "text");
  assert.match(readText.text, /could not read "script.sh"/);
});

for (const [label, response] of [
  [
    "a JSON code fence",
    '```json\n{"verdict":"safe","reason":"Looks safe."}\n```',
  ],
  [
    "an unlabelled code fence",
    '```\r\n{"verdict":"safe","reason":"Looks safe."}\r\n```',
  ],
]) {
  test(`accepts a verdict in ${label}`, async (t) => {
    // given:
    const { reviewContext } = reviewTools();
    const stderr = t.mock.method(console, "error", () => {});

    // when:
    const review = await reviewToolBatch(
      {
        ...reviewContext,
        callModel: async () => modelText(response),
        toolDefs: [],
      },
      [command],
      decisions,
    );

    // then:
    assert.deepEqual(review, { verdict: "safe", reason: "Looks safe." });
    assert.equal(stderr.mock.callCount(), 0);
  });
}

for (const [response, detail] of [
  ["", "empty response"],
  [
    '```json\n{"verdict":"safe","reason":"Looks safe."}\n```\nExtra text',
    "expected a single Markdown code block containing valid JSON",
  ],
  ["```json\n{}\n```", 'expected verdict "safe" or "needs_approval"'],
  ["private response text", "response is not valid JSON"],
  ["[]", "expected a JSON object"],
  [
    '{"verdict":"unknown","reason":"something"}',
    'expected verdict "safe" or "needs_approval"',
  ],
  ['{"verdict":"safe","reason":"  "}', "expected a non-empty reason string"],
]) {
  test(`warns about an invalid verdict: ${detail}`, async (t) => {
    // given:
    const { reviewContext } = reviewTools();
    const stderr = t.mock.method(console, "error", () => {});

    // when:
    const review = await reviewToolBatch(
      {
        ...reviewContext,
        callModel: async () => modelText(response),
        toolDefs: [],
      },
      [command],
      decisions,
    );

    // then:
    assert.deepEqual(review, {
      verdict: "needs_approval",
      reason: "The review model returned an invalid verdict.",
    });
    assert.deepEqual(
      stderr.mock.calls.map(({ arguments: args }) => args),
      [
        [
          styleText(
            "yellow",
            `Warning: The review model returned an invalid verdict (${detail}).`,
            { stream: process.stderr },
          ),
        ],
      ],
    );
  });
}

test("masks the full approval hint before limiting its length", async () => {
  // given:
  const secret = "sentinel-secret";
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });

  // when:
  const review = await reviewToolBatch(
    {
      callModel: async () => verdict(`${"a".repeat(1995)}${secret} more text`),
      toolDefs: [],
      ...reviewContext,
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(review.verdict, "safe");
  assert.equal(review.reason.length, 2000);
  assert.match(review.reason, /\*\*\* m$/);
  assert.doesNotMatch(review.reason, /senti/);
});

test("keeps configured secrets in the proposal out of the review request", async (t) => {
  // given:
  const secret = 'sentinel-"secret"';
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  const callModel = t.mock.fn(async () => verdict("Looks safe."));
  const call = { ...command, input: { command: "printf", args: [secret] } };

  // when:
  const review = await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [execTool.def] },
    [call],
    decisions,
  );

  // then:
  assert.equal(callModel.mock.callCount(), 0);
  assert.equal(review.verdict, "needs_approval");
  assert.match(review.reason, /contains configured secret values/);
  assert.ok(!review.reason.includes(secret));
});

test("requires manual approval when a review read contains a configured secret", async (t) => {
  // given:
  const secret = "sentinel-secret";
  const { execTool, readTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  readTool.impl = async () => `text with ${secret}`;
  const callModel = t.mock.fn(
    /** @returns {Promise<import("./model").ModelOutput>} */
    async () => ({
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
    }),
  );

  // when:
  const review = await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [readTool.def] },
    [command],
    decisions,
  );

  // then:
  assert.equal(callModel.mock.callCount(), 1);
  assert.equal(review.verdict, "needs_approval");
  assert.match(review.reason, /contains configured secret values/);
  assert.ok(!review.reason.includes(secret));
});

test("returns manual approval on pause without waiting for a verdict", async () => {
  // given:
  const pause = new AbortController();
  const { reviewContext } = reviewTools();
  /** @type {PromiseWithResolvers<import("./model").ModelOutput>} */
  const response = Promise.withResolvers();
  /** @type {AbortSignal | undefined} */
  let requestSignal;
  /** @type {CallModel} */
  const callModel = ({ signal }) => {
    requestSignal = signal;
    return response.promise;
  };

  // when:
  const pending = reviewToolBatch(
    {
      callModel,
      toolDefs: [],
      ...reviewContext,
      pauseSignal: pause.signal,
    },
    [command],
    decisions,
  );
  pause.abort();
  const review = await pending;
  response.resolve(verdict("Late safe verdict."));

  // then:
  assert.equal(requestSignal?.aborted, true);
  assert.deepEqual(review, {
    verdict: "needs_approval",
    reason: "Model review was paused.",
  });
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
    reviewContext: {
      verifyFileReads: true,
      toolExecutor: createToolExecutor(
        new Map([
          [readTool.def.name, readTool],
          [execTool.def.name, execTool],
        ]),
      ),
      canReadForModelReview: createToolUseApprover({
        patterns: [{ toolName: "read_file", action: "allow" }],
        defaultAction: "ask",
        maxApprovals: 1,
        allowGitUnmanagedFiles: true,
        maskApprovalInput: (_name, input) => input,
      }).canReadForModelReview,
    },
  };
}

/** @param {string} reason @returns {import("./model").ModelOutput} */
function verdict(reason) {
  return modelText(JSON.stringify({ verdict: "safe", reason }));
}

/** @param {string} text @returns {import("./model").ModelOutput} */
function modelText(text) {
  return {
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
  };
}
