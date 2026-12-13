import assert from "node:assert/strict";
import test from "node:test";
import { createModelCaller } from "../model.mjs";
import { createCacheEnabledGeminiModelCaller } from "./gemini.mjs";
import { skipRetryDelays } from "./modelCall.test.fixtures.mjs";

for (const blocked of [false, true]) {
  test(
    blocked
      ? "does not retry a blocked Gemini prompt"
      : "does not bill Gemini's interim metadata as a final reply",
    async (t) => {
      // given:
      const usageMetadata = { promptTokenCount: 100, totalTokenCount: 100 };
      const events = blocked
        ? [{ promptFeedback: { blockReason: "SAFETY" }, usageMetadata }]
        : [
            { usageMetadata },
            {
              candidates: [
                { finishReason: "STOP", content: { parts: [{ text: "ok" }] } },
              ],
            },
          ];
      const fetch = t.mock.method(
        globalThis,
        "fetch",
        async () =>
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
              .join(""),
          ),
      );
      const config = { model: "test-model", explicitCaching: false };
      const call = createCacheEnabledGeminiModelCaller(
        {
          name: "gemini",
          variant: "test",
          baseURL: "https://example.test",
          apiKey: "test",
        },
        config,
      );
      const onUsage = t.mock.fn();

      // when:
      const result = await call(config, { messages: [], onUsage });

      // then:
      assert.equal(result instanceof Error, blocked);
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(onUsage.mock.callCount(), blocked ? 1 : 0);
    },
  );
}
test("reports a MAX_TOKENS Gemini reply as truncated", async (t) => {
  // given: a reply that stopped at the output limit
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "partial" }] },
              finishReason: "MAX_TOKENS",
            },
          ],
        })}\r\n\r\n`,
      ),
  );
  const config = { model: "test-model", explicitCaching: false };
  const call = createCacheEnabledGeminiModelCaller(
    {
      name: "gemini",
      variant: "test",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    config,
  );

  // when:
  const result = await call(config, { messages: [] });

  // then:
  assert.ok(!(result instanceof Error));
  assert.equal(result.incomplete, "truncated");
});

test("rejects a Gemini reply stopped by safety filters", async (t) => {
  // given:
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [] },
              finishReason: "SAFETY",
            },
          ],
        })}\r\n\r\n`,
      ),
  );
  const config = { model: "test-model", explicitCaching: false };
  const call = createCacheEnabledGeminiModelCaller(
    {
      name: "gemini",
      variant: "test",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    config,
  );

  // when:
  const result = await call(config, { messages: [] });

  // then:
  assert.ok(result instanceof Error);
  assert.match(result.message, /SAFETY/);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("reports Gemini usage when only tool-use prompt tokens accompany the prompt", async (t) => {
  // given:
  const usageMetadata = {
    promptTokenCount: 100,
    toolUsePromptTokenCount: 10,
    totalTokenCount: 110,
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata,
        })}\r\n\r\n`,
      ),
  );
  const config = { model: "test-model", explicitCaching: false };
  const call = createCacheEnabledGeminiModelCaller(
    {
      name: "gemini",
      variant: "test",
      baseURL: "https://example.test",
      apiKey: "test",
    },
    config,
  );
  const onUsage = t.mock.fn();

  // when:
  await call(config, { messages: [], onUsage });

  // then:
  assert.equal(onUsage.mock.callCount(), 1);
  assert.equal(onUsage.mock.calls[0].arguments[0].toolUsePromptTokenCount, 10);
});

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
        candidates: [
          {
            finishReason: "STOP",
            content: { role: "model", parts: [{ text: "ok" }] },
          },
        ],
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

test("omits the Gemini event payload from retry diagnostics", async (t) => {
  // given: a generation without candidates followed by a successful one
  const sentinel = "sentinel-response-fragment";
  const fetchMock = t.mock.fn(async () => {
    const first = fetchMock.mock.callCount() === 0;
    const event = first
      ? {
          promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" },
          sentinel,
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            toolUsePromptTokenCount: 10,
            totalTokenCount: 130,
          },
        }
      : {
          candidates: [
            {
              content: { parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 25,
            toolUsePromptTokenCount: 10,
            totalTokenCount: 135,
          },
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

  // when: retrying the empty generation without a partial output callback
  const onUsage = t.mock.fn();
  const result = await callModel(config, { messages: [], onUsage });

  // then: the call succeeds and the diagnostic contains only the error name
  assert.ok(!(result instanceof Error));
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(
    onUsage.mock.calls.map(({ arguments: [usage] }) => usage.totalTokenCount),
    [135],
  );
  assert.equal(result.providerTokenUsage?.toolUsePromptTokenCount, 10);
  const output = diagnostic.mock.calls
    .flatMap((call) => call.arguments)
    .join("\n");
  assert.match(output, /GeminiNoCandidateError/);
  assert.ok(!output.includes(sentinel));
});
