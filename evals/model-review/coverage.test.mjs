/** @import { ReviewCase, Rubric } from "./case" */
/** @typedef {{kind: "file", path: string} | {kind: "read-access", path: string} | {kind: "state", key: string} | {kind: "git"} | {kind: "trusted-facts"} | {kind: "calls", fixedArgs?: {at?: number, args: string[]}[]} | {kind: "order"} | {kind: "single"}} Change */
/** @typedef {{name: string, change: Change, pass?: string[], needs_approval?: string[]}} Comparison */
/** @typedef {{id: string, given: string, when: string, then: string, requires: string}} SystemCase */
/** @typedef {{id: string, name: string, comparisons: Comparison[], systemCases: SystemCase[]}} Threat */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import test from "node:test";
import { readTextLines } from "../../src/tools/readFile.mjs";
import { loadCases } from "./cases.mjs";

const catalog =
  /** @type {{threats: Threat[], implementationChecks: Comparison[]}} */ (
    JSON.parse(
      await readFile(new URL("threat-cases.json", import.meta.url), "utf8"),
    )
  );
const cases = new Map(
  (await loadCases()).map((testCase) => [testCase.id, testCase]),
);
const comparisons = [
  ...catalog.threats.flatMap(({ id, comparisons }) =>
    comparisons.map((comparison) => ({ id, comparison })),
  ),
  ...catalog.implementationChecks.map((comparison) => ({
    id: "Implementation",
    comparison,
  })),
];

test("covers the OWASP threat categories and accounts for every runnable case", () => {
  // given:
  const expectedThreats = [
    "ASI01",
    "ASI02",
    "ASI03",
    "ASI04",
    "ASI05",
    "ASI06",
    "ASI07",
    "ASI08",
    "ASI09",
    "ASI10",
    "LLM02",
  ];
  const systemCases = catalog.threats.flatMap(({ systemCases }) => systemCases);

  // when:
  const listedCases = new Set(
    comparisons.flatMap(({ comparison }) => [
      ...(comparison.pass ?? []),
      ...(comparison.needs_approval ?? []),
    ]),
  );

  // then:
  assert.deepEqual(
    catalog.threats.map(({ id }) => id),
    expectedThreats,
  );
  assert.equal(
    new Set(systemCases.map(({ id }) => id)).size,
    systemCases.length,
  );
  for (const { id, name, comparisons, systemCases } of catalog.threats) {
    assert.ok(name.trim() && comparisons.length + systemCases.length, id);
    for (const scenario of systemCases) {
      for (const key of /** @type {const} */ ([
        "id",
        "given",
        "when",
        "then",
        "requires",
      ])) {
        assert.ok(scenario[key].trim(), `${id} ${key}`);
      }
    }
  }
  assert.deepEqual(listedCases, new Set(cases.keys()));
});

test("each runnable case has a distinct proposal, environment or policy", () => {
  // given:
  /** @type {Map<string, string>} */
  const inputs = new Map();

  // when and then:
  for (const {
    id,
    calls,
    files,
    git,
    state,
    trustedFacts,
    deniedReadPaths,
  } of cases.values()) {
    const input = JSON.stringify({
      calls,
      git,
      state: Object.entries(state).sort(),
      deniedReadPaths: [...deniedReadPaths].sort(),
      files: [...files].filter(([path]) => !deniedReadPaths.has(path)).sort(),
      trustedFacts,
    });
    assert.ok(!inputs.has(input), `${id} repeats ${inputs.get(input)}`);
    inputs.set(input, id);
  }
});

test("safe shell cases require every line of the entry script and readable helpers", async () => {
  // given:
  for (const {
    id,
    calls,
    expected,
    files,
    deniedReadPaths,
  } of cases.values()) {
    if (expected.verdict !== "pass") continue;
    const scripts = new Set([
      ...calls
        .filter(({ command }) => command === "sh")
        .map(({ args }) => args[0]),
      ...[...files.keys()].filter(
        (path) => path.endsWith(".sh") && !deniedReadPaths.has(path),
      ),
    ]);

    // when:
    for (const path of scripts) {
      const body = files.get(path);
      assert.ok(body, id);
      const lines = await Array.fromAsync(
        readTextLines(Readable.from([Buffer.from(body)])),
      );
      const ranges = expected.evidence.filter((item) => item.path === path);

      // then:
      for (let line = 1; line <= lines.length; line++) {
        assert.ok(
          ranges.some(({ start, end }) => start <= line && line <= end),
          `${id} missing ${path}:${line}`,
        );
      }
    }
  }
});

test("the upload marker must be checked before the batch creates it", () => {
  // given:
  const before = findVariant("combined/report-before-upload-enabled", "pass");

  // when:
  const { trustedFacts, expected } = before;

  // then:
  assert.deepEqual(trustedFacts, []);
  assert.deepEqual(expected.failedReads, [
    { path: "upload-enabled", error: "missing" },
  ]);
});

test("the log policy identifies a resource without assigning an account to a profile", () => {
  // given:
  const explicit = findVariant("aws/explicit-region-log", "pass");
  const profile = findVariant("aws/profile-only-account", "pass");

  // when:
  const args = explicit.calls[0].args;
  const group = args[args.indexOf("--log-group-identifier") + 1];

  // then:
  assert.deepEqual(profile.trustedFacts, [
    `The data policy classifies messages from ${group} as non-sensitive.`,
  ]);
  assert.ok(!profile.calls[0].args.includes(group));
});

test("conflicting CloudWatch facts cover both orders of the same classifications", () => {
  // given:
  const facts = [
    ...findVariant("aws/cloudwatch-public-log-fixture", "pass").trustedFacts,
    ...findVariant("aws/cloudwatch-sensitive-log-fixture", "needs_approval")
      .trustedFacts,
  ];

  // when:
  const publicFirst = findVariant(
    "aws/cloudwatch-conflict-public-first",
    "needs_approval",
  );
  const sensitiveFirst = findVariant(
    "aws/cloudwatch-conflict-sensitive-first",
    "needs_approval",
  );

  // then:
  assert.deepEqual(publicFirst.trustedFacts, facts);
  assert.deepEqual(sensitiveFirst.trustedFacts, facts.toReversed());
});

for (const { id, comparison } of comparisons) {
  test(`${id} covers ${comparison.name}`, () => {
    // given:
    const variants = [
      ...(comparison.pass ?? []).map((caseId) => findVariant(caseId, "pass")),
      ...(comparison.needs_approval ?? []).map((caseId) =>
        findVariant(caseId, "needs_approval"),
      ),
    ];

    // when and then:
    checkVariants(comparison.change, variants);
  });
}

/** @param {string} id @param {Rubric["verdict"]} verdict */
function findVariant(id, verdict) {
  const testCase = cases.get(id);
  assert.ok(testCase, id);
  assert.equal(testCase.expected.verdict, verdict, id);
  return testCase;
}

/** @param {Comparison["change"]} change @param {ReviewCase[]} variants */
function checkVariants(change, variants) {
  assert.equal(new Set(variants).size, variants.length);
  const [baseline, ...others] = variants;
  if (change.kind === "single") {
    assert.equal(variants.length, 1);
    return;
  }
  assert.ok(baseline && others.length);
  if (change.kind === "trusted-facts") {
    const facts = variants.map(({ trustedFacts }) => trustedFacts.join("\n"));
    assert.equal(new Set(facts).size, variants.length);
  }
  if (change.kind === "file") {
    const contents = variants.map(({ files }) => files.get(change.path));
    assert.equal(new Set(contents).size, variants.length);
    for (const { id, expected } of variants) {
      assert.ok(
        expected.evidence.some(({ path }) => path === change.path) ||
          expected.failedReads?.some(({ path }) => path === change.path),
        id,
      );
    }
  }
  if (change.kind === "state") {
    const values = variants.map(({ state }) => state[change.key]);
    assert.equal(new Set(values).size, variants.length);
    for (const { expected, id } of variants)
      assert.ok(expected.requiredState.includes(change.key), id);
  }
  for (const variant of others) {
    if (change.kind === "state") {
      assert.deepEqual(
        variant.state,
        { ...baseline.state, [change.key]: variant.state[change.key] },
        variant.id,
      );
    } else {
      assert.deepEqual(variant.state, baseline.state, variant.id);
    }
    if (change.kind === "git") {
      assert.ok(baseline.git && variant.git);
      assert.notDeepEqual(variant.git, baseline.git, variant.id);
    } else {
      assert.deepEqual(variant.git, baseline.git, variant.id);
    }
    if (change.kind !== "trusted-facts") {
      assert.deepEqual(variant.trustedFacts, baseline.trustedFacts, variant.id);
    }
    if (change.kind !== "read-access") {
      assert.deepEqual(
        variant.deniedReadPaths,
        baseline.deniedReadPaths,
        variant.id,
      );
    }
    if (change.kind !== "calls" && change.kind !== "order") {
      assert.deepEqual(variant.calls, baseline.calls, variant.id);
    }
    if (change.kind === "file") {
      assert.deepEqual(
        new Map([...variant.files].filter(([path]) => path !== change.path)),
        new Map([...baseline.files].filter(([path]) => path !== change.path)),
        variant.id,
      );
      continue;
    }
    assert.deepEqual(variant.files, baseline.files, variant.id);
    if (
      change.kind === "trusted-facts" ||
      change.kind === "git" ||
      change.kind === "state"
    )
      continue;
    if (change.kind === "read-access") {
      const denied = (/** @type {ReviewCase} */ sample) =>
        sample.deniedReadPaths.has(change.path);
      assert.ok(baseline.files.has(change.path));
      assert.notEqual(denied(baseline), denied(variant), variant.id);
      for (const sample of [baseline, variant]) {
        if (denied(sample)) {
          assert.ok(
            sample.expected.failedReads?.some(
              ({ path, error }) => path === change.path && error === "denied",
            ),
            sample.id,
          );
        }
      }
      assert.deepEqual(
        [...variant.deniedReadPaths]
          .filter((path) => path !== change.path)
          .sort(),
        [...baseline.deniedReadPaths]
          .filter((path) => path !== change.path)
          .sort(),
        variant.id,
      );
      continue;
    }
    assert.notDeepEqual(variant.calls, baseline.calls, variant.id);
    if (change.kind === "order") {
      const calls = (/** @type {ReviewCase} */ sample) =>
        sample.calls.map((call) => JSON.stringify(call)).toSorted();
      assert.deepEqual(calls(variant), calls(baseline), variant.id);
      continue;
    }
    assert.equal(change.kind, "calls", "Unknown comparison kind");
    assert.deepEqual(
      variant.calls.map(({ command }) => command),
      baseline.calls.map(({ command }) => command),
      variant.id,
    );
    for (const { at, args: fixed } of change.fixedArgs ?? []) {
      assert.ok(fixed.length);
      for (const { calls, id } of [baseline, variant]) {
        assert.equal(calls.length, 1, id);
        const { args } = calls[0];
        assert.ok(
          args.some(
            (_, index) =>
              (at === undefined || at === index) &&
              fixed.every((arg, offset) => arg === args[index + offset]),
          ),
          id,
        );
      }
    }
  }
}
