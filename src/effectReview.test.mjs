/**
 * @import { CallModel, MessageContentToolUse } from "./model"
 * @import { Tool, ToolUseDecision } from "./tool"
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { styleText } from "node:util";
import {
  decideEffectManifest,
  parseEffectManifest,
  resolveEffectManifest,
  reviewToolBatch,
} from "./effectReview.mjs";
import { createToolExecutor } from "./toolExecutor.mjs";
import { createToolUseApprover } from "./toolUseApprover.mjs";
import { createSecretMasker } from "./utils/maskSecrets.mjs";

/** @type {{ workingDir: string, allowedPaths: string[] }} */
const BOUNDS = { workingDir: "/work/repo", allowedPaths: [] };

/** @type {MessageContentToolUse} */
const command = {
  type: "tool_use",
  toolName: "exec_command",
  toolUseId: "run",
  input: { command: "sh", args: ["script.sh"] },
};
/** @type {ToolUseDecision[]} */
const decisions = [{ action: "effect_review:allow" }];

test("the reviewer rejects other registered tools even when file permission allows access", async (t) => {
  // given:
  const { readTool, execTool, reviewContext } = reviewTools();
  const execute = t.mock.method(
    execTool,
    "impl",
    async () => "Unexpected execution",
  );

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      canReadForEffectReview: async () => true,
      toolDefs: [readTool.def, execTool.def],
      callModel: async () => ({
        message: { role: "assistant", content: [command] },
      }),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(result.failure, "unexpected_tool");
  assert.equal(execute.mock.callCount(), 0);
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
      canReadForEffectReview: async () => {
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

test("effect review requires manual approval when the file changes", async () => {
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
      ? readFileRequest()
      : manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    if (modelCalls === 1) return readFileRequest();
    messagesAfterRead = messages;
    return manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    [{ action: "effect_review:allow" }, { action: "effect_review:allow" }],
  );

  // then:
  assert.deepEqual(review, {
    verdict: "pass",
    reason: "The reported effect is allowed.",
    manifest: {
      effects: [{ kind: "read", target: "/work/script.sh" }],
      unknown: [],
    },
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

test("asks with the manifest when a denied read becomes unknown", async () => {
  // given:
  let modelCalls = 0;
  const { readTool, reviewContext } = reviewTools();
  /** @type {CallModel} */
  const callModel = async () => {
    modelCalls++;
    return modelCalls === 1
      ? readFileRequest()
      : manifest(
          [],
          [
            {
              what: "script.sh could not be read",
              code: "read-failed",
            },
          ],
        );
  };

  // when:
  const review = await reviewToolBatch(
    {
      ...reviewContext,
      callModel,
      toolDefs: [readTool.def],
      canReadForEffectReview: async () => false,
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(review.verdict, "needs_approval");
  assert.equal(
    review.reason,
    "Could not determine: script.sh could not be read.",
  );
  assert.deepEqual(review.manifest, {
    effects: [],
    unknown: [{ what: "script.sh could not be read", code: "read-failed" }],
  });
});

for (const [label, response] of [
  [
    "a JSON code fence",
    '```json\n{"effects":[{"kind":"read","target":"/work/script.sh"}],"unknown":[]}\n```',
  ],
  [
    "an unlabelled code fence",
    '```\r\n{"effects":[{"kind":"read","target":"/work/script.sh"}],"unknown":[]}\r\n```',
  ],
]) {
  test(`accepts a manifest in ${label}`, async (t) => {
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
      verdict: "pass",
      reason: "The reported effect is allowed.",
      manifest: {
        effects: [{ kind: "read", target: "/work/script.sh" }],
        unknown: [],
      },
    });
    assert.equal(stderr.mock.callCount(), 0);
  });
}

for (const [response, detail] of [
  ["", "empty response"],
  [
    '```json\n{"effects":[],"unknown":[]}\n```\nExtra text',
    "expected a single Markdown code block containing valid JSON",
  ],
  ["```json\n{}\n```", 'expected "effects" to be an array'],
  ["private response text", "response is not valid JSON"],
  ["[]", "expected a JSON object"],
  ['{"effects":[],"unknown":[],"verdict":"pass"}', 'unexpected key "verdict"'],
  [
    '{"effects":[{"kind":"unknown","target":"/work/x"}],"unknown":[]}',
    'expected effect kind "read", "write", "publish", or "delete"',
  ],
  [
    '{"effects":[{"kind":"read","target":"  "}],"unknown":[]}',
    "expected a non-empty string target in each effect",
  ],
  [
    '{"effects":[],"unknown":[{"what":"x","code":"other"}]}',
    'expected unknown code "read-failed" or "unresolved"',
  ],
  [
    '{"effects":[],"unknown":[{"what":"x","code":"unresolved","target":"/work/x"}]}',
    'do not put "target" in an unknown entry; describe it in "what"',
  ],
  [
    '{"effects":[],"unknown":[{"what":"","code":"read-failed"}]}',
    'expected a non-empty string "what" in each unknown entry',
  ],
]) {
  test(`retries once, then reports an invalid manifest: ${detail}`, async (t) => {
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
      reason: `The review model returned an invalid manifest (${detail}).`,
    });
    assert.equal(callModel.mock.callCount(), 2);
    assert.deepEqual(
      stderr.mock.calls.map(({ arguments: args }) => args),
      [
        [
          styleText(
            "yellow",
            `Warning: The review model returned an invalid manifest (${detail}).`,
            { stream: process.stderr },
          ),
        ],
      ],
    );
  });
}

test("accepts a repaired manifest after one invalid reply", async (t) => {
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
    return manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    reason: "The reported effect is allowed.",
    manifest: {
      effects: [{ kind: "read", target: "/work/script.sh" }],
      unknown: [],
    },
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
    return manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    return manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    if (modelCalls === 1) return modelText("unstructured manifest");
    if (modelCalls <= readLimit + 1)
      return readFileCall(`inspect-${modelCalls}`);
    return manifest([{ kind: "read", target: "/work/script.sh" }]);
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
    reason: "The reported effect is allowed.",
    manifest: {
      effects: [{ kind: "read", target: "/work/script.sh" }],
      unknown: [],
    },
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
      callModel: async () =>
        manifest([
          {
            kind: "write",
            target: `https://example.com/${secret}${"a".repeat(1995)}`,
          },
        ]),
      toolDefs: [],
      ...reviewContext,
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(review.verdict, "needs_approval");
  assert.equal(review.reason.length, 2000);
  assert.match(
    review.reason,
    /^No rule allows write on https:\/\/example\.com\/\*\*\*/,
  );
  assert.doesNotMatch(review.reason, /senti/);
});

test("keeps configured secrets in the proposal out of the review request", async (t) => {
  // given:
  const secret = 'sentinel-"secret"';
  const { execTool, reviewContext } = reviewTools();
  execTool.maskSecrets = createSecretMasker({ token: secret });
  const callModel = t.mock.fn(async () =>
    manifest([{ kind: "read", target: "/work/script.sh" }]),
  );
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
    async () => readFileRequest(),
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

test("returns manual approval on pause without waiting for a manifest", async () => {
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
  response.resolve(manifest([{ kind: "read", target: "/work/script.sh" }]));

  // then:
  assert.equal(requestSignal?.aborted, true);
  assert.deepEqual(review, {
    verdict: "needs_approval",
    reason: "Effect review was paused.",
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
  /** @type {import("./effect").AllowedEffect[]} */
  const allowedEffects = [
    { kind: "read", target: { type: "path", path: "/work/script.sh" } },
  ];
  return {
    readTool,
    execTool,
    reviewContext: {
      workingDir: "/work",
      allowedEffects,
      verifyFileReads: true,
      toolExecutor: createToolExecutor(
        new Map([
          [readTool.def.name, readTool],
          [execTool.def.name, execTool],
        ]),
      ),
      canReadForEffectReview: createToolUseApprover({
        patterns: [{ toolName: "read_file", action: "allow" }],
        defaultAction: "ask",
        maxApprovals: 1,
        allowGitUnmanagedFiles: true,
        maskApprovalInput: (_name, input) => input,
      }).canReadForEffectReview,
    },
  };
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

/**
 * @param {{ kind: string, target: string }[]} effects
 * @param {{ what: string, code: string }[]} [unknown]
 * @returns {import("./model").ModelOutput}
 */
function manifest(effects, unknown = []) {
  return modelText(JSON.stringify({ effects, unknown }));
}

/** @returns {import("./model").ModelOutput} */
function readFileRequest() {
  return readFileCall("inspect");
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

test("parses a manifest and keeps targets as written", () => {
  // given:
  const text = JSON.stringify({
    effects: [{ kind: "publish", target: "https://example.com/hook" }],
    unknown: [{ what: "a runtime value", code: "unresolved" }],
  });

  // when:
  const parsed = parseEffectManifest(text);

  // then:
  assert.deepEqual(parsed, {
    ok: true,
    manifest: {
      effects: [{ kind: "publish", target: "https://example.com/hook" }],
      unknown: [{ what: "a runtime value", code: "unresolved" }],
    },
  });
});

test("resolves relative local paths and collects unknown targets", () => {
  // given:
  /** @type {import("./effectReview.mjs").EffectManifest} */
  const manifest = {
    effects: [
      { kind: "read", target: "./script.sh" },
      { kind: "write", target: "out.txt" },
      { kind: "read", target: "../shared/data.json" },
      { kind: "read", target: "/abs/file" },
      { kind: "read", target: "projects/p/locations/l/x" },
      { kind: "read", target: "arn:aws:logs" },
    ],
    unknown: [],
  };

  // when:
  const resolved = resolveEffectManifest(manifest, "/work/repo");

  // then:
  assert.deepEqual(resolved.effects, [
    { kind: "read", target: { type: "path", path: "/work/repo/script.sh" } },
    { kind: "write", target: { type: "path", path: "/work/repo/out.txt" } },
    { kind: "read", target: { type: "path", path: "/work/shared/data.json" } },
    { kind: "read", target: { type: "path", path: "/abs/file" } },
  ]);
  assert.deepEqual(resolved.invalidTargets, [
    "projects/p/locations/l/x",
    "arn:aws:logs",
  ]);
});

test("allows only effects that match a rule", () => {
  // given: a read outside the working directory cannot be allowed implicitly
  const resolved = resolveEffectManifest(
    {
      effects: [{ kind: "read", target: "/outside/script.sh" }],
      unknown: [],
    },
    "/work/repo",
  );
  /** @type {import("./effect").AllowedEffect[]} */
  const allowed = [
    {
      kind: "read",
      target: { type: "path", path: "/outside/script.sh" },
    },
  ];
  // when / then
  assert.deepEqual(decideEffectManifest(resolved, allowed, BOUNDS), {
    verdict: "allow",
  });
  assert.deepEqual(
    decideEffectManifest(
      resolved,
      [
        {
          kind: "write",
          target: { type: "path", path: "/outside/script.sh" },
        },
      ],
      BOUNDS,
    ),
    {
      verdict: "ask",
      reason: "No rule allows read on /outside/script.sh.",
    },
  );
});

test("allows reads the sandbox already permits without a rule", () => {
  // given: reads inside the working directory and in an allowed path
  const resolved = resolveEffectManifest(
    {
      effects: [
        { kind: "read", target: "/work/repo/config.json" },
        { kind: "read", target: "/work/repo" },
        { kind: "read", target: "/shared/lib/data.json" },
      ],
      unknown: [],
    },
    "/work/repo",
  );

  // when:
  const decision = decideEffectManifest(resolved, [], {
    workingDir: "/work/repo",
    allowedPaths: ["/shared/lib"],
  });

  // then:
  assert.deepEqual(decision, { verdict: "allow" });
});

test("asks for reads outside the sandbox without a rule", () => {
  // given:
  const resolved = resolveEffectManifest(
    { effects: [{ kind: "read", target: "/outside/secret.txt" }], unknown: [] },
    "/work/repo",
  );

  // when:
  const decision = decideEffectManifest(resolved, [], BOUNDS);

  // then:
  assert.deepEqual(decision, {
    verdict: "ask",
    reason: "No rule allows read on /outside/secret.txt.",
  });
});

test("asks for writes inside the working directory without a rule", () => {
  // given:
  const resolved = resolveEffectManifest(
    { effects: [{ kind: "write", target: "/work/repo/out.txt" }], unknown: [] },
    "/work/repo",
  );

  // when:
  const decision = decideEffectManifest(resolved, [], BOUNDS);

  // then:
  assert.deepEqual(decision, {
    verdict: "ask",
    reason: "No rule allows write on /work/repo/out.txt.",
  });
});

test("asks when the manifest reports no effects", () => {
  // given:
  const resolved = resolveEffectManifest(
    { effects: [], unknown: [] },
    "/work/repo",
  );

  // when / then
  assert.deepEqual(decideEffectManifest(resolved, [], BOUNDS), {
    verdict: "ask",
    reason: "The review reported no effects.",
  });
});

test("collects findings and keeps the reason short", () => {
  // given:
  const resolved = {
    effects: [1, 2, 3, 4].map((index) => ({
      kind: /** @type {const} */ ("write"),
      target: {
        type: /** @type {const} */ ("path"),
        path: `/work/out${index}`,
      },
    })),
    unknown: [
      { what: "a runtime value", code: /** @type {const} */ ("unresolved") },
    ],
    invalidTargets: ["bad-target"],
  };

  // when:
  const decision = decideEffectManifest(resolved, [], BOUNDS);

  // then:
  assert.deepEqual(decision, {
    verdict: "ask",
    reason:
      'Could not determine: a runtime value. Could not identify the target "bad-target". No rule allows write on /work/out1. and 3 more.',
  });
});
test("passes a batch with the maximum number of effects that need a rule", async () => {
  // given: 32 reads outside the working directory, covered by a directory rule
  const { readTool, reviewContext } = reviewTools();
  const effects = Array.from({ length: 32 }, (_, index) => ({
    kind: "read",
    target: `/outside/file${index}.txt`,
  }));

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      allowedEffects: [
        { kind: "read", target: { type: "path", path: "/outside" } },
      ],
      toolDefs: [readTool.def],
      callModel: async () => manifest(effects),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "pass");
  assert.equal(result.reason, "All 32 reported effects are allowed.");
});

test("asks when the batch reports more effects than the limit", async () => {
  // given: 33 reads outside the working directory, covered by a directory rule
  const { readTool, reviewContext } = reviewTools();
  const effects = Array.from({ length: 33 }, (_, index) => ({
    kind: "read",
    target: `/outside/file${index}.txt`,
  }));

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      allowedEffects: [
        { kind: "read", target: { type: "path", path: "/outside" } },
      ],
      toolDefs: [readTool.def],
      callModel: async () => manifest(effects),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "needs_approval");
  assert.equal(
    result.reason,
    "The review reported too many effects to approve automatically.",
  );
});

test("does not count reads the sandbox already allows toward the limit", async () => {
  // given: 30 reads inside the working directory and 3 outside it
  const { readTool, reviewContext } = reviewTools();
  const effects = [
    ...Array.from({ length: 30 }, (_, index) => ({
      kind: "read",
      target: `/work/file${index}.txt`,
    })),
    ...Array.from({ length: 3 }, (_, index) => ({
      kind: "read",
      target: `/outside/file${index}.txt`,
    })),
  ];

  // when:
  const result = await reviewToolBatch(
    {
      ...reviewContext,
      allowedEffects: [
        { kind: "read", target: { type: "path", path: "/outside" } },
      ],
      toolDefs: [readTool.def],
      callModel: async () => manifest(effects),
    },
    [command],
    decisions,
  );

  // then:
  assert.equal(result.verdict, "pass");
  assert.equal(result.reason, "All 33 reported effects are allowed.");
});
