import { styleText } from "node:util";

/**
 * Exponential backoff policy shared by network, HTTP status, and stream retries.
 * Intervals are in milliseconds.
 */
export const RETRY_POLICY = {
  maxAttempt: 5,
  initialInterval: 2000,
  maxInterval: 16000,
  multiplier: 2,
};

/**
 * @typedef {Object} RetryOnErrorConfig
 * @property {(err: unknown) => boolean} shouldRetry
 * @property {(err: unknown, interval: number) => Promise<void>} [beforeRetry]
 * @property {number} initialInterval Milliseconds before the first retry.
 * @property {number} maxInterval Maximum milliseconds between retries.
 * @property {number} multiplier
 * @property {number} maxAttempt Total attempts, including the first.
 * @property {(milliseconds: number) => Promise<void>} [sleep] Defaults to setTimeout.
 */

/**
 * @typedef {Object} StreamRetryContext
 * @property {number} retryCount Retries already performed (0-based).
 * @property {boolean} partialContentEmitted Whether partial content has already
 *   been sent to the caller. Retrying is unsafe once this is true.
 */

/**
 * Returns true when the shared retry policy still allows another attempt.
 * @param {number} retryCount Retries already performed (0-based).
 * @returns {boolean}
 */
export function canRetry(retryCount) {
  return retryCount + 1 < RETRY_POLICY.maxAttempt;
}

/**
 * Formats an error for logs, including its immediate cause so network codes
 * such as ENOTFOUND are visible.
 * @param {unknown} error
 * @returns {string}
 */
export function describeError(error) {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause =
    error instanceof AggregateError ? error.errors.at(0) : error.cause;
  if (cause === undefined) {
    return error.message;
  }
  const causeMessage = cause instanceof Error ? cause.message : String(cause);
  const causeCode =
    typeof cause === "object" && cause !== null && "code" in cause
      ? ` (${String(cause.code)})`
      : "";
  return `${error.message}: ${causeMessage}${causeCode}`;
}

/**
 * Runs `fn` with the shared network retry policy.
 *
 * Logs each retry, including the label that identifies the failing call.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ label?: string, sleep?: (milliseconds: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export function retryNetwork(fn, { label = "model", sleep } = {}) {
  return retryOnError(fn, {
    ...RETRY_POLICY,
    shouldRetry: isRetryableNetworkError,
    sleep,
    beforeRetry: (err, interval) => {
      console.error(
        styleText(
          "yellow",
          `Failed to call ${label}: ${describeError(err)}; Retry in ${interval / 1000} seconds...`,
        ),
      );
      return Promise.resolve();
    },
  });
}

/**
 * Runs `fn` until it succeeds, `shouldRetry` returns false, or `maxAttempt`
 * attempts are made.
 *
 * This wraps the request promise only. Failures while reading a response body
 * or stream must be handled by the caller.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {RetryOnErrorConfig} config
 * @returns {Promise<T>}
 */
export async function retryOnError(fn, config) {
  let attempt = 0;

  while (true) {
    try {
      attempt++;
      return await fn();
    } catch (err) {
      if (attempt >= config.maxAttempt || !config.shouldRetry(err)) {
        throw err;
      }

      const interval = backoffIntervalMs(config, attempt - 1);

      if (config.beforeRetry) {
        await config.beforeRetry(err, interval);
      }

      await (config.sleep ?? defaultSleep)(interval);
    }
  }
}

/**
 * Decides what a provider should do after a stream read failure.
 *
 * Providers keep their own recursion and logging; this only centralizes the
 * decision so every provider treats partial output the same way.
 * @param {unknown} error
 * @param {StreamRetryContext} context
 * @returns {"retry" | "interrupted" | "throw"}
 */
export function streamRetryAction(error, context) {
  if (isRetryableStreamError(error, context)) {
    return "retry";
  }
  if (isRetryableNetworkError(error) && context.partialContentEmitted) {
    return "interrupted";
  }
  return "throw";
}

/**
 * Returns true when a stream read failure can be retried without duplicating
 * output. Once partial content has been emitted, retrying is unsafe.
 *
 * Partial content counts as emitted even when its content is empty, because
 * the caller may already render the event (for example a thinking indicator).
 * @param {unknown} error
 * @param {StreamRetryContext} context
 * @returns {boolean}
 */
function isRetryableStreamError(error, context) {
  return (
    canRetry(context.retryCount) &&
    !context.partialContentEmitted &&
    isRetryableNetworkError(error)
  );
}

/**
 * Builds the error reported when a stream is cut after partial output.
 * @param {string} label
 * @param {unknown} [cause] The underlying stream failure, kept for diagnostics.
 * @returns {Error}
 */
export function streamInterruptedError(label, cause) {
  return new Error(
    `${label} stream was interrupted after partial content was emitted; not retrying to avoid duplicate output`,
    { cause },
  );
}

/**
 * Tests whether an error is a transient network failure worth retrying.
 *
 * Retries timeouts and connection failures such as ENOTFOUND, ECONNREFUSED,
 * ECONNRESET, and undici UND_ERR_* codes. TLS certificate errors and aborts
 * are not retryable.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryableNetworkError(error) {
  return isRetryableNetworkErrorAt(error, new Set());
}

/**
 * Returns the wait before the next retry, in milliseconds.
 * @param {number} retryCount Retries already performed (0-based).
 * @returns {number}
 */
export function retryIntervalMs(retryCount) {
  return backoffIntervalMs(RETRY_POLICY, retryCount);
}

const RETRYABLE_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

/**
 * @param {unknown} error
 * @param {Set<object>} visited
 * @returns {boolean}
 */
function isRetryableNetworkErrorAt(error, visited) {
  if (typeof error !== "object" || error === null || visited.has(error)) {
    return false;
  }
  visited.add(error);

  if ("name" in error && error.name === "TimeoutError") {
    return true;
  }

  if (
    "code" in error &&
    typeof error.code === "string" &&
    RETRYABLE_NETWORK_CODES.has(error.code)
  ) {
    return true;
  }

  if (error instanceof AggregateError) {
    return error.errors.some((cause) =>
      isRetryableNetworkErrorAt(cause, visited),
    );
  }

  if ("cause" in error) {
    return isRetryableNetworkErrorAt(error.cause, visited);
  }

  return false;
}

/**
 * @param {{ initialInterval: number, maxInterval: number, multiplier: number }} config
 * @param {number} retryCount Retries already performed (0-based).
 * @returns {number}
 */
function backoffIntervalMs(config, retryCount) {
  return Math.min(
    config.initialInterval * config.multiplier ** retryCount,
    config.maxInterval,
  );
}

/**
 * @param {number} milliseconds
 * @returns {Promise<void>}
 */
function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
