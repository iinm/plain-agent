import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callBedrockConverseModel } from "./bedrock.mjs";

for (const refresh of [false, true]) {
  test(`signs each Converse request after a timeout with ${refresh ? "refreshed" : "cached"} credentials`, async (t) => {
    // given: an AWS CLI stub and credentials that may expire during the timeout
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "plain-agent-aws-"),
    );
    const previousPath = process.env.PATH;
    t.after(async () => {
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      await fs.rm(directory, { recursive: true, force: true });
    });
    const aws = path.join(directory, "aws");
    const expiration = refresh
      ? "2025-01-01T00:05:00Z"
      : "2025-01-02T00:00:00Z";
    await writeAwsCli(aws, "test-key", expiration);
    process.env.PATH = [directory, previousPath]
      .filter(Boolean)
      .join(path.delimiter);
    const start = Date.parse("2025-01-01T00:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const setTimeout = globalThis.setTimeout;
    t.mock.method(
      globalThis,
      "setTimeout",
      (
        /** @type {() => void} */ handler,
        /** @type {number | undefined} */ ms,
      ) => setTimeout(handler, ms === 2000 ? 0 : ms),
    );
    t.mock.method(console, "error", () => {});
    /** @type {Headers[]} */
    const signedHeaders = [];
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      signedHeaders.push(new Headers(init?.headers));
      if (signedHeaders.length === 1) {
        if (refresh) {
          await writeAwsCli(aws, "refreshed-key", "2025-01-02T00:00:00Z");
        } else {
          await fs.unlink(aws);
        }
        t.mock.timers.setTime(start + 8 * 60 * 1000);
        throw new DOMException("timed out", "TimeoutError");
      }
      return new Response(new Uint8Array());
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
  });
}

/**
 * @param {string} aws
 * @param {string} key
 * @param {string} expiration
 */
async function writeAwsCli(aws, key, expiration) {
  await fs.writeFile(
    aws,
    `#!/bin/sh
printf '%s\n' '{"AccessKeyId":"${key}","SecretAccessKey":"test-secret","Expiration":"${expiration}"}'
`,
    { mode: 0o700 },
  );
}
