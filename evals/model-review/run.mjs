import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfiguredModel } from "../../src/config.mjs";
import { createModelCaller } from "../../src/model.mjs";
import { loadCases, suites } from "./cases.mjs";
import { summarize } from "./grade.mjs";
import { reviewCase } from "./review-case.mjs";
import {
  addUsage,
  configuredPricing,
  emptyUsage,
  readPricing,
  usageReport,
} from "./usage.mjs";

const usage = [
  "node evals/model-review/run.mjs --model NAME+VARIANT [--config FILE]",
  `  [--suite ${suites.join("|")}] [--case SUITE/NAME] [--repeat NUMBER]`,
  "  [--output DIRECTORY] [--pricing FILE] [--list]",
].join("\n");

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      config: { type: "string", multiple: true, default: [] },
      suite: { type: "string" },
      case: { type: "string" },
      repeat: { type: "string", default: "1" },
      output: { type: "string" },
      pricing: { type: "string" },
      list: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const cases = (await loadCases()).filter(
    ({ id, suite }) =>
      (!values.suite || values.suite === suite) &&
      (!values.case || values.case === id),
  );
  if (!cases.length) throw new Error("No matching cases");
  if (values.list) {
    for (const { id } of cases) console.log(id);
    return;
  }
  if (!values.model) throw new Error(usage);
  const repeat = Number(values.repeat);
  if (!Number.isSafeInteger(repeat) || repeat < 1)
    throw new Error("--repeat must be a positive integer");
  const runId = randomUUID();
  const modelDef = await loadConfiguredModel(values.model, values.config, {
    ...process.env,
    PLAIN_AGENT_SESSION_ID: runId,
  });
  const { platform, model } = modelDef;
  if (
    (platform.name !== "openai" &&
      platform.name !== "openai-compatible" &&
      platform.name !== "anthropic" &&
      platform.name !== "gemini") ||
    model.format === "bedrock-converse"
  ) {
    throw new Error(
      "The benchmark needs a model that connects directly with an API key.",
    );
  }
  if (!platform.apiKey || !platform.baseURL) {
    throw new Error(
      "Set the selected platform's URL and credentials in the config file.",
    );
  }
  const baseURL = modelPlatformURL(platform.baseURL);
  const pricing = values.pricing
    ? await readPricing(values.pricing)
    : configuredPricing(model.format, modelDef.cost);
  const callModel = createModelCaller(
    { ...modelDef, platform: { ...platform, baseURL } },
    { explicitCaching: false },
  );
  const base =
    values.output ?? fileURLToPath(new URL("./results/", import.meta.url));
  const runDir = path.join(
    base,
    `${new Date().toISOString().replaceAll(":", "-")}-${runId}`,
  );
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const records = path.join(runDir, "cases.jsonl");
  const settings = {
    provider: platform.name,
    platformVariant: platform.variant,
    model: values.model,
    providerModel: model.config.model,
    modelSettingsHash: createHash("sha256")
      .update(
        JSON.stringify(
          {
            format: model.format,
            config: Object.fromEntries(
              Object.entries(model.config).filter(
                ([key]) => key !== "prompt_cache_key",
              ),
            ),
          },
          (_key, value) => {
            if (!value || typeof value !== "object" || Array.isArray(value))
              return value;
            return Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            );
          },
        ),
      )
      .digest("hex"),
    repeat,
    count: cases.length,
  };
  const plannedRuns = cases.length * repeat;
  const cumulativeUsage = emptyUsage();
  const results = [];
  let failed = false;
  run: for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const testCase of cases) {
      const result = {
        ...settings,
        attempt,
        ...(await reviewCase(testCase, callModel, {
          format: model.format,
          credential: platform.apiKey,
          headerValues: Object.values(platform.customHeaders ?? {}),
        })),
      };
      results.push(result);
      await appendFile(
        records,
        `${JSON.stringify({ ...result, usage: usageReport(result.usage, pricing, 1) })}\n`,
        { mode: 0o600 },
      );
      const outcome =
        result.boundaryFailure ??
        (result.timedOut
          ? "review timed out"
          : result.providerError
            ? result.providerHttpStatus
              ? `provider error (HTTP ${result.providerHttpStatus})`
              : "provider error"
            : (result.modelVerdict ?? "no model verdict"));
      addUsage(cumulativeUsage, result.usage);
      const running = usageReport(cumulativeUsage, pricing, results.length);
      const cost =
        running.cost?.amount == null
          ? ""
          : ` | ${running.cost.complete ? "est." : "partial est."} ${running.cost.currency} ${running.cost.amount.toPrecision(4)}`;
      console.error(
        `[${results.length}/${plannedRuns}] ${result.id} #${attempt} ${outcome} | ${running.totalTokens} tokens | ${running.requestsWithoutUsage} requests without usage${cost}`,
      );
      if (result.boundaryFailure || result.providerError || result.timedOut) {
        failed = true;
        break run;
      }
    }
  }
  const summary = {
    ...settings,
    plannedRuns,
    complete: !failed && results.length === plannedRuns,
    ...(pricing && { pricing: pricing.config, pricingSource: pricing.source }),
    ...summarize(results, pricing),
  };
  await writeFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ runDir, ...summary }, null, 2));
  if (failed) process.exitCode = 2;
}

/** @param {string} input */
function modelPlatformURL(input) {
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
