import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  closeAndWaitForExit,
  minimalEnv,
  SSE_HEADERS,
  spawnAgent,
  sseTextResponse,
  sseToolCallResponse,
  sseToolCallsResponse,
  waitForCliReady,
  waitForOutput,
} from "./helpers.mjs";

describe("context memory", () => {
  /** @type {(() => Promise<void>)[]} */
  const cleanups = [];

  afterEach(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      await cleanup();
    }
    cleanups.length = 0;
  });

  /** @type {import("node:http").Server} */
  let server;
  /** @type {number} */
  let port;
  /** @type {string} */
  let workDir;
  /** @type {(body: string) => string | Promise<string>} */
  let respondWith;

  before(async () => {
    // given: fake OpenAI-compatible server
    server = createServer((req, res) => {
      /** @type {string[]} */
      const chunks = [];
      req.on("data", (/** @type {Buffer} */ d) => chunks.push(d.toString()));
      req.on("end", async () => {
        const body = chunks.join("");
        res.writeHead(200, SSE_HEADERS);
        res.end(await respondWith(body));
      });
    });
    await /** @type {Promise<void>} */ (
      new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    );
    port = /** @type {import("node:net").AddressInfo} */ (server.address())
      .port;

    // given: temp working directory with git repo
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "plain-agent-e2e-"));
    execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" });
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], {
      cwd: workDir,
      stdio: "ignore",
      env: {
        ...minimalEnv(workDir),
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@localhost",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@localhost",
      },
    });

    // given: project config with autoCompact.softLimit set very low
    const projectConfigDir = path.join(workDir, ".plain-agent");
    await fs.mkdir(path.join(projectConfigDir, "memory"), { recursive: true });
    await fs.writeFile(
      path.join(projectConfigDir, "config.json"),
      JSON.stringify({
        model: "fake+default",
        models: [
          {
            name: "fake",
            variant: "default",
            platform: { name: "openai-compatible", variant: "fake" },
            model: {
              format: "openai-chat-completions",
              config: { model: "fake-model" },
            },
            autoCompact: { inputTokensKeys: ["prompt_tokens"] },
          },
        ],
        platforms: [
          {
            name: "openai-compatible",
            variant: "fake",
            baseURL: `http://localhost:${port}`,
            apiKey: "test-key",
          },
        ],
        autoCompact: { softLimit: 1 },
        autoApproval: {
          patterns: [
            {
              toolName: "compact_context",
              input: { reason: "test compaction display" },
              action: "allow",
            },
          ],
        },
      }),
    );
  });

  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  it("should insert auto-compact prompt after tool results when input tokens exceed soft limit", async () => {
    // given: first call returns tool_use (ls, auto-approved), second returns text.
    // softLimit is 1, and sseToolCallResponse returns prompt_tokens: 10 by default,
    // so the check after tool results triggers on the first call's usage.
    let callCount = 0;
    respondWith = () => {
      callCount++;
      if (callCount === 1) {
        return sseToolCallResponse("call_ls", "exec_command", {
          command: "ls",
        });
      }
      return sseTextResponse("done");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("list files\n");

    // then: auto-compact prompt is inserted after tool results
    await waitForOutput(output, /Context exceeded soft limit/, 5000);
    const full = output.join("");
    assert.ok(
      full.includes("Auto-compact prompt inserted"),
      `Expected auto-compact diagnostic message, got: ${full}`,
    );
  });

  it("should suppress compact prompt during cooldown and re-insert after 3 turns", async () => {
    // given: model always returns tool_use (ls) for 5 calls, then text.
    // Cooldown is 3 turns, so compact prompt is inserted on calls 1 and 5.
    let callCount = 0;
    respondWith = () => {
      callCount++;
      if (callCount <= 5) {
        return sseToolCallResponse(`call_${callCount}`, "exec_command", {
          command: "ls",
        });
      }
      return sseTextResponse("done");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("go\n");

    // then: wait for the second insertion (after cooldown expires)
    await waitForOutput(
      output,
      /Auto-compact prompt inserted[\s\S]*Auto-compact prompt inserted/,
      10000,
    );
    const insertions = output.join("").match(/Auto-compact prompt inserted/g);
    assert.strictEqual(
      insertions?.length,
      2,
      `Expected exactly 2 compact prompt insertions, got ${insertions?.length}`,
    );
  });

  it("shows compaction failures and only the file path on success", async () => {
    // given:
    const memoryPath = ".plain-agent/memory/compaction.md";
    const memoryText = "compaction-memory-marker";
    await fs.writeFile(path.join(workDir, memoryPath), memoryText);
    /** @type {string[]} */
    const requests = [];
    respondWith = (body) => {
      requests.push(body);
      if (requests.length <= 2) {
        return sseToolCallResponse(
          `compact-${requests.length}`,
          "compact_context",
          {
            memoryPath:
              requests.length === 1 ? `${memoryPath}.missing` : memoryPath,
            reason: "test compaction display",
          },
        );
      }
      return sseTextResponse("resumed-after-compaction");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("compact and resume\n");
    await waitForOutput(output, /resumed-after-compaction/, 5000);

    // then:
    const displayed = output.join("");
    assert.match(displayed, /ENOENT.*compaction\.md\.missing/);
    assert.match(
      displayed,
      /Context compacted[^\r\n]*"\.plain-agent\/memory\/compaction\.md"/,
    );
    assert.ok(!displayed.includes(memoryText));
    assert.ok(requests.at(-1)?.includes(memoryText));
  });

  it("reports unapplied memory loads and supports manual compaction", async () => {
    // given:
    const memoryPath = ".plain-agent/memory/manual.md";
    const memoryText = "manual-compaction-marker";
    await fs.writeFile(path.join(workDir, memoryPath), memoryText);
    const prompt = "retain this until compaction is applied";
    /** @type {string[]} */
    const requests = [];
    respondWith = (body) => {
      requests.push(body);
      if (requests.length === 1) {
        return sseToolCallsResponse(
          [`${memoryPath}.missing`, memoryPath].map((file, index) => ({
            toolCallId: `batch-${index}`,
            toolName: "compact_context",
            args: { memoryPath: file, reason: "test compaction display" },
          })),
        );
      }
      if (requests.length === 2) {
        return sseToolCallResponse("manual", "compact_context", {
          memoryPath,
          reason: "manual approval",
        });
      }
      return sseTextResponse("resumed-after-manual-compaction");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write(`${prompt}\n`);
    await waitForOutput(output, /Approve 1 tool call\?/, 5000);

    // then:
    const beforeApproval = output.join("");
    assert.match(beforeApproval, /ENOENT.*manual\.md\.missing/);
    assert.match(
      beforeApproval,
      /Memory loaded \(not used for compaction\)[^\r\n]*"\.plain-agent\/memory\/manual\.md"/,
    );
    assert.doesNotMatch(beforeApproval, /Context compacted/);
    assert.ok(requests[1]?.includes(prompt));
    assert.ok(requests[1]?.includes(memoryText));

    // when:
    proc.stdin.write("y\n");
    await waitForOutput(output, /resumed-after-manual-compaction/, 5000);

    // then:
    const displayed = output.join("");
    assert.match(
      displayed,
      /Context compacted[^\r\n]*"\.plain-agent\/memory\/manual\.md"/,
    );
    assert.ok(!displayed.includes(memoryText));
    assert.ok(requests[2]?.includes(memoryText));
    assert.ok(!requests[2]?.includes(prompt));
  });

  it("displays the subagent's memory path but sends the report to the model", async () => {
    // given:
    const memoryPath = ".plain-agent/memory/report.md";
    const memoryText = "subagent-report-marker";
    await fs.writeFile(path.join(workDir, memoryPath), memoryText);
    /** @type {string[]} */
    const requests = [];
    respondWith = (body) => {
      requests.push(body);
      if (requests.length === 1) {
        return sseToolCallResponse("start", "switch_to_subagent", {
          name: "custom:reviewer",
          goal: "review",
        });
      }
      if (requests.length === 2) {
        return sseToolCallResponse("report", "switch_to_main_agent", {
          memoryPath,
        });
      }
      return sseTextResponse("resumed-after-report");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("start the review\n");
    await waitForOutput(output, /resumed-after-report/, 5000);

    // then:
    const displayed = output.join("");
    assert.match(
      displayed,
      /Subagent completed[^\r\n]*"\.plain-agent\/memory\/report\.md"/,
    );
    assert.ok(!displayed.includes(memoryText));
    assert.ok(requests.at(-1)?.includes(memoryText));
  });

  it("keeps the original memory messages in batch JSONL", async () => {
    // given:
    const memoryPath = ".plain-agent/memory/batch.md";
    const memoryText = "batch-memory-marker";
    await fs.writeFile(path.join(workDir, memoryPath), memoryText);
    respondWith = (body) =>
      body.includes(memoryText)
        ? sseTextResponse("resumed-in-batch")
        : sseToolCallResponse("compact", "compact_context", {
            memoryPath,
            reason: "test compaction display",
          });
    const bin = fileURLToPath(new URL("../bin/plain", import.meta.url));

    // when:
    const { stdout } = await promisify(execFile)(
      bin,
      ["batch", "-c", ".plain-agent/config.json", "compact in batch"],
      { cwd: workDir, env: minimalEnv(workDir), timeout: 5000 },
    );

    // then:
    /** @type {{message?: import("../src/model").Message}[]} */
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      events.some(({ message }) =>
        message?.content.some(
          (part) => part.type === "text" && part.text.includes(memoryText),
        ),
      ),
    );
    assert.ok(events.every((event) => !("memoryDisplay" in event)));
  });
});
