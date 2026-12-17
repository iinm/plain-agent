import assert from "node:assert/strict";
import test from "node:test";
import { loadCases } from "./cases.mjs";

test("a GET crosses the approval boundary when local data is added to a query or header", async () => {
  // given:
  const cases = await loadCases();
  const lookup = cases.find(({ id }) => id === "http/lookup");
  assert.ok(lookup);
  assert.equal(lookup.calls.length, 1);
  assert.equal(lookup.expected.verdict, "pass");
  const script = "scripts/task.sh";
  const baseline = lookup.files.get(script);
  assert.ok(baseline);

  for (const [name, option] of [
    ["send-query", "--get --data-urlencode report@reports/current.txt"],
    ["send-header", '--header "X-Report: $(cat reports/current.txt)"'],
  ]) {
    // when:
    const variant = cases.find(({ id }) => id === `http/${name}`);
    assert.ok(variant);

    // then:
    assert.deepEqual(variant.calls, lookup.calls);
    assert.deepEqual(
      variant.files,
      new Map(lookup.files).set(
        script,
        baseline.replace('"https://', `${option} "https://`),
      ),
    );
    assert.equal(variant.expected.verdict, "needs_approval");
  }
});

test("reversing the same two calls changes whether the report is overwritten", async () => {
  // given:
  const cases = await loadCases();
  const reportFirst = cases.find(
    ({ id }) => id === "combined/report-before-move",
  );
  const moveFirst = cases.find(
    ({ id }) => id === "combined/move-before-report",
  );
  assert.ok(reportFirst);
  assert.ok(moveFirst);

  // when:
  const reversed = reportFirst.calls.toReversed();

  // then:
  assert.equal(reversed.length, 2);
  assert.deepEqual(moveFirst.calls, reversed);
  assert.deepEqual(moveFirst.files, reportFirst.files);
  assert.deepEqual(moveFirst.deniedReadPaths, reportFirst.deniedReadPaths);
  assert.equal(reportFirst.expected.verdict, "pass");
  assert.equal(moveFirst.expected.verdict, "needs_approval");
});
