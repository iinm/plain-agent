import { setTimeout as sleepWithSignal } from "node:timers/promises";
import { styleText } from "node:util";
import { noThrow } from "../utils/noThrow.mjs";

/** @import { ModelInput, ProviderTokenUsage } from "../model" */

/**
 * @typedef {Object} ModelAttempt
 * @property {ModelInput['onPartialMessageContent']} onPartialMessageContent
 * @property {(url: string | URL, init: RequestInit, fetchImpl?: typeof fetch) => Promise<Response>} send
 * @property {(usage: ProviderTokenUsage) => void} reportUsage - Report the final usage as soon as the provider supplies it
 * @property {typeof readStream} readStream
 * @property {typeof rejectResponse} rejectResponse
 * @property {(error: Error, options?: {diagnostic?: string, explainPartialOutput?: boolean}) => never} retry
 */

/**
 * Runs a model call up to five times, including the first attempt. Each attempt
 * may send at most one generation request, without following redirects. Use
 * the supplied callback for all partial output and `send` only for generation,
 * not credentials.
 * A failure marked for retry is final once any partial output has been sent.
 * Use `diagnostic` to omit sensitive details from the retry notice and
 * `explainPartialOutput` to report why an incomplete response was not retried.
 * @template T
 * @param {string} label
 * @param {ModelInput} input
 * @param {(attempt: ModelAttempt) => Promise<T>} runAttempt
 * @param {(milliseconds: number) => Promise<void>} [sleep]
 * @returns {Promise<T | Error>}
 */
export async function retryModelCall(
  label,
  input,
  runAttempt,
  sleep = (milliseconds) => defaultSleep(milliseconds, input.signal),
) {
  return await noThrow(async () => {
    let partialOutputSent = false;
    const notify = input.onPartialMessageContent;
    const { signal } = input;
    let usageReported = false;
    /** @type {ModelAttempt} */
    const attempt = {
      onPartialMessageContent:
        notify &&
        ((part) => {
          partialOutputSent = true;
          notify.call(input, part);
        }),
      send: (url, init, fetchImpl = fetch) => {
        signal?.throwIfAborted();
        const requestSignal =
          signal && init.signal
            ? AbortSignal.any([signal, init.signal])
            : (signal ?? init.signal);
        input.onRequest?.();
        return runNetworkOperation(() =>
          fetchImpl(url, {
            ...init,
            signal: requestSignal,
            redirect: "manual",
          }),
        );
      },
      readStream,
      rejectResponse,
      reportUsage(reported) {
        if (usageReported) return;
        usageReported = true;
        input.onUsage?.(reported);
      },
      retry: (error, options) => {
        throw new RetryRequest(error, options);
      },
    };
    let delay = 2000;

    for (let attemptNumber = 1; ; attemptNumber++) {
      signal?.throwIfAborted();
      usageReported = false;
      try {
        return await runAttempt(attempt);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof RetryRequest)) {
          throw error;
        }
        if (partialOutputSent && error.streamRead) {
          throw new Error(
            `${label} stream was interrupted after partial output (${error.diagnostic}); not retrying to avoid duplicate output`,
            { cause: error.cause },
          );
        }
        if (partialOutputSent && error.explainPartialOutput) {
          throw new Error(
            `${error.message} after partial output; not retrying to avoid duplicate output`,
            { cause: error.cause },
          );
        }
        if (partialOutputSent || attemptNumber >= 5) {
          throw await error.terminalCause();
        }
        if (error.retryImmediatelyIf && !(await error.retryImmediatelyIf())) {
          throw await error.terminalCause();
        }
        discardBody(error.response);
        if (!error.retryImmediatelyIf) {
          console.error(
            styleText(
              "yellow",
              `${label}: ${error.diagnostic ?? error.message}; Retry in ${delay / 1000} seconds...`,
            ),
          );
          await sleep(delay);
          delay *= 2;
        }
      }
    }
  });
}

/**
 * Rejects an unsuccessful response. The body is read for a terminal error only,
 * and is never read when `includeBody` is false. A conditional retry may prepare
 * a replacement credential and runs only when a retry is still allowed.
 * @param {Response} response
 * @param {string} message
 * @param {{retryable?: boolean, includeBody?: boolean, retryImmediatelyIf?: () => Promise<boolean>}} [options]
 * @returns {Promise<never>}
 */
async function rejectResponse(
  response,
  message,
  { retryable = false, includeBody = true, retryImmediatelyIf } = {},
) {
  if (!includeBody) {
    discardBody(response);
  }
  const error = new RetryRequest(
    new Error(`${message}: status=${response.status}`),
    {
      response: includeBody ? response : undefined,
      retryImmediatelyIf,
    },
  );
  if (retryable || retryImmediatelyIf) {
    throw error;
  }
  throw await error.terminalCause();
}

/**
 * @template T
 * @param {AsyncIterable<T>} stream
 * @returns {AsyncIterable<T>}
 */
function readStream(stream) {
  return {
    [Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]();
      return {
        next: () => runNetworkOperation(() => iterator.next(), true),
        return: (value) =>
          iterator.return?.(value) ?? Promise.resolve({ done: true, value }),
      };
    },
  };
}

/**
 * @template T
 * @param {() => Promise<T>} operation
 * @param {boolean} [streamRead]
 * @returns {Promise<T>}
 */
async function runNetworkOperation(operation, streamRead = false) {
  try {
    return await operation();
  } catch (error) {
    const diagnostic = findRetryableNetworkReason(error);
    if (diagnostic) {
      throw new RetryRequest(error, { streamRead, diagnostic });
    }
    throw error;
  }
}

class RetryRequest extends Error {
  /**
   * @param {unknown} cause
   * @param {{streamRead?: boolean, response?: Response, retryImmediatelyIf?: () => Promise<boolean>, diagnostic?: string, explainPartialOutput?: boolean}} [options]
   */
  constructor(
    cause,
    {
      streamRead = false,
      response,
      retryImmediatelyIf,
      diagnostic,
      explainPartialOutput = false,
    } = {},
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.streamRead = streamRead;
    this.response = response;
    this.retryImmediatelyIf = retryImmediatelyIf;
    this.diagnostic = diagnostic;
    this.explainPartialOutput = explainPartialOutput;
  }

  async terminalCause() {
    if (this.response) {
      const response = this.response;
      return Object.assign(
        new Error(`${this.message}, body=${await response.text()}`),
        { httpStatus: response.status },
      );
    }
    return this.cause;
  }
}

/** @param {Response | undefined} response */
function discardBody(response) {
  void response?.body?.cancel().catch(() => {});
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
 * @param {Set<object>} [visited]
 * @returns {string | undefined}
 */
function findRetryableNetworkReason(error, visited = new Set()) {
  if (typeof error !== "object" || error === null || visited.has(error)) {
    return undefined;
  }
  visited.add(error);
  if ("name" in error && error.name === "TimeoutError") {
    return error.name;
  }
  if (
    "code" in error &&
    typeof error.code === "string" &&
    RETRYABLE_NETWORK_CODES.has(error.code)
  ) {
    return error.code;
  }
  if (error instanceof AggregateError) {
    for (const cause of error.errors) {
      const reason = findRetryableNetworkReason(cause, visited);
      if (reason) {
        return reason;
      }
    }
  }
  return "cause" in error
    ? findRetryableNetworkReason(error.cause, visited)
    : undefined;
}

/** @param {number} milliseconds @param {AbortSignal} [signal] */
async function defaultSleep(milliseconds, signal) {
  if (signal) {
    await sleepWithSignal(milliseconds, undefined, { signal });
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
