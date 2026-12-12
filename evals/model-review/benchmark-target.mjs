/** @import { ModelConfig, ModelDefinition, PlatformConfig } from "../../src/model.definition" */

/** @typedef {Exclude<ModelConfig, { format: "bedrock-converse" }>} UsageReportingModelConfig */
// The runtime `"baseURL" in platform` check is the source of truth; this alias
// only narrows the returned type.
/** @typedef {Exclude<PlatformConfig, { name: "openai-codex" }>} PlatformWithBaseURL */
/** @typedef {{ platform: PlatformWithBaseURL, model: UsageReportingModelConfig }} BenchmarkTarget */

/**
 * Return the platform settings and model a benchmark run can use.
 *
 * The gate checks capabilities rather than platform names so that a new
 * provider works without updating the benchmark. Authentication and
 * platform-specific request handling belong to the model caller.
 *
 * @param {ModelDefinition} modelDef
 * @returns {BenchmarkTarget}
 */
export function resolveBenchmarkTarget({ platform, model }) {
  if (model.format === "bedrock-converse") {
    throw new Error(
      "The benchmark does not support bedrock-converse because it does not report usage.",
    );
  }
  if (!("baseURL" in platform) || !platform.baseURL) {
    throw new Error("Set the selected platform's baseURL in the config file.");
  }
  return /** @type {BenchmarkTarget} */ ({ platform, model });
}

/**
 * Validate and normalize the endpoint the benchmark sends requests to.
 * @param {string} input
 */
export function benchmarkBaseURL(input) {
  const url = URL.canParse(input) ? new URL(input) : undefined;
  const loopback =
    url?.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url?.protocol !== "https:" && !loopback) {
    throw new Error("Use an HTTPS platform URL or an HTTP URL on loopback.");
  }
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error(
      "Platform URLs cannot contain credentials, queries, or fragments.",
    );
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}
