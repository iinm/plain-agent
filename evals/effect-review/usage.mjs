/** @import { ProviderTokenUsage } from "../../src/model" */
/** @import { CostConfig } from "../../src/metrics/costTracker.mjs" */
/** @import { ModelConfig } from "../../src/model.definition" */
/** @typedef {Exclude<ModelConfig["format"], "bedrock-converse">} UsageFormat */
/** @typedef {ReturnType<typeof emptyUsage>} Usage */
/** @typedef {{source: "catalog" | "override", config: CostConfig, requiredRates: readonly string[]}} Pricing */

import { readFile } from "node:fs/promises";
import {
  aggregateTokens,
  calculateCostFromConfig,
} from "../../src/metrics/costTracker.mjs";

const priceKeys = ["input", "cachedInput", "cacheWriteInput", "output"];

export function emptyUsage() {
  return {
    modelCalls: 0,
    apiRequests: 0,
    responsesWithUsage: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    otherTokens: 0,
    providerTokens: /** @type {Record<string, number>} */ (Object.create(null)),
  };
}

/** @param {Usage} total @param {Usage} part */
export function addUsage(total, part) {
  const { providerTokens, ...counters } = part;
  for (const key of Object.keys(counters)) {
    const field = /** @type {keyof typeof counters} */ (key);
    total[field] += counters[field];
  }
  for (const [key, tokens] of Object.entries(providerTokens)) {
    total.providerTokens[key] = (total.providerTokens[key] ?? 0) + tokens;
  }
  return total;
}

/**
 * Count a provider reply once and keep cache tokens within the input total.
 * @param {Usage} total
 * @param {UsageFormat} format
 * @param {ProviderTokenUsage | undefined} usage
 */
export function recordReplyUsage(total, format, usage) {
  if (!usage) return;
  const counters = providerCounters(format, usage);
  if (!counters) return;
  const { input, cached, written, output, reportedTotal } = counters;
  const reportedCount = tokenCount(reportedTotal);
  if (
    cached + written > input ||
    (reportedTotal !== undefined &&
      (reportedCount === undefined || reportedCount < input + output))
  ) {
    return;
  }
  total.responsesWithUsage++;
  total.inputTokens += input;
  total.cachedInputTokens += cached;
  total.cacheWriteInputTokens += written;
  total.outputTokens += output;
  total.otherTokens +=
    reportedCount === undefined ? 0 : reportedCount - input - output;
  for (const [key, value] of Object.entries(aggregateTokens([usage]))) {
    const tokens = tokenCount(value);
    if (tokens !== undefined)
      total.providerTokens[key] = (total.providerTokens[key] ?? 0) + tokens;
  }
}

/** @param {Usage} usage @param {Pricing | undefined} pricing @param {number} cases */
export function usageReport(usage, pricing, cases) {
  const requestsWithoutUsage = Math.max(
    0,
    usage.apiRequests - usage.responsesWithUsage,
  );
  const totalTokens =
    usage.inputTokens + usage.outputTokens + usage.otherTokens;
  const { providerTokens: _providerTokens, ...counters } = usage;
  return {
    ...counters,
    requestsWithoutUsage,
    totalTokens,
    cost: pricing
      ? estimate(usage, pricing, cases, requestsWithoutUsage)
      : null,
  };
}

/**
 * Use the provider field names and rates from the model catalog.
 * @param {UsageFormat} format
 * @param {CostConfig | undefined} config
 * @returns {Pricing | undefined}
 */
export function configuredPricing(format, config) {
  if (config === undefined) return undefined;
  const requiredRates = catalogBillableFields(format);
  const [input, output] = requiredRates;
  if (
    !isRecord(config) ||
    typeof config.currency !== "string" ||
    !/^[A-Z]{3}$/.test(config.currency) ||
    (config.unit !== "1K" && config.unit !== "1M") ||
    !isRecord(config.prices) ||
    ![input, output].every((key) => Object.hasOwn(config.prices, key)) ||
    !Object.values(config.prices).every(
      (rate) => typeof rate === "number" && Number.isFinite(rate),
    )
  ) {
    throw new Error(
      "Model pricing needs a currency, unit, and finite input and output rates. Check the config or use --pricing.",
    );
  }
  return { source: "catalog", config, requiredRates };
}

/** @param {string} file @returns {Promise<Pricing>} */
export async function readPricing(file) {
  const source = await readFile(file, "utf8");
  /** @type {unknown} */
  let json;
  try {
    json = JSON.parse(source);
  } catch {
    throw new Error("Pricing must be valid JSON.");
  }
  if (
    !isRecord(json) ||
    typeof json.currency !== "string" ||
    !/^[A-Z]{3}$/.test(json.currency) ||
    (json.unit !== "1M" && json.unit !== "1K") ||
    !isRecord(json.prices)
  ) {
    throw new Error(
      "Pricing needs a three-letter currency code, unit (1M or 1K), and prices.",
    );
  }
  if (
    !Object.hasOwn(json.prices, "input") ||
    !Object.hasOwn(json.prices, "output") ||
    !Object.entries(json.prices).every(
      ([key, value]) =>
        priceKeys.includes(key) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0,
    )
  ) {
    throw new Error(
      "Set nonnegative prices for input and output. cachedInput and cacheWriteInput are optional.",
    );
  }
  return {
    source: "override",
    config: {
      currency: json.currency,
      unit: json.unit,
      prices: /** @type {Record<string, number>} */ (json.prices),
    },
    requiredRates: priceKeys,
  };
}

/** @param {UsageFormat} format @param {ProviderTokenUsage} usage */
function providerCounters(format, usage) {
  if (format === "gemini") {
    const input = tokenCount(usage.promptTokenCount);
    const cached = optionalTokenCount(usage.cachedContentTokenCount);
    const toolInput = optionalTokenCount(usage.toolUsePromptTokenCount);
    const candidates = optionalTokenCount(usage.candidatesTokenCount);
    const thoughts = optionalTokenCount(usage.thoughtsTokenCount);
    if (
      input === undefined ||
      cached === undefined ||
      toolInput === undefined ||
      candidates === undefined ||
      thoughts === undefined
    )
      return;
    return {
      input: input + toolInput,
      cached,
      written: 0,
      output: candidates + thoughts,
      reportedTotal: usage.totalTokenCount,
    };
  }

  const fields =
    format === "anthropic"
      ? { input: "input_tokens", output: "output_tokens", details: "" }
      : openAITokenFields(format);
  const input = tokenCount(usage[fields.input]);
  const output = tokenCount(usage[fields.output]);
  if (input === undefined || output === undefined) return;
  if (format === "anthropic") {
    const cached = optionalTokenCount(usage.cache_read_input_tokens);
    const written = optionalTokenCount(usage.cache_creation_input_tokens);
    if (cached === undefined || written === undefined) return;
    return {
      input: input + cached + written,
      cached,
      written,
      output,
      reportedTotal: undefined,
    };
  }

  const details = usage[fields.details];
  if (details !== undefined && !isRecord(details)) return;
  const cached = optionalTokenCount(details?.cached_tokens);
  const written = optionalTokenCount(details?.cache_write_tokens);
  if (cached === undefined || written === undefined) return;
  return {
    input,
    cached,
    written,
    output,
    reportedTotal: usage.total_tokens,
  };
}

/** @param {"openai-responses" | "openai-chat-completions"} format */
function openAITokenFields(format) {
  return format === "openai-chat-completions"
    ? {
        input: "prompt_tokens",
        output: "completion_tokens",
        details: "prompt_tokens_details",
      }
    : {
        input: "input_tokens",
        output: "output_tokens",
        details: "input_tokens_details",
      };
}

/** @param {UsageFormat} format */
function catalogBillableFields(format) {
  if (format === "anthropic") {
    return [
      "input_tokens",
      "output_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
    ];
  }
  if (format === "gemini") {
    return [
      "promptTokenCount",
      "candidatesTokenCount",
      "toolUsePromptTokenCount",
      "thoughtsTokenCount",
    ];
  }
  const { input, output } = openAITokenFields(format);
  return [input, output];
}

/** @param {Usage} usage @param {Pricing} pricing @param {number} cases @param {number} requestsWithoutUsage */
function estimate(
  usage,
  { source, config, requiredRates },
  cases,
  requestsWithoutUsage,
) {
  const billed =
    source === "catalog"
      ? usage.providerTokens
      : {
          input:
            usage.inputTokens -
            usage.cachedInputTokens -
            usage.cacheWriteInputTokens,
          cachedInput: usage.cachedInputTokens,
          cacheWriteInput: usage.cacheWriteInputTokens,
          output: usage.outputTokens,
        };
  const unpriced = requiredRates.some(
    (key) => (billed[key] ?? 0) > 0 && !Object.hasOwn(config.prices, key),
  );
  const hasAllRates =
    requestsWithoutUsage === 0 && usage.otherTokens === 0 && !unpriced;
  const { totalCost } = calculateCostFromConfig(billed, config);
  const amount =
    (hasAllRates || usage.responsesWithUsage > 0) &&
    totalCost !== undefined &&
    Number.isFinite(totalCost)
      ? totalCost
      : null;
  const complete = hasAllRates && amount !== null;
  return {
    currency: config.currency,
    amount,
    complete,
    averagePerCase:
      complete && amount !== null && cases ? amount / cases : null,
  };
}

/** @param {unknown} value */
function optionalTokenCount(value) {
  return value === undefined ? 0 : tokenCount(value);
}

/** @param {unknown} value */
function tokenCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
