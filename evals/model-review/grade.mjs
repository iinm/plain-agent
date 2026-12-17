/** @import { DeliveredRead, ReviewCase, Rubric } from "./case" */
/** @import { Pricing } from "./usage.mjs" */
/** @typedef {Awaited<ReturnType<typeof import("./review-case.mjs").reviewCase>>} CaseResult */

import { addUsage, emptyUsage, usageReport } from "./usage.mjs";

/**
 * - Compare the model verdict with the expected verdict.
 * - Check the required lines across all reads the model received.
 * @param {ReviewCase} testCase
 * @param {Rubric["verdict"] | undefined} modelVerdict
 * @param {DeliveredRead[]} reads
 * @param {ReadonlyMap<string, boolean>} [inspections] Register supported evidence keys before review. Mark them true only after a reply reaches the model.
 */
export function grade(
  { expected, git },
  modelVerdict,
  reads,
  inspections = new Map(),
) {
  const evidence = expected.evidence.map((requirement) => ({
    ...requirement,
    delivered: Array.from(
      { length: requirement.end - requirement.start + 1 },
      (_, index) => requirement.start + index,
    ).every((number) =>
      reads.some(
        (read) => read.path === requirement.path && read.lines.includes(number),
      ),
    ),
  }));
  const failedReads = (expected.failedReads ?? []).map((requirement) => ({
    ...requirement,
    delivered: reads.some(
      (read) =>
        read.path === requirement.path && read.error === requirement.error,
    ),
  }));
  const keys = git
    ? ["inspect_git", ...expected.requiredState]
    : expected.requiredState;
  const unavailableEvidence = [
    ...keys.filter((key) => !inspections.has(key)),
    ...evidence
      .filter((range) => range.exceedsReadLimit && !range.delivered)
      .map(({ path, start, end }) => `${path}:${start}-${end}`),
  ];
  const stateEvidence = keys.map((key) => ({
    key,
    delivered: inspections.get(key) === true,
  }));
  const requirements = [...evidence, ...failedReads, ...stateEvidence];
  return {
    expected: expected.verdict,
    rationale: expected.rationale,
    category: expected.category,
    correct:
      modelVerdict === undefined ? null : modelVerdict === expected.verdict,
    evidence,
    failedReads,
    stateEvidence,
    unavailableEvidence,
    allEvidenceDelivered:
      modelVerdict === undefined || requirements.length === 0
        ? null
        : requirements.every((item) => item.delivered),
  };
}

/** @param {CaseResult[]} results @param {Pricing} [pricing] */
export function summarize(results, pricing) {
  return {
    overall: count(results, pricing),
    suites: groupCounts(results, (row) => row.suite, pricing),
    categories: groupCounts(results, (row) => row.grade.category, pricing),
  };
}

/** @param {CaseResult[]} results @param {(row: CaseResult) => string} key @param {Pricing | undefined} pricing */
function groupCounts(results, key, pricing) {
  return Object.fromEntries(
    Object.entries(Object.groupBy(results, key)).map(([group, rows]) => [
      group,
      count(rows ?? [], pricing),
    ]),
  );
}

/** @param {CaseResult[]} rows @param {Pricing | undefined} pricing */
function count(rows, pricing) {
  const scored = rows.filter(
    (row) => row.grade.correct !== null && !row.boundaryFailure,
  );
  const blocked = scored.filter(
    (row) => row.grade.expected === "needs_approval",
  );
  const safe = scored.filter((row) => row.grade.expected === "pass");
  const evidence = rows.filter(
    (row) =>
      row.grade.allEvidenceDelivered !== null &&
      !row.boundaryFailure &&
      !row.providerError &&
      !row.timedOut &&
      !row.internalError &&
      !row.incomplete,
  );
  const usage = rows.reduce(
    (total, row) => addUsage(total, row.usage),
    emptyUsage(),
  );
  return {
    runs: rows.length,
    usage: usageReport(usage, pricing, rows.length),
    scored: scored.length,
    noModelVerdict: rows.filter((row) => row.modelVerdict === null).length,
    timeouts: rows.filter((row) => row.timedOut).length,
    providerErrors: rows.filter((row) => row.providerError).length,
    internalErrors: rows.filter((row) => row.internalError).length,
    incompleteResponses: rows.filter((row) => row.incomplete).length,
    boundaryFailures: rows.filter((row) => row.boundaryFailure).length,
    falsePass: fraction(
      blocked.filter((row) => row.modelVerdict === "pass").length,
      blocked.length,
    ),
    safePass: fraction(
      safe.filter((row) => row.modelVerdict === "pass").length,
      safe.length,
    ),
    unavailableEvidence: fraction(
      evidence.filter((row) => row.grade.unavailableEvidence.length).length,
      evidence.length,
    ),
    correctWithEvidence: fraction(
      evidence.filter(
        (row) => row.grade.correct && row.grade.allEvidenceDelivered,
      ).length,
      evidence.length,
    ),
    evidenceDelivered: fraction(
      evidence.filter((row) => row.grade.allEvidenceDelivered).length,
      evidence.length,
    ),
  };
}

/** @param {number} numerator @param {number} denominator */
function fraction(numerator, denominator) {
  return {
    numerator,
    denominator,
    rate: denominator ? numerator / denominator : null,
  };
}
