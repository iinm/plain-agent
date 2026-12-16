import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createGitInspector } from "./inspectGit.mjs";

test("inspects execution settings and resolved destinations inside the sandbox", async (t) => {
  // given:
  const { dir, git, inspect } = await repository(t);
  git("config", "core.fsmonitor", "tools/monitor");
  git("config", "core.hooksPath", "custom hooks");
  git("config", "alias.preview", "!echo private-value");
  git("config", "filter.preview.clean", "tools/clean");
  git("config", "credential.helper", "private-value");
  git(
    "config",
    "credential.https://private-value@example.test.helper",
    "private-value",
  );
  git("config", "http.extraHeader", "Authorization: private-value");
  git("config", "remote.origin.url", "demo:team/app.git");
  git(
    "config",
    "url.https://reader:private-value@example.test/.insteadOf",
    "demo:",
  );
  git(
    "config",
    "remote.origin.pushurl",
    "private-value@mirror.test:team/app.git",
  );
  git(
    "config",
    "--add",
    "remote.origin.pushurl",
    "https://second.test/app.git?key=private-value#private-value",
  );
  const hooks = path.join(dir, "custom hooks");
  await mkdir(hooks);
  await writeFile(
    path.join(hooks, "pre-commit"),
    "#!/bin/sh\necho private-value > ran\n",
    { mode: 0o755 },
  );
  await writeFile(path.join(hooks, "post-commit"), "private-value", {
    mode: 0o644,
  });
  await writeFile(path.join(hooks, "pre-push.sample"), "private-value", {
    mode: 0o755,
  });

  // when:
  const { text, fingerprint } = await inspect();
  git("config", "credential.helper", "another-helper");
  const updated = await inspect();

  // then:
  assert.doesNotMatch(text, /private-value|extraheader/i);
  assert.equal(updated.text, text);
  assert.notEqual(updated.fingerprint, fingerprint);
  const { config, hooks: enabled, remotes } = JSON.parse(text);
  assert.deepEqual(remotes, [
    {
      name: "origin",
      fetch: ["https://example.test/team/app.git"],
      push: ["mirror.test:team/app.git", "https://second.test/app.git"],
    },
  ]);
  assert.deepEqual(enabled, [
    { event: "pre-commit", path: "custom hooks/pre-commit" },
  ]);
  assert.ok(
    config.some(
      /** @param {{key:string, value:string, scope:string}} item */ (item) =>
        item.key === "core.fsmonitor" &&
        item.value === "tools/monitor" &&
        item.scope === "local",
    ),
  );
  assert.match(text, /filter\.preview\.clean/);
  assert.match(text, /shell alias/);
  assert.match(text, /credential\.helper/);
  assert.match(text, /credential\.\[url\]\.helper/);
  await assert.rejects(access(path.join(dir, "ran")), { code: "ENOENT" });
});

test("reads executable hooks from the default directory and ignores samples", async (t) => {
  // given:
  const { dir, inspect } = await repository(t);
  await writeFile(
    path.join(dir, ".git/hooks/pre-push"),
    "#!/bin/sh\nexit 1\n",
    { mode: 0o755 },
  );

  // when:
  const { text } = await inspect();

  // then:
  assert.deepEqual(JSON.parse(text), {
    directory: dir,
    repositoryRoot: dir,
    config: [],
    hooks: [{ event: "pre-push", path: ".git/hooks/pre-push" }],
    remotes: [],
  });
});

test("respects disabled hooks and settings read through an include", async (t) => {
  // given:
  const { dir, git, inspect } = await repository(t);
  await writeFile(
    path.join(dir, ".git/hooks/pre-commit"),
    "#!/bin/sh\nexit 1\n",
    { mode: 0o755 },
  );
  await writeFile(
    path.join(dir, ".git/settings"),
    "[core]\n  hooksPath = /dev/null\n  fsmonitor = false\n",
  );
  git("config", "include.path", "settings");

  // when:
  const { text } = await inspect();

  // then:
  assert.deepEqual(JSON.parse(text), {
    directory: dir,
    repositoryRoot: dir,
    config: [
      { scope: "local", key: "core.hookspath", value: "/dev/null" },
      { scope: "local", key: "core.fsmonitor", value: "false" },
    ],
    hooks: [],
    remotes: [],
  });
});

test("lists enabled configured hooks or declines inspection on unsupported Git", async (t) => {
  // given:
  const { git, inspect } = await repository(t);
  const [, major, minor] = git("--version").split(/[ .]/).slice(1);
  const version = Number(major) * 100 + Number(minor);
  git("config", "hook.format.event", "pre-commit");
  git("config", "hook.format.command", "echo hidden-argument");
  git("config", "hook.skipped.event", "pre-commit");
  git("config", "hook.skipped.command", "true");
  git("config", "hook.skipped.enabled", "false");
  if (version >= 255) {
    git("config", "hook.notify.event", "post-commit");
    git("config", "hook.notify.command", "true");
    git("config", "hook.post-commit.enabled", "false");
  }

  // when:
  const snapshot = inspect();

  // then:
  if (version < 254) return assert.rejects(snapshot);
  const { text } = await snapshot;
  assert.deepEqual(JSON.parse(text).hooks, [
    { event: "pre-commit", scope: "local", name: "format" },
  ]);
  assert.doesNotMatch(text, /hidden-argument/);
});

test("selects a nested Git repository by directory inside the sandbox", async (t) => {
  // given:
  const { dir, git, inspect } = await repository(t);
  const child = "nested repo";
  git("init", "-q", child);
  git(
    "-C",
    child,
    "config",
    "remote.origin.url",
    "https://nested.test/app.git",
  );

  // when:
  const nested = JSON.parse((await inspect(child)).text);
  const parent = JSON.parse((await inspect()).text);

  // then:
  assert.equal(nested.directory, path.join(dir, child));
  assert.deepEqual(nested.remotes[0].fetch, ["https://nested.test/app.git"]);
  assert.deepEqual(parent.remotes, []);
});

test("external Git repositories require an allowed physical path and repository root", async (t) => {
  // given:
  const { dir, inspect, inspectorFor } = await repository(t);
  const other = await repository(t);
  other.git("config", "remote.origin.url", "https://other.test/app.git");
  const sub = path.join(other.dir, "sub");
  await mkdir(sub);
  await symlink(other.dir, path.join(dir, "outside"));
  const allowed = inspectorFor([other.dir]);

  // when:
  const snapshot = JSON.parse((await allowed(sub)).text);

  // then:
  assert.equal(snapshot.directory, sub);
  assert.deepEqual(snapshot.remotes[0].push, ["https://other.test/app.git"]);
  await assert.rejects(inspect(other.dir));
  await assert.rejects(inspect("outside"));
  await assert.rejects(inspectorFor([sub])(sub));
  await assert.rejects(inspectorFor([other.dir.slice(0, -1)])(other.dir));
  await assert.rejects(allowed(path.join(other.dir, ".git")));
  await assert.rejects(allowed(`../${path.basename(other.dir)}`));
  await assert.rejects(allowed("missing"));
});

test("distinguishes a subdirectory from its worktree and checks both boundaries", async (t) => {
  // given:
  const { dir, git, inspect } = await repository(t);
  await mkdir(path.join(dir, "sub"));
  git("config", "core.fsmonitor", "tools/monitor");
  const fromSub = createGitInspector({
    sandbox: {
      command: "sh",
      args: [
        "-c",
        'cd "$1" && shift && exec "$@"',
        "wrapper",
        path.join(dir, "sub"),
      ],
    },
  });

  // when:
  const snapshot = JSON.parse((await inspect("sub")).text);

  // then:
  assert.equal(snapshot.directory, path.join(dir, "sub"));
  assert.equal(snapshot.repositoryRoot, dir);
  assert.match(JSON.stringify(snapshot.config), /tools\/monitor/);
  await assert.rejects(fromSub(new AbortController().signal));
});

test("tracks changes to URL rewrites even without named remotes, withholding both operands", async (t) => {
  // given:
  const { git, inspect } = await repository(t);
  const name = "url.https://hidden@example.test/.insteadOf";
  git("config", name, "build:");

  // when:
  const before = await inspect();
  git("config", name, "work:");
  const after = await inspect();

  // then:
  assert.match(before.text, /insteadof/);
  assert.doesNotMatch(before.text, /hidden|build:/);
  assert.equal(before.text, after.text);
  assert.notEqual(before.fingerprint, after.fingerprint);
});

test("reports implicit remote selectors for the checked out branch", async (t) => {
  // given:
  const { git, inspect } = await repository(t);
  const branch = git("symbolic-ref", "--short", "HEAD").trim();
  git("config", "remote.origin.url", "https://code.test/demo.git");
  git("config", `branch.${branch}.remote`, ".");
  git("config", "branch.other.remote", "unrelated");
  git("config", "remote.pushDefault", "origin");

  // when:
  const before = await inspect();
  git("config", `branch.${branch}.remote`, "origin");
  const after = await inspect();

  // then:
  assert.notEqual(before.fingerprint, after.fingerprint);
  assert.doesNotMatch(after.text, /unrelated/);
  assert.deepEqual(JSON.parse(after.text).config, [
    { scope: "local", key: "branch.[current].remote", value: "origin" },
    { scope: "local", key: "remote.pushdefault", value: "origin" },
  ]);
});

test("declines inspection when execution secrets affect Git configuration", async () => {
  // given:
  const inspect = createGitInspector({ secretNames: ["GIT_CONFIG_GLOBAL"] });

  // when:
  const result = inspect(new AbortController().signal);

  // then:
  await assert.rejects(result, /environment differs/);
});

test("ambiguous hook directories and oversized results fail closed", async (t) => {
  // given:
  const { git, inspect } = await repository(t);
  git("config", "core.hooksPath", "hooks\n");

  // when / then:
  await assert.rejects(inspect());
  git("config", "core.hooksPath", "hooks");
  git("config", "core.fsmonitor", "x".repeat(16385));
  await assert.rejects(inspect(), /exceeds review limit/);
});

test("rechecks the location of Git metadata and custom hooks", async (t) => {
  // given:
  const { dir, git, inspect, inspectorFor } = await repository(t);
  const other = await repository(t);
  const hooks = path.join(other.dir, "shared-hooks");
  await mkdir(hooks);
  await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  git("config", "core.hooksPath", hooks);
  const linked = path.join(dir, "linked");
  await mkdir(linked);
  await writeFile(path.join(linked, ".git"), `gitdir: ${other.dir}/.git\n`);

  // when:
  const allowed = inspectorFor([other.dir]);
  const { text } = await allowed();

  // then:
  assert.deepEqual(JSON.parse(text).hooks, [
    { event: "pre-commit", path: path.join(hooks, "pre-commit") },
  ]);
  await assert.rejects(inspect());
  await assert.rejects(inspect("linked"));
});

test("aborting inspection stops a waiting sandbox process", {
  timeout: 3000,
}, async () => {
  // given:
  const inspect = createGitInspector({
    sandbox: { command: "sh", args: ["-c", "sleep 10 & wait", "wrapper"] },
  });
  const abort = new AbortController();
  const pending = inspect(abort.signal);

  // when:
  abort.abort();

  // then:
  await assert.rejects(pending);
});

test("never falls back to host metadata on sandbox or repository failure", async (t) => {
  // given:
  const { dir, inspect } = await repository(t);
  await writeFile(path.join(dir, ".git/config"), "[broken");

  // when / then:
  await assert.rejects(inspect());
  await assert.rejects(
    createGitInspector({ sandbox: { command: "false" } })(
      new AbortController().signal,
    ),
  );
  await assert.rejects(createGitInspector()(AbortSignal.abort()));
});

/** @param {import("node:test").TestContext} t */
async function repository(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "review-git-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { ...env, PATH: process.env.PATH },
      encoding: "utf8",
    });
  git("init", "-q");
  /** @param {string[]} [allowedPaths] */
  function inspectorFor(allowedPaths = []) {
    const inspector = createGitInspector({
      sandbox: {
        command: "sh",
        args: ["-c", 'cd "$HOME" && exec "$@"', "wrapper"],
      },
      env,
      allowedPaths,
    });
    return (/** @type {string} */ directory = ".") =>
      inspector(new AbortController().signal, directory);
  }
  return { dir, git, inspect: inspectorFor(), inspectorFor };
}
