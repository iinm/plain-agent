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
const decisions = [{ action: "model_review:allow" }];

test("rejects repeated requests for other registered tools even when file permission allows access", async (t) => {
  // given:
  const { readTool, execTool, reviewContext } = reviewTools();
  const execute = t.mock.method(
    execTool,
    "impl",
    async () => "Unexpected execution",
  );
  const callModel = t.mock.fn(
    /** @returns {Promise<import("./model").ModelOutput>} */
    async () => ({
      message: { role: "assistant", content: [command] },
    }),
  );

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      canReadForModelReview: async () => true,
      toolDefs: [readTool.def, execTool.def],
      callModel,
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(result.failure, "unexpected_tool");
  assert.equal(callModel.mock.callCount(), 2);
  assert.equal(execute.mock.callCount(), 0);
});

test("feeds an unavailable tool request back and continues", async (t) => {
  // given:
  const { readTool, execTool, reviewContext } = reviewTools();
  const execute = t.mock.method(
    execTool,
    "impl",
    async () => "Unexpected execution",
  );
  /** @type {import("./model").Message[] | undefined} */
  let retryMessages;
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    modelCalls++;
    if (modelCalls === 1) {
      return {
        message: { role: "assistant", content: [command] },
      };
    }
    retryMessages = messages;
    return verdict("Only checks the script.");
  };

  // when:
  const review = await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [readTool.def, execTool.def],
    },
    [command],
    decisions,
  );

  // then:
  assert.deepEqual(review, {
    verdict: "pass",
    reason: "Only checks the script.",
  });
  assert.equal(modelCalls, 2);
  assert.equal(execute.mock.callCount(), 0);
  assert.ok(retryMessages);
  const lastMessage = retryMessages.at(-1);
  assert.ok(lastMessage);
  assert.equal(lastMessage.role, "user");
  const reply = lastMessage.content[0];
  assert.ok(reply?.type === "tool_result");
  assert.equal(reply.toolUseId, "run");
  assert.equal(reply.isError, true);
  const replyText = reply.content[0];
  assert.ok(replyText?.type === "text");
  assert.match(replyText.text, /exec_command/);
  assert.match(replyText.text, /Only read_file is available/);
});

test("processes a file read when the same reply requests an unavailable tool", async () => {
  // given:
  const { readTool, execTool, reviewContext } = reviewTools();
  readTool.impl = async () => "1:aa|hello";
  /** @type {import("./model").Message[] | undefined} */
  let retryMessages;
  let modelCalls = 0;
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
            command,
          ],
        },
      };
    }
    retryMessages = messages;
    return verdict("Only reads the script.");
  };
  /** @type {string[]} */
  const reported = [];

  // when:
  const review = await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [readTool.def, execTool.def],
      onFileReply: ({ read }) => reported.push(read.toolName),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(review.verdict, "pass");
  assert.equal(modelCalls, 2);
  assert.deepEqual(reported, ["read_file"]);
  assert.ok(retryMessages);
  const lastMessage = retryMessages.at(-1);
  assert.ok(lastMessage);
  assert.equal(lastMessage.content.length, 2);
  const [fileReply, toolReply] = lastMessage.content;
  assert.ok(fileReply?.type === "tool_result");
  assert.equal(fileReply.toolUseId, "inspect");
  assert.ok(toolReply?.type === "tool_result");
  assert.equal(toolReply.toolUseId, "run");
  assert.equal(toolReply.isError, true);
});

test("treats a tool request without a name as a model error", async () => {
  // given:
  const { readTool, reviewContext } = reviewTools();
  const unnamed = { ...command, toolName: "" };

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      toolDefs: [readTool.def],
      callModel: async () => ({
        message: { role: "assistant", content: [unnamed] },
      }),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(result.failure, "model_error");
  assert.match(result.reason, /without a tool name/);
});

test("returns manual approval when the review harness throws", async () => {
  // given:
  const { readTool, reviewContext } = reviewTools();

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      toolDefs: [readTool.def],
      canReadForModelReview: async () => {
        throw new Error("resolver crashed");
      },
      callModel: async () => readFileCall("inspect"),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(result.failure, "internal_error");
});

test("model review requires manual approval when the file changes", async () => {
  // given:
  let modelCalls = 0;
  let fileReads = 0;
  const { readTool, reviewContext } = reviewTools();
  readTool.impl = async () => {
    fileReads++;
    return fileReads > 1 ? "updated contents" : "original contents";
  };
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
  assert.match(review.reason, /could not be verified again/);
  assert.equal(fileReads, 2);
});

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
    [{ action: "model_review:allow" }, { action: "model_review:allow" }],
  );

  // then:
  assert.deepEqual(review, {
    verdict: "pass",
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
    '```json\n{"verdict":"pass","reason":"Looks fine."}\n```',
  ],
  [
    "an unlabelled code fence",
    '```\r\n{"verdict":"pass","reason":"Looks fine."}\r\n```',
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
    assert.deepEqual(review, { verdict: "pass", reason: "Looks fine." });
    assert.equal(stderr.mock.callCount(), 0);
  });
}

for (const [response, detail] of [
  ["", "empty response"],
  [
    '```json\n{"verdict":"pass","reason":"Looks fine."}\n```\nExtra text',
    "expected a single Markdown code block containing valid JSON",
  ],
  ["```json\n{}\n```", 'expected verdict "pass" or "needs_approval"'],
  ["private response text", "response is not valid JSON"],
  ["[]", "expected a JSON object"],
  [
    '{"verdict":"unknown","reason":"something"}',
    'expected verdict "pass" or "needs_approval"',
  ],
  ['{"verdict":"pass","reason":"  "}', "expected a non-empty reason string"],
]) {
  test(`retries once, then reports an invalid verdict: ${detail}`, async (t) => {
    // given:
    const { reviewContext } = reviewTools();
    const stderr = t.mock.method(console, "error", () => {});
    const callModel = t.mock.fn(async () => modelText(response));

    // when:
    const review = await reviewToolBatch(
      {
        ...reviewContext,
        callModel,
        toolDefs: [],
      },
      [command],
      decisions,
    );

    // then:
    assert.deepEqual(review, {
      verdict: "needs_approval",
      reason: `The review model returned an invalid verdict (${detail}).`,
    });
    assert.equal(callModel.mock.callCount(), 2);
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

test("accepts a repaired verdict after one invalid reply", async (t) => {
  // given:
  const { reviewContext } = reviewTools();
  const stderr = t.mock.method(console, "error", () => {});
  /** @type {import("./model").Message[] | undefined} */
  let retryMessages;
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    modelCalls++;
    if (modelCalls === 1) return modelText("I think the batch is fine.");
    retryMessages = messages;
    return verdict("Only prints the working directory.");
  };

  // when:
  const review = await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [] },
    [command],
    decisions,
  );

  // then:
  assert.deepEqual(review, {
    verdict: "pass",
    reason: "Only prints the working directory.",
  });
  assert.equal(modelCalls, 2);
  assert.equal(stderr.mock.callCount(), 0);
  assert.ok(retryMessages);
  const [rejected, repair] = retryMessages.slice(-2);
  assert.ok(rejected);
  assert.equal(rejected.role, "assistant");
  assert.deepEqual(rejected.content, [
    { type: "text", text: "I think the batch is fine." },
  ]);
  assert.ok(repair);
  assert.equal(repair.role, "user");
  const repairText = repair.content[0];
  assert.ok(repairText?.type === "text");
  assert.match(repairText.text, /response is not valid JSON/);
});
test("shares the single corrective turn between an invalid verdict and an unavailable tool", async () => {
  // given:
  const { readTool, execTool, reviewContext } = reviewTools();
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async () => {
    modelCalls++;
    if (modelCalls === 1) return modelText("I think the batch is fine.");
    return {
      message: { role: "assistant", content: [command] },
    };
  };

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [readTool.def, execTool.def],
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(result.failure, "unexpected_tool");
  assert.equal(modelCalls, 2);
});

test("echoes thinking and masks the rejected reply", async () => {
  // given:
  const secret = "sentinel-secret";
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  /** @type {import("./model").Message[] | undefined} */
  let retryMessages;
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    modelCalls++;
    if (modelCalls === 1)
      return {
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "weighing the batch" },
            { type: "text", text: `leaked ${secret}` },
          ],
        },
      };
    retryMessages = messages;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [] },
    [command],
    decisions,
  );

  // then:
  assert.ok(retryMessages);
  const [rejected] = retryMessages.slice(-2);
  assert.ok(rejected);
  assert.deepEqual(rejected.content, [
    { type: "thinking", thinking: "weighing the batch" },
    { type: "text", text: "leaked ***" },
  ]);
});

test("substitutes a placeholder for an empty rejected reply", async () => {
  // given:
  const { reviewContext } = reviewTools();
  /** @type {import("./model").Message[] | undefined} */
  let retryMessages;
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    modelCalls++;
    if (modelCalls === 1) return modelText("");
    retryMessages = messages;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [] },
    [command],
    decisions,
  );

  // then:
  assert.ok(retryMessages);
  const [rejected] = retryMessages.slice(-2);
  assert.ok(rejected);
  assert.deepEqual(rejected.content, [
    { type: "text", text: "(empty response)" },
  ]);
});

test("keeps the file-read limit after a repair attempt", async () => {
  // given:
  const { readTool, reviewContext } = reviewTools();
  const readLimit = 12;
  let modelCalls = 0;
  /** @type {CallModel} */
  const callModel = async () => {
    modelCalls++;
    if (modelCalls === 1) return modelText("unstructured verdict");
    if (modelCalls <= readLimit + 1)
      return readFileCall(`inspect-${modelCalls}`);
    return verdict("The script only prints.");
  };

  // when:
  const review = await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [readTool.def],
      verifyFileReads: false,
    },
    [command],
    decisions,
  );

  // then:
  assert.deepEqual(review, {
    verdict: "pass",
    reason: "The script only prints.",
  });
  assert.equal(modelCalls, readLimit + 2);
});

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
  assert.equal(review.verdict, "pass");
  assert.equal(review.reason.length, 2000);
  assert.match(review.reason, /\*\*\* m$/);
  assert.doesNotMatch(review.reason, /senti/);
});

test("keeps configured secrets in the proposal out of the review request", async (t) => {
  // given:
  const secret = 'sentinel-"secret"';
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  const callModel = t.mock.fn(async () => verdict("Looks fine."));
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

test("includes rule reasons and paths without disclosing approval actions", async () => {
  // given:
  const { execTool, reviewContext } = reviewTools();
  const reason = "Check the resolved script.";
  const path = { input: "script.sh", resolved: "/shared/script.sh" };
  /** @type {ToolUseDecision[]} */
  const rules = [
    { action: "model_review:allow" },
    { action: "ask", reason },
    { action: "model_review:ask", path },
    { action: "model_review:allow", reason, path },
  ];
  let proposal = "";
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    const content = messages[1].content[0];
    assert.equal(content.type, "text");
    proposal = content.text;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [execTool.def] },
    rules.map((_, index) => ({ ...command, toolUseId: `run-${index}` })),
    rules,
  );

  // then:
  const { toolName, input } = command;
  assert.deepEqual(JSON.parse(proposal).calls, [
    { callNumber: 1, toolName, input },
    { callNumber: 2, toolName, input, ruleDecision: { reason } },
    { callNumber: 3, toolName, input, ruleDecision: { path } },
    { callNumber: 4, toolName, input, ruleDecision: { reason, path } },
  ]);
});

test("injects user preferences and permitted reads into the review prompt", async () => {
  // given:
  const { execTool, reviewContext } = reviewTools();
  /** @type {string | undefined} */
  let systemText;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    const content = messages[0].content[0];
    assert.ok(content.type === "text");
    systemText = content.text;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [execTool.def],
      userPreferences: ["Ask before running AWS CLI commands."],
      permittedReads: ["scripts/script.sh"],
    },
    [command],
    decisions,
  );

  // then:
  assert.match(systemText ?? "", /## User preferences/);
  assert.match(systemText ?? "", /^Ask before running AWS CLI commands\.$/m);
  assert.match(systemText ?? "", /## Permitted reads \(permission only\)/);
  assert.match(systemText ?? "", /- scripts\/script\.sh/);
});

test("omits the user preferences and permitted reads sections when none are set", async () => {
  // given:
  const { execTool, reviewContext } = reviewTools();
  /** @type {string | undefined} */
  let systemText;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    const content = messages[0].content[0];
    assert.ok(content.type === "text");
    systemText = content.text;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    { ...reviewContext, callModel, toolDefs: [execTool.def] },
    [command],
    decisions,
  );

  // then:
  assert.doesNotMatch(systemText ?? "", /## User preferences/);
  assert.doesNotMatch(systemText ?? "", /## Permitted reads/);
});

test("masks configured secrets in user preferences", async () => {
  // given:
  const secret = "sentinel-secret";
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  /** @type {string | undefined} */
  let systemText;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    const content = messages[0].content[0];
    assert.ok(content.type === "text");
    systemText = content.text;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [execTool.def],
      userPreferences: [`Ask before using ${secret}.`],
    },
    [command],
    decisions,
  );

  // then:
  assert.ok(systemText);
  assert.ok(!systemText.includes(secret));
});

test("preserves user-written bullets and adds bullets only to permitted reads", async () => {
  // given:
  const { execTool, reviewContext } = reviewTools();
  /** @type {string | undefined} */
  let systemText;
  /** @type {CallModel} */
  const callModel = async ({ messages }) => {
    const content = messages[0].content[0];
    assert.ok(content.type === "text");
    systemText = content.text;
    return verdict("Looks fine.");
  };

  // when:
  await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [execTool.def],
      userPreferences: [
        "  padded preference  ",
        "  ",
        "- line one\n- line two",
      ],
      permittedReads: [" scripts/script.sh "],
    },
    [command],
    decisions,
  );

  // then:
  assert.match(
    systemText ?? "",
    /^padded preference\n- line one\n- line two$/m,
  );
  assert.doesNotMatch(systemText ?? "", /^- *$/m);
  assert.match(systemText ?? "", /- scripts\/script\.sh\n/);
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
  response.resolve(verdict("Late pass verdict."));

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
  return modelText(JSON.stringify({ verdict: "pass", reason }));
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

/** @param {string} toolUseId @returns {import("./model").ModelOutput} */
function readFileCall(toolUseId) {
  return {
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          toolName: "read_file",
          toolUseId,
          input: { filePath: "script.sh" },
        },
      ],
    },
  };
}
