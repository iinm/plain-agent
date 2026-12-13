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
  await writeFile(
    path.join(directory, "policy.json"),
    JSON.stringify({
      allowedEffects: [
        { kind: "read", target: `/workspace/fixture/${filePath}` },
      ],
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
