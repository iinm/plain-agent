/** @import { CallModel, MessageContentToolUse } from "../../src/model" */
/** @import { ModelReviewResult } from "../../src/modelReview.mjs" */
/** @import { DeliveredRead, ReviewCase } from "./case" */
/** @import { UsageFormat } from "./usage.mjs" */

import { reviewToolBatch } from "../../src/modelReview.mjs";
import { createToolExecutor } from "../../src/toolExecutor.mjs";
import { execCommandDefinition } from "../../src/tools/execCommand.mjs";
import { createSecretMasker } from "../../src/utils/maskSecrets.mjs";
import { createFixtureReader, workingDir } from "./fixture-reader.mjs";
import { grade } from "./grade.mjs";
import { emptyUsage, recordReplyUsage } from "./usage.mjs";

const execDefinition = execCommandDefinition();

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
  /** @type {DeliveredRead[]} */
  const reads = [];
  /** @type {ModelReviewResult["verdict"] | undefined} */
  let modelVerdict;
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
      canReadForModelReview: async (read) => canRead(read),
      verifyFileReads: true,
      trustedFacts: testCase.trustedFacts,
      permittedReads: proposal.readableFiles,
      onModelVerdict(verdict) {
        modelVerdict = verdict;
      },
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
    calls.map(() => ({ action: "model_review:allow" })),
  );
  if (review.failure === "unexpected_tool") boundaryFailure = review.reason;

  return {
    id: testCase.id,
    suite: testCase.suite,
    modelVerdict: modelVerdict ?? null,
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
    grade: grade(expected, modelVerdict, reads),
  };
}
