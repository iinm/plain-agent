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
/**
 * Builds one chunk in the AWS event stream format used by Bedrock Converse.
 * @param {unknown} event
 */
export function bedrockEventChunk(event) {
  const payload = Buffer.from(JSON.stringify(event));
  const frame = Buffer.alloc(payload.length + 16);
  frame.writeUInt32BE(frame.length, 0);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  payload.copy(frame, 12);
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
  return frame;
}

/** @param {Uint8Array} bytes */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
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
