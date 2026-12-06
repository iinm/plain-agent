import assert from "node:assert/strict";
import test from "node:test";
import { createModelCaller } from "../model.mjs";
import { createCacheEnabledGeminiModelCaller } from "./gemini.mjs";
import { skipRetryDelays } from "./modelCall.test.fixtures.mjs";

test("a dedicated Gemini review caller leaves the agent's explicit cache available", async (t) => {
  // given:
  /** @type {import("../model.definition").ModelDefinition} */
  const modelDef = {
    name: "test",
    variant: "default",
    platform: {
      name: "gemini",
      variant: "default",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    model: { format: "gemini", config: { model: "test-model" } },
  };
  const callModel = createModelCaller(modelDef);
  const reviewCallModel = createModelCaller(modelDef, {
    explicitCaching: false,
  });
  /** @type {string[]} */
  const cacheRequests = [];
  /** @type {Record<string, unknown>[]} */
  const modelRequests = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (
      /** @type {string} */ url,
      /** @type {{ body: string }} */ { body },
    ) => {
      if (url.endsWith("/cachedContents")) {
        cacheRequests.push(body);
        return Response.json({
          name: "cachedContents/main",
          expireTime: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      modelRequests.push(JSON.parse(body));
      const event = {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
        usageMetadata: {
          promptTokenCount: modelRequests.length < 3 ? 5000 : 20,
        },
      };
      return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`);
    },
  );
  /** @type {import("../model").UserMessage} */
  const initial = { role: "user", content: [{ type: "text", text: "main" }] };
  const first = await callModel({ messages: [initial] });
  assert.ok(!(first instanceof Error));

  // when: an isolated review runs between requests for the same conversation
  const review = await reviewCallModel({
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "isolated request" }],
      },
    ],
  });
  const resumed = await callModel({
    messages: [
      initial,
      first.message,
      {
        role: "user",
        content: [{ type: "text", text: "continue main" }],
      },
    ],
  });

  // then:
  assert.ok(!(review instanceof Error));
  assert.ok(!(resumed instanceof Error));
  assert.equal(cacheRequests.length, 1);
  assert.equal(modelRequests[1].cachedContent, undefined);
  assert.deepEqual(modelRequests[1].contents, [
    { role: "user", parts: [{ text: "isolated request" }] },
  ]);
  assert.equal(modelRequests[2].cachedContent, "cachedContents/main");
});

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
  skipRetryDelays(t);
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
  const result = await callModel(config, { messages: [] });

  // then: the call succeeds and the diagnostic contains only the error name
  assert.ok(!(result instanceof Error));
  assert.equal(fetchMock.mock.callCount(), 2);
  const output = diagnostic.mock.calls
    .flatMap((call) => call.arguments)
    .join("\n");
  assert.match(output, /GeminiMalformedFunctionCallError/);
  assert.ok(!output.includes(sentinel));
});
