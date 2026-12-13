import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  chatCompletionChunks,
  modelStreamResponse,
  networkStreamError,
  skipRetryDelays,
  sseChunks,
} from "./modelCall.test.fixtures.mjs";
import { callOpenAIChatCompletionsModel } from "./openaiChatCompletions.mjs";

describe("callOpenAIChatCompletionsModel network failures", () => {
  test("retries a connection failure before the request succeeds", async (t) => {
    // given: the first request fails before the connection is established
    const delays = skipRetryDelays(t);
    t.mock.method(console, "error", () => {});
    let fetchCount = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetchCount++;
      if (fetchCount === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
        });
      }
      return modelStreamResponse(chatCompletionChunks("recovered"));
    });

    // when: calling the model
    const result = await callOpenAIChatCompletionsModel(
      {
        name: "openai-compatible",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      { model: "test-model" },
      { messages: [] },
    );

    // then: the second response is returned as the model output
    assert.ok(!(result instanceof Error));
    assert.deepEqual(result.message.content, [
      { type: "text", text: "recovered" },
    ]);
    assert.equal(fetchCount, 2);
    assert.deepEqual(delays, [2000]);
  });

  test("does not retry a TLS certificate error", async (t) => {
    // given: the request fails because the certificate is invalid
    t.mock.method(console, "error", () => {});
    let fetchCount = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetchCount++;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("certificate"), {
          code: "CERT_HAS_EXPIRED",
        }),
      });
    });

    // when: calling the model
    const result = await callOpenAIChatCompletionsModel(
      {
        name: "openai-compatible",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      { model: "test-model" },
      { messages: [] },
    );

    // then: the failure is reported without retrying
    assert.ok(result instanceof Error);
    assert.equal(fetchCount, 1);
  });
});

for (const done of [true, false]) {
  test(
    done
      ? "does not read past DONE"
      : "keeps final usage when the connection fails before DONE",
    async (t) => {
      // given:
      skipRetryDelays(t);
      t.mock.method(console, "error", () => {});
      const usage = {
        prompt_tokens: 8,
        completion_tokens: 2,
        total_tokens: 10,
      };
      const first = [
        ...chatCompletionChunks("completed"),
        ...sseChunks([{ choices: [], usage }]),
        ...(done ? [new TextEncoder().encode("data: [DONE]\n\n")] : []),
      ];
      const send = t.mock.fn(async () =>
        send.mock.callCount() === 0
          ? modelStreamResponse(first, networkStreamError())
          : modelStreamResponse(chatCompletionChunks("recovered")),
      );
      t.mock.method(globalThis, "fetch", send);
      const onUsage = t.mock.fn();

      // when:
      const result = await callOpenAIChatCompletionsModel(
        {
          name: "openai-compatible",
          variant: "test",
          baseURL: "https://example.test",
          apiKey: "key",
        },
        { model: "fixture" },
        { messages: [], onUsage },
      );

      // then:
      assert.ok(!(result instanceof Error));
      assert.equal(send.mock.callCount(), done ? 1 : 2);
      assert.deepEqual(
        onUsage.mock.calls.map(({ arguments: args }) => args),
        [[usage]],
      );
    },
  );
}

describe("callOpenAIChatCompletionsModel finish reasons", () => {
  /**
   * @param {import("node:test").TestContext} t
   * @param {unknown[]} frames
   * @param {Uint8Array<ArrayBuffer>[]} [tail]
   */
  const callWith = async (t, frames, tail = []) => {
    t.mock.method(globalThis, "fetch", async () =>
      modelStreamResponse([...sseChunks(frames), ...tail]),
    );
    return await callOpenAIChatCompletionsModel(
      {
        name: "openai-compatible",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      { model: "test-model" },
      { messages: [] },
    );
  };

  test("reports a length stop as truncated", async (t) => {
    // given:
    const frames = [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: "partial" } },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
    ];

    // when:
    const result = await callWith(t, frames);

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "truncated");
  });

  test("rejects a content-filtered reply", async (t) => {
    // given:
    const frames = [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: "partial" } },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] },
    ];

    // when:
    const result = await callWith(t, frames);

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /filtered/);
  });

  test("reports a missing finish reason after DONE as unknown", async (t) => {
    // given:
    const frames = [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: "partial" } },
        ],
      },
    ];

    // when:
    const result = await callWith(t, frames, [
      new TextEncoder().encode("data: [DONE]\n\n"),
    ]);

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "unknown");
  });

  test("rejects an unknown finish reason", async (t) => {
    // given:
    const frames = [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: "partial" } },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "weird" }] },
    ];

    // when:
    const result = await callWith(t, frames);

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /incomplete/);
  });
});
