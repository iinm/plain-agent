import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  describeError,
  isRetryableNetworkError,
  RETRY_POLICY,
  retryIntervalMs,
  retryOnError,
  streamInterruptedError,
  streamRetryAction,
} from "./retryOnError.mjs";

/**
 * @param {string} code
 * @returns {TypeError}
 */
function fetchFailed(code) {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error(code), { code }),
  });
}

describe("isRetryableNetworkError", () => {
  test("retries a timeout", () => {
    // given: an AbortSignal.timeout rejection
    const error = new DOMException("timed out", "TimeoutError");

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is retryable
    assert.equal(retryable, true);
  });

  for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"]) {
    test(`retries a fetch failure caused by ${code}`, () => {
      // given: a fetch failure carrying the network code on its cause
      const error = fetchFailed(code);

      // when: classifying the error
      const retryable = isRetryableNetworkError(error);

      // then: it is retryable
      assert.equal(retryable, true);
    });
  }

  test("retries an undici stream failure", () => {
    // given: a terminated response body with an undici socket error
    const error = fetchFailed("UND_ERR_SOCKET");

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is retryable
    assert.equal(retryable, true);
  });

  test("retries when an AggregateError contains a network failure", () => {
    // given: a connection attempt that failed for several addresses
    const error = new AggregateError([
      fetchFailed("ECONNREFUSED"),
      new Error("unrelated"),
    ]);

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is retryable
    assert.equal(retryable, true);
  });

  test("does not retry a TLS certificate error", () => {
    // given: a certificate misconfiguration
    const error = fetchFailed("CERT_HAS_EXPIRED");

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is not retryable
    assert.equal(retryable, false);
  });

  test("does not retry an abort", () => {
    // given: a user-initiated abort
    const error = new DOMException("aborted", "AbortError");

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is not retryable
    assert.equal(retryable, false);
  });

  test("does not retry an application error", () => {
    // given: an error without a network cause
    const error = new Error("invalid response");

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is not retryable
    assert.equal(retryable, false);
  });

  test("handles cyclic causes", () => {
    // given: an error that references itself as its cause
    const error = new Error("cyclic");
    error.cause = error;

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it terminates without retrying
    assert.equal(retryable, false);
  });

  test("retries a top-level network error code", () => {
    // given: an error with the code directly on it
    const error = Object.assign(new Error("connection reset"), {
      code: "ECONNRESET",
    });

    // when: classifying the error
    const retryable = isRetryableNetworkError(error);

    // then: it is retryable
    assert.equal(retryable, true);
  });
});

describe("retryIntervalMs", () => {
  test("backs off exponentially up to the maximum", () => {
    // given: the shared retry policy
    // when: calculating each retry interval
    const intervals = [0, 1, 2, 3, 4].map(retryIntervalMs);

    // then: the delay doubles and then stays capped
    assert.deepEqual(intervals, [2000, 4000, 8000, 16000, 16000]);
  });
});

describe("describeError", () => {
  test("includes the immediate cause message and code", () => {
    // given: a fetch failure whose cause carries the network code
    // when: formatting it for logs
    const message = describeError(fetchFailed("ENOTFOUND"));

    // then: both the wrapper and the cause are visible
    assert.equal(message, "fetch failed: ENOTFOUND (ENOTFOUND)");
  });

  test("returns the message when there is no cause", () => {
    // given: an error without a cause
    // when: formatting it for logs
    const message = describeError(new Error("invalid response"));

    // then: the message is unchanged
    assert.equal(message, "invalid response");
  });
});

describe("retryOnError", () => {
  test("retries with exponential backoff until it succeeds", async () => {
    // given: a function that fails twice before succeeding
    let attempts = 0;
    /** @type {number[]} */
    const sleeps = [];
    const fn = async () => {
      attempts++;
      if (attempts < 3) {
        throw fetchFailed("ECONNREFUSED");
      }
      return "ok";
    };

    // when: retrying with an injected sleep
    const result = await retryOnError(fn, {
      ...RETRY_POLICY,
      shouldRetry: isRetryableNetworkError,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    // then: it succeeds on the third attempt after two waits
    assert.equal(result, "ok");
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [2000, 4000]);
  });

  test("notifies before each retry", async () => {
    // given: a function that fails once
    /** @type {{ error: unknown, interval: number }[]} */
    const errors = [];
    let attempts = 0;

    // when: retrying with a beforeRetry callback
    await retryOnError(
      async () => {
        attempts++;
        if (attempts === 1) {
          throw fetchFailed("ENOTFOUND");
        }
        return undefined;
      },
      {
        ...RETRY_POLICY,
        shouldRetry: isRetryableNetworkError,
        beforeRetry: async (error, interval) => {
          errors.push({ error, interval });
        },
        sleep: async () => {},
      },
    );

    // then: the callback receives the error and the delay in milliseconds
    assert.equal(errors.length, 1);
    const [retryCall] = errors;
    assert.ok(retryCall.error instanceof Error);
    assert.equal(retryCall.error.name, "TypeError");
    assert.equal(retryCall.interval, 2000);
  });

  test("stops after the attempt budget and rethrows the last error", async () => {
    // given: a function that always fails
    let attempts = 0;
    const lastError = fetchFailed("ETIMEDOUT");
    const fn = async () => {
      attempts++;
      throw lastError;
    };

    // when: retrying with a small budget
    const promise = retryOnError(fn, {
      maxAttempt: 3,
      initialInterval: 1,
      maxInterval: 2,
      multiplier: 2,
      shouldRetry: isRetryableNetworkError,
      sleep: async () => {},
    });

    // then: every attempt is made and the error propagates
    await assert.rejects(promise, lastError);
    assert.equal(attempts, 3);
  });

  test("does not retry a non-retryable error", async () => {
    // given: a TLS error and callbacks that record their calls
    let attempts = 0;
    let beforeRetryCalls = 0;
    let sleepCalls = 0;

    // when: retrying
    const promise = retryOnError(
      async () => {
        attempts++;
        throw fetchFailed("CERT_HAS_EXPIRED");
      },
      {
        ...RETRY_POLICY,
        shouldRetry: isRetryableNetworkError,
        beforeRetry: async () => {
          beforeRetryCalls++;
        },
        sleep: async () => {
          sleepCalls++;
        },
      },
    );

    // then: it fails on the first attempt without scheduling another
    await assert.rejects(promise);
    assert.equal(attempts, 1);
    assert.equal(beforeRetryCalls, 0);
    assert.equal(sleepCalls, 0);
  });
});

describe("streamRetryAction", () => {
  test("retries a network failure before output", () => {
    // given: no partial content has been emitted
    // when: deciding what to do after a network failure
    const action = streamRetryAction(fetchFailed("ECONNRESET"), {
      retryCount: 0,
      partialContentEmitted: false,
    });

    // then: it retries
    assert.equal(action, "retry");
  });

  test("reports an interruption after partial content", () => {
    // given: partial output has already been shown
    // when: deciding what to do after a network failure
    const action = streamRetryAction(fetchFailed("ECONNRESET"), {
      retryCount: 0,
      partialContentEmitted: true,
    });

    // then: it stops
    assert.equal(action, "interrupted");
  });

  test("does not retry when the attempt budget is exhausted", () => {
    // given: the last allowed attempt failed before output
    // when: deciding whether to retry
    const action = streamRetryAction(fetchFailed("ECONNRESET"), {
      retryCount: RETRY_POLICY.maxAttempt - 1,
      partialContentEmitted: false,
    });

    // then: it stops with the error
    assert.equal(action, "throw");
  });

  test("rethrows a non-network error", () => {
    // given: an application error without a network cause
    // when: deciding what to do
    const action = streamRetryAction(new Error("invalid response"), {
      retryCount: 0,
      partialContentEmitted: false,
    });

    // then: it rethrows
    assert.equal(action, "throw");
  });
});

describe("streamInterruptedError", () => {
  test("names the label, the missing retry, and the cause", () => {
    // given: a provider label and the underlying stream failure
    const cause = fetchFailed("UND_ERR_SOCKET");

    // when: building the error
    const error = streamInterruptedError("OpenAI", cause);

    // then: the message explains why it is not retried and keeps the cause
    assert.equal(
      error.message,
      "OpenAI stream was interrupted after partial content was emitted; not retrying to avoid duplicate output",
    );
    assert.equal(error.cause, cause);
  });
});
