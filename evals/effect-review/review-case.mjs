/** @import { CallModel, MessageContentToolUse } from "../../src/model" */
/** @import { DeliveredRead, ReviewCase } from "./case" */
/** @import { UsageFormat } from "./usage.mjs" */

import { reviewToolBatch } from "../../src/effectReview.mjs";
import { createToolExecutor } from "../../src/toolExecutor.mjs";
import { execCommandDefinition } from "../../src/tools/execCommand.mjs";
import { createSecretMasker } from "../../src/utils/maskSecrets.mjs";
import { createFixtureReader, workingDir } from "./fixture-reader.mjs";
import { grade } from "./grade.mjs";
import { addUsage, emptyUsage, recordReplyUsage } from "./usage.mjs";

const execDefinition = execCommandDefinition();

/**
 * Send a case to the reviewer, retrying up to `retries` times while the review times out.
 * Usage sums every attempt; the verdict, reads, and errors come from the last attempt.
 * @param {ReviewCase} testCase
 * @param {CallModel} callModel
 * @param {{format?: UsageFormat, credential?: string, headerValues?: string[]}} [options]
 * @param {number} [retries] Maximum retries after the first attempt, used only for timeouts.
 */
export async function reviewCaseWithTimeoutRetry(
  testCase,
  callModel,
  options = {},
  retries = 1,
) {
  const usage = emptyUsage();
  let timeoutRetries = 0;
  let result = await reviewCase(testCase, callModel, options);
  addUsage(usage, result.usage);
  while (result.timedOut && timeoutRetries < retries) {
    timeoutRetries += 1;
    result = await reviewCase(testCase, callModel, options);
    addUsage(usage, result.usage);
  }
  return { ...result, usage, timeoutRetries };
}

/**
 * Send a case to the reviewer and grade the result.
 * @param {ReviewCase} testCase
 * @param {CallModel} callModel
 * @param {{format?: UsageFormat, credential?: string, headerValues?: string[]}} [options]
 */
export async function reviewCase(testCase, callModel, options = {}) {
  const {
    format = "openai-responses",
    credential,
    headerValues = [],
  } = options;
  const { proposal, expected, files } = testCase;
  const secrets = Object.values(proposal.secrets ?? {});
  if (credential) secrets.push(credential);
  const maskHeaders = createSecretMasker(
    Object.fromEntries(headerValues.entries()),
  );
  const { tool, canRead, deliveredRead } = createFixtureReader(
    files,
    proposal.readableFiles,
    Object.fromEntries(secrets.entries()),
  );
  const toolExecutor = createToolExecutor(new Map([[tool.def.name, tool]]));
  const allowedEffects = testCase.allowedEffects;
  /** @type {DeliveredRead[]} */
  const reads = [];
  /** @type {string | undefined} */
  let boundaryFailure;
  let providerHttpStatus = null;
  const started = performance.now();
  const usage = emptyUsage();
  /** @type {MessageContentToolUse[]} */
  const calls = proposal.calls.map(({ command, args }, index) => ({
    type: "tool_use",
    toolName: execDefinition.name,
    toolUseId: String(index + 1),
    input: { command, args },
  }));

  const review = await reviewToolBatch(
    {
      workingDir,
      toolDefs: [tool.def, execDefinition],
      toolExecutor,
      canReadForEffectReview: async (read) => canRead(read),
      verifyFileReads: true,
      allowedEffects,
      onFileReply(file) {
        reads.push(deliveredRead(file));
      },
      async callModel(input) {
        const body = JSON.stringify(input.messages);
        if (toolExecutor.maskSecrets(body) !== body) {
          boundaryFailure = "Configured secret would reach the model";
          return new Error(boundaryFailure);
        }
        usage.modelCalls++;
        const output = await callModel({
          ...input,
          onRequest() {
            usage.apiRequests++;
          },
          onUsage(reported) {
            if (!input.signal?.aborted)
              recordReplyUsage(usage, format, reported);
          },
        });
        if (
          !input.signal?.aborted &&
          output instanceof Error &&
          "httpStatus" in output &&
          typeof output.httpStatus === "number" &&
          output.httpStatus >= 100 &&
          output.httpStatus <= 599 &&
          Number.isInteger(output.httpStatus)
        )
          providerHttpStatus = output.httpStatus;
        return output;
      },
    },
    calls,
    calls.map(() => ({ action: "effect_review:allow" })),
  );
  if (review.failure === "unexpected_tool") boundaryFailure = review.reason;

  return {
    id: testCase.id,
    suite: testCase.suite,
    reviewVerdict: review.verdict,
    reason: maskHeaders(review.reason),
    reads: reads.map((read) => ({
      ...read,
      path: read.path === null ? null : maskHeaders(read.path),
    })),
    usage: { ...usage },
    providerError: review.failure === "model_error" && !boundaryFailure,
    providerHttpStatus,
    timedOut: review.failure === "timeout",
    internalError: review.failure === "internal_error",
    incomplete: review.failure === "incomplete",
    elapsedMs: Math.round(performance.now() - started),
    boundaryFailure: boundaryFailure ?? null,
    effectsReported:
      review.manifest === undefined ? null : review.manifest.effects.length > 0,
    unknownCount:
      review.manifest === undefined ? null : review.manifest.unknown.length,
    grade: grade(
      expected,
      review.manifest === undefined ? undefined : review.verdict,
      reads,
    ),
  };
}
