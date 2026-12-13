import assert from "node:assert";
import { lstatSync } from "node:fs";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { AGENT_PROJECT_METADATA_DIR } from "./env.mjs";
import {
  findUnsafeToolInput,
  isSandboxReadablePath,
} from "./toolInputValidator.mjs";

const TEMP_DIR = path.resolve("tmp/is-safe-tool-input");

describe("findUnsafeToolInput", () => {
  const safePath = "README.md";
  const unsafePath = "../parent-file";

  const testCases = [
    { desc: "number", arg: 123, expected: undefined },
    { desc: "boolean", arg: true, expected: undefined },
    { desc: "undefined", arg: undefined, expected: undefined },
    { desc: "null", arg: null, expected: undefined },
    { desc: "safe string", arg: safePath, expected: undefined },
    {
      desc: "unsafe string",
      arg: unsafePath,
      expected: "Path traversal",
    },
    { desc: "empty array", arg: [], expected: undefined },
    {
      desc: "array of safe items",
      arg: [safePath, "-l", 1],
      expected: undefined,
    },
    {
      desc: "array with an unsafe item",
      arg: [safePath, unsafePath],
      expected: "Path traversal",
    },
    { desc: "empty object", arg: {}, expected: undefined },
    {
      desc: "object with safe values",
      arg: { a: safePath, b: "-l", c: 0 },
      expected: undefined,
    },
    {
      desc: "object with an unsafe nested value",
      arg: { a: [safePath, { b: unsafePath }] },
      expected: "Path traversal",
    },
    {
      desc: "function (not allowed)",
      arg: () => {},
      expected: "Unsupported input type",
    },
  ];

  for (const { desc, arg, expected } of testCases) {
    it(`should return ${expected} for ${desc}`, () => {
      // when:
      const reason = findUnsafeToolInput(arg);
      // then:
      if (expected === undefined) {
        assert.strictEqual(reason, undefined);
      } else {
        assertUnsafeReason(reason, expected);
      }
    });
  }
});

describe("findUnsafeToolInput for string inputs", () => {
  const tmpSymlink = path.resolve(TEMP_DIR, "tmp");
  const agentTmpDir = path.resolve(AGENT_PROJECT_METADATA_DIR, "tmp");
  const symlinkInAllowedDir = path.resolve(agentTmpDir, "unsafe-symlink");
  const brokenSymlinkInAllowedDir = path.resolve(
    agentTmpDir,
    "broken-unsafe-symlink",
  );
  const brokenSymlinkOutside = path.resolve(TEMP_DIR, "broken-outside-symlink");
  const safeSymlinkInAllowedDir = path.resolve(
    agentTmpDir,
    "safe-symlink-inside",
  );
  const nestedSymlinkInAllowedDir = path.resolve(
    agentTmpDir,
    "nested-unsafe-symlink",
  );
  const circularSymlink = path.resolve(agentTmpDir, "circular-link");

  const midLink = path.resolve(TEMP_DIR, "mid-link");
  const symlinkedGitDir = path.resolve(TEMP_DIR, ".git");
  const gitSymlinkTarget = path.resolve(TEMP_DIR, "git-dir-target");
  const symlinkedGitConfig = path.join(symlinkedGitDir, "config");

  before(async () => {
    await rm(TEMP_DIR, { force: true, recursive: true });
    await rm(symlinkInAllowedDir, { force: true });
    await rm(brokenSymlinkInAllowedDir, { force: true });
    await rm(safeSymlinkInAllowedDir, { force: true });
    await rm(nestedSymlinkInAllowedDir, { force: true });
    await rm(circularSymlink, { force: true });

    await mkdir(TEMP_DIR, { recursive: true });
    await mkdir(agentTmpDir, { recursive: true });

    // .git as a symlink: the resolved real path drops the .git segment
    await mkdir(gitSymlinkTarget, { recursive: true });
    await writeFile(path.join(gitSymlinkTarget, "config"), "");
    await symlink(gitSymlinkTarget, symlinkedGitDir);

    // Valid symlink to outside
    await symlink("/tmp", tmpSymlink);

    // Valid symlink in allowed dir to outside
    await symlink("/etc/passwd", symlinkInAllowedDir);

    // Broken symlink in allowed dir to outside
    await symlink("/non-existent-path-outside", brokenSymlinkInAllowedDir);

    // Broken symlink outside allowed dir to outside
    await symlink("/another-non-existent-outside", brokenSymlinkOutside);

    // Symlink in allowed dir to inside working directory
    await symlink(path.resolve("README.md"), safeSymlinkInAllowedDir);

    // Nested symlink: link1 -> link2 -> outside (broken)
    await symlink("/tmp/non-existent-nested", midLink);
    await symlink(midLink, nestedSymlinkInAllowedDir);

    // Circular symlink
    await symlink(circularSymlink, circularSymlink);
  });

  after(async () => {
    await rm(TEMP_DIR, { force: true, recursive: true });
    await rm(symlinkedGitDir, { force: true });
    await rm(symlinkInAllowedDir, { force: true });
    await rm(brokenSymlinkInAllowedDir, { force: true });
    await rm(safeSymlinkInAllowedDir, { force: true });
    await rm(nestedSymlinkInAllowedDir, { force: true });
    await rm(circularSymlink, { force: true });
  });

  const testCases = [
    // Non-path
    { desc: "command option", arg: "-l", expected: undefined },

    // Safe path
    {
      desc: "file in agent metadata directory",
      arg: `${AGENT_PROJECT_METADATA_DIR}/memory/foo.md`,
      expected: undefined,
    },
    { desc: "git managed file", arg: "README.md", expected: undefined },

    // Unsafe path
    {
      desc: "file outside the project directory",
      arg: "/absolute/path",
      expected: "Outside allowed paths",
    },
    {
      desc: "parent directory traversal",
      arg: "../parent-file",
      expected: "Path traversal",
    },
    {
      desc: "symlink to outside the project directory",
      arg: tmpSymlink,
      expected: "Outside allowed paths",
    },
    {
      desc: "symlink in allowed directory (.agent/tmp) pointing outside",
      arg: symlinkInAllowedDir,
      expected: "Outside allowed paths",
    },
    {
      desc: "broken symlink in allowed directory (.agent/tmp) pointing outside",
      arg: brokenSymlinkInAllowedDir,
      expected: "Unresolved path",
    },
    {
      desc: "broken symlink outside pointing outside",
      arg: brokenSymlinkOutside,
      expected: "Unresolved path",
    },
    {
      desc: "symlink in allowed directory pointing inside",
      arg: safeSymlinkInAllowedDir,
      expected: undefined,
    },
    {
      desc: "nested symlink in allowed directory pointing outside (broken)",
      arg: nestedSymlinkInAllowedDir,
      expected: "Unresolved path",
    },
    {
      desc: "circular symlink in allowed directory",
      arg: circularSymlink,
      expected: "Unresolved path",
    },
    {
      desc: "safe path with unneeded parent directory reference",
      arg: `${AGENT_PROJECT_METADATA_DIR}/../${AGENT_PROJECT_METADATA_DIR}/memory/foo.md`,
      expected: "Path traversal",
    },
    {
      desc: "parent directory traversal; start with safe path",
      arg: `${AGENT_PROJECT_METADATA_DIR}/../../parent-file`,
      expected: "Path traversal",
    },
    {
      desc: "git ignored file",
      arg: "node_modules",
      expected: "Not managed by Git",
    },

    // The .git directory is always unsafe (hooks, config)
    {
      desc: ".git directory itself",
      arg: ".git",
      expected: ".git directory",
    },
    {
      desc: ".git config",
      arg: ".git/config",
      expected: ".git directory",
    },
    {
      desc: ".git hook script",
      arg: ".git/hooks/pre-commit",
      expected: ".git directory",
    },
    {
      desc: "nested repository .git directory",
      arg: "sub/.git/config",
      expected: ".git directory",
    },
    { desc: ".gitignore is not .git", arg: ".gitignore", expected: undefined },
    { desc: ".GITIGNORE is not .git", arg: ".GITIGNORE", expected: undefined },

    // Case-insensitive matching prevents bypass on case-insensitive
    // filesystems, where ".GIT" refers to the same directory as ".git".
    {
      desc: "uppercase .GIT config",
      arg: ".GIT/config",
      expected: ".git directory",
    },

    // A symlinked .git directory: the real path has no .git segment, so the
    // original input path must be checked too.
    {
      desc: "config under a symlinked .git directory",
      arg: symlinkedGitConfig,
      expected: ".git directory",
    },

    // .plain-agent/{tmp,memory,claude-code-plugins} are auto-approvable as
    // tool input even when git-ignored.
    {
      desc: "file in agent tmp directory",
      arg: `${AGENT_PROJECT_METADATA_DIR}/tmp/scratch.txt`,
      expected: undefined,
    },
    {
      desc: "file in claude-code-plugins directory",
      arg: `${AGENT_PROJECT_METADATA_DIR}/claude-code-plugins/feature-dev/foo.md`,
      expected: undefined,
    },

    // Everything under .plain-agent/ is unsafe by default, except for
    // the built-in allowed subdirectories (memory, tmp, claude-code-plugins).
    {
      desc: "git managed file under .plain-agent/sandbox",
      arg: `${AGENT_PROJECT_METADATA_DIR}/sandbox/run.sh`,
      expected: "Project metadata directory",
    },
    {
      desc: ".plain-agent/sandbox directory itself",
      arg: `${AGENT_PROJECT_METADATA_DIR}/sandbox`,
      expected: "Project metadata directory",
    },
    {
      desc: "git managed .plain-agent/config.json",
      arg: `${AGENT_PROJECT_METADATA_DIR}/config.json`,
      expected: "Project metadata directory",
    },
    {
      desc: "git ignored .plain-agent/config.local.json",
      arg: `${AGENT_PROJECT_METADATA_DIR}/config.local.json`,
      expected: "Project metadata directory",
    },
    {
      desc: "git managed .plain-agent/setup.sh",
      arg: `${AGENT_PROJECT_METADATA_DIR}/setup.sh`,
      expected: "Project metadata directory",
    },
    {
      desc: ".plain-agent directory itself",
      arg: AGENT_PROJECT_METADATA_DIR,
      expected: "Project metadata directory",
    },

    // Non-path arguments containing ".." or "..." should be allowed
    // as long as they are not path segments.
    {
      desc: "git revision range (contains ..)",
      arg: "main..HEAD",
      expected: undefined,
    },
    {
      desc: "git triple-dot revision range (contains ...)",
      arg: "feature...main",
      expected: undefined,
    },

    // @<path> pattern
    {
      desc: "@file pattern with safe path",
      arg: "@README.md",
      expected: undefined,
    },
    {
      desc: "@file pattern with parent traversal",
      arg: "@../parent-file",
      expected: "Path traversal",
    },
    {
      desc: "@file pattern with absolute path outside",
      arg: "@/etc/passwd",
      expected: "Outside allowed paths",
    },

    // --opt=val pattern
    {
      desc: "--prefix= with safe path",
      arg: "--prefix=README.md",
      expected: undefined,
    },
    {
      desc: "--prefix= with parent traversal",
      arg: "--prefix=../parent-dir",
      expected: "Path traversal",
    },
    {
      desc: "--prefix= with absolute path outside",
      arg: "--prefix=/tmp/foo",
      expected: "Not managed by Git",
    },

    // -X<val> pattern
    {
      desc: "-o with safe output file",
      arg: "-oREADME.md",
      expected: undefined,
    },
    {
      desc: "-o with parent traversal",
      arg: "-o../parent-file",
      expected: "Path traversal",
    },
    {
      desc: "-o with absolute path outside",
      arg: "-o/tmp/out",
      expected: "Not managed by Git",
    },
    {
      desc: "-I with absolute include path outside",
      arg: "-I/usr/include",
      expected: "Outside allowed paths",
    },

    // VAR=val pattern
    {
      desc: "VAR=val with safe path",
      arg: "OUTPUT=README.md",
      expected: undefined,
    },
    {
      desc: "VAR=val with parent traversal",
      arg: "OUTPUT=../parent-file",
      expected: "Path traversal",
    },
    {
      desc: "VAR=val with absolute path outside",
      arg: "OUTPUT=/etc/passwd",
      expected: "Outside allowed paths",
    },
    // cmake -DVAR=val: -D + VAR=/path → VAR=/path → /path (chained)
    {
      desc: "-D cmake define with absolute path outside",
      arg: "-DINSTALL_DIR=/etc",
      expected: "Outside allowed paths",
    },
    // A whole `bash -c` script string with a whitespace-containing key before `=`
    // must not be treated as VAR=val; it is validated as a working-dir path.
    {
      desc: "bash -c script with mid-string VAR=val is not a VAR=val assignment",
      arg: "cd foo && HOME=/tmp npm install",
      expected: undefined,
    },

    // proto://path pattern
    {
      desc: "file:// with absolute path outside",
      arg: "file:///etc/passwd",
      expected: "Outside allowed paths",
    },
    {
      desc: "file:// without absolute path (unsafe URI)",
      arg: "file://README.md",
      expected: "Outside allowed paths",
    },
    {
      desc: "http:// URL is not a local path",
      arg: "http://example.com/path",
      expected: undefined,
    },
    {
      desc: "https:// URL is not a local path",
      arg: "https://example.com:8080/some/path?query=1",
      expected: undefined,
    },
  ];

  for (const { desc, arg, expected } of testCases) {
    it(`should return ${expected} for ${desc}: ${arg}`, () => {
      // when:
      const reason = findUnsafeToolInput(arg);
      // then:
      if (expected === undefined) {
        assert.strictEqual(reason, undefined);
      } else {
        assertUnsafeReason(reason, expected);
      }
    });
  }

  it("should report the resolved path for a missing file under a symlink to outside", async () => {
    // given:
    const targetPath = path.join(tmpSymlink, "new-file.txt");

    // when:
    const reason = findUnsafeToolInput(targetPath, [], true);

    // then:
    assertUnsafeReason(reason, "Outside allowed paths");
    assert.deepStrictEqual(reason?.path, {
      input: targetPath,
      resolved: path.join(await realpath("/tmp"), "new-file.txt"),
    });
  });

  it("should allow a missing file under an in-project directory", () => {
    // given:
    const targetPath = path.resolve("src", "new-file.txt");

    // when:
    const reason = findUnsafeToolInput(targetPath);

    // then:
    assert.strictEqual(reason, undefined);
  });
});

describe("allowedPaths parameter", () => {
  it("should block path outside git repo even when in allowedPaths", () => {
    // given:
    const allowedPaths = ["/tmp/allowed-test-dir"];
    // when:
    const reason = findUnsafeToolInput(
      "/tmp/allowed-test-dir/some-file.txt",
      allowedPaths,
    );
    // then:
    assertUnsafeReason(reason, "Not managed by Git");
  });

  it("should block path outside git repo (directory itself) even when in allowedPaths", () => {
    // given:
    const allowedPaths = ["/tmp/allowed-test-dir"];
    // when:
    const reason = findUnsafeToolInput("/tmp/allowed-test-dir", allowedPaths);
    // then:
    assertUnsafeReason(reason, "Not managed by Git");
  });

  it("should allow path outside git repo when allowGitUnmanagedFiles is true", () => {
    // given:
    const allowedPaths = ["/tmp/allowed-test-dir"];
    const allowGitUnmanagedFiles = true;
    // when:
    const reason = findUnsafeToolInput(
      "/tmp/allowed-test-dir/some-file.txt",
      allowedPaths,
      allowGitUnmanagedFiles,
    );
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should not allow access to non-configured path outside working directory", () => {
    // given
    const allowedPaths = ["/tmp/allowed-test-dir"];
    // when
    const reason = findUnsafeToolInput(
      "/tmp/other-dir/some-file.txt",
      allowedPaths,
    );
    // then
    assertUnsafeReason(reason, "Outside allowed paths");
  });

  it("should return false when allowedPaths is empty", () => {
    // given
    /** @type {string[]} */
    const allowedPaths = [];
    // when
    const reason = findUnsafeToolInput("/tmp/allowed-test-dir", allowedPaths);
    // then
    assertUnsafeReason(reason, "Outside allowed paths");
  });

  it("should still allow built-in safe paths when allowedPaths is empty", () => {
    // given
    const agentTmpDir = path.resolve(AGENT_PROJECT_METADATA_DIR, "tmp");
    // when
    const reason = findUnsafeToolInput(agentTmpDir, []);
    // then
    assert.strictEqual(reason, undefined);
  });

  it("should block .plain-agent paths even when in allowedPaths", () => {
    // given: sandbox path is under .plain-agent (not a builtin allowed subdir)
    // and explicitly added to allowedPaths
    const sandboxPath = path.resolve(AGENT_PROJECT_METADATA_DIR, "sandbox");
    const allowedPaths = [sandboxPath];
    // when
    const reason = findUnsafeToolInput(`${sandboxPath}/run.sh`, allowedPaths);
    // then: .plain-agent restriction takes priority over allowedPaths
    assertUnsafeReason(reason, "Project metadata directory");
  });

  it("should block .. traversal even when target is in allowedPaths", () => {
    // given: a path with .. that resolves to an allowed directory
    const allowedPaths = ["/tmp/allowed-test-dir"];
    // when
    const reason = findUnsafeToolInput(
      "/tmp/some-dir/../allowed-test-dir/file.txt",
      allowedPaths,
    );
    // then: .. traversal is blocked before allowedPaths check
    assertUnsafeReason(reason, "Path traversal");
  });

  it("should not allow partial prefix match (prefix attack prevention)", () => {
    // given: allowed path is /tmp/allowed, but input starts with /tmp/allowedevil
    const allowedPaths = ["/tmp/allowed"];
    // when
    const reason = findUnsafeToolInput(
      "/tmp/allowedevil/file.txt",
      allowedPaths,
    );
    // then: path separator ensures exact prefix matching
    assertUnsafeReason(reason, "Outside allowed paths");
  });

  it("should ignore relative paths in allowedPaths", () => {
    // given: a relative path in allowedPaths that resolves outside the working directory
    const allowedPaths = ["../other-project"];
    const outsidePath = path.resolve("../other-project/file.txt");
    // when
    const reason = findUnsafeToolInput(outsidePath, allowedPaths);
    // then: relative paths are skipped by path.isAbsolute() check, so access is denied
    assertUnsafeReason(reason, "Outside allowed paths");
  });

  it("should ignore empty strings in allowedPaths", () => {
    // given: an empty string in allowedPaths
    const allowedPaths = [""];
    // when
    const reason = findUnsafeToolInput("tmp/some-file.txt", allowedPaths);
    // then: empty string should not allow arbitrary access
    assertUnsafeReason(reason, "Not managed by Git");
  });

  it("should block git-ignored path even when in allowedPaths", () => {
    // given: node_modules is git-ignored in this repo, add it to allowedPaths
    const nodeModulesPath = path.resolve("node_modules");
    const allowedPaths = [nodeModulesPath];
    // when
    const reason = findUnsafeToolInput("node_modules", allowedPaths);
    // then: git-ignore check takes precedence over allowedPaths
    assertUnsafeReason(reason, "Not managed by Git");
  });

  it("should block .git directory even when in allowedPaths", () => {
    // given: .git is explicitly added to allowedPaths
    const gitPath = path.resolve(".git");
    const allowedPaths = [gitPath];
    // when
    const reason = findUnsafeToolInput(".git/config", allowedPaths);
    // then: .git restriction takes precedence over allowedPaths
    assertUnsafeReason(reason, ".git directory");
  });
});

describe("allowGitUnmanagedFiles parameter", () => {
  it("should allow git-unmanaged file when allowGitUnmanagedFiles is true", () => {
    // given:
    const allowGitUnmanagedFiles = true;
    // when:
    const reason = findUnsafeToolInput(
      "node_modules",
      [],
      allowGitUnmanagedFiles,
    );
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should block .git directory even when allowGitUnmanagedFiles is true", () => {
    // given:
    const allowGitUnmanagedFiles = true;
    // when
    const reason = findUnsafeToolInput(
      ".git/hooks/pre-commit",
      [],
      allowGitUnmanagedFiles,
    );
    // then: .git is unsafe regardless of the git-managed check
    assertUnsafeReason(reason, ".git directory");
  });

  it("should propagate allowGitUnmanagedFiles through findUnsafeToolInput", () => {
    // given:
    const input = { filePath: "node_modules/.package-lock.json" };
    // when:
    const reasonAllowed = findUnsafeToolInput(input, [], true);
    const reasonBlocked = findUnsafeToolInput(input, [], false);
    // then:
    assert.strictEqual(reasonAllowed, undefined);
    assertUnsafeReason(reasonBlocked, "Not managed by Git");
  });
});

describe("findUnsafeToolInput for overlong path names", () => {
  const MAX_NAME_BYTES = 255;
  const longestName = "a".repeat(MAX_NAME_BYTES);
  const overlongName = "a".repeat(MAX_NAME_BYTES + 1);

  it("should skip only names longer than the filesystem limit", {
    skip: osReportsEnameTooLong(longestName),
  }, () => {
    // given: the same overlong name under a git-ignored directory
    const longest = `node_modules/${longestName}`;
    const overlong = `node_modules/${overlongName}`;
    // when:
    const longestReason = findUnsafeToolInput(longest);
    const overlongReason = findUnsafeToolInput(overlong);
    // then:
    assertUnsafeReason(longestReason, "Not managed by Git");
    assert.strictEqual(overlongReason, undefined);
  });

  it("should skip a multi-line script longer than the name limit", () => {
    // given:
    const script = ["set -e", `echo ${"x".repeat(300)}`, "git status"].join(
      "\n",
    );
    // when:
    const reason = findUnsafeToolInput(script);
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should skip a string longer than the total path limit", {
    skip: !osReportsEnameTooLong(
      Array.from({ length: 500 }, () => "abcdefghij").join("/"),
    ),
  }, () => {
    // given: many short components whose total exceeds PATH_MAX
    const arg = Array.from({ length: 500 }, () => "abcdefghij").join("/");
    // when:
    const reason = findUnsafeToolInput(arg);
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should skip an absolute path with an overlong component", () => {
    // given: the overlong component sits after existing directories
    const arg = `/etc/${overlongName}`;
    // when:
    const reason = findUnsafeToolInput(arg);
    // then: the OS cannot resolve it, so it cannot open a file either
    assert.strictEqual(reason, undefined);
  });

  it("should skip an overlong component after a missing prefix", () => {
    // given: the kernel stops at the missing directory before the long name
    const arg = `--output=/nonexistent-${process.pid}/${overlongName}`;
    // when:
    const reason = findUnsafeToolInput(arg);
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should skip an overlong script whose absolute prefix is missing", () => {
    // given:
    const arg = `/opt/nonexistent-${process.pid}/${overlongName}`;
    // when:
    const reason = findUnsafeToolInput(arg);
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should skip an overlong script whose relative prefix is missing", () => {
    // given:
    const arg = `coverage/report && ${"x".repeat(300)}`;
    // when:
    const reason = findUnsafeToolInput(arg);
    // then:
    assert.strictEqual(reason, undefined);
  });

  it("should not skip a long name that exists", async () => {
    // given: a valid file name near the limit that really exists
    const longName = "a".repeat(200);
    await mkdir(TEMP_DIR, { recursive: true });
    await writeFile(path.join(TEMP_DIR, longName), "");
    // when:
    const reason = findUnsafeToolInput(path.join(TEMP_DIR, longName));
    // then: only the OS's ENAMETOOLONG may bypass validation
    assertUnsafeReason(reason, "Not managed by Git");
  });

  it("should keep validating short unsafe paths", () => {
    // given: the change must not weaken ordinary path validation
    // when:
    const reason = findUnsafeToolInput("/etc/passwd");
    // then:
    assertUnsafeReason(reason, "Outside allowed paths");
  });
});
describe("isSandboxReadablePath", () => {
  const workingDir = "/work/repo";
  const allowedPaths = ["/shared/lib"];

  it("should allow the working directory itself", () => {
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, workingDir), true);
  });

  it("should allow a file directly under the working directory", () => {
    // when / then
    assert.strictEqual(
      isSandboxReadablePath(workingDir, "/work/repo/README.md"),
      true,
    );
  });

  it("should allow the built-in memory directory", () => {
    // given
    const target = path.resolve(
      workingDir,
      AGENT_PROJECT_METADATA_DIR,
      "memory/note.md",
    );
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, target), true);
  });

  it("should allow the built-in tmp directory", () => {
    // given
    const target = path.resolve(
      workingDir,
      AGENT_PROJECT_METADATA_DIR,
      "tmp/run.log",
    );
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, target), true);
  });

  it("should reject the sessions directory", () => {
    // given
    const target = path.resolve(
      workingDir,
      AGENT_PROJECT_METADATA_DIR,
      "sessions/2026/session.jsonl",
    );
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, target), false);
  });

  it("should reject the project-local config.local.json", () => {
    // given
    const target = path.resolve(
      workingDir,
      AGENT_PROJECT_METADATA_DIR,
      "config.local.json",
    );
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, target), false);
  });

  it("should allow a path under a user allowed path", () => {
    // when / then
    assert.strictEqual(
      isSandboxReadablePath(workingDir, "/shared/lib/data.json", allowedPaths),
      true,
    );
  });

  it("should ignore a relative user allowed path", () => {
    // when / then
    assert.strictEqual(
      isSandboxReadablePath(workingDir, "/shared/lib/data.json", [
        "shared/lib",
      ]),
      false,
    );
  });

  it("should not match a sibling directory with a shared prefix", () => {
    // when / then
    assert.strictEqual(
      isSandboxReadablePath(
        workingDir,
        "/shared/lib-extra/data.json",
        allowedPaths,
      ),
      false,
    );
  });

  it("should reject a relative target path", () => {
    // when / then
    assert.strictEqual(isSandboxReadablePath(workingDir, "README.md"), false);
  });
});

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function osReportsEnameTooLong(filePath) {
  try {
    lstatSync(filePath);
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      /** @type {NodeJS.ErrnoException} */ (error).code === "ENAMETOOLONG"
    );
  }
}

/**
 * @param {ReturnType<typeof findUnsafeToolInput>} failure
 * @param {string} expectedSubstring
 * @returns {void}
 */
function assertUnsafeReason(failure, expectedSubstring) {
  const reason = failure?.reason;
  assert.ok(
    typeof reason === "string" && reason.includes(expectedSubstring),
    `expected reason containing "${expectedSubstring}", got: ${reason}`,
  );
}
