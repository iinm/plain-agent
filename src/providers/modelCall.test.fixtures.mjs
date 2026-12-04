/**
 * Skips backoff sleeps without changing other timeouts and returns the
 * requested backoff delays in order.
 * @param {import("node:test").TestContext} t
 */
export function skipRetryDelays(t) {
  /** @type {number[]} */
  const delays = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", setTimeout);
  return delays;

  /**
   * @param {(...args: unknown[]) => void} handler
   * @param {number} [delay]
   * @param {...unknown} args
   */
  function setTimeout(handler, delay, ...args) {
    if (delay !== undefined && [2000, 4000, 8000, 16000].includes(delay)) {
      delays.push(delay);
      return schedule(handler, 0, ...args);
    }
    return schedule(handler, delay, ...args);
  }
}

/**
 * Responds with the given chunks, then closes or fails on the next read.
 * @param {Iterable<Uint8Array<ArrayBuffer>>} chunks
 * @param {Error} [failure]
 * @param {string} [contentType]
 */
export function modelStreamResponse(
  chunks,
  failure,
  contentType = "text/event-stream",
) {
  const iterator = chunks[Symbol.iterator]();
  return new Response(
    new ReadableStream(
      {
        pull(controller) {
          const chunk = iterator.next();
          if (!chunk.done) {
            controller.enqueue(chunk.value);
          } else if (failure) {
            controller.error(failure);
          } else {
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { "Content-Type": contentType } },
  );
}

/** @param {unknown[]} events */
export function sseChunks(events, lineEnding = "\n") {
  const encoder = new TextEncoder();
  return events.map((event) =>
    encoder.encode(`data: ${JSON.stringify(event)}${lineEnding}${lineEnding}`),
  );
}

/** @param {string} text */
export function chatCompletionChunks(text, complete = true) {
  return sseChunks([
    { choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    ...(complete
      ? [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
      : []),
  ]);
}

export function networkStreamError() {
  return new TypeError("terminated", {
    cause: Object.assign(new Error("socket"), { code: "UND_ERR_SOCKET" }),
  });
}
