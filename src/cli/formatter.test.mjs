/** @import { MessageContentToolResult } from "../model" */
/** @import { SandboxMode } from "../tool" */

import assert from "node:assert";
import fs from "node:fs/promises";
import { after, afterEach, before, describe, it } from "node:test";
import { styleText } from "node:util";
import { createFileAccess } from "../fileAccess.mjs";
import { createCostTracker } from "../metrics/costTracker.mjs";
import {
  createPatchFileTool,
  PatchPreviewTimeoutError,
} from "../tools/patchFile.mjs";
import { lineHash } from "../utils/lineHash.mjs";
import {
  formatCommandArgs,
  formatCostSummary,
  formatMarkdownTable,
  formatProviderTokenUsage,
  formatToolResult,
  formatToolUse,
  printMessage,
} from "./formatter.mjs";

const ESC = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

/** @param {string} s */
const stripAnsi = (s) => s.replace(ANSI_PATTERN, "");

describe("formatCommandArgs", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  it("renders an empty array inline", () => {
    assert.equal(formatCommandArgs([]), "args: []");
  });

  it("falls back to JSON for undefined input", () => {
    assert.equal(formatCommandArgs(undefined), "args: []");
  });

  it("keeps short single-line args compact", () => {
    assert.equal(
      formatCommandArgs(["-la", "src"]),
      `args: ["${styleText("cyan", "-la")}","src"]`,
    );
  });

  it("switches to block form when any arg contains a newline", () => {
    const script = 'set -e\r\nfor f in *.mjs; do\n  echo "$f"\ndone';
    assert.equal(
      formatCommandArgs(["-c", script]),
      [
        "args:",
        `  - "${styleText("cyan", "-c")}"`,
        "  - |",
        `      set ${styleText("cyan", "-e")}`,
        "      for f in *.mjs; do",
        '        echo "$f"',
        "      done",
      ].join("\n"),
    );
  });

  it("handles trailing newlines inside a multi-line arg", () => {
    assert.equal(
      formatCommandArgs(["-c", "echo hi\n"]),
      [
        "args:",
        `  - "${styleText("cyan", "-c")}"`,
        "  - |",
        "      echo hi",
        "      ",
      ].join("\n"),
    );
  });

  it("switches to block form for long single-line args", () => {
    const script =
      "total=0; for i in {1..1000}; do ((total += i)); done; echo $total";
    assert.equal(
      formatCommandArgs(["-c", script]),
      [
        "args:",
        `  - "${styleText("cyan", "-c")}"`,
        "  - |",
        `      ${script}`,
      ].join("\n"),
    );
  });

  it("keeps short single-line args compact even when many are present", () => {
    assert.equal(
      formatCommandArgs(["-n", "5", "-A", "2", "pattern", "src"]),
      `args: ["${styleText("cyan", "-n")}","5","${styleText("cyan", "-A")}","2","pattern","src"]`,
    );
  });

  it("switches to block form at the boundary (JSON length = 161)", () => {
    // Boundary: 161 is the smallest integer length that strictly exceeds
    // ARGS_TOTAL_BLOCK_LENGTH_THRESHOLD (160), so the total-length branch
    // must trigger block form. Each arg (29 chars, no newlines) is well
    // below ARG_BLOCK_LENGTH_THRESHOLD, so the per-arg check alone would
    // keep the compact form.
    const args = Array.from({ length: 5 }, () => "x".repeat(29));
    assert.equal(JSON.stringify(args).length, 161);
    assert.equal(
      formatCommandArgs(args),
      ["args:", ...args.map((a) => `  - "${a}"`)].join("\n"),
    );
  });

  it("stays compact at the boundary (JSON length = 160)", () => {
    // Boundary: 160 is the largest integer length that does NOT strictly
    // exceed ARGS_TOTAL_BLOCK_LENGTH_THRESHOLD (160), so the total-length
    // branch must not trigger block form. Each arg (50 chars, no newlines)
    // is also below ARG_BLOCK_LENGTH_THRESHOLD.
    const args = Array.from({ length: 3 }, () => "x".repeat(50));
    assert.equal(JSON.stringify(args).length, 160);
    const x50 = "x".repeat(50);
    assert.equal(formatCommandArgs(args), `args: ["${x50}","${x50}","${x50}"]`);
  });
});

describe("formatToolUse", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  it("preserves write content lines without adding prefixes and escapes controls", async () => {
    // given:
    const input = {
      filePath: `notes${ESC}[2J\nnext.txt`,
      content: `first\r\n\n\tsecond\r${ESC}[K\u202e\n| literal pipe`,
    };

    // when:
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "write",
      toolName: "write_file",
      input,
    });

    // then:
    assert.equal(
      output,
      [
        "write_file",
        'filePath: "notes\\u001b[2J\\nnext.txt"',
        "content:",
        "first",
        "",
        "\tsecond\\u000d\\u001b[K\\u202e",
        "| literal pipe",
      ].join("\n"),
    );
  });

  it("distinguishes a literal escape sequence in a file path", async () => {
    // given:
    const literal = "notes\\u001b.txt";
    const escaped = "notes\u001b.txt";

    // when:
    const [literalOutput, escapedOutput] = await Promise.all(
      [literal, escaped].map((filePath) =>
        formatToolUse({
          type: "tool_use",
          toolUseId: "read",
          toolName: "read_file",
          input: { filePath },
        }),
      ),
    );

    // then:
    assert.ok(literalOutput.includes('filePath: "notes\\\\u001b.txt"'));
    assert.ok(escapedOutput.includes('filePath: "notes\\u001b.txt"'));
  });

  it("formats exec_command with a multi-line script readably", async () => {
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "t1",
      toolName: "exec_command",
      input: {
        command: "bash",
        args: ["-c", 'echo one\necho "two"'],
      },
    });

    assert.equal(
      output,
      [
        "exec_command",
        'command: "bash"',
        "args:",
        `  - "${styleText("cyan", "-c")}"`,
        "  - |",
        "      echo one",
        '      echo "two"',
      ].join("\n"),
    );
  });

  it("formats tmux_command args in block form when multi-line", async () => {
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "t2",
      toolName: "tmux_command",
      input: {
        command: "send-keys",
        args: ["session:0", "echo a\necho b"],
      },
    });

    assert.equal(
      output,
      [
        "tmux_command",
        "command: send-keys",
        "args:",
        '  - "session:0"',
        "  - |",
        "      echo a",
        "      echo b",
      ].join("\n"),
    );
  });

  it("keeps exec_command single-line args compact", async () => {
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "t3",
      toolName: "exec_command",
      input: {
        command: "rg",
        args: ["foo", "src"],
      },
    });

    assert.equal(
      output,
      ["exec_command", 'command: "rg"', 'args: ["foo","src"]'].join("\n"),
    );
  });

  it("appends [unsandboxed] badge when execCommandTool.getSandboxMode returns 'unsandboxed'", async () => {
    // given: a mock execCommandTool whose getSandboxMode reports "unsandboxed"
    const execCommandTool = {
      getSandboxMode: () =>
        /** @type {SandboxMode} */ ({ mode: "unsandboxed" }),
    };

    // when:
    const output = await formatToolUse(
      {
        type: "tool_use",
        toolUseId: "t6",
        toolName: "exec_command",
        input: { command: "rm", args: ["-rf", "tmp"] },
      },
      { execCommandTool },
    );

    // then: the tool-name line carries a yellow " [unsandboxed]" suffix
    const lines = output.split("\n");
    assert.equal(
      lines[0],
      `exec_command${styleText("yellow", " [unsandboxed]")}`,
    );
  });

  it("appends [--additionalArgs] badge when execCommandTool.getSandboxMode returns additional args", async () => {
    // given: a mock execCommandTool whose getSandboxMode reports "unsandboxed"
    const execCommandTool = {
      getSandboxMode: () =>
        /** @type {SandboxMode} */ ({
          mode: "sandbox",
          additionalArgs: ["--one", "--two"],
        }),
    };

    // when:
    const output = await formatToolUse(
      {
        type: "tool_use",
        toolUseId: "t6",
        toolName: "exec_command",
        input: { command: "rm", args: ["-rf", "tmp"] },
      },
      { execCommandTool },
    );

    // then:
    const lines = output.split("\n");
    assert.equal(
      lines[0],
      `exec_command${styleText("yellow", " [--one --two]")}`,
    );
  });

  it("omits the [unsandboxed] badge when execCommandTool is not provided", async () => {
    // given: formatToolUse is called without an execCommandTool option

    // when:
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "t7",
      toolName: "exec_command",
      input: { command: "ls", args: ["-la"] },
    });

    // then: the tool-name line is rendered plain
    assert.ok(!output.includes("[unsandboxed]"));
    assert.equal(output.split("\n")[0], "exec_command");
  });

  it("omits the [unsandboxed] badge when getSandboxMode returns 'sandbox'", async () => {
    // given: a mock execCommandTool whose getSandboxMode reports "sandbox"
    const execCommandTool = {
      getSandboxMode: () => /** @type {SandboxMode} */ ({ mode: "sandbox" }),
    };

    // when:
    const output = await formatToolUse(
      {
        type: "tool_use",
        toolUseId: "t8",
        toolName: "exec_command",
        input: { command: "rg", args: ["foo", "src"] },
      },
      { execCommandTool },
    );

    // then: the tool-name line is rendered plain (no [unsandboxed])
    assert.ok(!output.includes("[unsandboxed]"));
    assert.equal(output.split("\n")[0], "exec_command");
  });
});

describe("formatToolUse (patch_file)", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  /** @type {(() => Promise<void>)[]} */
  const cleanups = [];

  const generateRandomString = () => Math.random().toString(36).substring(2);

  /**
   * @param {string[]} lines
   * @returns {Promise<string>}
   */
  const writeTmp = async (lines) => {
    const tmpFilePath = `tmp/cliFormatterTest-${generateRandomString()}.txt`;
    await fs.mkdir("tmp", { recursive: true });
    await fs.writeFile(tmpFilePath, lines.join("\n"));
    cleanups.push(() => fs.unlink(tmpFilePath));
    return tmpFilePath;
  };

  afterEach(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      await cleanup();
    }
    cleanups.length = 0;
  });

  it("renders a replace block with original lines as removals and body as additions", async () => {
    // given:
    const tmpFilePath = await writeTmp([
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
    ]);
    const patch = [
      `REPLACE abc 3:${lineHash("charlie")}-4:${lineHash("delta")}`,
      "first new",
      "second new",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t4",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then:
    assert.ok(
      output.startsWith(
        `patch_file\npath: ${JSON.stringify(tmpFilePath)}\npatch:\n`,
      ),
    );
    assert.equal(
      stripAnsi(output),
      [
        "patch_file",
        `path: ${JSON.stringify(tmpFilePath)}`,
        "patch:",
        `REPLACE abc 3:${lineHash("charlie")}-4:${lineHash("delta")}`,
        "- charlie",
        "- delta",
        "+ first new",
        "+ second new",
      ].join("\n"),
    );
    assert.ok(output.includes(styleText("green", "+ first new")));
  });

  it("escapes controls in both original and submitted patch lines", async () => {
    // given:
    const original = `\toriginal${ESC}[2J`;
    const filePath = await writeTmp([original]);
    const patch = [
      `REPLACE abc 1:${lineHash(original)}`,
      `\treplacement${ESC}[K`,
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "patch",
      toolName: "patch_file",
      input: { filePath, patch },
    });

    // then:
    assert.ok(stripAnsi(output).includes("\n- \toriginal\\u001b[2J"));
    assert.ok(stripAnsi(output).includes("\n+ \treplacement\\u001b[K"));
  });

  it("renders multiple blocks including a multi-line insert", async () => {
    // given:
    const tmpFilePath = await writeTmp(["one", "two", "three", "four", "five"]);
    const patch = [
      `REPLACE a1a 1:${lineHash("one")}-1:${lineHash("one")}`,
      "first new",
      `INSERT_AFTER a1a 5:${lineHash("five")}`,
      "appended A",
      "appended B",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t5",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then: every body line of the insert is prefixed with "+ ".
    const stripped = stripAnsi(output);
    assert.ok(
      stripped.includes(
        `REPLACE a1a 1:${lineHash("one")}-1:${lineHash("one")}\n- one\n+ first new`,
      ),
    );
    assert.ok(
      stripped.includes(
        `INSERT_AFTER a1a 5:${lineHash("five")}\n+ appended A\n+ appended B`,
      ),
    );
  });

  it("renders unchanged lines inside a replace range as context (no -/+)", async () => {
    // given:
    const tmpFilePath = await writeTmp([
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
    ]);
    // Replace 1-5 but only line 3 ("charlie") actually changes; the
    // first/last two lines round-trip unchanged.
    const patch = [
      `REPLACE abc 1:${lineHash("alpha")}-5:${lineHash("echo")}`,
      "alpha",
      "bravo",
      "CHARLIE",
      "delta",
      "echo",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t12",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then: only the changed line shows -/+; the rest are context "  ".
    assert.equal(
      stripAnsi(output),
      [
        "patch_file",
        `path: ${JSON.stringify(tmpFilePath)}`,
        "patch:",
        `REPLACE abc 1:${lineHash("alpha")}-5:${lineHash("echo")}`,
        "  alpha",
        "  bravo",
        "- charlie",
        "+ CHARLIE",
        "  delta",
        "  echo",
      ].join("\n"),
    );
  });

  it("renders a no-op replace as all context lines", async () => {
    // given: body matches the original range exactly.
    const tmpFilePath = await writeTmp(["one", "two", "three"]);
    const patch = [
      `REPLACE abc 1:${lineHash("one")}-3:${lineHash("three")}`,
      "one",
      "two",
      "three",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t13",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then:
    assert.equal(
      stripAnsi(output),
      [
        "patch_file",
        `path: ${JSON.stringify(tmpFilePath)}`,
        "patch:",
        `REPLACE abc 1:${lineHash("one")}-3:${lineHash("three")}`,
        "  one",
        "  two",
        "  three",
      ].join("\n"),
    );
  });

  it("renders a deletion (empty body) as a removal-only block", async () => {
    // given:
    const tmpFilePath = await writeTmp(["keep", "drop me", "keep too"]);
    const patch = [
      `REPLACE a2a 2:${lineHash("drop me")}-2:${lineHash("drop me")}`,
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t6",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then:
    assert.equal(
      stripAnsi(output),
      [
        "patch_file",
        `path: ${JSON.stringify(tmpFilePath)}`,
        "patch:",
        `REPLACE a2a 2:${lineHash("drop me")}-2:${lineHash("drop me")}`,
        "- drop me",
      ].join("\n"),
    );
  });

  it("renders empty or undefined patch as a blank patch section", async () => {
    // when/then: both inputs collapse to "" before reaching the renderer.
    for (const patch of ["", undefined]) {
      const output = await formatPatch({
        type: "tool_use",
        toolUseId: "t7",
        toolName: "patch_file",
        input: { filePath: "empty.txt", patch },
      });
      assert.equal(output, 'patch_file\npath: "empty.txt"\npatch:\n');
    }
  });

  it("renders a replace block targeting a blank line", async () => {
    // given: line 2 is blank; hash of "" is "00".
    const tmpFilePath = await writeTmp(["alpha", "", "charlie"]);
    const patch = [
      `REPLACE abc 2:${lineHash("")}-2:${lineHash("")}`,
      "bravo",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t14",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then: the original blank line shows as a "- " removal, body as "+".
    assert.equal(
      stripAnsi(output),
      [
        "patch_file",
        `path: ${JSON.stringify(tmpFilePath)}`,
        "patch:",
        `REPLACE abc 2:${lineHash("")}-2:${lineHash("")}`,
        "- ",
        "+ bravo",
      ].join("\n"),
    );
  });

  it("renders hash values in the header", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "old line", "charlie"]);
    const patch = [
      `REPLACE abc 2:${lineHash("old line")}-2:${lineHash("old line")}`,
      "new",
    ].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t9",
      toolName: "patch_file",
      input: { filePath: tmpFilePath, patch },
    });

    // then:
    const stripped = stripAnsi(output);
    const header = `REPLACE abc 2:${lineHash("old line")}-2:${lineHash("old line")}`;
    assert.ok(stripped.includes(header));
    assert.ok(stripped.includes("- old line"));
    assert.ok(stripped.includes("+ new"));
    // Header lines pass through styleText("cyan", ...) which is TTY-aware,
    // so we just verify the formatter wraps it the same way.
    const headerStyled = styleText("cyan", header);
    assert.ok(output.includes(headerStyled));
  });

  it("renders the patch body without color when the file cannot be read", async () => {
    // given:
    const patch = [
      `REPLACE abc 3:${lineHash("anything")}-4:${lineHash("anything2")}`,
      "| first new",
      `\tsecond new${ESC}[K`,
    ].join("\r\n");

    // when: filePath does not exist on disk
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t10",
      toolName: "patch_file",
      input: { filePath: "does/not/exist.mjs", patch },
    });

    // then: shows the submitted patch without original lines or diff colors
    assert.equal(
      output,
      [
        "patch_file",
        'path: "does/not/exist.mjs"',
        "patch:",
        styleText(
          "cyan",
          `REPLACE abc 3:${lineHash("anything")}-4:${lineHash("anything2")}`,
        ),
        "| first new",
        "\tsecond new\\u001b[K",
      ].join("\n"),
    );
  });

  it("renders the patch body without color when the patch fails to parse", async () => {
    // given: patch that fails to parse
    const patch = ["REPLACE abc 1-1", "new"].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t11",
      toolName: "patch_file",
      input: { filePath: "anything.mjs", patch },
    });

    // then:
    assert.equal(
      output,
      [
        "patch_file",
        'path: "anything.mjs"',
        "patch:",
        styleText("cyan", "REPLACE abc 1-1"),
        "new",
      ].join("\n"),
    );
  });

  it("renders the patch body without color when no nonce can be extracted", async () => {
    // given: patch contains no "REPLACE ..." or "INSERT ..." header at all.
    const patch = ["plain text", "with no markers"].join("\n");

    // when:
    const output = await formatPatch({
      type: "tool_use",
      toolUseId: "t15",
      toolName: "patch_file",
      input: { filePath: "anything.mjs", patch },
    });

    // then:
    assert.equal(
      output,
      [
        "patch_file",
        'path: "anything.mjs"',
        "patch:",
        "plain text",
        "with no markers",
      ].join("\n"),
    );
  });

  it("renders the before-diff from the execution-time cache even after the file is overwritten", async () => {
    // given: the tool impl runs first, freezing a before-snapshot, and the
    // file on disk now holds the new content.
    const tmpFilePath = await writeTmp(["alpha", "bravo", "charlie"]);
    const tool = createPatchFileTool("zzz", {
      fileAccess: createFileAccess(),
      canReadPreview: () => true,
    });
    const patch = [
      `REPLACE zzz 2:${lineHash("bravo")}-2:${lineHash("bravo")}`,
      "BRAVO!",
    ].join("\n");
    const input = { filePath: tmpFilePath, patch };
    const result = await tool.impl(input);
    assert.equal(result, `Patched file: ${tmpFilePath}`);

    // when: format the same input; disk already says "BRAVO!".
    const output = await formatPatch(
      {
        type: "tool_use",
        toolUseId: "tcache",
        toolName: "patch_file",
        input,
      },
      tool.readPreview,
    );

    // then: the removed line reflects the cached original "bravo", not disk.
    assert.ok(stripAnsi(output).includes("\n- bravo\n+ BRAVO!"));
  });
});

describe("formatToolUse (read_file)", () => {
  it("renders filePath alone when no offset/limit set", async () => {
    // when:
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "r1",
      toolName: "read_file",
      input: { filePath: "src/app.mjs" },
    });

    // then:
    assert.equal(output, 'read_file\nfilePath: "src/app.mjs"');
  });

  it("includes offset and limit when provided", async () => {
    // given:
    const input = { filePath: "src/app.mjs", offset: 10, limit: 50 };

    // when:
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "r2",
      toolName: "read_file",
      input,
    });

    // then:
    assert.equal(
      output,
      ["read_file", 'filePath: "src/app.mjs"', "offset: 10", "limit: 50"].join(
        "\n",
      ),
    );
  });
});

describe("printMessage", () => {
  it("prints the submitted patch on timeout alongside the other tool previews", async (t) => {
    // given:
    const log = t.mock.method(console, "log", () => {});
    const hash = lineHash("original");
    const header = `REPLACE abc 1:${hash}-1:${hash}`;

    // when:
    const patchPreviewTimedOut = await printMessage(
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            toolUseId: "slow",
            toolName: "patch_file",
            input: { filePath: "slow.txt", patch: `${header}\nslow change` },
          },
          {
            type: "tool_use",
            toolUseId: "fast",
            toolName: "patch_file",
            input: { filePath: "fast.txt", patch: `${header}\nfast change` },
          },
        ],
      },
      {
        async readPatchPreview({ filePath }) {
          if (filePath === "slow.txt") throw new PatchPreviewTimeoutError();
          return ["original"];
        },
      },
    );

    // then:
    assert.equal(patchPreviewTimedOut, true);
    assert.deepEqual(
      log.mock.calls.map(({ arguments: args }) => stripAnsi(args.join(" "))),
      [
        "\nTool use #1:",
        [
          "Warning: Patch diff timed out; showing the submitted patch only.",
          "patch_file",
          'path: "slow.txt"',
          "patch:",
          header,
          "slow change",
        ].join("\n"),
        "\nTool use #2:",
        [
          "patch_file",
          'path: "fast.txt"',
          "patch:",
          header,
          "- original",
          "+ fast change",
        ].join("\n"),
      ],
    );
  });
});

describe("formatToolResult (text output)", () => {
  it("normalizes CRLF and bare CR in non-command results", () => {
    // given:
    const text = "first\r\nsecond\rthird\n";

    // when:
    const output = formatToolResult({
      type: "tool_result",
      toolUseId: "w1",
      toolName: "web_fetch",
      content: [{ type: "text", text }],
      isError: false,
    });

    // then:
    assert.equal(output, "first\nsecond\nthird\n");
  });

  for (const toolName of ["exec_command", "tmux_command"]) {
    it(`normalizes line breaks and preserves tabs in ${toolName} output while escaping other controls`, () => {
      // given:
      const toolResult = /** @type {MessageContentToolResult} */ ({
        type: "tool_result",
        toolUseId: "e1",
        toolName,
        content: [
          {
            type: "text",
            text: `<stdout>\nname\tvalue\r\n</stdout>\n\n<stderr>\n10%\r100%\twarn${ESC}[K\n</stderr>`,
          },
        ],
        isError: false,
      });

      // when:
      const output = formatToolResult(toolResult);

      // then:
      assert.equal(
        stripAnsi(output),
        "<stdout>\nname\tvalue\n</stdout>\n\n<stderr>\n10%\n100%\twarn\\u001b[K\n</stderr>",
      );
    });
  }
});

describe("formatToolResult (read_file)", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  it("returns gray summary of read_file output", async () => {
    // given:
    const toolResult = /** @type {MessageContentToolResult} */ ({
      type: "tool_result",
      toolUseId: "r1",
      toolName: "read_file",
      content: [
        {
          type: "text",
          text: "1:a3|function hello() {\n2:b7|  return 42;\n3:c1|}",
        },
      ],
      isError: false,
    });

    // when:
    const output = formatToolResult(toolResult);

    // then:
    assert.equal(output, styleText("gray", "(read_file output: 3 lines)"));
  });
});

describe("formatToolUse (read_image)", () => {
  it("renders the filePath", async () => {
    // when:
    const output = await formatToolUse({
      type: "tool_use",
      toolUseId: "i1",
      toolName: "read_image",
      input: { filePath: "/tmp/diagram.png" },
    });

    // then:
    assert.equal(output, 'read_image\nfilePath: "/tmp/diagram.png"');
  });
});

describe("formatToolResult (read_image)", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  it("returns a summary instead of the base64 payload", () => {
    // given:
    const toolResult = /** @type {MessageContentToolResult} */ ({
      type: "tool_result",
      toolUseId: "i1",
      toolName: "read_image",
      content: [
        {
          type: "image",
          data: Buffer.alloc(12_000).toString("base64"),
          mimeType: "image/png",
        },
      ],
      isError: false,
    });

    // when:
    const output = formatToolResult(toolResult);

    // then:
    assert.equal(output, styleText("gray", "(read_image: image/png, 12 KB)"));
    assert.ok(!output.includes("base64"));
  });
});

describe("formatProviderTokenUsage", () => {
  it("omits verbose Codex fields and nested values while retaining token details", () => {
    // given:
    const usage = /** @type {any} */ ({
      input_tokens: 2051,
      output_tokens: 20,
      total_tokens: 2071,
      input_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: 0,
        nested: { id: "nested-detail-id" },
      },
      output_tokens_details: {
        reasoning_tokens: 0,
        items: ["nested-output-item"],
      },
      attribution: { items: [{ id: "large-attribution-id" }] },
      request_fields: { tools: [{ name: "large-tool-definition" }] },
    });

    // when:
    const output = stripAnsi(formatProviderTokenUsage(usage));

    // then:
    assert.equal(
      output,
      [
        "",
        "input_tokens: 2051, output_tokens: 20, total_tokens: 2071",
        "(input_tokens_details) cached_tokens: 0, cache_write_tokens: 0 / (output_tokens_details) reasoning_tokens: 0",
      ].join("\n"),
    );
    assert.ok(!output.includes("large-attribution-id"));
    assert.ok(!output.includes("large-tool-definition"));
    assert.ok(!output.includes("nested-detail-id"));
  });

  it("omits detail groups emptied by filtering and preserves scalar headers", () => {
    // given:
    const usage = /** @type {any} */ ({
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
      status: "completed",
      input_tokens_details: {
        audio_tokens: 1,
        accepted_prediction_tokens: 2,
        rejected_prediction_tokens: 3,
      },
      output_tokens_details: { nested: { reasoning_tokens: 1 } },
    });

    // when:
    const output = stripAnsi(formatProviderTokenUsage(usage));

    // then:
    assert.equal(
      output,
      "\ninput_tokens: 10, output_tokens: 2, total_tokens: 12, status: completed",
    );
  });
});

describe("formatCostSummary", () => {
  it("omits flattened provider metadata from the token breakdown", () => {
    // given:
    const tracker = createCostTracker();
    tracker.recordUsage(
      /** @type {any} */ ({
        input_tokens: 2051,
        input_tokens_details: { cached_tokens: 0 },
        attribution: {
          items: {
            msg_0: { output_tokens: 62 },
            rs_0: { input_tokens: 2, output_tokens: 40 },
          },
        },
        request_fields: { max_output_tokens: 1024 },
      }),
    );
    const summary = tracker.calculateCost();

    // when:
    const output = stripAnsi(formatCostSummary(summary));

    // then:
    assert.ok(output.includes("input_tokens: 2,051"));
    assert.ok(output.includes("input_tokens_details.cached_tokens: 0"));
    assert.ok(!output.includes("attribution"));
    assert.ok(!output.includes("request_fields"));
    assert.equal(
      summary.breakdown["attribution.items.msg_0.output_tokens"].tokens,
      62,
    );
  });
});

describe("formatMarkdownTable", () => {
  /** @type {string | undefined} */
  let prevForceColor;
  before(() => {
    prevForceColor = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
  });
  after(() => {
    if (prevForceColor === undefined) {
      delete process.env.FORCE_COLOR;
    } else {
      process.env.FORCE_COLOR = prevForceColor;
    }
  });

  it("aligns a simple two-column table", () => {
    // given:
    const lines = [
      "| Name | Value |", //
      "|------|-------|", //
      "| foo | bar |", //
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then:
    assert.equal(
      result,
      [
        "| Name   | Value   |",
        "| ------ | ------- |",
        "| foo    | bar     |",
      ].join("\n"),
    );
  });

  it("handles rows without leading/trailing pipes", () => {
    // given:
    const lines = [
      "a | b", //
      "---|---",
      "x | y",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then:
    assert.equal(
      result,
      [
        "| a   | b   |", // keep format
        "| --- | --- |",
        "| x   | y   |",
      ].join("\n"),
    );
  });

  it("aligns columns with CJK full-width characters", () => {
    // given:
    const lines = [
      "| 名前 | 値 |", // keep format
      "|------|----|",
      "| あ | 100 |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: "名前" = width 4, "値" = width 2, "------" = width 6
    assert.equal(
      result,
      [
        "| 名前   | 値   |", // keep format
        "| ------ | ---- |",
        "| あ     | 100  |",
      ].join("\n"),
    );
  });

  it("strips ANSI codes when calculating widths but preserves them in output", () => {
    // given: a cell with ANSI-styled text, target width comes from "-------"(7)
    const styled = styleText("red", "foo");
    const lines = [
      `| ${styled} | bar |`, // keep format
      "|-------|-----|",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: "foo" stripAnsi width = 3, target = 7 -> 4 padding spaces
    const ansiStripped = stripAnsi(result);
    assert.equal(
      ansiStripped,
      [
        "| foo     | bar   |", // keep format
        "| ------- | ----- |",
      ].join("\n"),
    );
  });

  it("handles a single-column table", () => {
    // given:
    const lines = [
      "| Item |", // keep format
      "|------|",
      "| a |",
      "| bb |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then:
    assert.equal(
      result,
      [
        "| Item   |", // keep format
        "| ------ |",
        "| a      |",
        "| bb     |",
      ].join("\n"),
    );
  });

  it("preserves empty cells", () => {
    // given:
    const lines = [
      "| A | B | C |", // keep format
      "|---|---|---|",
      "| x | | z |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: empty cell fills to column width with spaces
    assert.equal(
      result,
      [
        "| A   | B   | C   |",
        "| --- | --- | --- |",
        "| x   |     | z   |",
      ].join("\n"),
    );
  });

  it("respects escaped pipes inside cells", () => {
    // given: escaped pipe \|
    const lines = [
      "| Col1 | Col2 |", // keep format
      "|------|------|",
      "| a \\| b | c |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: `a | b` is one cell (escaped pipe preserved and unescaped)
    assert.equal(
      result,
      [
        "| Col1   | Col2   |",
        "| ------ | ------ |",
        "| a | b  | c      |",
      ].join("\n"),
    );
  });

  it("returns empty string for empty input", () => {
    assert.equal(formatMarkdownTable([]), "");
  });

  it("handles tables with varying column counts (best-effort)", () => {
    // given: row 2 has fewer columns
    const lines = [
      "| A | B | C |", // keep format
      "| D | E |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: pads to max column count
    assert.equal(
      result,
      [
        "| A | B | C |", // keep format
        "| D | E |   |",
      ].join("\n"),
    );
  });

  it("aligns columns with emoji (display width 2)", () => {
    // given: emoji like 🎉 and 🚀 have display width 2
    const lines = [
      "| Emoji | Desc |", // keep format
      "|-------|------|",
      "| 🎉 | party |",
      "| 🚀 | rocket |",
    ];

    // when:
    const result = formatMarkdownTable(lines);

    // then: emoji cells padded to width 6 (separator "------" = 6)
    assert.equal(
      result,
      [
        "| Emoji   | Desc   |", // keep format
        "| ------- | ------ |",
        "| 🎉      | party  |",
        "| 🚀      | rocket |",
      ].join("\n"),
    );
  });

  it("wraps long cells when table exceeds maxWidth", () => {
    // given:
    const lines = [
      "| Name | Description |",
      "|------|-------------|",
      "| foo  | abcdefghijklmnop |",
    ];

    // when:
    const result = formatMarkdownTable(lines, 24);

    // then: long cell wraps to next visual line; all lines ≤ 24 chars
    assert.equal(
      result,
      [
        "| Name  | Description  |",
        "| ----- | ------------ |",
        "| foo   | abcdefghijkl |",
        "|       | mnop         |",
      ].join("\n"),
    );
  });

  it("wraps cells and aligns multi-line rows", () => {
    // given:
    const lines = [
      "| Short | A very long cell content |",
      "|-------|--------------------------|",
      "| x     | abcdefghijklmnopqrstuvw |",
    ];

    // when:
    const result = formatMarkdownTable(lines, 30);

    // then: header wraps; separator regenerates to fit; data wraps
    assert.equal(
      result,
      [
        "| Short  | A very long cell  |",
        "|        | content           |",
        "| ------ | ----------------- |",
        "| x      | abcdefghijklmnopq |",
        "|        | rstuvw            |",
      ].join("\n"),
    );
  });

  it("preserves ANSI codes across wrapped lines", () => {
    // given:
    const styled = styleText("red", "abcdefghijklmnopqrst");
    const lines = [`| ${styled} |`, "|--------------------|"];

    // when:
    const result = formatMarkdownTable(lines, 18);

    // then: ANSI codes preserved; stripped output matches expected layout
    assert.ok(result.includes("\x1b["), "ANSI codes should be preserved");
    assert.equal(
      stripAnsi(result),
      [
        "| abcdefghijklmn |", // keep format
        "| opqrst         |",
        "| -------------- |",
      ].join("\n"),
    );
  });

  it("wraps CJK wide characters correctly", () => {
    // given:
    const lines = [
      "| 名前 | 説明文は長い文字列です |",
      "|------|------------------------|",
      "| あ   | あいうえおかきくけこ |",
    ];

    // when:
    const result = formatMarkdownTable(lines, 30);

    // then: CJK chars counted as width 2; wraps within maxWidth
    assert.equal(
      result,
      [
        "| 名前  | 説明文は長い文字列 |",
        "|       | です               |",
        "| ----- | ------------------ |",
        "| あ    | あいうえおかきくけ |",
        "|       | こ                 |",
      ].join("\n"),
    );
  });

  it("handles maxWidth too small to fit (falls back to natural widths)", () => {
    // given:
    const lines = [
      "| A | B | C |", // keep format
      "|---|---|---|",
      "| 1 | 2 | 3 |",
    ];

    // when: maxWidth=10 is too small for 3 columns (min 3 each + gutters)
    const result = formatMarkdownTable(lines, 10);

    // then: falls back to natural widths (overflow allowed, no crash)
    assert.equal(
      result,
      [
        "| A   | B   | C   |",
        "| --- | --- | --- |",
        "| 1   | 2   | 3   |",
      ].join("\n"),
    );
  });
});

/**
 * @param {import("../model").MessageContentToolUse} toolUse
 * @param {ReturnType<typeof createPatchFileTool>["readPreview"]} [readPreview]
 */
function formatPatch(
  toolUse,
  readPreview = createPatchFileTool(undefined, {
    fileAccess: createFileAccess(),
    canReadPreview: () => true,
  }).readPreview,
) {
  return formatToolUse(toolUse, { readPatchPreview: readPreview });
}
