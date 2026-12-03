import assert from "node:assert/strict";
import path from "node:path";
import { it } from "node:test";
import { AGENT_MEMORY_DIR } from "../env.mjs";
import { createMemoryTargetResolver, readMemoryFile } from "./memoryFile.mjs";

it("shares one resolver for the same file access", () => {
  // given:
  const fileAccess = createRecordingFileAccess("task state");

  // when:
  const first = createMemoryTargetResolver(fileAccess);
  const second = createMemoryTargetResolver(fileAccess);

  // then:
  assert.equal(first, second);
});

it("reuses the resolved target when the memory file is read", async () => {
  // given: one input object and a filesystem that counts resolutions.
  let resolveCount = 0;
  const fileAccess = createRecordingFileAccess("task state", () => {
    resolveCount += 1;
  });
  const input = { memoryPath: path.join(AGENT_MEMORY_DIR, "note.md") };

  // when: approval resolves the target, then the tool reads the memory file.
  await createMemoryTargetResolver(fileAccess)(input);
  const content = await readMemoryFile(input, fileAccess);

  // then:
  assert.equal(resolveCount, 1);
  assert.equal(content, "task state");
});

/**
 * @param {string} content
 * @param {() => void} [onResolve]
 * @returns {import("../fileAccess.mjs").FileAccess}
 */
function createRecordingFileAccess(content, onResolve = () => {}) {
  return {
    async resolvePath(inputPath) {
      onResolve();
      return {
        workingDir: "/work",
        realPath: path.resolve("/work", inputPath),
        gitManaged: false,
      };
    },
    authorizeRead: async () => undefined,
    readStream: async () => {
      throw new Error("unexpected read");
    },
    readFile: async () => Buffer.from(content),
    writeFile: async () => {
      throw new Error("unexpected write");
    },
  };
}
