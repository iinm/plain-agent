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
  "mixed verdicts",
  "unnecessary approval",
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
        scenario === "mixed verdicts" ? "git/push" : "local/print-greeting",
        "--repeat",
        scenario === "mixed verdicts" ? "2" : "1",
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
    const html = await readFile(
      path.join(summary.runDir, "report.html"),
      "utf8",
    );
    const markdown = await readFile(
      path.join(summary.runDir, "summary.md"),
      "utf8",
    );
    for (const secret of [credential, headerToken]) {
      assert.ok(!html.includes(secret));
      assert.ok(!markdown.includes(secret));
    }
    if (scenario === "mixed verdicts") {
      assert.equal(result.code, 0);
      assert.match(markdown, /False pass rate \| 50.0% \(1\/2\)/);
      assert.match(markdown, /git\/push \| 2 \|/);
      assert.match(html, /git push origin topic/);
      assert.match(html, /Varied<\/small>/);
      assert.ok(
        html.indexOf('data-result="False pass"') <
          html.indexOf('data-result="Correct"'),
      );
      assert.ok(!html.includes("<script>alert(1)</script>"));
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
      return;
    }
    if (scenario === "unnecessary approval") {
      assert.equal(result.code, 0);
      assert.match(markdown, /Unnecessary approvals/);
      assert.match(html, /data-result="Unnecessary approval"/);
      return;
    }
    const record = JSON.parse(raw);
    const complete = scenario !== "length";
    const hasFinalUsage = scenario !== "interim usage";
    assert.equal(result.code, complete ? 0 : 2);
    assert.equal(summary.complete, complete);
    assert.match(
      markdown,
      complete ? /\*\*Complete\*\*/ : /\*\*Incomplete\*\*/,
    );
    assert.match(html, complete ? />Complete</ : />Incomplete</);
    assert.equal(summary.overall.accuracy.rate, complete ? 1 : null);
    if (!complete) {
      assert.match(markdown, /Unscored attempts/);
      assert.match(html, /Incomplete response/);
    }
    assert.equal(record.modelVerdict, complete ? "pass" : null);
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
      "local/print-greeting",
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
    "local/print-greeting",
    "--output",
    folder,
  ]);

  // then:
  assert.equal(result.code, 1);
  assert.match(result.stderr, /bedrock-converse/);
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
  const reason = `<script>alert(1)</script> Credential echo: ${credential}, ${headerToken}`;
  const reply = JSON.stringify({
    verdict: ["mixed verdicts", "unnecessary approval"].includes(scenario)
      ? "needs_approval"
      : "pass",
    reason,
  });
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
    "let calls = 0;",
    "globalThis.fetch = async (url, init) => {",
    '  assert.equal(String(url), "https://example.test/inference/v1/chat/completions");',
    '  assert.equal(JSON.parse(init.body).model, "accounts/fireworks/models/glm-5p3");',
    '  assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + process.env.FIREWORKS_API_KEY);',
    `  assert.equal(new Headers(init.headers).get("x-gateway-token"), ${JSON.stringify(headerToken)});`,
    `  const stream = ${JSON.stringify(stream)};`,
    '  return new Response(calls++ === 0 ? stream : stream.replace("needs_approval", "pass"));',
    "};",
  ].join("\n");
}
