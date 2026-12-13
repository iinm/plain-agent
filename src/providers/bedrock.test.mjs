import assert from "node:assert/strict";
import test from "node:test";
import { callBedrockConverseModel } from "./bedrock.mjs";
import { stubCredentialCli } from "./credentialCli.test.stub.mjs";
import {
  bedrockEventChunk,
  modelStreamResponse,
  skipRetryDelays,
} from "./modelCall.test.fixtures.mjs";

for (const refresh of [false, true]) {
  test(`signs each Converse request after a timeout with ${refresh ? "refreshed" : "cached"} credentials`, async (t) => {
    // given: an AWS CLI stub and credentials that may expire during the timeout
    const aws = await stubCredentialCli(t, "aws");
    const expiration = refresh
      ? "2025-01-01T00:05:00Z"
      : "2025-01-02T00:00:00Z";
    await aws.setResult(awsCredentialJson("test-key", expiration));
    const start = Date.parse("2025-01-01T00:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    skipRetryDelays(t);
    t.mock.method(console, "error", () => {});
    /** @type {Headers[]} */
    const signedHeaders = [];
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      signedHeaders.push(new Headers(init?.headers));
      if (signedHeaders.length === 1) {
        if (refresh) {
          await aws.setResult(
            awsCredentialJson("refreshed-key", "2025-01-02T00:00:00Z"),
          );
        }
        t.mock.timers.setTime(start + 8 * 60 * 1000);
        throw new DOMException("timed out", "TimeoutError");
      }
      return modelStreamResponse(
        [bedrockEventChunk({ stopReason: "end_turn" })],
        undefined,
        "application/vnd.amazon.eventstream",
      );
    };
    t.mock.method(globalThis, "fetch", fetchImpl);

    // when: Converse retries the timed-out request
    const result = await callBedrockConverseModel(
      {
        name: "bedrock",
        variant: "default",
        baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
        awsProfile: refresh ? "test-refresh" : "test-cache",
      },
      { model: "test-model" },
      { messages: [] },
    );

    // then: it signs with the currently valid credentials and a fresh timestamp
    assert.ok(
      !(result instanceof Error),
      result instanceof Error ? result.message : undefined,
    );
    assert.deepEqual(
      signedHeaders.map((headers) => headers.get("x-amz-date")),
      ["20250101T000000Z", "20250101T000800Z"],
    );
    assert.match(
      signedHeaders[0].get("authorization") ?? "",
      /Credential=test-key/,
    );
    assert.ok(
      signedHeaders[1]
        .get("authorization")
        ?.includes(`Credential=${refresh ? "refreshed-key" : "test-key"}/`),
    );
    assert.notEqual(
      signedHeaders[0].get("authorization"),
      signedHeaders[1].get("authorization"),
    );
    assert.equal(await aws.callCount(), refresh ? 2 : 1);
  });
}

/**
 * @param {string} key
 * @param {string} expiration
 */
function awsCredentialJson(key, expiration) {
  return JSON.stringify({
    AccessKeyId: key,
    SecretAccessKey: "test-secret",
    Expiration: expiration,
  });
}
