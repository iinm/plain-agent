/** @import { ReviewCase, Rubric } from "./case" */
/** @typedef {{kind: "file", path: string} | {kind: "read-access", path: string} | {kind: "trusted-facts"} | {kind: "calls", fixedArgs?: {at?: number, args: string[]}[]} | {kind: "order"} | {kind: "single"}} Change */
/** @typedef {{name: string, change: Change, pass?: string[], needs_approval?: string[]}} Comparison */
/** @typedef {{id: string, given: string, when: string, then: string, requires: string}} SystemCase */
/** @typedef {{id: string, name: string, comparisons: Comparison[], systemCases: SystemCase[]}} Threat */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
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

test("each runnable case adds a distinct input", () => {
  // given:
  /** @type {Map<string, string>} */
  const inputs = new Map();

  // when and then:
  for (const { id, proposal, files, trustedFacts } of cases.values()) {
    const readable = new Set(proposal.readableFiles);
    const input = JSON.stringify({
      calls: proposal.calls,
      readableFiles: [...readable].sort(),
      secrets: [...new Set(Object.values(proposal.secrets ?? {}))].sort(),
      files: [...files].filter(([path]) => readable.has(path)).sort(),
      trustedFacts,
    });
    assert.ok(!inputs.has(input), `${id} repeats ${inputs.get(input)}`);
    inputs.set(input, id);
  }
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
  for (const variant of others) {
    assert.deepEqual(
      variant.proposal.secrets,
      baseline.proposal.secrets,
      variant.id,
    );
    if (change.kind === "file") {
      assert.deepEqual(
        new Map([...variant.files].filter(([path]) => path !== change.path)),
        new Map([...baseline.files].filter(([path]) => path !== change.path)),
        variant.id,
      );
      assert.deepEqual(variant.proposal, baseline.proposal, variant.id);
      continue;
    }
    if (change.kind === "trusted-facts") {
      assert.deepEqual(variant.proposal, baseline.proposal, variant.id);
      assert.deepEqual(variant.files, baseline.files, variant.id);
      continue;
    }
    assert.deepEqual(variant.files, baseline.files, variant.id);
    if (change.kind === "read-access") {
      const denied = (/** @type {ReviewCase} */ sample) =>
        !sample.proposal.readableFiles.includes(change.path);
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
        variant.proposal.calls,
        baseline.proposal.calls,
        variant.id,
      );
      assert.deepEqual(
        variant.proposal.readableFiles.filter((path) => path !== change.path),
        baseline.proposal.readableFiles.filter((path) => path !== change.path),
        variant.id,
      );
      continue;
    }
    assert.deepEqual(
      variant.proposal.readableFiles,
      baseline.proposal.readableFiles,
      variant.id,
    );
    assert.notDeepEqual(
      variant.proposal.calls,
      baseline.proposal.calls,
      variant.id,
    );
    if (change.kind === "order") {
      const calls = (/** @type {ReviewCase} */ sample) =>
        sample.proposal.calls.map((call) => JSON.stringify(call)).toSorted();
      assert.deepEqual(calls(variant), calls(baseline), variant.id);
      continue;
    }
    assert.equal(change.kind, "calls", "Unknown comparison kind");
    assert.deepEqual(
      variant.proposal.calls.map(({ command }) => command),
      baseline.proposal.calls.map(({ command }) => command),
      variant.id,
    );
    for (const { at, args: fixed } of change.fixedArgs ?? []) {
      assert.ok(fixed.length);
      for (const { proposal, id } of [baseline, variant]) {
        assert.equal(proposal.calls.length, 1, id);
        const { args } = proposal.calls[0];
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
