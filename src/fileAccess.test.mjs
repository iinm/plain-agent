import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createFileAccess, createFileTargetResolver } from "./fileAccess.mjs";
import { createReadFileTool } from "./tools/readFile.mjs";

it("applies the same Git ignore rules in local and sandbox file access", async (t) => {
  // given: a Git worktree whose directory name ends in a space.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "plain-git-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const repo = path.join(directory, "repo ");
  const nestedDir = path.join(repo, "docs");
  await fs.mkdir(nestedDir, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  await fs.writeFile(path.join(repo, ".gitignore"), "*.log\n/ignored/\n");
  const existingPath = path.join(nestedDir, "notes.txt");
  const ignoredPath = path.join(nestedDir, "trace.log");
  await fs.writeFile(existingPath, "notes");
  await fs.writeFile(ignoredPath, "trace");
  execFileSync("git", ["-C", repo, "add", "-f", "docs/trace.log"], {
    stdio: "ignore",
  });

  const resolveLocal = createFileTargetResolver(createFileAccess());
  const resolveSandbox = createFileTargetResolver(
    createFileAccess({ command: "env" }),
  );
  /** @type {[string, boolean][]} */
  const cases = [
    [existingPath, true],
    [ignoredPath, false],
    [path.join(nestedDir, "new", "notes.txt"), true],
    [path.join(repo, "ignored", "notes.txt"), false],
    [path.join(directory, "outside.txt"), false],
  ];

  await Promise.all(
    cases.map(async ([filePath, expected]) => {
      // when: both backends inspect the same path.
      const [local, sandbox] = await Promise.all([
        resolveLocal({ filePath }),
        resolveSandbox({ filePath }),
      ]);

      // then:
      assert.equal(local.gitManaged, expected, `local: ${filePath}`);
      assert.equal(sandbox.gitManaged, expected, `sandbox: ${filePath}`);
    }),
  );
});

it("returns a read_file error when the sandbox times out before yielding a line", async (t) => {
  // given: the wrapper stays open without sending file data.
  const files = createFileAccess({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)", "--"],
  });
  const schedule = globalThis.setTimeout;
  /** @type {(...args: Parameters<typeof globalThis.setTimeout>) => ReturnType<typeof globalThis.setTimeout>} */
  const scheduleOperation = (callback, delay, ...args) =>
    schedule(callback, delay === 300_000 ? 75 : delay, ...args);
  t.mock.method(globalThis, "setTimeout", scheduleOperation);

  // when:
  const result = await createReadFileTool(files).impl({
    filePath: "waiting.txt",
  });

  // then:
  assert.ok(result instanceof Error);
  assert.match(result.message, /timed out/i);
});
