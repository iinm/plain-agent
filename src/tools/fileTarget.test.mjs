import assert from "node:assert/strict";
import { it } from "node:test";
import { createFileTargetResolver } from "./fileTarget.mjs";

it("reads the path from the accessor", async () => {
  // given: a filesystem that records the paths it resolves.
  /** @type {string[]} */
  const resolvedPaths = [];
  const fileAccess = createRecordingFileAccess((inputPath) => {
    resolvedPaths.push(inputPath);
    return { workingDir: "/work", realPath: inputPath, gitManaged: false };
  });
  const resolveTarget = createFileTargetResolver(
    fileAccess,
    (input) => input.filePath,
  );

  // when:
  const target = await resolveTarget({ filePath: "notes.txt" });

  // then:
  assert.deepEqual(resolvedPaths, ["notes.txt"]);
  assert.deepEqual(target, {
    workingDir: "/work",
    realPath: "notes.txt",
    gitManaged: false,
    inputPath: "notes.txt",
  });
});
it("rejects an invalid path from the accessor", async () => {
  // given: a resolver whose accessor returns the raw tool input value.
  const fileAccess = createRecordingFileAccess((inputPath) => ({
    workingDir: "/work",
    realPath: inputPath,
    gitManaged: false,
  }));
  const resolveTarget = createFileTargetResolver(
    fileAccess,
    (input) => input.filePath,
  );

  // when/then: values that are not non-empty strings without null bytes are rejected.
  for (const filePath of [undefined, "", "notes\0.txt", 42]) {
    await assert.rejects(
      resolveTarget({ filePath }),
      /Expected a non-empty file path without null bytes/,
    );
  }
});

it("resolves the same input object only once", async () => {
  // given: a resolver and one input object.
  let resolveCount = 0;
  const fileAccess = createRecordingFileAccess((inputPath) => {
    resolveCount += 1;
    return { workingDir: "/work", realPath: inputPath, gitManaged: false };
  });
  const resolveTarget = createFileTargetResolver(
    fileAccess,
    (input) => input.filePath,
  );
  const input = { filePath: "notes.txt" };

  // when: the same object is resolved twice.
  const [first, second] = await Promise.all([
    resolveTarget(input),
    resolveTarget(input),
  ]);

  // then:
  assert.equal(resolveCount, 1);
  assert.equal(first, second);
});

it("rejects paths outside the allowed directory", async () => {
  // given: a resolver restricted to the memory directory.
  const fileAccess = createRecordingFileAccess((inputPath) => ({
    workingDir: "/work",
    realPath:
      inputPath === "memory/report.md"
        ? "/work/secret.md"
        : `/work/${inputPath}`,
    gitManaged: false,
  }));
  const resolveTarget = createFileTargetResolver(
    fileAccess,
    (input) => input.filePath,
    { within: "memory" },
  );

  // when/then: a path that escapes through its input or its real path is rejected.
  await assert.rejects(
    resolveTarget({ filePath: "memory/../secret.md" }),
    /Access denied: path must be within memory/,
  );
  await assert.rejects(
    resolveTarget({ filePath: "memory/report.md" }),
    /Access denied/,
  );
});

/**
 * @param {(inputPath: string) => import("../fileAccess.mjs").ResolvedToolPath} resolve
 * @returns {import("../fileAccess.mjs").FileAccess}
 */
function createRecordingFileAccess(resolve) {
  return {
    resolvePath: async (inputPath) => resolve(inputPath),
    authorizeRead: async () => undefined,
    readStream: async () => {
      throw new Error("unexpected read");
    },
    readFile: async () => {
      throw new Error("unexpected read");
    },
    writeFile: async () => {
      throw new Error("unexpected write");
    },
  };
}
