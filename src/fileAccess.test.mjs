import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createFileAccess, createFileTargetResolver } from "./fileAccess.mjs";
import { createReadFileTool } from "./tools/readFile.mjs";

it("resolves real paths consistently in local and sandbox file access", async (t) => {
  // given: regular files, directory symlinks, and a dangling symlink.
  const temporaryDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), "plain-path-"),
  );
  t.after(() => fs.rm(temporaryDirectory, { recursive: true, force: true }));
  const directory = await fs.realpath(temporaryDirectory);
  const docs = path.join(directory, "docs");
  const existingPath = path.join(docs, "notes.txt");
  await fs.mkdir(docs);
  await fs.writeFile(existingPath, "notes");
  await fs.symlink("docs/notes.txt", path.join(directory, "file-link"));
  await fs.symlink("docs", path.join(directory, "directory-link"));
  await fs.symlink("missing", path.join(directory, "dangling-link"));

  const resolveLocal = createFileTargetResolver(createFileAccess());
  const resolveSandbox = createFileTargetResolver(
    createFileAccess({ command: "env" }),
  );
  const cases = [
    ["docs/notes.txt", existingPath],
    ["docs/new/notes.txt", path.join(docs, "new", "notes.txt")],
    ["file-link", existingPath],
    ["directory-link/new/notes.txt", path.join(docs, "new", "notes.txt")],
  ];

  await Promise.all(
    cases.map(async ([name, expectedPath]) => {
      // when:
      const filePath = path.join(directory, name);
      const [local, sandbox] = await Promise.all([
        resolveLocal({ filePath }),
        resolveSandbox({ filePath }),
      ]);

      // then:
      assert.equal(local.realPath, expectedPath, `local: ${name}`);
      assert.equal(sandbox.realPath, expectedPath, `sandbox: ${name}`);
    }),
  );

  // when/then: invalid paths are rejected by both backends.
  for (const name of [
    "dangling-link",
    "dangling-link/notes.txt",
    "docs/notes.txt/child",
  ]) {
    const filePath = path.join(directory, name);
    await Promise.all([
      assert.rejects(resolveLocal({ filePath })),
      assert.rejects(resolveSandbox({ filePath })),
    ]);
  }
});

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

it("uses one wrapper call for each prepared read and write", async (t) => {
  // given: a wrapper that records its invocations.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "plain-file-io-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls = path.join(directory, "calls.log");
  const fileAccess = createFileAccess({
    command: "sh",
    args: [
      "-c",
      'echo call >> "$1" && shift && exec "$@"',
      "test-wrapper",
      calls,
    ],
  });
  const parent = path.join(directory, "new folder");
  const filePath = path.join(parent, "literal $name.txt");
  const content = "first line\nsecond line\n";

  // when: writing a file and creating its parent.
  await fileAccess.writeFile(filePath, content, { createParents: true });

  // then:
  assert.equal(await fs.readFile(calls, "utf8"), "call\n");
  assert.equal(await fs.readFile(filePath, "utf8"), content);

  // when: reading the file with a byte limit.
  const bytes = await fileAccess.readFile(filePath, Buffer.byteLength(content));

  // then:
  assert.equal(await fs.readFile(calls, "utf8"), "call\ncall\n");
  assert.equal(bytes.toString("utf8"), content);

  // when/then: a bounded read rejects a directory.
  await assert.rejects(
    fileAccess.readFile(parent, 100),
    /Expected a regular file/,
  );
});

it("rejects a FIFO without waiting for a writer in read_file", {
  skip: process.platform === "win32",
}, async (t) => {
  // given: a FIFO with no writer.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "plain-fifo-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "pipe.txt");
  execFileSync("mkfifo", [filePath]);

  await t.test("local", () => {
    const readFileModule = new URL("./tools/readFile.mjs", import.meta.url);
    const fileAccessModule = new URL("./fileAccess.mjs", import.meta.url);

    // when/then: isolate the read so a blocked open cannot stall the test runner.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
import assert from "node:assert/strict";
import { createFileAccess } from ${JSON.stringify(fileAccessModule.href)};
import { createReadFileTool } from ${JSON.stringify(readFileModule.href)};
const result = await createReadFileTool(createFileAccess()).impl({ filePath: process.argv[1], limit: 1 });
assert.ok(result instanceof Error);
assert.match(result.message, /Expected a regular file/);
`,
        filePath,
      ],
      { timeout: 3000 },
    );
  });

  await t.test("sandbox", async (sandboxTest) => {
    // given: a sandbox wrapper with a shortened timeout if the read blocks.
    shortenSandboxTimeout(sandboxTest, 1000);
    const fileAccess = createFileAccess({ command: "env" });

    // when:
    const result = await createReadFileTool(fileAccess).impl({
      filePath,
      limit: 1,
    });

    // then:
    assert.ok(result instanceof Error);
    assert.match(result.message, /Expected a regular file/);
  });
});

it("returns a read_file error when the sandbox times out before yielding a line", async (t) => {
  // given: the wrapper stays open without sending file data.
  const fileAccess = createFileAccess({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)", "--"],
  });
  shortenSandboxTimeout(t, 75);

  // when:
  const result = await createReadFileTool(fileAccess).impl({
    filePath: "waiting.txt",
  });

  // then:
  assert.ok(result instanceof Error);
  assert.match(result.message, /timed out/i);
});

it("aborts a local read when the signal is already aborted", async (t) => {
  // given: a readable file and an aborted signal.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "plain-abort-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "notes.txt");
  await fs.writeFile(filePath, "notes");
  const fileAccess = createFileAccess();

  // when/then: the backend rejects before readFile reads any bytes.
  await assert.rejects(
    fileAccess.readFile(filePath, undefined, AbortSignal.abort()),
    {
      name: "AbortError",
    },
  );

  // when: an authorized read is requested with an aborted signal.
  const target = await createFileTargetResolver(fileAccess)({ filePath });
  const authorized = await fileAccess.authorizeRead(
    target,
    () => true,
    AbortSignal.abort(),
  );
  assert.ok(authorized);

  // then:
  await assert.rejects(authorized.read(), { name: "AbortError" });
});

/** @param {import("node:test").TestContext} t @param {number} timeout */
function shortenSandboxTimeout(t, timeout) {
  const schedule = globalThis.setTimeout;
  /** @type {(...args: Parameters<typeof globalThis.setTimeout>) => ReturnType<typeof globalThis.setTimeout>} */
  const scheduleOperation = (callback, delay, ...args) =>
    schedule(callback, delay === 300_000 ? timeout : delay, ...args);
  t.mock.method(globalThis, "setTimeout", scheduleOperation);
}
