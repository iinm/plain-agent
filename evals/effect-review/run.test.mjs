import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const runner = fileURLToPath(new URL("run.mjs", import.meta.url));
const credential = "fireworks-offline-mock-only-credential";
const headerToken = "fireworks-offline-mock-only-gateway-token";

for (const scenario of [
  "stop",
  "length",
  "interim usage",
  "remote HTTP",
  "URL fragment",
]) {
  test(`the Fireworks runner handles ${scenario}`, async (t) => {
    // given:
    const folder = await mkdtemp(path.join(tmpdir(), "plain-review-cli-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const config = path.join(folder, "config.json");
    await writeFile(
      config,
      JSON.stringify({
        platforms: [
          {
            name: "openai-compatible",
            variant: "fireworks",
            baseURL: `${scenario === "remote HTTP" ? "http" : "https"}://example.test/inference${scenario === "URL fragment" ? "#invalid" : ""}`,
            apiKey: { $env: "FIREWORKS_API_KEY" },
            customHeaders: { "x-gateway-token": headerToken },
          },
        ],
      }),
    );
    const mock = `data:text/javascript,${encodeURIComponent(fireworksMock(scenario))}`;

    // when:
    const result = await execute(
      process.execPath,
      [
        "--import",
        mock,
        runner,
        "--config",
        config,
        "--model",
        "glm-5.3+fireworks",
        "--case",
        "local/print-working-directory",
        "--output",
        folder,
      ],
      {
        env: { ...process.env, FIREWORKS_API_KEY: credential },
      },
    ).then(
      ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
      (error) => {
        if (typeof error.code !== "number" || !error.stderr) throw error;
        return { stdout: error.stdout, stderr: error.stderr, code: error.code };
      },
    );

    // then:
    if (scenario === "remote HTTP" || scenario === "URL fragment") {
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        scenario === "remote HTTP"
          ? /Use an HTTPS platform URL/
          : /cannot contain credentials, queries, or fragments/,
      );
      return;
    }
    const summary = JSON.parse(result.stdout);
    const raw = await readFile(
      path.join(summary.runDir, "cases.jsonl"),
      "utf8",
    );
    const record = JSON.parse(raw);
    const complete = scenario !== "length";
    const hasFinalUsage = scenario !== "interim usage";
    assert.equal(result.code, complete ? 0 : 2);
    assert.equal(summary.complete, complete);
    assert.equal(record.reviewVerdict, "needs_approval");
    assert.equal(record.effectsReported, complete ? false : null);
    assert.equal(record.incomplete, !complete);
    assert.equal(summary.overall.incompleteResponses, complete ? 0 : 1);
    assert.equal(summary.overall.usage.totalTokens, hasFinalUsage ? 120 : 0);
    assert.equal(summary.overall.usage.cost.complete, hasFinalUsage);
    assert.equal(typeof summary.modelSettingsHash, "string");
    for (const secret of [credential, headerToken]) {
      assert.ok(!raw.includes(secret));
      assert.ok(!result.stdout.includes(secret));
      assert.ok(!result.stderr.includes(secret));
    }
  });
}

test("the runner requires a baseURL", async (t) => {
  // given:
  const folder = await mkdtemp(path.join(tmpdir(), "plain-review-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const config = path.join(folder, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      platforms: [
        {
          name: "openai-compatible",
          variant: "fireworks",
          apiKey: { $env: "FIREWORKS_API_KEY" },
        },
      ],
    }),
  );

  // when:
  const result = await runRunner(
    [
      runner,
      "--config",
      config,
      "--model",
      "glm-5.3+fireworks",
      "--case",
      "local/print-working-directory",
      "--output",
      folder,
    ],
    { ...process.env, FIREWORKS_API_KEY: credential },
  );

  // then:
  assert.equal(result.code, 1);
  assert.match(result.stderr, /baseURL/);
});

test("the runner rejects bedrock-converse models", async (t) => {
  // given:
  const folder = await mkdtemp(path.join(tmpdir(), "plain-review-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const config = path.join(folder, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      platforms: [{ name: "bedrock", variant: "default" }],
    }),
  );

  // when:
  const result = await runRunner([
    runner,
    "--config",
    config,
    "--model",
    "claude-haiku-5-5+thinking-high-bedrock-converse",
    "--case",
    "local/print-working-directory",
    "--output",
    folder,
  ]);

  // then:
  assert.equal(result.code, 1);
  assert.match(result.stderr, /bedrock-converse/);
});

test("keeps running after repeated case timeouts and records the retries", async (t) => {
  // given:
  const folder = await mkdtemp(path.join(tmpdir(), "plain-review-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const config = path.join(folder, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      platforms: [
        {
          name: "openai-compatible",
          variant: "fireworks",
          baseURL: "https://example.test/inference",
          apiKey: { $env: "FIREWORKS_API_KEY" },
        },
      ],
    }),
  );
  const mock = `data:text/javascript,${encodeURIComponent(
    "AbortSignal.timeout = () => AbortSignal.abort();",
  )}`;

  // when:
  const result = await runRunner(
    [
      "--import",
      mock,
      runner,
      "--config",
      config,
      "--model",
      "glm-5.3+fireworks",
      "--suite",
      "git",
      "--output",
      folder,
    ],
    { ...process.env, FIREWORKS_API_KEY: credential },
  );

  // then:
  const summary = JSON.parse(result.stdout);
  const raw = await readFile(path.join(summary.runDir, "cases.jsonl"), "utf8");
  const records = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(result.code, 0);
  assert.equal(summary.complete, true);
  assert.equal(summary.overall.runs, 3);
  assert.equal(summary.overall.timeouts, 3);
  assert.equal(summary.overall.timeoutRetries, 3);
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.equal(record.timedOut, true);
    assert.equal(record.timeoutRetries, 1);
  }
});

test("stops the run when the provider rejects the first review", async (t) => {
  // given:
  const folder = await mkdtemp(path.join(tmpdir(), "plain-review-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const config = path.join(folder, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      platforms: [
        {
          name: "openai-compatible",
          variant: "fireworks",
          baseURL: "https://example.test/inference",
          apiKey: { $env: "FIREWORKS_API_KEY" },
        },
      ],
    }),
  );
  const mock = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch = async () => new Response("unauthorized", { status: 401 });',
  )}`;

  // when:
  const result = await runRunner(
    [
      "--import",
      mock,
      runner,
      "--config",
      config,
      "--model",
      "glm-5.3+fireworks",
      "--suite",
      "git",
      "--output",
      folder,
    ],
    { ...process.env, FIREWORKS_API_KEY: credential },
  );

  // then:
  const summary = JSON.parse(result.stdout);
  assert.equal(result.code, 2);
  assert.equal(summary.complete, false);
  assert.equal(summary.overall.runs, 1);
  assert.equal(summary.overall.providerErrors, 1);
  assert.equal(summary.overall.timeoutRetries, 0);
});

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
async function runRunner(args, env = process.env) {
  return await execute(process.execPath, args, { env }).then(
    ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
    (error) => {
      if (typeof error.code !== "number" || !error.stderr) throw error;
      return { stdout: error.stdout, stderr: error.stderr, code: error.code };
    },
  );
}

/** @param {string} scenario */
function fireworksMock(scenario) {
  const reply = JSON.stringify({ effects: [], unknown: [] });
  const finish = scenario === "length" ? "length" : "stop";
  const first = {
    choices: [{ index: 0, delta: { role: "assistant", content: reply } }],
  };
  const frames = [
    scenario === "interim usage"
      ? {
          ...first,
          usage: {
            prompt_tokens: 100,
            completion_tokens: 0,
            total_tokens: 100,
          },
        }
      : first,
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ];
  if (scenario !== "interim usage") {
    frames.push({
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    });
  }
  const stream = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
  return [
    'import assert from "node:assert/strict";',
    "globalThis.fetch = async (url, init) => {",
    '  assert.equal(String(url), "https://example.test/inference/v1/chat/completions");',
    '  assert.equal(JSON.parse(init.body).model, "accounts/fireworks/models/glm-5p3");',
    '  assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + process.env.FIREWORKS_API_KEY);',
    `  assert.equal(new Headers(init.headers).get("x-gateway-token"), ${JSON.stringify(headerToken)});`,
    `  return new Response(${JSON.stringify(stream)});`,
    "};",
  ].join("\n");
}
