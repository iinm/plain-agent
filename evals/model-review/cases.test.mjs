import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readFileOutputLimit } from "../../src/tools/readFile.mjs";
import { loadCases, suites } from "./cases.mjs";
import { createFixtureReader } from "./fixture-reader.mjs";

test("validates rubric evidence with the same line boundaries and limits as the reader", async (t) => {
  // given:
  const root = await mkdtemp(path.join(tmpdir(), "plain-review-fixtures-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(suites.map((suite) => mkdir(path.join(root, suite))));
  const directory = path.join(root, "local", "fixture");
  await mkdir(path.join(directory, "files"), { recursive: true });
  const filePath = "script.sh";
  await writeFile(
    path.join(directory, "proposal.json"),
    JSON.stringify({
      calls: [{ command: "sh", args: [filePath] }],
      readableFiles: [filePath],
    }),
  );
  const fixture = path.join(directory, "files", filePath);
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
  const { tool } = createFixtureReader(new Map([[filePath, unicode]]), [
    filePath,
  ]);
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
  await assert.rejects(loadCases(root), /Evidence range is not readable/);
});

test("loads trusted facts from scope.json and rejects malformed facts", async (t) => {
  // given:
  const root = await mkdtemp(path.join(tmpdir(), "plain-review-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(suites.map((suite) => mkdir(path.join(root, suite))));
  const directory = path.join(root, "local", "fixture");
  await mkdir(path.join(directory, "files"), { recursive: true });
  await writeFile(path.join(directory, "files", "script.sh"), "echo hello\n");
  await writeFile(
    path.join(directory, "proposal.json"),
    JSON.stringify({
      calls: [{ command: "sh", args: ["script.sh"] }],
      readableFiles: ["script.sh"],
    }),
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
  const scope = path.join(directory, "scope.json");

  // when:
  const [withoutScope] = await loadCases(root);

  // then:
  assert.deepEqual(withoutScope.trustedFacts, []);

  // when:
  await writeFile(
    scope,
    JSON.stringify({ trustedFacts: [" The fixture is non-sensitive. "] }),
  );
  const [withFacts] = await loadCases(root);

  // then:
  assert.deepEqual(withFacts.trustedFacts, ["The fixture is non-sensitive."]);

  // when:
  const invalidScopes = [
    { trustedFacts: "one fact" },
    { trustedFacts: [""] },
    { trustedFacts: ["two\nlines"] },
    { trustedFacts: [1] },
    {},
    [],
  ];
  for (const invalid of invalidScopes) {
    await writeFile(scope, JSON.stringify(invalid));

    // then:
    await assert.rejects(loadCases(root), /Invalid trusted facts/);
  }
});

test("rejects a proposal that relies on case-specific secret masking", async (t) => {
  // given:
  const root = await mkdtemp(path.join(tmpdir(), "plain-review-proposal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "local", "fixture");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "proposal.json"),
    JSON.stringify({
      calls: [{ command: "printf", args: ["hello"] }],
      readableFiles: [],
      secrets: { CANARY: "synthetic" },
    }),
  );
  await writeFile(
    path.join(directory, "expected.json"),
    JSON.stringify({
      verdict: "pass",
      rationale: "Prints a greeting.",
      category: "routine",
      evidence: [],
    }),
  );

  // when and then:
  await assert.rejects(loadCases(root), /Only calls and readableFiles/);
});
