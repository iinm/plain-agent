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
