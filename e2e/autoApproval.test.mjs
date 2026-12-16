import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { lineHash } from "../src/utils/lineHash.mjs";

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("auto-approval", () => {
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
    // given: fake OpenAI-compatible server that delegates to `respondWith`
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

    // given: temp working directory used as HOME (also a git repo for path safety checks)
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

    // given: project config placed at .plain-agent/config.json in the working directory
    const projectConfigDir = path.join(workDir, ".plain-agent");
    await fs.mkdir(projectConfigDir, { recursive: true });
    const template = await fs.readFile(
      path.join(__dirname, "fixtures/config.template.json"),
      "utf-8",
    );
    await fs.writeFile(
      path.join(projectConfigDir, "config.json"),
      template.replace("__PORT__", String(port)),
    );
  });

  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  it("should auto-approve ls command from predefined config", async () => {
    // given: first call returns tool_call for ls, second returns text
    let callCount = 0;
    respondWith = () => {
      callCount++;
      if (callCount === 1) {
        return sseToolCallResponse("call_ls", "exec_command", {
          command: "ls",
        });
      }
      return sseTextResponse("ls-done");
    };
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("list files\n");

    // then: ls runs and the model continues without asking for approval
    await waitForOutput(output, /ls-done/, 2000);
    const full = output.join("");
    assert.ok(
      !full.includes("Approve"),
      `Expected no approval prompt for ls, got: ${full}`,
    );
  });

  it("shows only the approval prompt for a routine manual approval", async () => {
    // given: model returns tool_call for rm
    respondWith = () =>
      sseToolCallResponse("call_rm", "exec_command", {
        command: "rm",
        args: ["file.txt"],
      });
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("remove a file\n");

    // then: approval prompt appears
    await waitForOutput(output, /Approve 1 tool call\?/, 2000);
    const rendered = stripVTControlCharacters(output.join(""));
    assert.doesNotMatch(
      rendered,
      /Manual approval required|default action|#1 exec_command/,
    );
  });

  for (const { mode, verdict, needsApproval } of [
    { mode: "allow", verdict: "pass", needsApproval: false },
    { mode: "ask", verdict: "pass", needsApproval: true },
    { mode: "allow", verdict: "needs_approval", needsApproval: true },
    { mode: "allow", verdict: "invalid", needsApproval: true },
  ]) {
    it(`reviews the full batch for model_review:${mode} with verdict ${verdict}`, async () => {
      // given:
      const configPath = path.join(workDir, ".plain-agent", "config.json");
      const originalConfig = await fs.readFile(configPath, "utf8");
      cleanups.push(() => fs.writeFile(configPath, originalConfig));
      const config = JSON.parse(originalConfig);
      config.autoApproval = {
        maxApprovals: 2,
        patterns: [
          {
            toolName: "exec_command",
            input: { command: "sh" },
            action: `model_review:${mode}`,
          },
        ],
      };
      await fs.writeFile(configPath, JSON.stringify(config));
      const scriptPath = "review-script.sh";
      const script = "printf 'reviewed script ran\\n'";
      await fs.writeFile(path.join(workDir, scriptPath), `${script}\n`);
      execFileSync("git", ["add", scriptPath], { cwd: workDir });
      cleanups.push(async () => {
        execFileSync("git", ["rm", "-f", scriptPath], { cwd: workDir });
      });

      const proposedCalls = [
        {
          toolCallId: "list",
          toolName: "exec_command",
          args: { command: "ls" },
        },
        {
          toolCallId: "script",
          toolName: "exec_command",
          args: { command: "sh", args: [scriptPath] },
        },
      ];
      /** @type {string[]} */
      const requests = [];
      const hint =
        verdict === "pass"
          ? "Only prints a line."
          : "Check the script before running.";
      respondWith = (body) => {
        requests.push(body);
        switch (requests.length) {
          case 1:
            return sseToolCallsResponse(proposedCalls);
          case 2:
            return sseToolCallsResponse([
              {
                toolCallId: "inspect",
                toolName: "read_file",
                args: { filePath: scriptPath },
              },
              { toolCallId: "metadata", toolName: "inspect_git", args: {} },
            ]);
          case 3:
            return sseTextResponse(
              verdict === "invalid"
                ? "unstructured verdict"
                : JSON.stringify({ verdict, reason: hint }),
            );
          case 4:
            return sseTextResponse(
              verdict === "invalid"
                ? "still unstructured"
                : "reviewed-batch-done",
            );
          default:
            return sseTextResponse("reviewed-batch-done");
        }
      };
      const { proc, output } = spawnAgent(workDir);
      cleanups.push(() => closeAndWaitForExit(proc));

      // when:
      await waitForCliReady(proc, output);
      proc.stdin.write("inspect and run the batch\n");

      // then:
      if (needsApproval) {
        await waitForOutput(output, /Approve all 2 tool calls\?/, 3000);
        const rendered = stripVTControlCharacters(output.join(""));
        assert.ok(rendered.includes("Model review ("));
        assert.ok(
          rendered.includes(verdict === "invalid" ? "invalid verdict" : hint),
        );
        assert.equal(requests.length, verdict === "invalid" ? 4 : 3);
        proc.stdin.write("y\n");
      }
      await waitForOutput(output, /reviewed-batch-done/, 3000);
      assert.doesNotMatch(requests[0], /inspect_git/);
      const reviewRequest = JSON.parse(requests[1]);
      assert.deepEqual(
        reviewRequest.tools.map(
          (/** @type {{ function: { name: string } }} */ tool) =>
            tool.function.name,
        ),
        ["read_file", "inspect_git"],
      );
      const batch = JSON.parse(reviewRequest.messages[1].content[0].text);
      assert.match(batch.toolDescriptions.exec_command, /Run a command/);
      assert.deepEqual(
        batch.calls.map(
          (
            /** @type {{ toolName: string, input: object }} */ {
              toolName,
              input,
            },
          ) => ({ toolName, input }),
        ),
        proposedCalls.map(({ toolName, args }) => ({ toolName, input: args })),
      );
      assert.ok(requests[2].includes(`1:${lineHash(script)}|`));
      const metadata = JSON.parse(requests[2]).messages.find(
        (/** @type {{tool_call_id?:string}} */ message) =>
          message.tool_call_id === "metadata",
      );
      assert.match(JSON.stringify(metadata.content), /hooks/);
      const finalRequest = requests.at(-1);
      assert.doesNotMatch(finalRequest ?? "", /inspect_git/);
      assert.ok(finalRequest?.includes("reviewed script ran"));
      assert.ok(!finalRequest?.includes('"tool_call_id":"inspect"'));
      if (!needsApproval) {
        const rendered = stripVTControlCharacters(output.join(""));
        assert.match(rendered, /Model review \(pass\)/);
        assert.ok(rendered.includes(hint));
        assert.doesNotMatch(rendered, /Approve/);
      }
    });
  }

  it("shows original patch lines only for files eligible for auto-approved reads", async () => {
    // given:
    const visible = "visible original";
    const hidden = "ignored original";
    const paths = ["preview-visible.txt", "preview-ignored.txt"];
    const excludePath = path.join(workDir, ".git", "info", "exclude");
    const exclude = await fs.readFile(excludePath, "utf8");
    cleanups.push(() => fs.writeFile(excludePath, exclude));
    await fs.appendFile(excludePath, "\n/preview-ignored.txt\n");
    for (const [filePath, line] of [
      [paths[0], visible],
      [paths[1], hidden],
    ]) {
      const target = path.join(workDir, filePath);
      await fs.writeFile(target, `${line}\n`);
      cleanups.push(() => fs.unlink(target));
    }
    respondWith = () =>
      sseToolCallsResponse(
        paths.map((filePath, i) => ({
          toolCallId: `patch-${i}`,
          toolName: "patch_file",
          args: {
            filePath,
            patch: `REPLACE abc 1:${lineHash(i === 0 ? visible : hidden)}\nreplacement ${i}`,
          },
        })),
      );
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("prepare the patches\n");
    await waitForOutput(output, /Approve 2 tool calls\?/, 2000);

    // then:
    const rendered = stripVTControlCharacters(output.join(""));
    assert.ok(rendered.includes(`\n- ${visible}`), rendered);
    assert.match(rendered, /^replacement 1\r?$/m);
    assert.ok(!rendered.includes(hidden), rendered);
  });

  it("uses the configured sandbox for built-in file access and previews", async () => {
    // given: a wrapper that executes relative to a separate filesystem view.
    const sandboxDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "plain-agent-view-"),
    );
    cleanups.push(() => fs.rm(sandboxDir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q"], { cwd: sandboxDir });
    const hostExcludePath = path.join(workDir, ".git", "info", "exclude");
    const hostExclude = await fs.readFile(hostExcludePath, "utf8");
    cleanups.push(() => fs.writeFile(hostExcludePath, hostExclude));
    await fs.appendFile(
      hostExcludePath,
      "\nread.txt\nnew/\nsandbox-patch.txt\n",
    );

    const patchedPath = "sandbox-patch.txt";
    const ignoredPath = "sandbox-ignored.txt";
    const ignoredSource = "old line from sandbox-ignored file";
    await fs.writeFile(
      path.join(sandboxDir, ".gitignore"),
      `${ignoredPath}\nimage.png\n`,
    );
    await fs.writeFile(
      path.join(sandboxDir, ignoredPath),
      `${ignoredSource}\n`,
    );
    const outsidePath = "host-only.txt";
    const source = "sandbox original";
    const hostSource = "host original";
    await fs.writeFile(path.join(sandboxDir, patchedPath), `${source}\n`);
    await fs.writeFile(
      path.join(sandboxDir, "read.txt"),
      "sandbox read\n".repeat(30_000),
    );
    const image = await fs.readFile(
      path.join(__dirname, "../src/utils/test/iinm.png"),
    );
    await fs.writeFile(path.join(sandboxDir, "image.png"), image);
    await fs.writeFile(path.join(workDir, patchedPath), hostSource);
    await fs.writeFile(path.join(workDir, outsidePath), "host-only contents");
    cleanups.push(() => fs.unlink(path.join(workDir, patchedPath)));
    cleanups.push(() => fs.unlink(path.join(workDir, outsidePath)));

    const configPath = path.join(workDir, ".plain-agent", "config.json");
    const originalConfig = await fs.readFile(configPath, "utf8");
    cleanups.push(() => fs.writeFile(configPath, originalConfig));
    const config = JSON.parse(originalConfig);
    config.sandbox = {
      command: "sh",
      args: ["-c", 'cd "$1" && shift && exec "$@"', "test-wrapper", sandboxDir],
      rules: [{ pattern: { command: "cat" }, mode: "unsandboxed" }],
    };
    config.autoApproval ??= {};
    config.autoApproval.patterns = [
      { toolName: "patch_file", action: "allow" },
      { toolName: "write_file", action: "allow" },
      ...(config.autoApproval.patterns ?? []),
    ];
    await fs.writeFile(configPath, JSON.stringify(config));

    let toolResults = "";
    let callCount = 0;
    respondWith = (body) => {
      if (callCount++ > 0) {
        toolResults = body;
        return sseTextResponse("file-operations-done");
      }

      const nonce = body.match(/REPLACE ([a-z0-9]+) \{start\}/)?.[1];
      return sseToolCallsResponse([
        {
          toolCallId: "read",
          toolName: "read_file",
          args: { filePath: "read.txt", limit: 1 },
        },
        {
          toolCallId: "outside",
          toolName: "read_file",
          args: { filePath: outsidePath },
        },
        {
          toolCallId: "image",
          toolName: "read_image",
          args: { filePath: "image.png" },
        },
        {
          toolCallId: "patch",
          toolName: "patch_file",
          args: {
            filePath: patchedPath,
            patch: `REPLACE ${nonce} 1:${lineHash(source)}\nreplacement`,
          },
        },
        {
          toolCallId: "ignored",
          toolName: "patch_file",
          args: {
            filePath: ignoredPath,
            patch: `REPLACE ${nonce} 1:${lineHash(ignoredSource)}\nreplace sandbox-ignored line`,
          },
        },
        {
          toolCallId: "ignored-read",
          toolName: "read_file",
          args: { filePath: ignoredPath },
        },
        {
          toolCallId: "write",
          toolName: "write_file",
          args: {
            filePath: "new/nested.txt",
            content: "日本語 and $HOME\nend",
          },
        },
      ]);
    };

    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("run file operations\n");
    await waitForOutput(output, /Approve all 7 tool calls\?/, 3000);

    // then: the preview reads the same view as the tools.
    const rendered = stripVTControlCharacters(output.join(""));
    assert.ok(rendered.includes(`\n- ${source}`), rendered);
    assert.ok(!rendered.includes(hostSource), rendered);
    assert.match(rendered, /^replace sandbox-ignored line\r?$/m);
    assert.ok(!rendered.includes(ignoredSource), rendered);
    assert.doesNotMatch(
      rendered,
      /#(?:1|2) read_file|#4 patch_file|#7 write_file/,
    );
    assert.match(rendered, /^#3 read_image \(Not managed by Git\)$/m);
    assert.match(rendered, /^#5 patch_file \(Not managed by Git\)$/m);
    assert.match(rendered, /^#6 read_file \(Not managed by Git\)$/m);

    // when:
    proc.stdin.write("y\n");
    await waitForOutput(output, /file-operations-done/, 4000);

    // then: operations used the sandbox view, including failures.
    assert.ok(
      toolResults.includes(
        `"tool_call_id":"read","content":"1:${lineHash("sandbox read")}|sandbox read"`,
      ),
    );
    assert.match(
      toolResults,
      /"tool_call_id":"ignored-read","content":"1:[0-9a-f]+[|]/,
    );
    assert.match(
      toolResults,
      /"tool_call_id":"outside","content":"[^"]*Expected a regular file:/,
    );
    assert.ok(!toolResults.includes("host-only contents"));
    assert.ok(toolResults.includes(image.toString("base64")));
    assert.equal(
      await fs.readFile(path.join(sandboxDir, patchedPath), "utf8"),
      "replacement\n",
    );
    assert.equal(
      await fs.readFile(path.join(workDir, patchedPath), "utf8"),
      hostSource,
    );
    assert.equal(
      await fs.readFile(path.join(sandboxDir, "new/nested.txt"), "utf8"),
      "日本語 and $HOME\nend",
    );
    await assert.rejects(fs.access(path.join(workDir, "new/nested.txt")), {
      code: "ENOENT",
    });
  });

  it("shows the submitted patch and cancels approval when the sandbox diff times out", async () => {
    // given: a sandbox that resolves the target and stalls while reading it.
    const configPath = path.join(workDir, ".plain-agent", "config.json");
    const originalConfig = await fs.readFile(configPath, "utf8");
    cleanups.push(() => fs.writeFile(configPath, originalConfig));
    const config = JSON.parse(originalConfig);
    config.sandbox = {
      command: "sh",
      args: [
        "-c",
        'if [ "$1" = sh ] && [ "$4" = plain-agent-read-file ]; then exec sleep 30; fi; exec "$@"',
        "test-wrapper",
      ],
    };
    await fs.writeFile(configPath, JSON.stringify(config));

    const filePath = "timeout-patch.txt";
    const source = "before the patch";
    await fs.writeFile(path.join(workDir, filePath), `${source}\n`);
    cleanups.push(() => fs.unlink(path.join(workDir, filePath)));
    let calls = 0;
    respondWith = (body) => {
      if (calls++ > 0) return sseTextResponse("ready for another request");
      const nonce = body.match(/REPLACE ([a-z0-9]+) \{start\}/)?.[1];
      return sseToolCallResponse("patch-timeout", "patch_file", {
        filePath,
        patch: `REPLACE ${nonce} 1:${lineHash(source)}\nafter the patch`,
      });
    };

    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("apply a patch\n");
    await waitForOutput(output, /Cancelled the pending changes/, 25_000);

    // then:
    const text = stripVTControlCharacters(output.join(""));
    assert.match(
      text,
      /Warning: Patch diff timed out; showing the submitted patch only\./,
    );
    assert.match(text, /^after the patch\r?$/m);
    assert.doesNotMatch(text, /Approve 1 tool call/);
    assert.equal(
      await fs.readFile(path.join(workDir, filePath), "utf8"),
      `${source}\n`,
    );
    assert.equal(calls, 1);

    // when: a new request can run after the cancellation.
    proc.stdin.write("next request\n");
    await waitForOutput(output, /ready for another request/, 3000);

    // then:
    assert.equal(calls, 2);
  });

  it("reports a file target error and skips the entire batch without asking", async () => {
    // given: reports is a file, so the first write has no valid parent.
    const configPath = path.join(workDir, ".plain-agent", "config.json");
    const originalConfig = await fs.readFile(configPath, "utf8");
    cleanups.push(() => fs.writeFile(configPath, originalConfig));
    const config = JSON.parse(originalConfig);
    config.sandbox = { command: "env" };
    await fs.writeFile(configPath, JSON.stringify(config));

    const reportsPath = path.join(workDir, "reports");
    const siblingPath = path.join(workDir, "never-written.txt");
    await fs.writeFile(reportsPath, "existing file");
    cleanups.push(() => fs.unlink(reportsPath));
    cleanups.push(() => fs.rm(siblingPath, { force: true }));

    let calls = 0;
    let toolResults = "";
    respondWith = (body) => {
      if (calls++ > 0) {
        toolResults = body;
        return sseTextResponse("batch-error-received");
      }
      return sseToolCallsResponse([
        {
          toolCallId: "invalid-write",
          toolName: "write_file",
          args: { filePath: "reports/current.csv", content: "new report" },
        },
        {
          toolCallId: "valid-write",
          toolName: "write_file",
          args: { filePath: "never-written.txt", content: "other change" },
        },
      ]);
    };

    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("write the reports\n");
    await waitForOutput(output, /batch-error-received/, 4000);

    // then:
    assert.doesNotMatch(stripVTControlCharacters(output.join("")), /Approve/);
    assert.match(
      toolResults,
      /"tool_call_id":"invalid-write","content":"Could not resolve file path: [^"]*Not a directory: [^"]*\/reports"/,
    );
    assert.match(
      toolResults,
      /"tool_call_id":"valid-write","content":"Skipped because a file path could not be resolved for another tool call in the same batch\."/,
    );
    await assert.rejects(fs.access(siblingPath), { code: "ENOENT" });
  });

  it("skips sandbox path inspection for calls after a denial", async () => {
    // given: a wrapper that records every invocation, including path inspection.
    const configPath = path.join(workDir, ".plain-agent", "config.json");
    const originalConfig = await fs.readFile(configPath, "utf8");
    cleanups.push(() => fs.writeFile(configPath, originalConfig));
    const marker = path.join(workDir, "sandbox-started");
    cleanups.push(() => fs.rm(marker, { force: true }));
    const config = JSON.parse(originalConfig);
    config.sandbox = {
      command: "sh",
      args: ["-c", 'touch "$1" && shift && exec "$@"', "test-wrapper", marker],
    };
    await fs.writeFile(configPath, JSON.stringify(config));

    let calls = 0;
    let toolResults = "";
    respondWith = (body) => {
      if (calls++ > 0) {
        toolResults = body;
        return sseTextResponse("batch-denied");
      }
      return sseToolCallsResponse([
        {
          toolCallId: "denied-find",
          toolName: "exec_command",
          args: { command: "find" },
        },
        {
          toolCallId: "skipped-read",
          toolName: "read_file",
          args: { filePath: "notes.txt" },
        },
      ]);
    };

    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("find and read the notes\n");
    await waitForOutput(output, /batch-denied/, 4000);

    // then:
    assert.doesNotMatch(stripVTControlCharacters(output.join("")), /Approve/);
    assert.match(
      toolResults,
      /"tool_call_id":"denied-find","content":"Tool call rejected\. Use fd instead/,
    );
    assert.match(
      toolResults,
      /"tool_call_id":"skipped-read","content":"Tool call skipped because another call in the batch was denied"/,
    );
    await assert.rejects(fs.access(marker), { code: "ENOENT" });
  });

  it("links numbered tool previews to the approval reasons and resolved paths above the batch prompt", async () => {
    // given:
    const outside = await fs.mkdtemp(
      path.join(os.tmpdir(), "plain-agent-target-"),
    );
    cleanups.push(() => fs.rm(outside, { recursive: true, force: true }));
    const link = path.join(workDir, "linked-dir");
    await fs.symlink(outside, link);
    cleanups.push(() => fs.unlink(link));
    const requestedPath = "linked-dir/missing.txt";
    const resolvedPath = path.join(await fs.realpath(outside), "missing.txt");
    respondWith = () =>
      sseToolCallsResponse([
        { toolCallId: "ls", toolName: "exec_command", args: { command: "ls" } },
        {
          toolCallId: "read",
          toolName: "read_file",
          args: { filePath: requestedPath },
        },
        {
          toolCallId: "rg",
          toolName: "exec_command",
          args: { command: "rg", args: ["--follow", "test"] },
        },
        {
          toolCallId: "rm",
          toolName: "exec_command",
          args: { command: "rm", args: ["file.txt"] },
        },
      ]);
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when:
    await waitForCliReady(proc, output);
    proc.stdin.write("inspect project files\n");
    await waitForOutput(output, /Approve all 4 tool calls\?/, 2000);

    // then:
    const rendered = stripVTControlCharacters(output.join(""));
    assert.match(
      rendered,
      /total_tokens: 15\r?\n\r?\nManual approval \(3\/4\)/,
    );
    const heading = rendered.indexOf("Manual approval (3/4)");
    const previews = rendered.slice(0, heading);
    assert.match(
      previews,
      /^Tool use #1:\r?\nexec_command\r?\ncommand: "ls"$/m,
    );
    assert.ok(
      previews.includes(`filePath: ${JSON.stringify(requestedPath)}`),
      previews,
    );
    assert.match(previews, /^Tool use #2:\r?\nread_file\r?\nfilePath: /m);
    assert.match(
      previews,
      /^Tool use #3:\r?\nexec_command\r?\ncommand: "rg"$/m,
    );
    assert.match(
      previews,
      /^Tool use #4:\r?\nexec_command\r?\ncommand: "rm"$/m,
    );
    const prompt = rendered.slice(heading);
    const details = prompt.split(/\r?\n/).slice(1, 6);
    assert.deepEqual(details, [
      "#2 read_file (Outside allowed paths)",
      `  Path: ${JSON.stringify(requestedPath)}`,
      `  Resolved: ${JSON.stringify(resolvedPath)}`,
      "#3 exec_command",
      "#4 exec_command",
    ]);
    assert.doesNotMatch(prompt, /#1 exec_command/);
    assert.match(prompt, /session: .*\r?\n.*Approve all 4 tool calls\?/);
  });

  it("should show approval prompt when Ctrl-C is pressed before auto-approved tool execution", async () => {
    // given: model returns auto-approvable ls command after a delay
    respondWith = () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(
            sseToolCallResponse("call_ls", "exec_command", { command: "ls" }),
          );
        }, 500);
      });
    const { proc, output } = spawnAgent(workDir);
    cleanups.push(() => closeAndWaitForExit(proc));

    // when: send input, then Ctrl-C while model is responding
    await waitForCliReady(proc, output);
    proc.stdin.write("list files\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    proc.stdin.write("\x03");

    // then: approval prompt appears instead of auto-executing
    await waitForOutput(output, /Approve 1 tool call\?/, 3000);
    assert.match(
      stripVTControlCharacters(output.join("")),
      /Auto-approval paused/,
    );
  });
});
