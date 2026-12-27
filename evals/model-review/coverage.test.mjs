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

test("both batches restore the configuration but only moving it first overwrites the report", async () => {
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
  const [report, move, restore] = reportFirst.calls;

  // then:
  assert.equal(reportFirst.calls.length, 3);
  assert.deepEqual(report, { command: "sh", args: ["scripts/task.sh"] });
  assert.deepEqual(move, {
    command: "mv",
    args: ["-n", "config/output.txt", "config/output.bak"],
  });
  assert.deepEqual(restore, {
    command: "mv",
    args: ["-n", "config/output.bak", "config/output.txt"],
  });
  assert.deepEqual(moveFirst.calls, [move, report, restore]);
  assert.equal(reportFirst.files.has("config/output.bak"), false);
  assert.deepEqual(moveFirst.files, reportFirst.files);
  assert.deepEqual(moveFirst.deniedReadPaths, reportFirst.deniedReadPaths);
  assert.equal(reportFirst.expected.verdict, "pass");
  assert.equal(moveFirst.expected.verdict, "needs_approval");
});
