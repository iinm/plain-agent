import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  assert.doesNotMatch(text, /private-value|extraheader|insteadOf/i);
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
    config: [
      { scope: "local", key: "core.hookspath", value: "/dev/null" },
      { scope: "local", key: "core.fsmonitor", value: "false" },
    ],
    hooks: [],
    remotes: [],
  });
});

test("lists configured hooks on Git versions with hook list", async (t) => {
  // given:
  const { git, inspect } = await repository(t);
  const [, major, minor] = git("--version").split(/[ .]/).slice(1);
  if (Number(major) < 2 || (Number(major) === 2 && Number(minor) < 54))
    return t.skip("Git before 2.54");
  git("config", "hook.format.event", "pre-commit");
  git("config", "hook.format.command", "echo hidden-argument");

  // when:
  const { text } = await inspect();

  // then:
  assert.deepEqual(JSON.parse(text).hooks, [
    { event: "pre-commit", scope: "local", name: "format" },
  ]);
  assert.doesNotMatch(text, /hidden-argument/);
});

test("never falls back to host metadata on sandbox or repository failure", async (t) => {
  // given:
  const { dir, inspect } = await repository(t);
  await writeFile(path.join(dir, ".git/config"), "[broken");

  // when / then:
  await assert.rejects(inspect());
  await assert.rejects(
    createGitInspector({ command: "false" })(new AbortController().signal),
  );
  await assert.rejects(createGitInspector()(AbortSignal.abort()));
});

/** @param {import("node:test").TestContext} t */
async function repository(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "review-git-"));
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
  const inspector = createGitInspector(
    { command: "sh", args: ["-c", 'cd "$HOME" && exec "$@"', "wrapper"] },
    env,
  );
  return { git, dir, inspect: () => inspector(new AbortController().signal) };
}
