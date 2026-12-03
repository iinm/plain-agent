import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { retryModelCall } from "./retryModelCall.mjs";

describe("retryModelCall", () => {
  for (const [label, failure] of [
    ["timeout", new DOMException("timed out", "TimeoutError")],
    ["wrapped DNS failure", fetchFailed("ENOTFOUND")],
    [
      "connection failure in an aggregate",
      new AggregateError([new Error("unrelated"), fetchFailed("ECONNREFUSED")]),
    ],
    [
      "top-level socket error",
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    ],
  ]) {
    test(`retries a ${label}`, async (t) => {
      // given: the first generation request fails
      t.mock.method(console, "error", () => {});
      const sleep = t.mock.fn(async () => {});
      const send = t.mock.fn(async () => {
        if (send.mock.callCount() === 0) {
          throw failure;
        }
        return new Response("ok");
      });

      // when: running the call
      const result = await retryModelCall(
        "model",
        { messages: [] },
        (attempt) =>
          attempt.send("https://example.test", { method: "POST" }, send),
        sleep,
      );

      // then: the second attempt succeeds after the first backoff
      assert.ok(result instanceof Response);
      assert.equal(send.mock.callCount(), 2);
      assert.deepEqual(
        sleep.mock.calls.map((call) => call.arguments),
        [[2000]],
      );
    });
  }

  for (const [label, failure] of [
    ["TLS certificate rejection", fetchFailed("CERT_HAS_EXPIRED")],
    ["abort", new DOMException("aborted", "AbortError")],
    ["application failure", new Error("invalid response")],
    ["cyclic cause", cyclicError()],
  ]) {
    test(`does not retry a ${label}`, async (t) => {
      // given: a failure that does not indicate a transient network issue
      const sleep = t.mock.fn(async () => {});
      const send = t.mock.fn(async () => {
        throw failure;
      });

      // when: running the call
      const result = await retryModelCall(
        "model",
        { messages: [] },
        (attempt) =>
          attempt.send("https://example.test", { method: "POST" }, send),
        sleep,
      );

      // then: the original error is returned immediately
      assert.equal(result, failure);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(sleep.mock.callCount(), 0);
    });
  }

  test("does not classify a credential error as a generation network failure", async (t) => {
    // given: a failure in work done before the generation send
    const failure = fetchFailed("ETIMEDOUT");
    const sleep = t.mock.fn(async () => {});
    const attempt = t.mock.fn(async () => {
      throw failure;
    });

    // when: running the call
    const result = await retryModelCall(
      "model",
      { messages: [] },
      attempt,
      sleep,
    );

    // then: the work is not retried even though its error code is recognized
    assert.equal(result, failure);
    assert.equal(attempt.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });

  test("does not retry an application failure after an empty partial notification", async (t) => {
    // given: an attempt that emits a start event and encounters a retryable application error
    const failure = new Error("missing result");
    const notify = t.mock.fn();
    const sleep = t.mock.fn(async () => {});

    // when: running the call
    const result = await retryModelCall(
      "model",
      { messages: [], onPartialMessageContent: notify },
      async (attempt) => {
        attempt.onPartialMessageContent?.({
          type: "thinking",
          position: "start",
        });
        return attempt.retry(failure);
      },
      sleep,
    );

    // then: the start event is treated as output, even without content
    assert.equal(result, failure);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(sleep.mock.callCount(), 0);
  });
});

/** @param {string} code */
function fetchFailed(code) {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error(code), { code }),
  });
}

function cyclicError() {
  const error = new Error("cyclic");
  error.cause = error;
  return error;
}
