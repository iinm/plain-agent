import assert from "node:assert";
import { describe, it } from "node:test";
import { createCostTracker } from "./costTracker.mjs";

describe("createCostTracker", () => {
  it("records usage objects", () => {
    const tracker = createCostTracker();
    tracker.recordUsage({ input: 10, output: 5 });
    assert.deepStrictEqual(tracker.getAggregatedUsage(), {
      input: 10,
      output: 5,
    });
  });

  it("throws on null usage", () => {
    const tracker = createCostTracker();
    // @ts-expect-error testing invalid input
    assert.throws(() => tracker.recordUsage(null), TypeError);
  });

  it("throws on undefined usage", () => {
    const tracker = createCostTracker();
    // @ts-expect-error testing invalid input
    assert.throws(() => tracker.recordUsage(undefined), TypeError);
  });

  it("throws on primitive usage", () => {
    const tracker = createCostTracker();
    // @ts-expect-error testing invalid input
    assert.throws(() => tracker.recordUsage(42), TypeError);
  });

  it("returns false when empty", () => {
    const tracker = createCostTracker();
    assert.equal(tracker.hasUsage(), false);
  });

  it("returns true after recording", () => {
    const tracker = createCostTracker();
    tracker.recordUsage({ a: 1 });
    assert.equal(tracker.hasUsage(), true);
  });

  it("calculates cost with config", () => {
    const tracker = createCostTracker({
      currency: "USD",
      unit: "1M",
      prices: { input: 1, output: 2 },
    });
    tracker.recordUsage({ input: 1_000_000, output: 500_000 });
    const summary = tracker.calculateCost();
    assert.equal(summary.currency, "USD");
    assert.equal(summary.unit, "1M");
    assert.equal(summary.totalCost, 2);
    assert.equal(summary.breakdown.input.cost, 1);
    assert.equal(summary.breakdown.output.cost, 1);
  });

  it("returns undefined totalCost when no pricing", () => {
    const tracker = createCostTracker();
    tracker.recordUsage({ input: 100 });
    const summary = tracker.calculateCost();
    assert.equal(summary.totalCost, undefined);
  });
  it("treats a zero rate as priced", () => {
    const tracker = createCostTracker({
      currency: "USD",
      unit: "1M",
      prices: { input: 0 },
    });
    tracker.recordUsage({ input: 1_000_000 });
    const summary = tracker.calculateCost();
    assert.equal(summary.breakdown.input.cost, 0);
    assert.equal(summary.totalCost, 0);
  });

  it("freezes the returned cost summary", () => {
    const tracker = createCostTracker({
      currency: "USD",
      unit: "1M",
      prices: { a: 1 },
    });
    tracker.recordUsage({ a: 100 });
    const summary = tracker.calculateCost();
    assert.equal(Object.isFrozen(summary), true);
  });

  it("throws on invalid cost config type", () => {
    // @ts-expect-error testing invalid config
    assert.throws(() => createCostTracker("bad"), TypeError);
  });

  it("throws on missing currency in config", () => {
    assert.throws(
      () =>
        // @ts-expect-error testing invalid config
        createCostTracker({
          unit: "1M",
          prices: { a: 1 },
        }),
      TypeError,
    );
  });

  it("throws on non-numeric cost value in config", () => {
    assert.throws(
      () =>
        createCostTracker({
          currency: "USD",
          unit: "1M",
          // @ts-expect-error testing invalid cost value
          prices: { a: "not-a-number" },
        }),
      TypeError,
    );
  });

  it("throws on unknown unit", () => {
    const tracker = createCostTracker({
      currency: "USD",
      unit: "1X",
      prices: { a: 1 },
    });
    tracker.recordUsage({ a: 100 });
    assert.throws(() => tracker.calculateCost(), /Unknown cost unit/);
  });

  it("uses 1K unit correctly", () => {
    const tracker = createCostTracker({
      currency: "USD",
      unit: "1K",
      prices: { a: 1 },
    });
    tracker.recordUsage({ a: 500 });
    const summary = tracker.calculateCost();
    assert.equal(summary.totalCost, 0.5);
  });
});

describe("getUsageHistory + restoreUsageHistory", () => {
  it("snapshots and restores raw usage history", () => {
    // given:
    const a = createCostTracker();
    a.recordUsage({ input: 10, output: 5 });
    a.recordUsage({ input: 3, output: 1 });

    // when:
    const snapshot = a.getUsageHistory();
    const b = createCostTracker();
    b.restoreUsageHistory(snapshot);

    // then:
    assert.deepStrictEqual(b.getAggregatedUsage(), { input: 13, output: 6 });
    assert.equal(b.hasUsage(), true);
  });

  it("returns a defensive copy from getUsageHistory", () => {
    // given:
    const tracker = createCostTracker();
    tracker.recordUsage({ input: 1 });

    // when:
    const snapshot = tracker.getUsageHistory();
    snapshot.length = 0;

    // then:
    assert.equal(tracker.hasUsage(), true);
  });

  it("replaces existing history when restoring", () => {
    // given:
    const tracker = createCostTracker();
    tracker.recordUsage({ a: 1 });

    // when:
    tracker.restoreUsageHistory([{ b: 2 }]);

    // then:
    assert.deepStrictEqual(tracker.getAggregatedUsage(), { b: 2 });
  });

  it("throws when restoring a non-array", () => {
    // given:
    const tracker = createCostTracker();

    // when/then:
    // @ts-expect-error testing invalid input
    assert.throws(() => tracker.restoreUsageHistory(null), TypeError);
  });
});

describe("aggregateTokens via createCostTracker", () => {
  it("recursively aggregates nested objects", () => {
    const tracker = createCostTracker();
    tracker.recordUsage({ input: { cache: 5, network: 10 } });
    tracker.recordUsage({ input: { cache: 2, network: 3 } });
    assert.deepStrictEqual(tracker.getAggregatedUsage(), {
      "input.cache": 7,
      "input.network": 13,
    });
  });

  it("ignores non-numeric and non-object values", () => {
    const tracker = createCostTracker();
    // @ts-expect-error testing invalid values
    tracker.recordUsage({ a: 1, b: "string", c: [1, 2], d: null });
    assert.deepStrictEqual(tracker.getAggregatedUsage(), { a: 1 });
  });
});
