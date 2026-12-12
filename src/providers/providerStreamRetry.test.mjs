import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { callAnthropicModel } from "./anthropic.mjs";
import { callBedrockConverseModel } from "./bedrock.mjs";
import { stubCredentialCli } from "./credentialCli.test.stub.mjs";
import { createCacheEnabledGeminiModelCaller } from "./gemini.mjs";
import {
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
  ({ name }) => name === "Anthropic" || name === "Gemini",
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

/** @param {unknown} event */
function bedrockEventChunk(event) {
  const payload = Buffer.from(JSON.stringify(event));
  const frame = Buffer.alloc(payload.length + 16);
  frame.writeUInt32BE(frame.length, 0);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  payload.copy(frame, 12);
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
  return frame;
}

/** @param {Uint8Array} bytes */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
