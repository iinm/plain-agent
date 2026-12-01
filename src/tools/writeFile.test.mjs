import assert from "node:assert";
import fs from "node:fs/promises";
import { afterEach, describe, it } from "node:test";
import { createFileAccess } from "../fileAccess.mjs";
import { createWriteFileTool } from "./writeFile.mjs";

const writeFileTool = createWriteFileTool(createFileAccess());

describe("writeFileTool", () => {
  /** @type {(() => Promise<void>)[]} */
  const cleanups = [];

  const generateRandomString = () => Math.random().toString(36).substring(2);

  const createRecordingTool = () => {
    /** @type {{ resolve: number, writes: string[] }} */
    const calls = { resolve: 0, writes: [] };
    const tool = createWriteFileTool({
      authorizeRead: async () => undefined,
      resolveToolTarget: async (input) => {
        calls.resolve += 1;
        return {
          workingDir: "",
          realPath: `resolved:${String(input.filePath)}`,
          gitManaged: false,
          inputPath: String(input.filePath),
        };
      },
      readStream: async () => {
        throw new Error("unexpected read");
      },
      readFile: async () => {
        throw new Error("unexpected read");
      },
      writeFile: async (filePath) => {
        calls.writes.push(filePath);
      },
    });
    return { tool, calls };
  };

  afterEach(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      await cleanup();
    }
    cleanups.length = 0;
  });

  it("rejects invalid inputs before resolving or writing", async () => {
    // given:
    const { tool, calls } = createRecordingTool();
    const invalidInputs = [
      { filePath: "dest.txt" },
      { filePath: "dest.txt", content: null },
      { filePath: "dest.txt", content: 100 },
      { filePath: "", content: "hello" },
      { filePath: "invalid\0.txt", content: "hello" },
    ];

    // when/then:
    for (const input of invalidInputs) {
      assert.ok(tool.validateInput?.(input) instanceof Error);
      assert.ok((await tool.impl(input)) instanceof Error);
    }
    assert.deepEqual(calls.writes, []);
    assert.equal(calls.resolve, 0);
  });

  it("writes to the resolved real path", async () => {
    // given:
    const { tool, calls } = createRecordingTool();

    // when:
    const result = await tool.impl({ filePath: "dest.txt", content: "" });

    // then:
    assert.equal(result, "Wrote to file: dest.txt");
    assert.deepEqual(calls.writes, ["resolved:dest.txt"]);
    assert.equal(calls.resolve, 1);
  });

  it("writes to a file", async () => {
    // given:
    const tmpFilePath = `tmp/writeFileTest/writeFileTest-${generateRandomString()}.txt`;
    cleanups.push(
      async () => await fs.rm("tmp/writeFileTest", { recursive: true }),
    );

    // when:
    const result = await writeFileTool.impl({
      filePath: tmpFilePath,
      content: "Hello World",
    });

    // then:
    assert.equal(result, `Wrote to file: ${tmpFilePath}`);
    const writtenContent = await fs.readFile(tmpFilePath, "utf8");
    assert.equal(writtenContent, "Hello World");
  });
});
