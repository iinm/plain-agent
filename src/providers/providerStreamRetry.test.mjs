import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { callAnthropicModel } from "./anthropic.mjs";
import { callBedrockConverseModel } from "./bedrock.mjs";
import { stubCredentialCli } from "./credentialCli.test.stub.mjs";
import { createCacheEnabledGeminiModelCaller } from "./gemini.mjs";
import {
  bedrockEventChunk,
  chatCompletionChunks,
  modelStreamResponse,
  networkStreamError,
  skipRetryDelays,
  sseChunks,
} from "./modelCall.test.fixtures.mjs";
import { callOpenAIChatCompletionsModel } from "./openaiChatCompletions.mjs";

/** @import { ModelInput, ModelOutput, PartialMessageContent } from "../model" */
/** @typedef {(input: ModelInput) => Promise<ModelOutput | Error>} CallModel */

for (const provider of streamProviders()) {
  describe(`${provider.name} stream interruptions`, () => {
    test("retries a disconnect before any output and returns the next response", async (t) => {
      // given: a stream that disconnects before delivering output, then a complete response
      const call = await provider.setup(t, "before-output");
      const delays = skipRetryDelays(t);
      t.mock.method(console, "error", () => {});
      const [broken, recovered] = [
        modelStreamResponse([], networkStreamError(), provider.contentType),
        modelStreamResponse(
          provider.chunks("recovered", true),
          undefined,
          provider.contentType,
        ),
      ];
      const fetchMock = t.mock.method(globalThis, "fetch", async () => {
        if (fetchMock.mock.callCount() === 0) return broken;
        if (fetchMock.mock.callCount() === 1) return recovered;
        assert.fail("unexpected extra model request");
      });
      const notify = t.mock.fn(
        (/** @type {PartialMessageContent} */ _part) => {},
      );

      // when: the model call reads the interrupted response
      const result = await call({
        messages: [],
        onPartialMessageContent: notify,
      });

      // then: the caller receives only the recovered response
      assert.ok(
        !(result instanceof Error),
        result instanceof Error ? result.message : undefined,
      );
      assert.deepEqual(
        result.message.content.map((part) =>
          part.type === "text" ? part.text : part.type,
        ),
        ["recovered"],
      );
      assert.deepEqual(notifiedText(notify.mock.calls), ["recovered"]);
      assert.equal(fetchMock.mock.callCount(), 2);
      assert.deepEqual(delays, [2000]);
    });

    test("does not replay output after a disconnect and preserves the cause", async (t) => {
      // given: a stream that sends text before disconnecting
      const call = await provider.setup(t, "after-output");
      const delays = skipRetryDelays(t);
      t.mock.method(console, "error", () => {});
      const failure = networkStreamError();
      const fetchMock = t.mock.method(globalThis, "fetch", async () =>
        modelStreamResponse(
          provider.chunks("partial", false),
          failure,
          provider.contentType,
        ),
      );
      const notify = t.mock.fn(
        (/** @type {PartialMessageContent} */ _part) => {},
      );

      // when: the model call reads the error after the partial notification
      const result = await call({
        messages: [],
        onPartialMessageContent: notify,
      });

      // then: the caller receives the fragment once and the original cause
      assert.deepEqual(notifiedText(notify.mock.calls), ["partial"]);
      assert.ok(result instanceof Error);
      assert.match(result.message, /partial output.*UND_ERR_SOCKET/);
      assert.equal(result.cause, failure);
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.deepEqual(delays, []);
    });
  });
}

for (const provider of streamProviders().filter(
  ({ name }) =>
    name === "Anthropic" || name === "Gemini" || name === "Bedrock Converse",
)) {
  test(`${provider.name} rejects an unfinished response`, async (t) => {
    // given:
    const call = await provider.setup(t, "unfinished");
    const onUsage = t.mock.fn();
    const text = JSON.stringify({ verdict: "pass", reason: "Looks complete." });
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse(
        provider.chunks(text, false),
        undefined,
        provider.contentType,
      ),
    );

    // when:
    const result = await call({ messages: [], onUsage });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /did not (complete|finish)/);
    assert.equal(onUsage.mock.callCount(), 0);
  });
}

test("Anthropic reports final cumulative usage without reading past message_stop", async (t) => {
  // given:
  const events = [
    {
      type: "message_start",
      message: {
        role: "assistant",
        content: [],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "ok" },
    },
    { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
    {
      type: "message_delta",
      delta: {},
      usage: { input_tokens: 20, output_tokens: 25 },
    },
    { type: "message_stop" },
  ];
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    modelStreamResponse(sseChunks(events), networkStreamError()),
  );
  const onUsage = t.mock.fn();

  // when:
  const result = await callAnthropicModel(
    {
      name: "anthropic",
      variant: "mock",
      baseURL: "https://example.test",
      apiKey: "mock",
    },
    { model: "mock", max_tokens: 50 },
    { messages: [], onUsage },
  );

  // then:
  assert.ok(!(result instanceof Error));
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(result.providerTokenUsage, {
    input_tokens: 20,
    output_tokens: 25,
  });
  assert.deepEqual(
    onUsage.mock.calls.map(({ arguments: args }) => args),
    [[result.providerTokenUsage]],
  );
});

test("Anthropic rejects a malformed content sequence without logging its contents", async (t) => {
  // given:
  const sentinel = "synthetic-response-secret";
  const events = [
    { type: "message_start", message: { role: "assistant", content: [] } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: sentinel },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "valid-looking reply" },
    },
    { type: "message_stop" },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    modelStreamResponse(sseChunks(events)),
  );
  const log = t.mock.method(console, "error", () => {});

  // when:
  const result = await callAnthropicModel(
    {
      name: "anthropic",
      variant: "mock",
      baseURL: "https://example.test",
      apiKey: "mock",
    },
    { model: "mock", max_tokens: 50 },
    { messages: [] },
  );

  // then:
  assert.ok(result instanceof Error);
  assert.match(result.message, /content delta without a content block/);
  assert.ok(!result.message.includes(sentinel));
  assert.ok(
    !JSON.stringify(log.mock.calls.map(({ arguments: args }) => args)).includes(
      sentinel,
    ),
  );
});
describe("Anthropic stream error classification", () => {
  /** @type {import("../model.definition").PlatformConfig} */
  const platform = {
    name: "anthropic",
    variant: "mock",
    baseURL: "https://example.test",
    apiKey: "mock",
  };
  const model = { model: "mock", max_tokens: 50 };

  for (const type of ["overloaded_error", "rate_limit_error", "api_error"]) {
    test(`retries ${type} and returns the next response`, async (t) => {
      // given: a retryable error event followed by a complete response
      const delays = skipRetryDelays(t);
      t.mock.method(console, "error", () => {});
      const fetchMock = t.mock.method(globalThis, "fetch", async () => {
        if (fetchMock.mock.callCount() === 0) {
          return modelStreamResponse(
            sseChunks([{ type: "error", error: { type } }]),
          );
        }
        return modelStreamResponse(
          sseChunks([
            {
              type: "message_start",
              message: { role: "assistant", content: [] },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "recovered" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
            },
            { type: "message_stop" },
          ]),
        );
      });

      // when:
      const result = await callAnthropicModel(platform, model, {
        messages: [],
      });

      // then:
      assert.ok(!(result instanceof Error));
      assert.equal(fetchMock.mock.callCount(), 2);
      assert.deepEqual(delays, [2000]);
    });
  }

  for (const type of [
    "invalid_request_error",
    "authentication_error",
    "permission_error",
    "not_found_error",
    "request_too_large",
    "unknown_error",
  ]) {
    test(`does not retry ${type} and omits the provider message`, async (t) => {
      // given: a terminal error event carrying a secret-bearing message
      const sentinel = "provider-error-secret";
      const fetchMock = t.mock.method(globalThis, "fetch", async () =>
        modelStreamResponse(
          sseChunks([{ type: "error", error: { type, message: sentinel } }]),
        ),
      );
      const log = t.mock.method(console, "error", () => {});

      // when:
      const result = await callAnthropicModel(platform, model, {
        messages: [],
      });

      // then: the error names the type but never repeats the message
      assert.ok(result instanceof Error);
      assert.match(result.message, new RegExp(type));
      assert.ok(!result.message.includes(sentinel));
      assert.ok(
        !JSON.stringify(
          log.mock.calls.map(({ arguments: args }) => args),
        ).includes(sentinel),
      );
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  }
});

describe("Anthropic stop reasons", () => {
  /** @type {import("../model.definition").PlatformConfig} */
  const platform = {
    name: "anthropic",
    variant: "mock",
    baseURL: "https://example.test",
    apiKey: "mock",
  };
  const model = { model: "mock", max_tokens: 50 };

  /** @param {string} stopReason */
  const eventsFor = (stopReason) =>
    sseChunks([
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "partial" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stopReason } },
      { type: "message_stop" },
    ]);

  for (const [stopReason, expected] of [
    ["max_tokens", "truncated"],
    ["pause_turn", "unknown"],
  ]) {
    test(`reports ${stopReason} as ${expected}`, async (t) => {
      // given:
      t.mock.method(globalThis, "fetch", async () =>
        modelStreamResponse(eventsFor(stopReason)),
      );

      // when:
      const result = await callAnthropicModel(platform, model, {
        messages: [],
      });

      // then:
      assert.ok(!(result instanceof Error));
      assert.equal(result.incomplete, expected);
    });
  }

  test("rejects a refusal", async (t) => {
    // given:
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse(eventsFor("refusal")),
    );

    // when:
    const result = await callAnthropicModel(platform, model, { messages: [] });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /refused/);
  });

  test("reports a missing stop reason as unknown", async (t) => {
    // given:
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse(
        sseChunks([
          {
            type: "message_start",
            message: { role: "assistant", content: [] },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "partial" },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_stop" },
        ]),
      ),
    );

    // when:
    const result = await callAnthropicModel(platform, model, { messages: [] });

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "unknown");
  });

  test("keeps a truncated tool call as incomplete input", async (t) => {
    // given:
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse(
        sseChunks([
          {
            type: "message_start",
            message: { role: "assistant", content: [] },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu_1",
              name: "read_file",
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"filePath":"a',
            },
          },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "max_tokens" } },
          { type: "message_stop" },
        ]),
      ),
    );

    // when:
    const result = await callAnthropicModel(platform, model, { messages: [] });

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "truncated");
    const toolUse = result.message.content.find(
      (part) => part.type === "tool_use",
    );
    assert.ok(toolUse);
    assert.equal(toolUse.toolName, "read_file");
    assert.equal(toolUse.input.raw, '{"filePath":"a');
  });
});

describe("Bedrock stop reasons", () => {
  /**
   * @param {import("node:test").TestContext} t
   * @param {string} scenario
   */
  const callFor = async (t, scenario) => {
    const aws = await stubCredentialCli(t, "aws");
    await aws.setResult(
      JSON.stringify({
        AccessKeyId: "test-key",
        SecretAccessKey: "test-secret",
      }),
    );
    return (/** @type {ModelInput} */ input) =>
      callBedrockConverseModel(
        {
          name: "bedrock",
          variant: "default",
          baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
          awsProfile: `stop-${scenario}`,
        },
        { model: "test-model" },
        input,
      );
  };

  /** @param {string} stopReason */
  const eventsFor = (stopReason) =>
    [
      { role: "assistant" },
      { contentBlockIndex: 0, delta: { text: "partial" } },
      { stopReason },
    ].map(bedrockEventChunk);

  for (const { stopReason, incomplete } of [
    { stopReason: "end_turn" },
    { stopReason: "max_tokens", incomplete: "truncated" },
  ]) {
    test(`reports ${stopReason} as ${incomplete ?? "complete"}`, async (t) => {
      // given:
      const call = await callFor(t, stopReason);
      t.mock.method(globalThis, "fetch", async () =>
        modelStreamResponse(
          eventsFor(stopReason),
          undefined,
          "application/vnd.amazon.eventstream",
        ),
      );

      // when:
      const result = await call({ messages: [] });

      // then:
      assert.ok(!(result instanceof Error));
      assert.equal(result.incomplete, incomplete);
    });
  }

  test("rejects a stop reason that is not a normal completion", async (t) => {
    // given:
    const call = await callFor(t, "guardrail");
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse(
        eventsFor("guardrail_intervened"),
        undefined,
        "application/vnd.amazon.eventstream",
      ),
    );

    // when:
    const result = await call({ messages: [] });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /guardrail_intervened/);
  });
});

/**
 * @returns {{
 *   name: string,
 *   setup: (t: import("node:test").TestContext, scenario: string) => CallModel | Promise<CallModel>,
 *   contentType?: string,
 *   chunks: (text: string, complete: boolean) => Uint8Array<ArrayBuffer>[],
 * }[]}
 */
function streamProviders() {
  const baseURL = "https://example.test";
  const apiKey = "test-key";
  const model = "test-model";
  const variant = "default";
  return [
    {
      name: "Anthropic",
      setup: () => (input) =>
        callAnthropicModel(
          { name: "anthropic", baseURL, apiKey, variant },
          { model, max_tokens: 32 },
          input,
        ),
      chunks: (text, complete) =>
        sseChunks([
          {
            type: "message_start",
            message: {
              role: "assistant",
              content: [],
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
          },
          ...(complete
            ? [
                { type: "content_block_stop", index: 0 },
                { type: "message_stop" },
              ]
            : []),
        ]),
    },
    {
      name: "Bedrock Converse",
      setup: async (t, scenario) => {
        const aws = await stubCredentialCli(t, "aws");
        await aws.setResult(
          JSON.stringify({
            AccessKeyId: "test-key",
            SecretAccessKey: "test-secret",
          }),
        );
        return (input) =>
          callBedrockConverseModel(
            {
              name: "bedrock",
              variant,
              baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
              awsProfile: `stream-${scenario}`,
            },
            { model },
            input,
          );
      },
      contentType: "application/vnd.amazon.eventstream",
      chunks: (text, complete) =>
        [
          { role: "assistant" },
          { contentBlockIndex: 0, delta: { text } },
          ...(complete ? [{ stopReason: "end_turn" }] : []),
        ].map(bedrockEventChunk),
    },
    {
      name: "Gemini",
      setup: () => {
        const config = { model, explicitCaching: false };
        const call = createCacheEnabledGeminiModelCaller(
          { name: "gemini", baseURL, apiKey, variant },
          config,
        );
        return (input) => call(config, input);
      },
      chunks: (text, complete) =>
        sseChunks(
          [
            {
              candidates: [
                {
                  content: { role: "model", parts: [{ text }] },
                  ...(complete ? { finishReason: "STOP" } : {}),
                },
              ],
              usageMetadata: { promptTokenCount: 1 },
            },
          ],
          "\r\n",
        ),
    },
    {
      name: "OpenAI Chat Completions",
      setup: () => (input) =>
        callOpenAIChatCompletionsModel(
          { name: "openai-compatible", baseURL, apiKey, variant },
          { model },
          input,
        ),
      chunks: chatCompletionChunks,
    },
  ];
}

/** @param {{ arguments: [import("../model").PartialMessageContent] }[]} calls */
function notifiedText(calls) {
  return calls.flatMap(({ arguments: [part] }) =>
    part.type === "text" && part.content ? [part.content] : [],
  );
}
