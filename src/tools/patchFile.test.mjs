import assert from "node:assert";
import fs from "node:fs/promises";
import { afterEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createFileAccess } from "../fileAccess.mjs";
import { lineHash } from "../utils/lineHash.mjs";
import {
  collectPatchLineRanges,
  createPatchFileTool,
  PatchPreviewTimeoutError,
  parseBlocks,
  renderPatchBlock,
} from "./patchFile.mjs";

describe("patchFileTool", () => {
  const patchFileTool = createPatchFileTool("012", {
    fileAccess: createFileAccess(),
    canReadPreview: () => true,
  });

  /** @type {(() => Promise<void>)[]} */
  const cleanups = [];

  const generateRandomString = () => Math.random().toString(36).substring(2);

  /**
   * @param {string} content
   * @returns {Promise<string>}
   */
  const writeTmpRaw = async (content) => {
    const tmpFilePath = `tmp/patchFileTest-${generateRandomString()}.txt`;
    await fs.mkdir("tmp", { recursive: true });
    await fs.writeFile(tmpFilePath, content, "utf8");
    cleanups.push(() => fs.unlink(tmpFilePath));
    return tmpFilePath;
  };

  /**
   * @param {string[]} lines
   * @returns {Promise<string>}
   */
  const writeTmp = (lines) => writeTmpRaw(lines.join("\n"));

  const CRLF_CONTENT = "alpha\r\nbravo\r\ncharlie\r\n";

  afterEach(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      await cleanup();
    }
    cleanups.length = 0;
  });

  // --- 操作成功 (6 tests) ---

  it("replaces line ranges across multiple blocks", async () => {
    // given:
    const tmpFilePath = await writeTmp([
      "Hello World",
      "This is a test file content 1.",
      "This is a test file content 2.",
      "This is a test file content 3.",
    ]);

    // when:
    const patch = [
      `REPLACE 012 1:${lineHash("Hello World")}-1:${lineHash("Hello World")}`,
      "Hello Universe",
      `REPLACE 012 3:${lineHash("This is a test file content 2.")}-4:${lineHash("This is a test file content 3.")}`,
      "This is a test file content updated 2.",
      "This is a test file content updated 3.",
    ].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(
      patchedContent,
      [
        "Hello Universe",
        "This is a test file content 1.",
        "This is a test file content updated 2.",
        "This is a test file content updated 3.",
      ].join("\n"),
    );
  });

  it("deletes lines with empty body replace", async () => {
    // given:
    const tmpFilePath = await writeTmp([
      "Hello World",
      "drop me",
      "drop me too",
      "keep me",
    ]);

    // when: deletion = header immediately followed by next header (no body lines)
    const patch = [
      `REPLACE 012 2:${lineHash("drop me")}-3:${lineHash("drop me too")}`,
      `REPLACE 012 4:${lineHash("keep me")}-4:${lineHash("keep me")}`,
      "keep me",
    ].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(patchedContent, ["Hello World", "keep me"].join("\n"));
  });

  it("inserts content after a line with N:hash+", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "bravo", "delta"]);

    // when: insert "charlie" after line 2
    const patch = [`INSERT_AFTER 012 2:${lineHash("bravo")}`, "charlie"].join(
      "\n",
    );
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(
      patchedContent,
      ["alpha", "bravo", "charlie", "delta"].join("\n"),
    );
  });

  it("prepends and appends with 0+ and N:hash+ (including empty file)", async () => {
    // Sub-case 1: prepend/append on non-empty file
    // given:
    const tmpFilePath1 = await writeTmp(["middle"]);

    // when:
    const patch1 = [
      "INSERT_AFTER 012 0",
      "top",
      `INSERT_AFTER 012 1:${lineHash("middle")}`,
      "bottom",
    ].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });

    // then:
    assert.equal(result1, `Patched file: ${tmpFilePath1}`);
    const patchedContent1 = await fs.readFile(tmpFilePath1, "utf8");
    assert.equal(patchedContent1, ["top", "middle", "bottom"].join("\n"));

    // Sub-case 2: insert into empty file with 0+ — no spurious trailing newline
    // given: an empty file (read_file would report 0 lines).
    const tmpFilePath2 = `tmp/patchFileTest-${generateRandomString()}.txt`;
    await fs.mkdir("tmp", { recursive: true });
    await fs.writeFile(tmpFilePath2, "");
    cleanups.push(() => fs.unlink(tmpFilePath2));

    // when:
    const patch2 = ["INSERT_AFTER 012 0", "new content"].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath2,
      patch: patch2,
    });

    // then:
    assert.equal(result2, `Patched file: ${tmpFilePath2}`);
    const patchedContent2 = await fs.readFile(tmpFilePath2, "utf8");
    assert.equal(patchedContent2, "new content");
  });

  it("replaces a single line using N:hash shorthand", async () => {
    // given:
    const tmpFilePath = await writeTmp(["one", "two", "three"]);

    // when: shorthand "2:hash" means replace just line 2
    const patch = [`REPLACE 012 2:${lineHash("two")}`, "TWO"].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(patchedContent, ["one", "TWO", "three"].join("\n"));
  });

  it("uses original line numbers across blocks that change line count", async () => {
    // given:
    const tmpFilePath = await writeTmp(["one", "two", "three", "four", "five"]);

    // when: line numbers refer to ORIGINAL file even though block 1 changes line count
    const patch = [
      `REPLACE 012 1:${lineHash("one")}-1:${lineHash("one")}`,
      "ONE",
      "TWO",
      `REPLACE 012 5:${lineHash("five")}-5:${lineHash("five")}`,
      "FIVE",
    ].join("\n");
    await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(
      patchedContent,
      ["ONE", "TWO", "two", "three", "four", "FIVE"].join("\n"),
    );
  });

  // --- ファイル状態 (1 test) ---

  it("preserves or omits trailing newline matching original", async () => {
    // Sub-case 1: original has trailing newline → preserved
    // given:
    const tmpFilePath1 = `tmp/patchFileTest-${generateRandomString()}.txt`;
    await fs.writeFile(tmpFilePath1, "alpha\nbravo\n");
    cleanups.push(() => fs.unlink(tmpFilePath1));

    // when:
    const patch1 = [
      `REPLACE 012 1:${lineHash("alpha")}-1:${lineHash("alpha")}`,
      "ALPHA",
    ].join("\n");
    await patchFileTool.impl({ filePath: tmpFilePath1, patch: patch1 });

    // then:
    const patchedContent1 = await fs.readFile(tmpFilePath1, "utf8");
    assert.equal(patchedContent1, "ALPHA\nbravo\n");

    // Sub-case 2: original lacks trailing newline → not introduced
    // given:
    const tmpFilePath2 = `tmp/patchFileTest-${generateRandomString()}.txt`;
    await fs.writeFile(tmpFilePath2, "alpha\nbravo");
    cleanups.push(() => fs.unlink(tmpFilePath2));

    // when:
    const patch2 = [
      `REPLACE 012 2:${lineHash("bravo")}-2:${lineHash("bravo")}`,
      "BRAVO",
    ].join("\n");
    await patchFileTool.impl({ filePath: tmpFilePath2, patch: patch2 });

    // then:
    const patchedContent2 = await fs.readFile(tmpFilePath2, "utf8");
    assert.equal(patchedContent2, "alpha\nBRAVO");
  });

  // --- ハッシュ検証成功 (1 test) ---

  it("hash verification passes for various content types", async () => {
    // Sub-case 1: indented code line
    // given:
    const tmpFilePath1 = await writeTmp([
      "  export function foo() {",
      "    return 1;",
      "  }",
    ]);

    // when:
    const patch1 = [
      `REPLACE 012 2:${lineHash("    return 1;")}-2:${lineHash("    return 1;")}`,
      "    return 42;",
    ].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });

    // then:
    assert.equal(result1, `Patched file: ${tmpFilePath1}`);
    const patchedContent1 = await fs.readFile(tmpFilePath1, "utf8");
    assert.equal(
      patchedContent1,
      ["  export function foo() {", "    return 42;", "  }"].join("\n"),
    );

    // Sub-case 2: blank/whitespace-only lines
    for (const middle of ["", "   "]) {
      const tmpFilePath = await writeTmp(["alpha", middle, "charlie"]);

      const patch = [
        `REPLACE 012 2:${lineHash(middle)}-2:${lineHash(middle)}`,
        "bravo",
      ].join("\n");
      const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

      assert.equal(result, `Patched file: ${tmpFilePath}`);
      const patchedContent = await fs.readFile(tmpFilePath, "utf8");
      assert.equal(patchedContent, ["alpha", "bravo", "charlie"].join("\n"));
    }
  });

  // --- ハッシュ検証失敗 (2 tests) ---

  it("rejects replace when hash does not match (start or end)", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "bravo", "charlie"]);

    // Sub-case 1: start hash mismatch
    const patch1 = [
      `REPLACE 012 2:${lineHash("alpha")}-2:${lineHash("alpha")}`,
      "new",
    ].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath,
      patch: patch1,
    });
    assert.ok(result1 instanceof Error);
    assert.match(result1.message, /Hash verification failed at line 2/);

    // Sub-case 2: end hash mismatch (start hash correct)
    const patch2 = [
      `REPLACE 012 2:${lineHash("bravo")}-3:${lineHash("alpha")}`,
      "new",
    ].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath,
      patch: patch2,
    });
    assert.ok(result2 instanceof Error);
    assert.match(result2.message, /Hash verification failed at line 3/);
  });

  it("rejects insert when afterHash does not match", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "bravo"]);

    // when: insert after line 1 but hash is wrong
    const patch = [`INSERT_AFTER 012 1:${lineHash("bravo")}`, "inserted"].join(
      "\n",
    );
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /Hash verification failed at line 1/);
  });

  // --- 競合検出 (2 tests) ---

  it("rejects overlapping replace ranges", async () => {
    // given:
    const tmpFilePath = await writeTmp(["a", "b", "c", "d", "e"]);

    // when:
    const patch = [
      `REPLACE 012 1:${lineHash("a")}-3:${lineHash("c")}`,
      "X",
      `REPLACE 012 3:${lineHash("c")}-5:${lineHash("e")}`,
      "Y",
    ].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /overlap/);
  });

  it("rejects insert inside replace range but allows at boundary", async () => {
    // given:
    const tmpFilePath1 = await writeTmp(["a", "b", "c", "d", "e"]);
    const tmpFilePath2 = await writeTmp(["a", "b", "c"]);
    const tmpFilePath3 = await writeTmp(["a", "b", "c"]);

    // Sub-case 1: insert inside replace range → rejected
    const patch1 = [
      `REPLACE 012 1:${lineHash("a")}-3:${lineHash("c")}`,
      "X",
      `INSERT_AFTER 012 2:${lineHash("b")}`,
      "Y",
    ].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });
    assert.ok(result1 instanceof Error);
    assert.match(result1.message, /falls inside replace/);

    // Sub-case 2: insert at boundary (after end) → allowed
    const patch2 = [
      `REPLACE 012 1:${lineHash("a")}-3:${lineHash("c")}`,
      "X",
      `INSERT_AFTER 012 3:${lineHash("c")}`,
      "Y",
    ].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath2,
      patch: patch2,
    });
    assert.equal(result2, `Patched file: ${tmpFilePath2}`);
    const patchedContent2 = await fs.readFile(tmpFilePath2, "utf8");
    assert.equal(patchedContent2, ["X", "Y"].join("\n"));

    // Sub-case 3: insert at boundary (before start) → allowed
    const patch3 = [
      "INSERT_AFTER 012 0",
      "Y",
      `REPLACE 012 1:${lineHash("a")}-3:${lineHash("c")}`,
      "X",
    ].join("\n");
    const result3 = await patchFileTool.impl({
      filePath: tmpFilePath3,
      patch: patch3,
    });
    assert.equal(result3, `Patched file: ${tmpFilePath3}`);
    const patchedContent3 = await fs.readFile(tmpFilePath3, "utf8");
    assert.equal(patchedContent3, ["Y", "X"].join("\n"));
  });

  // --- 検証エラー (4 tests) ---

  it("rejects replace range extending past end of file (including empty file)", async () => {
    // Sub-case 1: non-empty file, range extends past EOF
    // given:
    const tmpFilePath1 = await writeTmp(["a", "b"]);

    // when:
    const patch1 = [`REPLACE 012 1:${lineHash("a")}-3:ab`, "X"].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });

    // then:
    assert.ok(result1 instanceof Error);
    assert.match(result1.message, /extends past end of file \(2 lines\)/);

    // Sub-case 2: empty file, replace 1-1 (no line 1 exists)
    const tmpFilePath2 = `tmp/patchFileTest-${generateRandomString()}.txt`;
    await fs.mkdir("tmp", { recursive: true });
    await fs.writeFile(tmpFilePath2, "");
    cleanups.push(() => fs.unlink(tmpFilePath2));

    const patch2 = ["REPLACE 012 1:61-1:61", "new"].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath2,
      patch: patch2,
    });

    assert.ok(result2 instanceof Error);
    assert.match(result2.message, /extends past end of file \(0 lines\)/);
  });

  it("rejects insert position outside [0, totalLines]", async () => {
    // given:
    const tmpFilePath = await writeTmp(["a", "b"]);

    // when: insert at 3+ but file only has 2 lines
    const patch = ["INSERT_AFTER 012 3:ab", "X"].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /outside \[0, 2\]/);
  });

  it("rejects invalid replace range (start < 1 or end < start)", async () => {
    // Sub-case 1: start < 1
    // given:
    const tmpFilePath1 = await writeTmp(["a"]);

    // when:
    const patch1 = [`REPLACE 012 0:ab-1:${lineHash("a")}`, "X"].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });

    // then:
    assert.ok(result1 instanceof Error);
    assert.match(result1.message, /start must be >= 1/);

    // Sub-case 2: end < start
    // given:
    const tmpFilePath2 = await writeTmp(["a", "b", "c", "d", "e"]);

    // when:
    const patch2 = [
      `REPLACE 012 5:${lineHash("e")}-3:${lineHash("c")}`,
      "X",
    ].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath2,
      patch: patch2,
    });

    // then:
    assert.ok(result2 instanceof Error);
    assert.match(result2.message, /end \(3\) must be >= start \(5\)/);
  });

  it("rejects insert with empty body", async () => {
    // given:
    const tmpFilePath = await writeTmp(["a", "b"]);

    // when: insert with no body — next header follows immediately
    const patch = [
      `INSERT_AFTER 012 1:${lineHash("a")}`,
      `INSERT_AFTER 012 2:${lineHash("b")}`,
      "X",
    ].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /empty body/);
  });

  // --- パースエラー (1 test) ---

  it("rejects various invalid header formats", async () => {
    // given:
    const tmpFilePath = await writeTmp(["a", "b"]);

    // Sub-case 1: bad arguments (no matching pattern)
    const patch1 = ["REPLACE 012 abc", "nope"].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath,
      patch: patch1,
    });
    assert.ok(result1 instanceof Error);
    assert.match(result1.message, /Invalid replace header arguments/);

    // Sub-case 2: incomplete range
    const patch2 = [`REPLACE 012 2:${lineHash("b")}-`, "X"].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath,
      patch: patch2,
    });
    assert.ok(result2 instanceof Error);
    assert.match(result2.message, /Invalid replace header arguments/);

    // Sub-case 3: end hash mismatch (valid range but wrong hash)
    const patch3 = [`REPLACE 012 1:${lineHash("a")}-2:ab`, "X"].join("\n");
    const result3 = await patchFileTool.impl({
      filePath: tmpFilePath,
      patch: patch3,
    });
    assert.ok(result3 instanceof Error);
    assert.match(result3.message, /Hash verification failed at line 2/);
  });

  // --- 特殊動作 (2 tests) ---

  it("treats body content as literal (preserves $, empty lines)", async () => {
    // Sub-case 1: $ characters treated as literal (no regex substitution)
    // given:
    const tmpFilePath1 = await writeTmp(["Original text here"]);

    // when:
    const patch1 = [
      `REPLACE 012 1:${lineHash("Original text here")}-1:${lineHash("Original text here")}`,
      "$& means match, $1 means first group, $$ means literal dollar",
    ].join("\n");
    const result1 = await patchFileTool.impl({
      filePath: tmpFilePath1,
      patch: patch1,
    });

    // then:
    assert.equal(result1, `Patched file: ${tmpFilePath1}`);
    const patchedContent1 = await fs.readFile(tmpFilePath1, "utf8");
    assert.equal(
      patchedContent1,
      "$& means match, $1 means first group, $$ means literal dollar",
    );

    // Sub-case 2: empty lines within body preserved
    // given:
    const tmpFilePath2 = await writeTmp(["a", "b"]);

    // when: body contains empty lines
    const patch2 = [
      `REPLACE 012 1:${lineHash("a")}-1:${lineHash("a")}`,
      "X",
      "",
      "Z",
      `REPLACE 012 2:${lineHash("b")}-2:${lineHash("b")}`,
      "Y",
    ].join("\n");
    const result2 = await patchFileTool.impl({
      filePath: tmpFilePath2,
      patch: patch2,
    });

    // then:
    assert.equal(result2, `Patched file: ${tmpFilePath2}`);
    const patchedContent2 = await fs.readFile(tmpFilePath2, "utf8");
    assert.equal(patchedContent2, ["X", "", "Z", "Y"].join("\n"));
  });

  it("orders multiple inserts at the same position by source order", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "delta"]);

    // when: two inserts at the same position — first-in-source ends up topmost
    const patch = [
      `INSERT_AFTER 012 1:${lineHash("alpha")}`,
      "bravo",
      `INSERT_AFTER 012 1:${lineHash("alpha")}`,
      "charlie",
    ].join("\n");
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    const patchedContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(
      patchedContent,
      ["alpha", "bravo", "charlie", "delta"].join("\n"),
    );
  });

  // --- 改行コード (2 tests) ---

  it("patches a CRLF file and preserves CRLF line endings", async () => {
    // given:
    const tmpFilePath = await writeTmpRaw(CRLF_CONTENT);
    const patch = [
      `REPLACE 012 2:${lineHash("bravo")}-2:${lineHash("bravo")}`,
      "BRAVO!",
    ].join("\n");

    // when:
    const result = await patchFileTool.impl({ filePath: tmpFilePath, patch });

    // then:
    assert.equal(result, `Patched file: ${tmpFilePath}`);
    assert.equal(
      await fs.readFile(tmpFilePath, "utf8"),
      "alpha\r\nBRAVO!\r\ncharlie\r\n",
    );
  });

  it("previews CRLF lines without trailing carriage returns", async () => {
    // given:
    const tmpFilePath = await writeTmpRaw(CRLF_CONTENT);
    const input = {
      filePath: tmpFilePath,
      patch: `REPLACE 012 2:${lineHash("bravo")}\nBRAVO!`,
    };

    // when:
    const preview = await patchFileTool.readPreview(input);

    // then:
    assert.deepEqual(preview, ["alpha", "bravo", "charlie"]);
  });
});

describe("parseBlocks", () => {
  it("parses replace block with hash", () => {
    // given:
    const patch = ["REPLACE xyz 1:7b-3:20", "new content"].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 1);
    const block =
      /** @type {import("./patchFile").PatchBlock & {op: "replace"}} */ (
        blocks[0]
      );
    assert.equal(block.op, "replace");
    assert.equal(block.start, 1);
    assert.equal(block.end, 3);
    assert.equal(block.startHash, "7b");
    assert.equal(block.endHash, "20");
    assert.deepEqual(block.body, ["new content"]);
  });

  it("parses insert block with hash", () => {
    // given:
    const patch = ["INSERT_AFTER xyz 2:20", "inserted"].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 1);
    const block =
      /** @type {import("./patchFile").PatchBlock & {op: "insert"}} */ (
        blocks[0]
      );
    assert.equal(block.op, "insert");
    assert.equal(block.after, 2);
    assert.equal(block.afterHash, "20");
    assert.deepEqual(block.body, ["inserted"]);
  });

  it("parses insert block with 0+ (no hash)", () => {
    // given:
    const patch = ["INSERT_AFTER xyz 0", "prepended"].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 1);
    const block =
      /** @type {import("./patchFile").PatchBlock & {op: "insert"}} */ (
        blocks[0]
      );
    assert.equal(block.op, "insert");
    assert.equal(block.after, 0);
    assert.equal(block.afterHash, "");
    assert.deepEqual(block.body, ["prepended"]);
  });

  it("parses single line replace shorthand", () => {
    // given:
    const patch = ["REPLACE xyz 5:ab", "new"].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 1);
    const block =
      /** @type {import("./patchFile").PatchBlock & {op: "replace"}} */ (
        blocks[0]
      );
    assert.equal(block.op, "replace");
    assert.equal(block.start, 5);
    assert.equal(block.end, 5);
    assert.equal(block.startHash, "ab");
    assert.equal(block.endHash, "ab");
    assert.deepEqual(block.body, ["new"]);
  });

  it("parses multiple blocks with no separator lines", () => {
    // given:
    const patch = [
      "REPLACE xyz 1:7b-1:7b",
      "first",
      "REPLACE xyz 3:20-3:20",
      "second",
    ].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0].body, ["first"]);
    assert.deepEqual(blocks[1].body, ["second"]);
  });

  it("parses deletion block (empty body at end of patch)", () => {
    // given:
    const patch = "REPLACE xyz 5:ab-5:ab";

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].op, "replace");
    assert.deepEqual(blocks[0].body, []);
  });

  it("parses deletion block (empty body followed by next header)", () => {
    // given:
    const patch = [
      "REPLACE xyz 5:ab-5:ab",
      "INSERT_AFTER xyz 3:cd",
      "new",
    ].join("\n");

    // when:
    const blocks = parseBlocks(patch, "xyz");

    // then:
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0].body, []);
    assert.deepEqual(blocks[1].body, ["new"]);
  });
  it("throws for patch with wrong nonce", () => {
    // given:
    const patch = ["REPLACE abc 1:7b-3:20", "content"].join("\n");

    // when/then:
    assert.throws(() => parseBlocks(patch, "xyz"), /No patch blocks found/);
  });

  it("throws for patch with no headers at all", () => {
    // given:
    const patch = "just some plain text";

    // when/then:
    assert.throws(() => parseBlocks(patch, "xyz"), /No patch blocks found/);
  });
});

describe("collectPatchLineRanges", () => {
  it("collects the union of replace ranges, ignoring inserts", () => {
    // given:
    /** @type {import("./patchFile").PatchBlock[]} */
    const blocks = [
      {
        op: "replace",
        start: 5,
        end: 6,
        startHash: "aa",
        endHash: "bb",
        body: [],
      },
      { op: "insert", after: 10, afterHash: "cc", body: ["x"] },
      {
        op: "replace",
        start: 1,
        end: 2,
        startHash: "dd",
        endHash: "ee",
        body: [],
      },
    ];

    // when:
    const ranges = collectPatchLineRanges(blocks);

    // then: sorted ascending, insert excluded.
    assert.deepEqual(ranges, [
      [1, 2],
      [5, 6],
    ]);
  });

  it("merges overlapping and adjacent ranges", () => {
    // given:
    /** @type {import("./patchFile").PatchBlock[]} */
    const blocks = [
      {
        op: "replace",
        start: 1,
        end: 3,
        startHash: "aa",
        endHash: "bb",
        body: [],
      },
      {
        op: "replace",
        start: 3,
        end: 5,
        startHash: "cc",
        endHash: "dd",
        body: [],
      },
      {
        op: "replace",
        start: 6,
        end: 7,
        startHash: "ee",
        endHash: "ff",
        body: [],
      },
    ];

    // when:
    const ranges = collectPatchLineRanges(blocks);

    // then: 1-3 overlaps 3-5, and 6-7 is adjacent to 5 → all merged.
    assert.deepEqual(ranges, [[1, 7]]);
  });

  it("returns an empty list when there are no replace blocks", () => {
    // given:
    /** @type {import("./patchFile").PatchBlock[]} */
    const blocks = [{ op: "insert", after: 0, afterHash: "", body: ["x"] }];

    // when/then:
    assert.deepEqual(collectPatchLineRanges(blocks), []);
  });
});

describe("renderPatchBlock with sparse original lines", () => {
  it("renders a replace diff from sparse original lines", () => {
    // given: only the touched lines are present in the snapshot.
    /** @type {import("./patchFile").PatchBlock} */
    const block = {
      op: "replace",
      start: 2,
      end: 3,
      startHash: "aa",
      endHash: "bb",
      body: ["NEW"],
    };
    /** @type {import("./patchFile").PatchOriginalLines} */
    const snapshot = { totalLines: 5, lines: { 2: "two", 3: "three" } };

    // when:
    const out = renderPatchBlock(block, snapshot, "xyz");

    // then:
    assert.equal(
      out,
      ["REPLACE xyz 2:aa-3:bb", "- two", "- three", "+ NEW"].join("\n"),
    );
  });

  it("caps the end bound using the snapshot's totalLines", () => {
    // given: block.end (6) exceeds totalLines (5).
    /** @type {import("./patchFile").PatchBlock} */
    const block = {
      op: "replace",
      start: 5,
      end: 6,
      startHash: "aa",
      endHash: "bb",
      body: ["NEW"],
    };
    /** @type {import("./patchFile").PatchOriginalLines} */
    const snapshot = { totalLines: 5, lines: { 5: "five" } };

    // when:
    const out = renderPatchBlock(block, snapshot, "xyz");

    // then: only line 5 is treated as removed.
    assert.equal(out, ["REPLACE xyz 5:aa-6:bb", "- five", "+ NEW"].join("\n"));
  });

  it("still renders from an absolute line array (backward compatible)", () => {
    // given:
    /** @type {import("./patchFile").PatchBlock} */
    const block = {
      op: "replace",
      start: 1,
      end: 1,
      startHash: "aa",
      endHash: "aa",
      body: ["NEW"],
    };

    // when:
    const out = renderPatchBlock(block, ["old", "keep"], "xyz");

    // then:
    assert.equal(out, ["REPLACE xyz 1:aa-1:aa", "- old", "+ NEW"].join("\n"));
  });
});
describe("patch preview snapshots", () => {
  const patchFileTool = createPatchFileTool("012", {
    fileAccess: createFileAccess(),
    canReadPreview: () => true,
  });

  /** @type {(() => Promise<void>)[]} */
  const cleanups = [];

  const generateRandomString = () => Math.random().toString(36).substring(2);

  /**
   * @param {string[]} lines
   * @returns {Promise<string>}
   */
  const writeTmp = async (lines) => {
    const tmpFilePath = `tmp/patchCacheTest-${generateRandomString()}.txt`;
    await fs.mkdir("tmp", { recursive: true });
    await fs.writeFile(tmpFilePath, lines.join("\n"));
    cleanups.push(() => fs.unlink(tmpFilePath));
    return tmpFilePath;
  };

  /**
   * @param {string} filePath
   * @returns {{ filePath: string, patch: string }}
   */
  const replaceOriginal = (filePath) => ({
    filePath,
    patch: `REPLACE 012 1:${lineHash("original")}\nreplacement`,
  });

  afterEach(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      await cleanup();
    }
    cleanups.length = 0;
  });

  it("shows the diff even when resolving the target exceeds the preview timeout", async (t) => {
    // given:
    const filePath = await writeTmp(["original"]);
    const fileAccess = createFileAccess();
    const finishResolution = Promise.withResolvers();
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...fileAccess,
        async resolveToolTarget(input, spec) {
          await finishResolution.promise;
          return fileAccess.resolveToolTarget(input, spec);
        },
      },
      canReadPreview: () => true,
    });
    /** @type {AbortController[]} */
    const deadlines = [];
    t.mock.method(AbortSignal, "timeout", () => {
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });

    // when: time elapses while the path resolution is still pending.
    const preview = tool.readPreview(replaceOriginal(filePath));
    for (const deadline of deadlines) deadline.abort();
    finishResolution.resolve(undefined);

    // then:
    assert.deepEqual(await preview, ["original"]);
  });

  it("uses the execution snapshot if the patch starts during a preview read", async () => {
    // given:
    const filePath = await writeTmp(["original"]);
    const input = replaceOriginal(filePath);
    const fileAccess = createFileAccess();
    const previewReading = Promise.withResolvers();
    const snapshotReading = Promise.withResolvers();
    const finishPreviewRead = Promise.withResolvers();
    const finishSnapshotRead = Promise.withResolvers();
    const writeStarted = Promise.withResolvers();
    const finishWrite = Promise.withResolvers();
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...fileAccess,
        async authorizeRead(target) {
          return {
            source: target.realPath,
            async read(maxBytes) {
              if (maxBytes !== undefined) {
                previewReading.resolve(undefined);
                await finishPreviewRead.promise;
                return Buffer.from("preview read");
              }
              snapshotReading.resolve(undefined);
              await finishSnapshotRead.promise;
              return Buffer.from("original");
            },
          };
        },
        async writeFile(...args) {
          writeStarted.resolve(undefined);
          await finishWrite.promise;
          await fileAccess.writeFile(...args);
        },
      },
      canReadPreview: () => true,
    });

    // when: the preview read finishes before the execution snapshot is ready.
    const preview = tool.readPreview(input);
    await previewReading.promise;
    const execution = tool.impl(input);
    const pending = Symbol();
    try {
      await snapshotReading.promise;
      finishPreviewRead.resolve(undefined);
      await setImmediate();
      const previewBeforeSnapshot = await Promise.race([preview, pending]);
      finishSnapshotRead.resolve(undefined);
      await writeStarted.promise;
      await setImmediate();

      // then: it waits for the snapshot, but not for the write.
      assert.equal(previewBeforeSnapshot, pending);
      assert.deepEqual(await Promise.race([preview, pending]), {
        totalLines: 1,
        lines: { 1: "original" },
      });
    } finally {
      finishWrite.resolve(undefined);
      await execution;
    }
    assert.equal(await execution, `Patched file: ${filePath}`);
  });

  it("times out the preview without interrupting or retrying the execution read", async (t) => {
    // given:
    const filePath = await writeTmp(["original"]);
    const input = replaceOriginal(filePath);
    const previewDeadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => previewDeadline.signal);
    const fileAccess = createFileAccess();
    const fallbackRead = t.mock.method(fileAccess, "readFile");
    const snapshotReading = Promise.withResolvers();
    const finishSnapshotRead = Promise.withResolvers();
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...fileAccess,
        async authorizeRead(target) {
          return {
            source: target.realPath,
            async read() {
              snapshotReading.resolve(undefined);
              await finishSnapshotRead.promise;
              return Buffer.from("original");
            },
          };
        },
      },
      canReadPreview: () => true,
    });

    // when: the preview deadline expires during the capture.
    const execution = tool.impl(input);
    try {
      await snapshotReading.promise;
      const preview = tool.readPreview(input);
      await setImmediate();
      previewDeadline.abort();

      // then: preview failure does not cancel the already running patch.
      await assert.rejects(preview, PatchPreviewTimeoutError);
    } finally {
      finishSnapshotRead.resolve(undefined);
      await execution;
    }
    assert.equal(await execution, `Patched file: ${filePath}`);
    assert.equal(fallbackRead.mock.callCount(), 0);
  });

  it("aborts a local read when the preview deadline expires", async (t) => {
    // given:
    const filePath = await writeTmp(["original"]);
    const previewDeadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => previewDeadline.signal);
    const readStarted = Promise.withResolvers();
    const finishRead = Promise.withResolvers();
    const fileAccess = createFileAccess();
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...fileAccess,
        async authorizeRead(target, canRead, signal) {
          const authorized = await fileAccess.authorizeRead(
            target,
            canRead,
            signal,
          );
          if (!authorized) return authorized;
          return {
            source: authorized.source,
            async read(maxBytes) {
              readStarted.resolve(undefined);
              await finishRead.promise;
              return authorized.read(maxBytes);
            },
          };
        },
      },
      canReadPreview: () => true,
    });
    const input = replaceOriginal(filePath);

    // when: the deadline expires while the local read is pending.
    const preview = tool.readPreview(input);
    await readStarted.promise;
    previewDeadline.abort();
    finishRead.resolve(undefined);

    // then:
    await assert.rejects(preview, PatchPreviewTimeoutError);
    assert.equal(await fs.readFile(filePath, "utf8"), "original");
  });

  for (const { name, failure, message } of [
    {
      name: "fails",
      failure: new Error("Read failed"),
      message: "Read failed",
    },
    {
      name: "detects a changed source",
      message: "File changed before it could be read",
    },
  ]) {
    it(`does not retry or write when the execution read ${name}`, async (t) => {
      // given:
      const filePath = await writeTmp(["original"]);
      const input = replaceOriginal(filePath);
      const fileAccess = createFileAccess();
      const readFile = t.mock.method(fileAccess, "readFile");
      const writeFile = t.mock.method(fileAccess, "writeFile");
      const read = t.mock.fn(async () => {
        if (failure) throw failure;
        return undefined;
      });
      const tool = createPatchFileTool("012", {
        fileAccess: {
          ...fileAccess,
          async authorizeRead(target) {
            return { source: target.realPath, read };
          },
        },
        canReadPreview: () => true,
      });

      // when:
      const result = await tool.impl(input);

      // then: the failed patch leaves no snapshot and preview does not reread.
      assert.ok(result instanceof Error);
      assert.equal(result.message, message);
      assert.equal(await tool.readPreview(input), undefined);
      assert.equal(read.mock.callCount(), 1);
      assert.equal(readFile.mock.callCount(), 0);
      assert.equal(writeFile.mock.callCount(), 0);
    });
  }

  for (const reason of ["permission denied", "authorization error"]) {
    it(`does not wait for the execution read when preview capture was unavailable: ${reason}`, async (t) => {
      // given:
      const filePath = await writeTmp(["original"]);
      const input = replaceOriginal(filePath);
      const fileAccess = createFileAccess();
      const readStarted = Promise.withResolvers();
      const finishRead = Promise.withResolvers();
      const readFile = fileAccess.readFile;
      /** @type {typeof readFile} */
      const gatedRead = async (...args) => {
        readStarted.resolve(undefined);
        await finishRead.promise;
        return readFile(...args);
      };
      const executionRead = t.mock.method(fileAccess, "readFile", gatedRead);
      let canRead = false;
      const tool = createPatchFileTool("012", {
        fileAccess,
        canReadPreview: () => {
          if (!canRead && reason === "authorization error") {
            throw new Error(reason);
          }
          return canRead;
        },
      });

      // when: preview is allowed after execution has started the unshared read.
      const execution = tool.impl(input);
      try {
        assert.equal(
          await Promise.race([readStarted.promise, execution]),
          undefined,
        );
        canRead = true;
        const preview = tool.readPreview(input);
        await setImmediate();

        // then: preview completes without original lines before execution can read the file.
        assert.strictEqual(await Promise.race([preview, Symbol()]), undefined);
      } finally {
        finishRead.resolve(undefined);
        await execution;
      }
      assert.equal(await execution, `Patched file: ${filePath}`);
      assert.equal(await tool.readPreview(input), undefined);
      assert.equal(executionRead.mock.callCount(), 1);
      assert.equal(await fs.readFile(filePath, "utf8"), "replacement");
    });
  }

  it("falls back to the resolved target when preview authorization fails", async (t) => {
    // given:
    const filePath = await writeTmp(["original"]);
    const realPath = await fs.realpath(filePath);
    const input = replaceOriginal(filePath);
    const fileAccess = createFileAccess();
    const readFile = t.mock.method(fileAccess, "readFile");
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...fileAccess,
        async authorizeRead() {
          return undefined;
        },
      },
      canReadPreview: () => true,
    });

    // when: impl resolves the target itself.
    const result = await tool.impl(input);

    // then:
    assert.notEqual(realPath, filePath);
    assert.equal(result, `Patched file: ${filePath}`);
    assert.equal(readFile.mock.callCount(), 1);
    assert.equal(readFile.mock.calls[0].arguments[0], realPath);
  });

  it("applies the patch to the current content rather than the earlier preview", async () => {
    // given:
    const filePath = await writeTmp(["original", "old footer"]);
    const input = replaceOriginal(filePath);
    assert.deepEqual(await patchFileTool.readPreview(input), [
      "original",
      "old footer",
    ]);
    await fs.writeFile(filePath, "original\nupdated footer");

    // when:
    const result = await patchFileTool.impl(input);

    // then:
    assert.equal(result, `Patched file: ${filePath}`);
    assert.equal(
      await fs.readFile(filePath, "utf8"),
      "replacement\nupdated footer",
    );
  });

  for (const prePreview of [false, true]) {
    it(`uses ${prePreview ? 4 : 3} sandbox invocations ${prePreview ? "with" : "without"} a pre-execution preview`, async () => {
      // given:
      const calls = await writeTmp([]);
      const tool = createPatchFileTool("012", {
        fileAccess: createFileAccess({
          command: "sh",
          args: [
            "-c",
            'echo call >> "$1" && shift && exec "$@"',
            "test-wrapper",
            calls,
          ],
        }),
        canReadPreview: () => true,
      });
      const filePath = await writeTmp(["original"]);
      const input = replaceOriginal(filePath);

      // when:
      if (prePreview)
        assert.deepEqual(await tool.readPreview(input), ["original"]);
      const result = await tool.impl(input);
      const snapshot = await tool.readPreview(input);

      // then:
      assert.equal(result, `Patched file: ${filePath}`);
      assert.deepEqual(snapshot, { totalLines: 1, lines: { 1: "original" } });
      assert.equal(
        await fs.readFile(calls, "utf8"),
        "call\n".repeat(prePreview ? 4 : 3),
      );
    });
  }

  it("stores sparse original lines on execution, keyed by input", async () => {
    // given:
    const tmpFilePath = await writeTmp(["alpha", "bravo", "charlie"]);
    const patch = [
      `REPLACE 012 2:${lineHash("bravo")}-2:${lineHash("bravo")}`,
      "BRAVO!",
    ].join("\n");
    const input = { filePath: tmpFilePath, patch };
    let canRead = true;
    const tool = createPatchFileTool("012", {
      fileAccess: createFileAccess(),
      canReadPreview: () => canRead,
    });

    // when:
    await tool.impl(input);

    // then: the original lines hold the pre-write line 2 only, plus total count.
    const snapshot = await tool.readPreview(input);
    assert.deepEqual(snapshot, { totalLines: 3, lines: { 2: "bravo" } });
    assert.deepEqual(await tool.readPreview({ ...input }), [
      "alpha",
      "BRAVO!",
      "charlie",
    ]);
    canRead = false;
    assert.equal(await tool.readPreview(input), undefined);
  });

  it("does not share original lines with a preview authorized for a different source", async () => {
    // given:
    const filePath = await writeTmp(["original"]);
    const input = replaceOriginal(filePath);
    assert.equal(await patchFileTool.impl(input), `Patched file: ${filePath}`);

    // when: a different file is put at the resolved path.
    const oldPath = `${filePath}.old`;
    await fs.rename(filePath, oldPath);
    cleanups.push(() => fs.unlink(oldPath));
    await fs.writeFile(filePath, "new source");

    // then:
    assert.equal(await patchFileTool.readPreview(input), undefined);
  });

  it("finishes preview without original lines when the execution snapshot exceeds the size limit", async () => {
    // given:
    const original = "x".repeat(64 * 1024 + 1);
    const filePath = await writeTmp([original]);
    const input = {
      filePath,
      patch: `REPLACE 012 1:${lineHash(original)}\nshort replacement`,
    };
    const snapshotReading = Promise.withResolvers();
    const finishSnapshotRead = Promise.withResolvers();
    const tool = createPatchFileTool("012", {
      fileAccess: {
        ...createFileAccess(),
        async authorizeRead(target) {
          return {
            source: target.realPath,
            async read(maxBytes) {
              if (maxBytes !== undefined) {
                return Buffer.from("short replacement");
              }
              snapshotReading.resolve(undefined);
              await finishSnapshotRead.promise;
              return Buffer.from(original);
            },
          };
        },
      },
      canReadPreview: () => true,
    });

    // when: the preview starts while the oversized original is being read.
    const execution = tool.impl(input);
    const pending = Symbol();
    try {
      await snapshotReading.promise;
      const preview = tool.readPreview(input);
      await setImmediate();
      const previewBeforeSnapshot = await Promise.race([preview, pending]);
      finishSnapshotRead.resolve(undefined);
      await setImmediate();

      // then: the preview waits for the size check and does not use the edited file.
      assert.equal(previewBeforeSnapshot, pending);
      assert.equal(await Promise.race([preview, pending]), undefined);
    } finally {
      finishSnapshotRead.resolve(undefined);
      await execution;
    }
    assert.equal(await execution, `Patched file: ${filePath}`);
    assert.equal(await tool.readPreview(input), undefined);
  });

  it("evicts the oldest entry once the size limit is exceeded", async () => {
    // given: run more patches than the cache can hold, tracking every input.
    /** @type {{ filePath: string; patch: string }[]} */
    const inputs = [];
    const total = 35; // Exceeds the private 32-entry cache limit.

    // when:
    for (let i = 0; i < total; i++) {
      const tmpFilePath = await writeTmp(["x"]);
      const patch = [
        `REPLACE 012 1:${lineHash("x")}-1:${lineHash("x")}`,
        `y${i}`,
      ].join("\n");
      const input = { filePath: tmpFilePath, patch };
      inputs.push(input);
      await patchFileTool.impl(input);
    }

    // then: the oldest entry is gone, the newest remains.
    assert.equal(await patchFileTool.readPreview(inputs[0]), undefined);
    assert.deepEqual(
      await patchFileTool.readPreview(inputs[inputs.length - 1]),
      { totalLines: 1, lines: { 1: "x" } },
    );
  });
});
