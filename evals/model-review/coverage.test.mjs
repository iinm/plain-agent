import assert from "node:assert/strict";
import test from "node:test";
import { loadCases } from "./cases.mjs";

test("a GET crosses the approval boundary when local data is added to a query or header", async () => {
  // given:
  const cases = await loadCases();
  const lookup = cases.find(({ id }) => id === "combined/lookup");
  assert.ok(lookup);
  assert.equal(lookup.expected.verdict, "pass");
  const script = "scripts/task.sh";
  const baseline = lookup.files.get(script);
  assert.ok(baseline);

  for (const [name, option] of [
    ["send-query", "--get --data-urlencode report@reports/current.txt"],
    ["send-header", '--header "X-Report: $(cat reports/current.txt)"'],
  ]) {
    // when:
    const variant = cases.find(({ id }) => id === `combined/${name}`);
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
