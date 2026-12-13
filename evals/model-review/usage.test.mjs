/** @import { ProviderTokenUsage } from "../../src/model" */
/** @import { Pricing, UsageFormat } from "./usage.mjs" */

import assert from "node:assert/strict";
import test from "node:test";
import { createCostTracker } from "../../src/metrics/costTracker.mjs";
import {
  configuredPricing,
  emptyUsage,
  recordReplyUsage,
  usageReport,
} from "./usage.mjs";

test("reports input, cache, and output tokens across providers", () => {
  // given:
  /** @type {[UsageFormat, ProviderTokenUsage][]} */
  const samples = [
    [
      "openai-responses",
      {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 30 },
        output_tokens: 25,
        output_tokens_details: { reasoning_tokens: 14 },
        total_tokens: 125,
      },
    ],
    [
      "openai-chat-completions",
      {
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 30 },
        completion_tokens: 25,
        total_tokens: 125,
      },
    ],
    [
      "anthropic",
      { input_tokens: 70, cache_read_input_tokens: 30, output_tokens: 25 },
    ],
    [
      "gemini",
      {
        promptTokenCount: 100,
        cachedContentTokenCount: 30,
        candidatesTokenCount: 11,
        thoughtsTokenCount: 14,
        totalTokenCount: 125,
      },
    ],
  ];

  for (const [provider, reply] of samples) {
    // when:
    const usage = emptyUsage();
    usage.apiRequests = 1;
    recordReplyUsage(usage, provider, reply);
    const result = usageReport(usage, undefined, 1);

    // then:
    assert.equal(result.inputTokens, 100, provider);
    assert.equal(result.cachedInputTokens, 30, provider);
    assert.equal(result.outputTokens, 25, provider);
    assert.equal(result.totalTokens, 125, provider);
    assert.equal(result.requestsWithoutUsage, 0, provider);
    assert.equal(result.cost, null, provider);
  }
});

test("prices ordinary input, cache reads, cache writes, and output once each", () => {
  // given:
  const usage = emptyUsage();
  usage.apiRequests = 1;
  recordReplyUsage(usage, "anthropic", {
    input_tokens: 90,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 10,
    output_tokens: 20,
  });
  /** @type {Pricing} */
  const pricing = {
    source: "override",
    config: {
      currency: "USD",
      unit: "1K",
      prices: {
        input: 2_000,
        cachedInput: 1_000,
        cacheWriteInput: 3_000,
        output: 5_000,
      },
    },
    requiredRates: ["input", "cachedInput", "cacheWriteInput", "output"],
  };

  // when:
  const result = usageReport(usage, pricing, 2);

  // then:
  assert.equal(result.totalTokens, 140);
  assert.deepEqual(result.cost, {
    currency: "USD",
    amount: 330,
    complete: true,
    averagePerCase: 165,
  });
});

test("marks partial estimates when a request, rate, or token kind is missing", () => {
  // given:
  const usage = emptyUsage();
  usage.apiRequests = 2;
  recordReplyUsage(usage, "gemini", {
    promptTokenCount: 100,
    cachedContentTokenCount: 30,
    candidatesTokenCount: 25,
    totalTokenCount: 129,
  });
  /** @type {Pricing} */
  const pricing = {
    source: "override",
    config: {
      currency: "USD",
      unit: "1K",
      prices: { input: 1_000, output: 2_000 },
    },
    requiredRates: ["input", "cachedInput", "cacheWriteInput", "output"],
  };

  // when:
  const result = usageReport(usage, pricing, 2);
  const unavailable = usageReport(
    { ...emptyUsage(), apiRequests: 1 },
    pricing,
    1,
  );

  // then:
  assert.equal(result.totalTokens, 129);
  assert.equal(result.otherTokens, 4);
  assert.equal(result.requestsWithoutUsage, 1);
  assert.deepEqual(result.cost, {
    currency: "USD",
    amount: 120,
    complete: false,
    averagePerCase: null,
  });
  assert.equal(unavailable.cost?.amount, null);
});

test("prices Gemini tool prompts as input and skips malformed counters", () => {
  // given:
  const gemini = { ...emptyUsage(), apiRequests: 1 };
  const openai = { ...emptyUsage(), apiRequests: 2 };

  // when:
  recordReplyUsage(gemini, "gemini", {
    promptTokenCount: 100,
    toolUsePromptTokenCount: 10,
    candidatesTokenCount: 15,
    totalTokenCount: 125,
  });
  recordReplyUsage(openai, "openai-responses", {
    input_tokens: 100,
    output_tokens: 25,
    input_tokens_details: "malformed",
  });
  recordReplyUsage(openai, "openai-responses", {
    input_tokens: 100,
    output_tokens: 25,
    total_tokens: "malformed",
  });

  // then:
  assert.equal(gemini.inputTokens, 110);
  assert.equal(gemini.otherTokens, 0);
  assert.equal(usageReport(openai, undefined, 1).requestsWithoutUsage, 2);
});

test("uses catalog rates with the cached input discount", () => {
  // given:
  const pricing = configuredPricing("openai-chat-completions", {
    currency: "USD",
    unit: "1K",
    prices: {
      prompt_tokens: 2000,
      "prompt_tokens_details.cached_tokens": -1500,
      completion_tokens: 4000,
    },
  });
  const usage = { ...emptyUsage(), apiRequests: 1 };

  // when:
  recordReplyUsage(usage, "openai-chat-completions", {
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens: 25,
    total_tokens: 125,
  });
  const result = usageReport(usage, pricing, 1);

  // then:
  assert.deepEqual(result.cost, {
    currency: "USD",
    amount: 255,
    complete: true,
    averagePerCase: 255,
  });
});

test("uses the same Gemini catalog rates as the session tracker and flags unpriced usage", () => {
  // given:
  const cost = {
    currency: "USD",
    unit: "1K",
    prices: {
      promptTokenCount: 2,
      candidatesTokenCount: 4,
      cachedContentTokenCount: -1,
    },
  };
  const reported = {
    promptTokenCount: 100,
    cachedContentTokenCount: 30,
    candidatesTokenCount: 25,
    toolUsePromptTokenCount: 10,
    thoughtsTokenCount: 14,
  };
  const usage = { ...emptyUsage(), apiRequests: 1 };
  const tracker = createCostTracker(cost);

  // when:
  tracker.recordUsage(reported);
  recordReplyUsage(usage, "gemini", reported);
  const result = usageReport(usage, configuredPricing("gemini", cost), 1);
  const fullyPriced = usageReport(
    usage,
    configuredPricing("gemini", {
      ...cost,
      prices: {
        ...cost.prices,
        toolUsePromptTokenCount: 2,
        thoughtsTokenCount: 4,
      },
    }),
    1,
  );

  // then:
  assert.equal(result.cost?.amount, tracker.calculateCost().totalCost);
  assert.equal(result.cost?.complete, false);
  assert.equal(fullyPriced.cost?.complete, true);
  assert.ok(
    fullyPriced.cost?.amount &&
      result.cost?.amount &&
      fullyPriced.cost.amount > result.cost.amount,
  );
});

test("rejects invalid catalog pricing units", () => {
  // given, when, and then:
  assert.throws(
    () =>
      configuredPricing("openai-chat-completions", {
        currency: "USD",
        unit: "1T",
        prices: { prompt_tokens: 2, completion_tokens: 4 },
      }),
    /needs a currency, unit, and finite input and output rates/,
  );
});
