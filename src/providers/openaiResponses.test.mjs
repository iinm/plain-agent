import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  modelStreamResponse,
  networkStreamError,
  sseChunks,
} from "./modelCall.test.fixtures.mjs";
import {
  callOpenAIResponsesModel,
  readOpenAIStreamData,
} from "./openaiResponses.mjs";

describe("readOpenAIStreamData", () => {
  /** @param {string[]} chunks */
  const makeReader = (chunks) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return stream.getReader();
  };

  test("parses events that include event and data lines", async () => {
    // given: a standard OpenAI SSE stream with event: and data: lines
    const reader = makeReader([
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
    ]);

    // when: parsing the stream
    const events = [];
    for await (const event of readOpenAIStreamData(reader)) {
      events.push(event);
    }

    // then: both events are yielded in order
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "response.created");
    assert.equal(events[1].type, "response.completed");
  });

  test("parses data-only events without event lines", async () => {
    // given: a bedrock-mantle style stream with only data: lines
    const reader = makeReader([
      'data: {"type":"response.created","response":{"id":"r1"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
    ]);

    // when: parsing the stream
    const events = [];
    for await (const event of readOpenAIStreamData(reader)) {
      events.push(event);
    }

    // then: both events are yielded in order
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "response.created");
    assert.equal(events[1].type, "response.completed");
  });
});

describe("callOpenAIResponsesModel (openai-codex)", () => {
  test("retries a 401 once with a credential rotated by another process", async (t) => {
    // given: a valid old credential that is replaced during the first request
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const oldAccessToken = createAccessToken("old");
    const newAccessToken = createAccessToken("new");
    await writeCredential(credentialPath, oldAccessToken);
    /** @type {string[]} */
    const authorizations = [];
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      assert.ok(authorization);
      authorizations.push(authorization);
      if (authorizations.length === 1) {
        assert.equal(authorization, `Bearer ${oldAccessToken}`);
        await writeCredential(credentialPath, newAccessToken);
        return new Response(null, { status: 401 });
      }
      assert.equal(authorization, `Bearer ${newAccessToken}`);
      return completedResponse();
    };

    // when: the first response is unauthorized and the credential has changed
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, openAICodex: { credentialPath } },
    );

    // then: the new token is used once and the streamed result is returned
    assert.ok(!(result instanceof Error));
    assert.deepEqual(authorizations, [
      `Bearer ${oldAccessToken}`,
      `Bearer ${newAccessToken}`,
    ]);
    assert.deepEqual(result.message, { role: "assistant", content: [] });
    assert.equal(result.providerTokenUsage?.input_tokens, 1);
  });

  test("does not retry an unchanged token or expose a 401 response body", async (t) => {
    // given: a valid credential and a sensitive unauthorized response
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const accessToken = createAccessToken("same");
    const responseSecret = "response-secret-that-must-not-leak";
    await writeCredential(credentialPath, accessToken);
    let fetchCount = 0;
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({ error: responseSecret, accessToken }),
        {
          status: 401,
        },
      );
    };

    // when: the credential still contains the rejected token
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, openAICodex: { credentialPath } },
    );

    // then: the request stops after one attempt without exposing secrets
    assert.ok(result instanceof Error);
    assert.equal(fetchCount, 1);
    assert.match(result.message, /status=401/);
    assert.doesNotMatch(result.message, new RegExp(responseSecret));
    assert.doesNotMatch(result.message, new RegExp(accessToken));
  });

  test("does not expose malformed Codex SSE data in errors", async (t) => {
    // given: a valid credential and malformed SSE data containing a secret
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    await writeCredential(credentialPath, createAccessToken("malformed"));
    const responseSecret = "SSE_SECRET_VALUE";
    let fetchCount = 0;

    // when: the endpoint returns malformed JSON in an SSE data line
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(`data: ${responseSecret}\n\n`, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        },
        openAICodex: { credentialPath },
      },
    );

    // then: the parse failure is fixed and neither message nor stack exposes data
    assert.ok(result instanceof Error);
    assert.equal(result.message, "Invalid OpenAI Codex stream response");
    assert.equal(fetchCount, 1);
    assert.equal(
      `${result.message}\n${result.stack}`.includes(responseSecret),
      false,
    );
  });

  test("does not expose malformed Codex function arguments in errors", async (t) => {
    // given: a completed response with malformed function call arguments
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    await writeCredential(credentialPath, createAccessToken("arguments"));
    const responseSecret = "FUNCTION_ARGUMENT_SECRET";
    let fetchCount = 0;

    // when: converting the completed response fails to parse the arguments
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl: async () => {
          fetchCount += 1;
          return streamResponse({
            type: "response.completed",
            response: {
              output: [
                {
                  type: "function_call",
                  id: "call-1",
                  call_id: "call-1",
                  name: "test-tool",
                  arguments: responseSecret,
                },
              ],
            },
          });
        },
        openAICodex: { credentialPath },
      },
    );

    // then: the conversion failure is fixed and does not expose the arguments
    assert.ok(result instanceof Error);
    assert.equal(result.message, "Invalid OpenAI Codex response");
    assert.equal(fetchCount, 1);
    assert.equal(
      `${result.message}\n${result.stack}`.includes(responseSecret),
      false,
    );
  });

  test("stops on response.failed without exposing the event payload", async (t) => {
    // given: a terminal stream failure containing sensitive data
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const accessToken = createAccessToken("failed");
    const responseSecret = "failed-event-secret-that-must-not-leak";
    await writeCredential(credentialPath, accessToken);
    const errorMock = t.mock.method(console, "error", () => {});
    let fetchCount = 0;
    /** @type {number[]} */
    const sleeps = [];

    // when: the endpoint returns response.failed
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl: async () => {
          fetchCount += 1;
          return streamResponse({
            type: "response.failed",
            response: { error: { message: responseSecret, accessToken } },
          });
        },
        openAICodex: { credentialPath },
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: the request stops once and neither errors nor logs expose the payload
    assert.ok(result instanceof Error);
    assert.equal(result.message, "OpenAI response failed");
    assert.equal(fetchCount, 1);
    assert.deepEqual(sleeps, []);
    assert.doesNotMatch(result.message, new RegExp(responseSecret));
    const diagnostics = errorMock.mock.calls
      .flatMap((call) => call.arguments)
      .map(String)
      .join("\n");
    assert.doesNotMatch(diagnostics, new RegExp(responseSecret));
  });

  test("limits incomplete stream retries without exposing event payloads", async (t) => {
    // given: an endpoint that never completes its streams
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const accessToken = createAccessToken("incomplete");
    const responseSecret = "incomplete-event-secret-that-must-not-leak";
    await writeCredential(credentialPath, accessToken);
    const errorMock = t.mock.method(console, "error", () => {});
    let fetchCount = 0;
    /** @type {number[]} */
    const sleeps = [];

    // when: every stream ends with an event whose type contains a secret
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl: async () => {
          fetchCount += 1;
          return streamResponse({
            type: responseSecret,
            response: { secret: responseSecret, accessToken },
          });
        },
        openAICodex: { credentialPath },
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: retries stop without exposing the event type, payload, or token
    assert.ok(result instanceof Error);
    assert.equal(result.message, "OpenAI stream did not complete");
    assert.equal(fetchCount, 5);
    assert.deepEqual(sleeps, [2000, 4000, 8000, 16000]);
    assert.equal(
      `${result.message}\n${result.stack}`.includes(responseSecret),
      false,
    );
    const diagnostics = errorMock.mock.calls
      .flatMap((call) => call.arguments)
      .map(String)
      .join("\n");
    assert.doesNotMatch(diagnostics, new RegExp(responseSecret));
    assert.doesNotMatch(diagnostics, new RegExp(accessToken));
  });

  test("does not re-enable Codex authentication retry after other retries", async (t) => {
    // given: two token rotations with rate limiting and an incomplete stream in between
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const oldAccessToken = createAccessToken("old");
    const newAccessToken = createAccessToken("new");
    const thirdAccessToken = createAccessToken("third");
    await writeCredential(credentialPath, oldAccessToken);
    /** @type {string[]} */
    const authorizations = [];
    /** @type {number[]} */
    const sleeps = [];
    t.mock.method(console, "error", () => {});
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      assert.ok(authorization);
      authorizations.push(authorization);
      if (authorizations.length === 1) {
        await writeCredential(credentialPath, newAccessToken);
        return new Response(null, { status: 401 });
      }
      if (authorizations.length === 2) {
        return new Response(null, { status: 429 });
      }
      if (authorizations.length === 3) {
        return streamResponse({
          type: "response.in_progress",
          response: {},
        });
      }
      if (authorizations.length === 4) {
        await writeCredential(credentialPath, thirdAccessToken);
        return new Response(null, { status: 401 });
      }
      assert.fail("unexpected extra model request");
    };

    // when: a second 401 arrives after the authentication retry was consumed
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl,
        openAICodex: { credentialPath },
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: the final 401 is terminal and no fifth request is sent
    assert.ok(result instanceof Error);
    assert.match(result.message, /status=401/);
    assert.deepEqual(authorizations, [
      `Bearer ${oldAccessToken}`,
      `Bearer ${newAccessToken}`,
      `Bearer ${newAccessToken}`,
      `Bearer ${newAccessToken}`,
    ]);
    assert.deepEqual(sleeps, [2000, 4000]);
  });

  test("counts a Codex authentication resend against the model attempt limit", async (t) => {
    // given: three transient failures, followed by a 401 with a rotated token
    const directory = await createTempDirectory(t);
    const credentialPath = path.join(directory, "credential.json");
    const oldToken = createAccessToken("old");
    const newToken = createAccessToken("new");
    await writeCredential(credentialPath, oldToken);
    t.mock.method(console, "error", () => {});
    /** @type {(string | null)[]} */
    const authorizations = [];
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      if (authorizations.length === 4) {
        await writeCredential(credentialPath, newToken);
        return new Response(null, { status: 401 });
      }
      return new Response(null, { status: 503 });
    };
    const sleep = t.mock.fn(async (_milliseconds) => {});

    // when: the credential is updated with just one attempt left
    const result = await callOpenAIResponsesModel(
      { name: "openai-codex", variant: "default" },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, openAICodex: { credentialPath }, sleep },
    );

    // then: the fifth send uses the new token without an additional backoff
    assert.ok(result instanceof Error);
    assert.match(result.message, /status=503/);
    assert.deepEqual(authorizations, [
      `Bearer ${oldToken}`,
      `Bearer ${oldToken}`,
      `Bearer ${oldToken}`,
      `Bearer ${oldToken}`,
      `Bearer ${newToken}`,
    ]);
    assert.deepEqual(
      sleep.mock.calls.map((call) => call.arguments),
      [[2000], [4000], [8000]],
    );
  });
});

describe("callOpenAIResponsesModel network failures", () => {
  test("shares the attempt limit and backoff across transport and application failures", async (t) => {
    // given: five failures that occur at different points in the call
    t.mock.method(console, "error", () => {});
    const lastError = networkStreamError();
    const cancel = t.mock.fn();
    const responses = [
      () => {
        throw networkStreamError();
      },
      () => new Response(new ReadableStream({ cancel }), { status: 503 }),
      () => modelStreamResponse([], networkStreamError()),
      () => streamResponse({ type: "response.in_progress" }),
      () => {
        throw lastError;
      },
    ];
    const fetchImpl = t.mock.fn(async () => {
      const respond = responses.shift();
      assert.ok(respond, "unexpected extra model request");
      return respond();
    });
    const sleep = t.mock.fn(async (_milliseconds) => {});

    // when: the provider encounters transport failures and an incomplete stream
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, sleep },
    );

    // then: exactly five requests use one backoff sequence
    assert.equal(result, lastError);
    assert.equal(fetchImpl.mock.callCount(), 5);
    assert.equal(cancel.mock.callCount(), 1);
    assert.deepEqual(
      sleep.mock.calls.map((call) => call.arguments),
      [[2000], [4000], [8000], [16000]],
    );
  });

  test("does not follow redirects for generation requests", async (t) => {
    // given: an endpoint redirects to another endpoint that returns 503
    /** @type {string[]} */
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (request.url === "/v1/responses") {
        response.writeHead(307, { Location: "/redirected" }).end();
      } else {
        response.writeHead(503).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    t.mock.method(console, "error", () => {});
    const sleep = t.mock.fn(async () => {});

    // when: calling the model through the redirecting endpoint
    const result = await callOpenAIResponsesModel(
      {
        name: "openai-compatible",
        variant: "default",
        baseURL: `http://127.0.0.1:${address.port}`,
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      { sleep },
    );

    // then: the redirect is a terminal error and only one POST is sent
    assert.deepEqual(requests, ["POST /v1/responses"]);
    assert.ok(result instanceof Error);
    assert.match(result.message, /status=307/);
    assert.equal(sleep.mock.callCount(), 0);
  });

  test("retries a connection failure and then succeeds", async (t) => {
    // given: the first request fails before the connection is established
    t.mock.method(console, "error", () => {});
    /** @type {number[]} */
    const sleeps = [];
    let fetchCount = 0;
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      fetchCount++;
      if (fetchCount === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
        });
      }
      return completedResponse();
    };

    // when: calling the model
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: the request is retried once and the response is returned
    assert.ok(!(result instanceof Error));
    assert.equal(fetchCount, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  test("does not retry a TLS certificate error", async (t) => {
    // given: the request fails because the certificate is invalid
    t.mock.method(console, "error", () => {});
    /** @type {number[]} */
    const sleeps = [];
    let fetchCount = 0;
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      fetchCount++;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("certificate"), {
          code: "CERT_HAS_EXPIRED",
        }),
      });
    };

    // when: calling the model
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: the failure is reported without retrying
    assert.ok(result instanceof Error);
    assert.equal(fetchCount, 1);
    assert.deepEqual(sleeps, []);
  });

  test("retries a stream failure before any output", async (t) => {
    // given: the first response stream fails before emitting content
    t.mock.method(console, "error", () => {});
    /** @type {number[]} */
    const sleeps = [];
    let fetchCount = 0;
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      fetchCount++;
      if (fetchCount === 1) {
        return modelStreamResponse([], networkStreamError());
      }
      return completedResponse();
    };

    // when: calling the model
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      {
        fetchImpl,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: the request is retried once and the response is returned
    assert.ok(!(result instanceof Error));
    assert.equal(fetchCount, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  test("does not retry a stream failure after partial content", async (t) => {
    // given: the first response stream emits text and then fails
    t.mock.method(console, "error", () => {});
    /** @type {number[]} */
    const sleeps = [];
    let fetchCount = 0;
    const cause = new TypeError("terminated", {
      cause: new AggregateError([new Error("unrelated"), networkStreamError()]),
    });
    /** @type {typeof fetch} */
    const fetchImpl = async () => {
      fetchCount++;
      return modelStreamResponse(
        sseChunks([{ type: "response.output_text.delta", delta: "partial" }]),
        cause,
      );
    };
    /** @type {import("../model").PartialMessageContent[]} */
    const partialContents = [];

    // when: calling the model with a partial content callback
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      {
        messages: [],
        onPartialMessageContent: (partialContent) => {
          partialContents.push(partialContent);
        },
      },
      {
        fetchImpl,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    );

    // then: it stops without retrying to avoid duplicate output
    assert.ok(result instanceof Error);
    assert.match(result.message, /partial output.*UND_ERR_SOCKET/);
    assert.equal(result.cause, cause);
    assert.equal(fetchCount, 1);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(partialContents, [
      { type: "text", position: "delta", content: "partial" },
    ]);
  });

  test("reports a missing completion event after partial content without retrying", async (t) => {
    // given: a stream emits text and reaches EOF without a completion event
    const notify = t.mock.fn();
    const fetchImpl = t.mock.fn(async () =>
      streamResponse({ type: "response.output_text.delta", delta: "partial" }),
    );
    const sleep = t.mock.fn(async () => {});

    // when: calling the model with a partial content callback
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [], onPartialMessageContent: notify },
      { fetchImpl, sleep },
    );

    // then: the error explains the missing completion and why replay is unsafe
    assert.ok(result instanceof Error);
    assert.match(result.message, /stream did not complete/);
    assert.match(result.message, /not retrying to avoid duplicate output/);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });

  test("reports usage from a terminal incomplete reply without retrying", async (t) => {
    // given:
    const usage = { input_tokens: 100, output_tokens: 25, total_tokens: 125 };
    const fetchImpl = t.mock.fn(async () =>
      streamResponse({ type: "response.incomplete", response: { usage } }),
    );
    const onUsage = t.mock.fn();
    const sleep = t.mock.fn(async () => {});

    // when:
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [], onUsage },
      { fetchImpl, sleep },
    );

    // then: the partial reply is returned without a retry
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "unknown");
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
    assert.deepEqual(
      onUsage.mock.calls.map(({ arguments: [reported] }) => reported),
      [usage],
    );
  });

  test("reports max_output_tokens as truncated with cut tool arguments", async (t) => {
    // given:
    const fetchImpl = t.mock.fn(async () =>
      streamResponse({
        type: "response.incomplete",
        response: {
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              type: "function_call",
              id: "fc_1",
              call_id: "call_1",
              name: "read_file",
              arguments: '{"filePath":"a',
            },
          ],
        },
      }),
    );
    const sleep = t.mock.fn(async () => {});

    // when:
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, sleep },
    );

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(result.incomplete, "truncated");
    const toolUse = result.message.content.find(
      (part) => part.type === "tool_use",
    );
    assert.ok(toolUse);
    assert.equal(toolUse.input.raw, '{"filePath":"a');
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });

  test("rejects a content-filtered incomplete reply", async (t) => {
    // given:
    const fetchImpl = t.mock.fn(async () =>
      streamResponse({
        type: "response.incomplete",
        response: {
          incomplete_details: { reason: "content_filter" },
          output: [],
        },
      }),
    );
    const sleep = t.mock.fn(async () => {});

    // when:
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [] },
      { fetchImpl, sleep },
    );

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /filtered/);
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });

  test("keeps a completed reply when the transport closes with an error", async (t) => {
    // given:
    const fetchImpl = t.mock.fn(async () =>
      completedResponse(networkStreamError()),
    );
    const onUsage = t.mock.fn();

    // when:
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      { messages: [], onUsage },
      { fetchImpl, sleep: async () => {} },
    );

    // then:
    assert.ok(!(result instanceof Error));
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(result.providerTokenUsage?.total_tokens, 3);
    assert.deepEqual(
      onUsage.mock.calls.map(({ arguments: [usage] }) => usage),
      [result.providerTokenUsage],
    );
  });

  test("returns an output callback failure without replaying the stream", async (t) => {
    // given: the callback records a fragment and then fails with a socket-like code
    const failure = Object.assign(new Error("output failed"), {
      code: "EPIPE",
    });
    const record = t.mock.fn();
    const input = {
      messages: [],
      record,
      /** @param {import("../model").PartialMessageContent} part */
      onPartialMessageContent(part) {
        this.record(part);
        throw failure;
      },
    };
    const fetchImpl = t.mock.fn(async () =>
      streamResponse({ type: "response.output_text.delta", delta: "partial" }),
    );
    const sleep = t.mock.fn(async () => {});

    // when: the callback throws during processing
    const result = await callOpenAIResponsesModel(
      {
        name: "openai",
        variant: "default",
        baseURL: "https://example.test",
        apiKey: "key",
      },
      createModelConfig(),
      input,
      { fetchImpl, sleep },
    );

    // then: the caller receives the original failure and one notification
    assert.equal(result, failure);
    assert.equal(fetchImpl.mock.callCount(), 1);
    assert.equal(record.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });
});

/**
 * @param {import("node:test").TestContext} t
 */
async function createTempDirectory(t) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "plain-agent-openai-responses-"),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * @param {string} credentialPath
 * @param {string} accessToken
 */
async function writeCredential(credentialPath, accessToken) {
  await fs.mkdir(path.dirname(credentialPath), {
    recursive: true,
    mode: 0o700,
  });
  await fs.writeFile(
    credentialPath,
    JSON.stringify({
      accessToken,
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 3600 * 1000,
    }),
    { mode: 0o600 },
  );
}

/** @param {string} marker */
function createAccessToken(marker) {
  const encode = (/** @type {unknown} */ value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({
    "https://api.openai.com/auth": { chatgpt_account_id: "account-1" },
    marker,
  })}.signature`;
}

/** @returns {import("./openaiResponses").OpenAIModelConfig} */
function createModelConfig() {
  return {
    model: "gpt-test",
    reasoning: { effort: "medium", summary: "auto" },
  };
}

/** @param {Error} [failure] */
function completedResponse(failure) {
  return modelStreamResponse(
    sseChunks([
      {
        type: "response.completed",
        response: {
          id: "response-1",
          object: "response",
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 2,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 3,
          },
        },
      },
    ]),
    failure,
  );
}

/** @param {unknown} event */
function streamResponse(event) {
  return modelStreamResponse(sseChunks([event]));
}
