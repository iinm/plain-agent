import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfiguredModel } from "../../src/config.mjs";
import { createModelCaller } from "../../src/model.mjs";
import {
  benchmarkBaseURL,
  resolveBenchmarkTarget,
} from "./benchmark-target.mjs";
import { loadCases, suites } from "./cases.mjs";
import { summarize } from "./grade.mjs";
import { writeReports } from "./report.mjs";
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
  const { platform, model } = resolveBenchmarkTarget(modelDef);
  const target =
    "baseURL" in platform && platform.baseURL
      ? { ...platform, baseURL: benchmarkBaseURL(platform.baseURL) }
      : platform;
  const pricing = values.pricing
    ? await readPricing(values.pricing)
    : configuredPricing(model.format, modelDef.cost);
  const callModel = createModelCaller(
    { ...modelDef, platform: target },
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
  const started = performance.now();
  let failed = false;
  run: for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const testCase of cases) {
      const result = {
        ...settings,
        attempt,
        ...(await reviewCase(testCase, callModel, {
          format: model.format,
          credential: "apiKey" in platform ? platform.apiKey : undefined,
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
            : result.internalError
              ? "internal review error"
              : result.incomplete
                ? "incomplete model response"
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
      if (
        result.boundaryFailure ||
        result.providerError ||
        result.timedOut ||
        result.internalError ||
        result.incomplete
      ) {
        failed = true;
        break run;
      }
    }
  }
  const summary = {
    ...settings,
    plannedRuns,
    durationMs: Math.round(performance.now() - started),
    complete: !failed && results.length === plannedRuns,
    ...(pricing && { pricing: pricing.config, pricingSource: pricing.source }),
    ...summarize(results, pricing),
  };
  await writeFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { mode: 0o600 },
  );
  await writeReports(runDir, summary, results, cases);
  console.log(JSON.stringify({ runDir, ...summary }, null, 2));
  if (failed) process.exitCode = 2;
}
