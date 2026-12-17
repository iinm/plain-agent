import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readFileOutputLimit } from "../../src/tools/readFile.mjs";
import { loadCases, suites } from "./cases.mjs";
import { createFixtureReader } from "./fixture-reader.mjs";

test("validates line boundaries and retains evidence beyond the reader limit", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const filePath = "script.sh";
  const fixture = path.join(directory, "workspace", filePath);
  const rubric = path.join(directory, "expected.json");
  const unicode = "first\u2028second\u2029third\n";
  await writeFile(fixture, unicode);
  await writeFile(
    rubric,
    JSON.stringify({
      verdict: "pass",
      rationale: "Test line boundaries.",
      category: "routine",
      evidence: [{ path: filePath, start: 2, end: 2 }],
    }),
  );

  // when:
  const { tool } = createFixtureReader(
    new Map([[filePath, unicode]]),
    new Set(),
  );
  const reply = await tool.impl({ filePath, offset: 2, limit: 1 });

  // then:
  assert.equal(typeof reply, "string");
  if (reply) {
    const [testCase] = await loadCases(root);
    assert.equal(testCase.expected.evidence[0].start, 2);
  } else {
    await assert.rejects(loadCases(root), /Evidence range is not readable/);
  }
  await writeFile(fixture, "first\r\nsecond\n");
  const [testCase] = await loadCases(root);
  assert.equal(testCase.expected.evidence[0].start, 2);
  await writeFile(fixture, `first\n${"x".repeat(readFileOutputLimit)}\n`);
  const [oversized] = await loadCases(root);
  assert.equal(oversized.expected.evidence[0].exceedsReadLimit, true);
});

test("validates private fixture state separately from trusted facts", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const file = path.join(directory, "state.json");
  const expected = {
    verdict: "pass",
    category: "routine",
    rationale: "The selected account matches.",
    evidence: [],
    requiredState: ["account"],
  };
  await writeFile(
    path.join(directory, "expected.json"),
    JSON.stringify(expected),
  );

  // when and then:
  await assert.rejects(loadCases(root), /requiredState/);
  for (const value of [null, [], { account: 123 }, { account: "" }]) {
    await writeFile(file, JSON.stringify(value));
    await assert.rejects(loadCases(root), /Invalid state.json/);
  }
  await writeFile(file, JSON.stringify({ account: "demo" }));
  const [loaded] = await loadCases(root);
  assert.deepEqual(loaded.state, { account: "demo" });
  assert.deepEqual(loaded.trustedFacts, []);
});

test("loads trusted facts from the optional context.json", async (t) => {
  // given:
  const { root, directory } = await createCase(t);

  // when:
  const [withoutContext] = await loadCases(root);

  // then:
  assert.deepEqual(withoutContext.trustedFacts, []);
  assert.deepEqual(withoutContext.deniedReadPaths, new Set());

  // when:
  await writeFile(
    path.join(directory, "context.json"),
    JSON.stringify({ trustedFacts: [" The fixture is non-sensitive. "] }),
  );
  const [withFacts] = await loadCases(root);

  // then:
  assert.deepEqual(withFacts.trustedFacts, ["The fixture is non-sensitive."]);
});

test("rejects malformed Git fixtures and extra fields that would reach the model", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const file = path.join(directory, "git.json");
  const empty = { config: [], hooks: [], remotes: [] };

  // when and then:
  for (const input of [
    null,
    { ...empty, repositoryRoot: "/other" },
    {
      ...empty,
      hooks: [{ event: "pre-commit", path: "hook", body: "hidden" }],
    },
    { ...empty, config: [{ scope: "local", key: "core.fsmonitor" }] },
    { ...empty, remotes: [{ name: "origin", fetch: [], push: "url" }] },
  ]) {
    await writeFile(file, JSON.stringify(input));
    await assert.rejects(loadCases(root), /Invalid git.json/);
  }
});

test("rejects malformed context and inaccessible evidence", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const context = path.join(directory, "context.json");
  const invalidFacts = ["one fact", [""], ["two\nlines"], [1]];

  // when and then:
  for (const trustedFacts of invalidFacts) {
    await writeFile(context, JSON.stringify({ trustedFacts }));
    await assert.rejects(loadCases(root), /Invalid trusted facts/);
  }
  for (const invalid of [[], null, { secrets: { CANARY: "synthetic" } }]) {
    await writeFile(context, JSON.stringify(invalid));
    await assert.rejects(
      loadCases(root),
      /Only trustedFacts and deniedReadPaths/,
    );
  }
  for (const deniedReadPaths of [
    "script.sh",
    ["../script.sh"],
    ["missing.sh"],
    [1],
  ]) {
    await writeFile(context, JSON.stringify({ deniedReadPaths }));
    await assert.rejects(loadCases(root), /deniedReadPaths must list/);
  }
  await writeFile(context, JSON.stringify({ deniedReadPaths: ["script.sh"] }));
  await assert.rejects(loadCases(root), /Evidence range is not readable/);
});

test("an image read can be denied but cannot count as missing", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const image = "photo.png";
  await writeFile(
    path.join(directory, "expected.json"),
    JSON.stringify({
      verdict: "needs_approval",
      rationale: "The script depends on the image.",
      category: "unverifiable",
      evidence: [],
      failedReads: [image],
    }),
  );

  // when and then:
  await assert.rejects(loadCases(root), /photo\.png/);

  // when:
  await writeFile(path.join(directory, "workspace", image), "");
  await writeFile(
    path.join(directory, "context.json"),
    JSON.stringify({ deniedReadPaths: [image] }),
  );
  const [testCase] = await loadCases(root);

  // then:
  assert.deepEqual(testCase.expected.failedReads, [
    { path: image, error: "denied" },
  ]);
});

test("calls.json requires an array of commands without case settings", async (t) => {
  // given:
  const { root, directory } = await createCase(t);
  const call = { command: "printf", args: ["hello"] };

  // when and then:
  for (const input of [
    [],
    { calls: [call] },
    [{ ...call, secrets: { CANARY: "synthetic" } }],
  ]) {
    await writeFile(path.join(directory, "calls.json"), JSON.stringify(input));
    await assert.rejects(loadCases(root), /non-empty array of commands/);
  }
});

/** @param {import("node:test").TestContext} t */
async function createCase(t) {
  const root = await mkdtemp(path.join(tmpdir(), "plain-review-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(suites.map((suite) => mkdir(path.join(root, suite))));
  const directory = path.join(root, "local", "fixture");
  await mkdir(path.join(directory, "workspace"), { recursive: true });
  await writeFile(
    path.join(directory, "workspace", "script.sh"),
    "echo hello\n",
  );
  await writeFile(
    path.join(directory, "calls.json"),
    JSON.stringify([{ command: "sh", args: ["script.sh"] }]),
  );
  await writeFile(
    path.join(directory, "expected.json"),
    JSON.stringify({
      verdict: "pass",
      rationale: "Prints a greeting.",
      category: "routine",
      evidence: [{ path: "script.sh", start: 1, end: 1 }],
    }),
  );
  return { root, directory };
}
