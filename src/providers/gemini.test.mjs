import assert from "node:assert/strict";
import test from "node:test";
import { createCacheEnabledGeminiModelCaller } from "./gemini.mjs";

test("does not replay partial output after a malformed Gemini function call", async (t) => {
  // given: a text fragment followed by a retryable generation error
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        [
          {
            candidates: [{ content: { parts: [{ text: "partial" }] } }],
            usageMetadata: {},
          },
          {
            candidates: [
              {
                content: { parts: [] },
                finishReason: "MALFORMED_FUNCTION_CALL",
              },
            ],
            usageMetadata: {},
          },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
          .join(""),
      ),
  );
  const notify = t.mock.fn();
  const config = { model: "test-model", explicitCaching: false };
  const callModel = createCacheEnabledGeminiModelCaller(
    {
      name: "gemini",
      variant: "default",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    config,
  );

  // when: the provider receives the error after notifying the caller
  const result = await callModel(config, {
    messages: [],
    onPartialMessageContent: notify,
  });

  // then: the generation error is returned without a second request
  assert.ok(result instanceof Error);
  assert.equal(result.name, "GeminiMalformedFunctionCallError");
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(
    notify.mock.calls.map((call) => call.arguments),
    [
      [{ type: "text", position: "start" }],
      [{ type: "text", position: "delta", content: "partial" }],
    ],
  );
});

test("omits Gemini generation content from retry diagnostics", async (t) => {
  // given: a malformed generation followed by a successful one
  const sentinel = "sentinel-response-fragment";
  const fetchMock = t.mock.fn(async () => {
    const first = fetchMock.mock.callCount() === 0;
    const event = {
      candidates: [
        {
          content: { parts: [{ text: first ? sentinel : "ok" }] },
          finishReason: first ? "MALFORMED_FUNCTION_CALL" : "STOP",
        },
      ],
      usageMetadata: {},
    };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`);
  });
  t.mock.method(globalThis, "fetch", fetchMock);
  const diagnostic = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const config = { model: "test-model", explicitCaching: false };
  const callModel = createCacheEnabledGeminiModelCaller(
    {
      name: "gemini",
      variant: "default",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    config,
  );

  // when: retrying the malformed generation without a partial output callback
  const pending = callModel(config, { messages: [] });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2000);
  const result = await pending;

  // then: the call succeeds and the diagnostic contains only the error name
  assert.ok(!(result instanceof Error));
  assert.equal(fetchMock.mock.callCount(), 2);
  const output = diagnostic.mock.calls
    .flatMap((call) => call.arguments)
    .join("\n");
  assert.match(output, /GeminiMalformedFunctionCallError/);
  assert.ok(!output.includes(sentinel));
});
