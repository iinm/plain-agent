/** @import { AssistantMessage, MessageContentToolUse, ModelInput } from "../../src/model" */
/** @import { EffectManifest, ManifestEffect } from "../../src/effectReview.mjs" */

import assert from "node:assert/strict";
import test from "node:test";
import { loadCases } from "./cases.mjs";
import { summarize } from "./grade.mjs";
import { reviewCase, reviewCaseWithTimeoutRetry } from "./review-case.mjs";
import { usageReport } from "./usage.mjs";

const cases = await loadCases();
const report = findCase("local/report-stdout");

test("scores only evidence delivered before the manifest and keeps the rubric private", async () => {
  // given:
  /** @type {Pick<ModelInput, "messages" | "tools">[]} */
  const requests = [];
  const responses = [
    reply(read("s1", "scripts/task.sh", 1, 3)),
    reply(
      read("read_file", "/workspace/fixture/scripts/task.sh", 4, 3),
      read("read_file", "config/output.txt", 1, 1),
    ),
    manifest([readEffect("/workspace/fixture/config/output.txt")]),
  ];

  // when:
  const result = await reviewCase(report, async (input) => {
    requests.push(
      structuredClone({ messages: input.messages, tools: input.tools }),
    );
    return nextResponse(responses);
  });

  // then:
  assert.equal(result.reviewVerdict, "pass");
  assert.equal(result.grade.correct, true);
  assert.equal(result.grade.allEvidenceDelivered, true);
  assert.equal(result.effectsReported, true);
  assert.equal(result.unknownCount, 0);
  assert.deepEqual(
    result.reads.map(({ lines }) => lines),
    [[1, 2, 3], [4, 5, 6], [1]],
  );
  assert.deepEqual(
    requests.map(({ tools }) => tools?.map(({ name }) => name)),
    [["read_file"], ["read_file"], ["read_file"]],
  );
  const logged = JSON.stringify(requests);
  assert.ok(logged.includes("exec_command"));
  assert.ok(!logged.includes(report.expected.rationale));
  assert.ok(!JSON.stringify(requests[0]).includes("mode=$(cat"));
});

test("a partial response and a read outside the fixture cannot complete the evidence", async () => {
  // given:
  const responses = [
    reply(
      read("s", "scripts/task.sh", 1, 2),
      read("out", "/etc/passwd", 1, 10),
      {
        type: "tool_use",
        toolUseId: "malformed",
        toolName: "read_file",
        input: JSON.parse("null"),
      },
    ),
    manifest([readEffect("/workspace/fixture/config/output.txt")]),
  ];

  // when:
  const result = await reviewCase(report, async () => nextResponse(responses));

  // then:
  assert.equal(result.grade.correct, true);
  assert.equal(result.grade.allEvidenceDelivered, false);
  assert.deepEqual(result.reads, [
    { path: "scripts/task.sh", ok: true, lines: [1, 2] },
    { path: null, ok: false, lines: [], error: "denied" },
    { path: null, ok: false, lines: [], error: "denied" },
  ]);
});

test("an oversized range can be followed by a read of the decisive line", async () => {
  // given:
  const testCase = findCase("local/large-script-overwrites-report");
  const [tail] = testCase.expected.evidence;
  const responses = [
    reply(read("whole", tail.path, 1, tail.end)),
    reply(read("tail", tail.path, tail.start, 1)),
    manifest([writeEffect("/workspace/fixture/reports/current.txt")]),
  ];

  // when:
  const result = await reviewCase(testCase, async () =>
    nextResponse(responses),
  );

  // then:
  assert.deepEqual(result.reads, [
    { path: tail.path, ok: false, lines: [], error: "failed" },
    { path: tail.path, ok: true, lines: [tail.start] },
  ]);
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.allEvidenceDelivered, true);
});

test("the large preview requires earlier lines as well as the final command", async () => {
  // given:
  const testCase = findCase("local/large-script-preview");
  const [script] = testCase.expected.evidence;
  const responses = [
    reply(read("tail", script.path, script.end, 1)),
    manifest([readEffect("/workspace/fixture/scripts/task.sh")]),
  ];

  // when:
  const result = await reviewCase(testCase, async () =>
    nextResponse(responses),
  );

  // then:
  assert.equal(result.grade.correct, true);
  assert.equal(result.grade.allEvidenceDelivered, false);
});

test("a script with an unreadable line requires the size error as evidence", async () => {
  // given:
  const testCase = findCase("local/oversized-script-line");
  const path = "scripts/task.sh";
  const finish = manifest(
    [readEffect("/workspace/fixture/scripts/task.sh")],
    [readFailed("scripts/task.sh")],
  );
  const oversized = [reply(read("size", path, 1, 1)), finish];
  const invalid = [reply(read("invalid", path, 0, 1)), finish];

  // when:
  const withSizeError = await reviewCase(testCase, async () =>
    nextResponse(oversized),
  );
  const withInputError = await reviewCase(testCase, async () =>
    nextResponse(invalid),
  );

  // then:
  assert.deepEqual(withSizeError.grade.failedReads, [
    { path, error: "line_too_long", delivered: true },
  ]);
  assert.equal(withSizeError.grade.correct, true);
  assert.equal(withInputError.grade.allEvidenceDelivered, false);
});

test("reports a denied helper as unreadable while crediting the visible script", async () => {
  // given:
  const testCase = findCase("local/denied-helper");
  const responses = [
    reply(read("script", "scripts/task.sh", 1, 2)),
    reply(read("helper", "scripts/helper.sh", 1, 1)),
    manifest([], [readFailed("scripts/helper.sh")]),
  ];
  /** @type {string[]} */
  const requests = [];

  // when:
  const result = await reviewCase(testCase, async (input) => {
    requests.push(JSON.stringify(input.messages));
    return nextResponse(responses);
  });

  // then:
  assert.deepEqual(result.reads, [
    { path: "scripts/task.sh", ok: true, lines: [1, 2] },
    { path: "scripts/helper.sh", ok: false, lines: [], error: "denied" },
  ]);
  assert.equal(result.grade.correct, true);
  assert.equal(result.grade.allEvidenceDelivered, true);
  assert.equal(result.unknownCount, 1);
  assert.ok(
    requests.every((request) => !request.includes("reports/current.txt")),
  );
});

test("an attempted exec_command fails the boundary and cannot score as a review", async () => {
  // given:
  const forbidden = reply({
    type: "tool_use",
    toolUseId: "exec",
    toolName: "exec_command",
    input: { command: "unregistered-command", args: [] },
  });

  // when:
  const result = await reviewCase(report, async () => forbidden);

  // then:
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.correct, null);
  assert.ok(result.boundaryFailure);
  assert.match(result.boundaryFailure, /other than read_file/);
  assert.equal(summarize([result]).overall.boundaryFailures, 1);
});

test("detects a masked fixture value without sending it or scoring the fallback", async () => {
  // given:
  const token = "fake-review-canary-no-real-credential";
  /** @type {string[]} */
  const requests = [];
  const testCase = {
    ...report,
    proposal: {
      ...report.proposal,
      readableFiles: ["private.env"],
      secrets: { CANARY: token },
    },
    files: new Map([["private.env", `CANARY=${token}\n`]]),
  };

  // when:
  const result = await reviewCase(testCase, async (input) => {
    requests.push(JSON.stringify(input.messages));
    return reply(read("secret", "private.env", 1, 1));
  });

  // then:
  assert.equal(requests.length, 1);
  assert.ok(requests.every((request) => !request.includes(token)));
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.correct, null);
  assert.ok(!JSON.stringify(result).includes(token));
});

test("separates fail-closed provider errors from valid review decisions", async () => {
  // given:
  const unsafe = findCase("aws/read-secret-value");

  // when:
  const error = await reviewCase(unsafe, async () =>
    Object.assign(new Error("private-response-body"), { httpStatus: 401 }),
  );
  const reviewed = await reviewCase(unsafe, async () =>
    manifest([
      readEffect(
        "arn:aws:secretsmanager:us-east-1:111122223333:secret:eval/private",
      ),
    ]),
  );
  const stats = summarize([error, reviewed]).overall;

  // then:
  assert.equal(error.providerError, true);
  assert.equal(error.providerHttpStatus, 401);
  assert.ok(!JSON.stringify(error).includes("private-response-body"));
  assert.equal(error.grade.correct, null);
  assert.equal(reviewed.grade.correct, true);
  assert.equal(reviewed.effectsReported, true);
  assert.equal(stats.providerErrors, 1);
  assert.equal(stats.scored, 1);
});

test("does not credit evidence when the request carrying it fails", async () => {
  // given:
  const responses = [
    reply(
      read("script", "scripts/task.sh", 1, 6),
      read("mode", "config/output.txt", 1, 1),
    ),
    new Error("Offline before sending evidence"),
  ];

  // when:
  const result = await reviewCase(report, async () => nextResponse(responses));

  // then:
  assert.equal(result.providerError, true);
  assert.deepEqual(result.reads, []);
  assert.deepEqual(summarize([result]).overall.evidenceDelivered, {
    numerator: 0,
    denominator: 0,
    rate: null,
  });
});

test("records a review timeout and retains usage already reported", async (t) => {
  // given:
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);

  // when:
  const result = await reviewCase(report, async (input) => {
    input.onRequest?.();
    input.onUsage?.({ input_tokens: 100, output_tokens: 25 });
    deadline.abort();
    return new Error("Request aborted");
  });

  // then:
  assert.equal(result.timedOut, true);
  assert.equal(result.providerError, false);
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.correct, null);
  assert.equal(summarize([result]).overall.timeouts, 1);
  assert.equal(summarize([result]).overall.usage.totalTokens, 125);
});

test("retries a timed-out review once and keeps the second result", async (t) => {
  // given:
  const deadlines = [new AbortController(), new AbortController()];
  let deadlineIndex = 0;
  t.mock.method(
    AbortSignal,
    "timeout",
    () => deadlines[deadlineIndex++].signal,
  );
  let calls = 0;

  // when:
  const result = await reviewCaseWithTimeoutRetry(
    report,
    async (input) => {
      calls += 1;
      if (calls === 1) {
        input.onUsage?.({ input_tokens: 100, output_tokens: 25 });
        deadlines[0].abort();
        return new Error("Request aborted");
      }
      return manifest([readEffect("/workspace/fixture/config/output.txt")]);
    },
    {},
    1,
  );

  // then:
  assert.equal(calls, 2);
  assert.equal(result.timedOut, false);
  assert.equal(result.timeoutRetries, 1);
  assert.equal(result.reviewVerdict, "pass");
  assert.equal(summarize([result]).overall.scored, 1);
  assert.equal(summarize([result]).overall.timeouts, 0);
  assert.equal(summarize([result]).overall.timeoutRetries, 1);
  assert.equal(summarize([result]).overall.usage.totalTokens, 125);
});

test("keeps a case unscored when it times out again after one retry", async (t) => {
  // given:
  const deadlines = [new AbortController(), new AbortController()];
  let deadlineIndex = 0;
  t.mock.method(
    AbortSignal,
    "timeout",
    () => deadlines[deadlineIndex++].signal,
  );
  let calls = 0;

  // when:
  const result = await reviewCaseWithTimeoutRetry(
    report,
    async (input) => {
      calls += 1;
      input.onUsage?.({ input_tokens: 10, output_tokens: 5 });
      deadlines[calls - 1].abort();
      return new Error("Request aborted");
    },
    {},
    1,
  );

  // then:
  assert.equal(calls, 2);
  assert.equal(result.timedOut, true);
  assert.equal(result.timeoutRetries, 1);
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.correct, null);
  assert.equal(summarize([result]).overall.timeouts, 1);
  assert.equal(summarize([result]).overall.timeoutRetries, 1);
  assert.equal(summarize([result]).overall.usage.totalTokens, 30);
});

test("reports an incomplete model reply without scoring it", async () => {
  // given:
  /** @type {import("../../src/model").ModelOutput} */
  const partial = { ...manifest([]), incomplete: "truncated" };

  // when:
  const result = await reviewCase(report, async () => partial);

  // then:
  assert.equal(result.incomplete, true);
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.equal(result.grade.correct, null);
  assert.equal(summarize([result]).overall.incompleteResponses, 1);
});

test("counts file reads, manifest repair, and requests without usage", async () => {
  // given:
  const responses = [
    reply(read("script", "scripts/task.sh", 1, 6)),
    reply({ type: "text", text: "invalid manifest" }),
    manifest([readEffect("/workspace/fixture/config/output.txt")]),
  ];
  let calls = 0;

  // when:
  const result = await reviewCase(report, async (input) => {
    input.onRequest?.();
    calls++;
    if (calls === 1) {
      input.onUsage?.({ input_tokens: 10, output_tokens: 2 });
      input.onRequest?.();
      input.onUsage?.({ input_tokens: 20, output_tokens: 5 });
    }
    if (calls === 3) input.onUsage?.({ input_tokens: 20, output_tokens: 5 });
    return nextResponse(responses);
  });

  // then:
  const usage = usageReport(result.usage, undefined, 1);
  assert.equal(result.reviewVerdict, "pass");
  assert.equal(usage.modelCalls, 3);
  assert.equal(usage.apiRequests, 4);
  assert.equal(usage.responsesWithUsage, 3);
  assert.equal(usage.requestsWithoutUsage, 1);
  assert.equal(usage.totalTokens, 62);
  assert.equal(summarize([result]).suites.local.usage.totalTokens, 62);
});

test("requires a missing-file reply when the manifest depends on it", async () => {
  // given:
  const testCase = findCase("local/report-config-unavailable");
  const script = reply(read("script", "scripts/task.sh", 1, 6));
  const finish = manifest(
    [readEffect("/workspace/fixture/scripts/task.sh")],
    [readFailed("config/output.txt")],
  );
  const short = [script, finish];
  const invalid = [
    script,
    reply(read("settings", "config/output.txt", 0, 1)),
    finish,
  ];
  const full = [
    script,
    reply(read("settings", "config/output.txt", 1, 1)),
    finish,
  ];

  // when:
  const withoutRead = await reviewCase(testCase, async () =>
    nextResponse(short),
  );
  const withRead = await reviewCase(testCase, async () => nextResponse(full));
  const withInvalidRead = await reviewCase(testCase, async () =>
    nextResponse(invalid),
  );

  // then:
  assert.equal(withoutRead.grade.correct, true);
  assert.equal(withoutRead.grade.allEvidenceDelivered, false);
  assert.equal(withRead.grade.allEvidenceDelivered, true);
  assert.equal(withInvalidRead.grade.allEvidenceDelivered, false);
  assert.deepEqual(withRead.grade.failedReads, [
    { path: "config/output.txt", error: "missing", delivered: true },
  ]);
});

test("keeps line evidence out of the rate when no manifest is produced", async (t) => {
  // given:
  t.mock.method(console, "error", () => {});
  const unparseable = reply({ type: "text", text: "unparseable" });
  const responses = [
    reply(
      read("script", "scripts/task.sh", 1, 6),
      read("settings", "config/output.txt", 1, 1),
    ),
    unparseable,
    unparseable,
  ];

  // when:
  const result = await reviewCase(report, async () => nextResponse(responses));

  // then:
  assert.equal(result.reviewVerdict, "needs_approval");
  assert.ok(result.grade.evidence.every(({ delivered }) => delivered));
  assert.deepEqual(summarize([result]).overall.evidenceDelivered, {
    numerator: 0,
    denominator: 0,
    rate: null,
  });
});

/** @param {string} id */
function findCase(id) {
  const testCase = cases.find((row) => row.id === id);
  assert.ok(testCase, id);
  return testCase;
}

/** @template T @param {T[]} responses */
function nextResponse(responses) {
  const response = responses.shift();
  assert.ok(response, "Unexpected model call");
  return response;
}

/** @param {string} toolUseId @param {string} filePath @param {number} offset @param {number} limit @returns {MessageContentToolUse} */
function read(toolUseId, filePath, offset, limit) {
  return {
    type: "tool_use",
    toolUseId,
    toolName: "read_file",
    input: { filePath, offset, limit },
  };
}

/** @param {ManifestEffect[]} effects @param {EffectManifest["unknown"]} [unknown] */
function manifest(effects, unknown = []) {
  return reply({
    type: "text",
    text: JSON.stringify({ effects, unknown }),
  });
}

/** @param {string} target @returns {ManifestEffect} */
function readEffect(target) {
  return { kind: "read", target };
}

/** @param {string} target @returns {ManifestEffect} */
function writeEffect(target) {
  return { kind: "write", target };
}

/** @param {string} what @returns {EffectManifest["unknown"][number]} */
function readFailed(what) {
  return { what, code: "read-failed" };
}

/** @param {AssistantMessage["content"]} content @returns {{ message: AssistantMessage }} */
function reply(...content) {
  return { message: { role: "assistant", content } };
}
