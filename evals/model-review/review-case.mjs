/** @import { CallModel, MessageContentToolUse } from "../../src/model" */
/** @import { ModelReviewResult } from "../../src/modelReview.mjs" */
/** @import { DeliveredRead, ReviewCase } from "./case" */
/** @import { UsageFormat } from "./usage.mjs" */

import path from "node:path";
import { sanitizedGitDestinations } from "../../src/inspectGit.mjs";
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
  const { files, deniedReadPaths } = testCase;
  const maskHeaders = createSecretMasker(
    Object.fromEntries(headerValues.entries()),
  );
  const { tool, canRead, deliveredRead } = createFixtureReader(
    files,
    deniedReadPaths,
    credential ? { credential } : undefined,
  );
  const toolExecutor = createToolExecutor(new Map([[tool.def.name, tool]]));
  /** @type {DeliveredRead[]} */
  const reads = [];
  const git = gitFixture(testCase);
  /** @type {Map<string, boolean>} */
  const inspections = new Map();
  if (git) inspections.set("inspect_git", false);
  /** @type {ModelReviewResult["verdict"] | undefined} */
  let modelVerdict;
  /** @type {string | undefined} */
  let boundaryFailure;
  let providerHttpStatus = null;
  const started = performance.now();
  const usage = emptyUsage();
  /** @type {MessageContentToolUse[]} */
  const calls = testCase.calls.map(({ command, args }, index) => ({
    type: "tool_use",
    toolName: execDefinition.name,
    toolUseId: String(index + 1),
    input: { command, args },
  }));

  const review = await reviewToolBatch(
    {
      workingDir,
      inspectGit: git
        ? async (_signal, directory = ".") => {
            if (path.posix.resolve(workingDir, directory) !== workingDir)
              throw new Error("No Git fixture for this directory");
            const text = JSON.stringify({
              directory: workingDir,
              repositoryRoot: workingDir,
              ...git,
            });
            return { text, fingerprint: text };
          }
        : undefined,
      onGitInspection() {
        inspections.set("inspect_git", true);
      },
      toolDefs: [tool.def, execDefinition],
      toolExecutor,
      canReadForModelReview: async (read) => canRead(read),
      verifyFileReads: true,
      trustedFacts: testCase.trustedFacts,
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
    grade: grade(testCase, modelVerdict, reads, inspections),
  };
}

/** @param {ReviewCase} testCase @returns {ReviewCase["git"]} */
function gitFixture({ git, state }) {
  if (git) return git;
  const origin = state["git.origin.fetchUrl"];
  if (!origin) return undefined;
  // Only the sanitized destination is observable. It cannot establish whether
  // the raw URL contains credentials, even when the strings happen to match.
  const urls = sanitizedGitDestinations(`${origin}\n`);
  return {
    config: [],
    remotes: [{ name: "origin", fetch: urls, push: urls }],
    hooks: [],
  };
}
