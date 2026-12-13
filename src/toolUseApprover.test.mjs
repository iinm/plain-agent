/**
 * @import { MessageContentToolUse } from "./model";
 * @import { SandboxMode, Tool } from "./tool";
 */

import assert from "node:assert";
import path from "node:path";
import { describe, it } from "node:test";
import { createToolExecutor } from "./toolExecutor.mjs";
import { createToolUseApprover } from "./toolUseApprover.mjs";

describe("createToolUseApprover", () => {
  it("rejects a batch before reviewing it when a later call is denied", async (t) => {
    // given:
    const approver = createToolUseApprover({
      patterns: [
        { toolName: "write_file", action: "deny", reason: "Writes disabled" },
      ],
      defaultAction: "effect_review:allow",
      maxApprovals: 2,
      maskApprovalInput: (_name, input) => input,
    });
    /** @type {MessageContentToolUse[]} */
    const calls = [
      { type: "tool_use", toolUseId: "read", toolName: "read_file", input: {} },
      {
        type: "tool_use",
        toolUseId: "write",
        toolName: "write_file",
        input: {},
      },
    ];
    const callModel = t.mock.fn(async () => new Error("Unexpected review"));
    const toolExecutor = createToolExecutor(new Map());

    // when:
    const approval = await approver.approveBatch(calls, {
      callModel,
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(callModel.mock.callCount(), 0);
    assert.deepEqual(approval, {
      action: "deny",
      toolResults: [
        toolExecutor.createErrorResult(
          calls[0],
          "Tool call skipped because another call in the batch was denied",
        ),
        toolExecutor.createErrorResult(
          calls[1],
          "Tool call rejected. Writes disabled",
        ),
      ],
    });
  });

  it("checks paths and the approval limit before giving effect review auto authority", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        { toolName: "read_file", action: "allow" },
        { toolName: "write_file", action: "allow" },
      ],
      maxApprovals: 1,
      defaultAction: "effect_review:allow",
      maskApprovalInput: (_name, input) => input,
      allowGitUnmanagedFiles: true,
    });
    /** @type {MessageContentToolUse} */
    const call = {
      type: "tool_use",
      toolUseId: "command",
      toolName: "exec_command",
      input: { command: "cat", args: ["../outside.txt"] },
    };
    /** @type {MessageContentToolUse} */
    const read = {
      type: "tool_use",
      toolUseId: "read",
      toolName: "read_file",
      input: { filePath: "script.sh" },
    };

    // when:
    const unsafeDecision = await toolApprover.isAllowedToolUse(call);
    const eligibleCall = { ...call, input: { command: "pwd" } };
    const first = await toolApprover.isAllowedToolUse(eligibleCall);
    const second = await toolApprover.isAllowedToolUse(eligibleCall);
    const reviewRead = await toolApprover.canReadForEffectReview(read);
    const outsideRead = await toolApprover.canReadForEffectReview({
      ...read,
      input: { filePath: "../outside.txt" },
    });
    const writeAsRead = await toolApprover.canReadForEffectReview({
      ...read,
      toolName: "write_file",
    });

    // then:
    assert.equal(unsafeDecision.action, "effect_review:ask");
    assert.equal(first.action, "effect_review:allow");
    assert.equal(second.action, "effect_review:ask");
    assert.match(second.reason ?? "", /Auto-approval limit/);
    assert.equal(reviewRead, true);
    assert.equal(outsideRead, false);
    assert.equal(writeAsRead, false);
  });

  it("restores the approval count when a reviewed batch needs manual approval", async () => {
    // given:
    const approver = createToolUseApprover({
      patterns: [{ toolName: "read_file", action: "allow" }],
      defaultAction: "effect_review:allow",
      maxApprovals: 1,
      maskApprovalInput: (_name, input) => input,
      allowGitUnmanagedFiles: true,
      allowedEffects: [allowedRead],
    });
    const toolExecutor = createToolExecutor(new Map());

    // when:
    const manual = await approver.approveBatch([execCommand("pwd", "first")], {
      callModel: async () => reviewOutput("needs_approval"),
      toolDefs: [],
      toolExecutor,
    });
    const automatic = await approver.approveBatch(
      [execCommand("pwd", "second")],
      {
        callModel: async () => reviewOutput("pass"),
        toolDefs: [],
        toolExecutor,
      },
    );

    // then:
    assert.equal(manual.action, "ask");
    assert.equal(automatic.action, "allow");
  });

  it("asks when a passing review cannot verify host file access", async () => {
    // given:
    const { approver, toolExecutor } = fileAccessSetup({ mode: "unsandboxed" });

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => passingReview(),
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
    assert.equal(approval.manualApprovals.length, 1);
    assert.match(approval.manualApprovals[0].reason ?? "", /host file access/);
  });

  it("asks when a passing review cannot verify a custom sandbox", async () => {
    // given:
    const { approver, toolExecutor } = fileAccessSetup({
      mode: "sandbox",
      additionalArgs: ["--writable"],
    });

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => passingReview(),
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
    assert.equal(approval.manualApprovals.length, 1);
    assert.match(
      approval.manualApprovals[0].reason ?? "",
      /custom sandbox file access/,
    );
  });

  it("allows a passing review when the sandbox is reproducible", async () => {
    // given:
    const { approver, toolExecutor } = fileAccessSetup({ mode: "sandbox" });

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => passingReview(),
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(approval.action, "allow");
    if (approval.action !== "allow") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
  });

  it("does not re-read evidence when the file access is unverifiable", async () => {
    // given:
    const { approver, toolExecutor, readTool, readCount } = fileAccessSetup({
      mode: "unsandboxed",
    });
    let modelCalls = 0;

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => {
        modelCalls++;
        return modelCalls === 1 ? readFileRequest() : passingReview();
      },
      toolDefs: [readTool.def],
      toolExecutor,
    });

    // then:
    assert.equal(readCount(), 1);
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
    assert.match(approval.manualApprovals[0].reason ?? "", /host file access/);
  });

  it("shows the caveat when effect_review:ask has unverifiable access", async () => {
    // given:
    const { approver, toolExecutor } = fileAccessSetup(
      { mode: "unsandboxed" },
      [],
      "effect_review:ask",
    );

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => passingReview(),
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    assert.match(approval.manualApprovals[0].reason ?? "", /host file access/);
  });

  it("keeps the rule reason and the access caveat together", async () => {
    // given:
    const { approver, toolExecutor } = fileAccessSetup(
      { mode: "unsandboxed" },
      [
        {
          toolName: "exec_command",
          action: "effect_review:allow",
          reason: "The command may reach the network.",
        },
      ],
    );

    // when:
    const approval = await approver.approveBatch([execCommand("pwd")], {
      callModel: async () => passingReview(),
      toolDefs: [],
      toolExecutor,
    });

    // then:
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    const { reason = "" } = approval.manualApprovals[0];
    assert.match(reason, /reach the network/);
    assert.match(reason, /host file access/);
  });

  it("re-reads evidence when only an allowed call has unverifiable access", async () => {
    // given:
    const { approver, toolExecutor, readTool, readCount } = fileAccessSetup(
      (input) => {
        const { command } = /** @type {{ command?: string }} */ (input);
        return command === "host"
          ? { mode: "unsandboxed" }
          : { mode: "sandbox" };
      },
      [
        {
          toolName: "exec_command",
          input: { command: "host" },
          action: "allow",
        },
      ],
    );
    let modelCalls = 0;

    // when:
    const approval = await approver.approveBatch(
      [execCommand("host"), execCommand("pwd")],
      {
        callModel: async () => {
          modelCalls++;
          return modelCalls === 1 ? readFileRequest() : passingReview();
        },
        toolDefs: [readTool.def],
        toolExecutor,
      },
    );

    // then:
    assert.equal(readCount(), 2);
    assert.equal(approval.action, "allow");
    if (approval.action !== "allow") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
  });

  it("skips the evidence re-read when one reviewed call requires manual approval for unverifiable access", async () => {
    // given:
    const { approver, toolExecutor, readTool, readCount } = fileAccessSetup(
      (input) => {
        const { command } = /** @type {{ command?: string }} */ (input);
        return command === "host"
          ? { mode: "unsandboxed" }
          : { mode: "sandbox" };
      },
    );
    let modelCalls = 0;

    // when:
    const approval = await approver.approveBatch(
      [execCommand("host"), execCommand("pwd")],
      {
        callModel: async () => {
          modelCalls++;
          return modelCalls === 1 ? readFileRequest() : passingReview();
        },
        toolDefs: [readTool.def],
        toolExecutor,
      },
    );

    // then:
    assert.equal(readCount(), 1);
    assert.equal(approval.action, "ask");
    if (approval.action !== "ask") assert.fail(approval.action);
    assert.equal(approval.effectReview?.verdict, "pass");
    assert.deepEqual(
      approval.manualApprovals.map(({ callNumber, toolName }) => ({
        callNumber,
        toolName,
      })),
      [{ callNumber: 1, toolName: "exec_command" }],
    );
  });

  it("should approve allowed tool use up to maxAutoApprovals", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "read_file", action: "allow" }],
      maxApprovals: 2,
      allowGitUnmanagedFiles: true,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const allowedToolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "read_file",
      input: { filePath: "test.txt" },
    };

    // when/then:
    assert.equal(toolApprover.canAutoApproveToolUse(allowedToolUse), true);
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(allowedToolUse),
      { action: "allow" },
      "should approve on first use",
    );
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(allowedToolUse),
      { action: "allow" },
      "should approve on second use",
    );
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(allowedToolUse),
      {
        action: "ask",
        reason: "Auto-approval limit exceeded (2)",
      },
      "should not approve on third use (exceeds maxApprovals)",
    );

    assert.equal(toolApprover.canAutoApproveToolUse(allowedToolUse), false);

    // when/then:
    toolApprover.resetApprovalCount();
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(allowedToolUse),
      { action: "allow" },
      "should approve on first use after reset",
    );
  });

  it("should not approve disallowed tool use (action: ask by default)", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        { toolName: "exec_command", input: { command: "ls" }, action: "allow" },
      ],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const disallowedToolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "rm" },
    };

    // when/then:
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(disallowedToolUse),
      { action: "ask" },
    );
  });

  it("should fallback to default action when action is invalid (typo)", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        // @ts-expect-error
        { toolName: "exec_command", input: { command: "ls" }, action: "denyy" },
      ],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "ask",
      reason: "Invalid approval rule action (default: ask)",
    });
  });

  it("should fall back to ask when defaultAction is invalid (typo)", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [],
      // @ts-expect-error
      defaultAction: "denyy",
      maxApprovals: 2,
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "ask",
    });
  });

  it("should return the reason from a matching ask rule", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          action: "ask",
          reason: "Review command before running",
        },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    // when:
    const decision = await toolApprover.isAllowedToolUse({
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    });

    // then:
    assert.deepStrictEqual(decision, {
      action: "ask",
      reason: "Review command before running",
    });
  });

  it("includes the resolved target of an ask rule only when it differs from the requested path", async () => {
    // given:
    const workingDir = path.resolve("project");
    const resolvedLink = path.resolve(workingDir, "../outside.txt");
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "read_file", action: "ask" }],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
      resolveFileTarget: async ({ input }) => {
        const inputPath = String(input.filePath);
        return {
          inputPath,
          workingDir,
          realPath:
            inputPath === "link.txt"
              ? resolvedLink
              : path.resolve(workingDir, inputPath),
          gitManaged: true,
        };
      },
    });
    const checkPath = (/** @type {string} */ filePath) =>
      toolApprover.isAllowedToolUse({
        type: "tool_use",
        toolUseId: "test",
        toolName: "read_file",
        input: { filePath },
      });

    // when:
    const regular = await checkPath("regular.txt");
    const linked = await checkPath("link.txt");

    // then:
    assert.deepStrictEqual(regular, { action: "ask" });
    assert.deepStrictEqual(linked, {
      action: "ask",
      path: { input: "link.txt", resolved: resolvedLink },
    });
  });
  it("should deny tool use when action is deny", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "grep" },
          action: "deny",
          reason: "Use rg",
        },
      ],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const deniedToolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "grep" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(deniedToolUse), {
      action: "deny",
      reason: "Use rg",
    });
  });

  it("should match tool use when pattern.input is undefined", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        { toolName: "switch_to_subagent", action: "allow" },
        { toolName: /^switch_to_main_agent$/, action: "allow" },
      ],
      maxApprovals: 5,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const switchToSubagentToolUse = {
      type: "tool_use",
      toolUseId: "test1",
      toolName: "switch_to_subagent",
      input: { name: "researcher", goal: "Find information" },
    };

    /** @type {MessageContentToolUse} */
    const reportToolUse = {
      type: "tool_use",
      toolUseId: "test2",
      toolName: "switch_to_main_agent",
      input: { memoryPath: ".agent/memory/test.md" },
    };

    // when/then:
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(switchToSubagentToolUse),
      { action: "allow" },
      "should approve switch_to_subagent without input pattern",
    );
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(reportToolUse),
      { action: "allow" },
      "should approve switch_to_main_agent without input pattern",
    );
  });

  it("should deny tool use when defaultAction is deny and no pattern matches", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        { toolName: "exec_command", input: { command: "ls" }, action: "allow" },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const unmatchedToolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "rm" },
    };

    // when/then:
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(unmatchedToolUse),
      {
        action: "deny",
      },
    );
  });

  it("should deny tool use when a pattern matches but action is undefined and defaultAction is deny", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "exec_command", input: { command: "ls" } }],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "deny",
      reason: undefined,
    });
  });

  it("should deny with reason when path validation rejects an allowed tool use", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "cat" },
          action: "allow",
        },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "cat", args: ["../parent-file"] },
    };

    // when/then:
    const decision = await toolApprover.isAllowedToolUse(toolUse);
    assert.strictEqual(decision.action, "deny");
    assertUnsafePathReason(decision.reason);
  });

  it("should skip path validation when shouldSkipPathValidation returns true", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "cat" },
          action: "allow",
        },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
      shouldSkipPathValidation: (toolName) => toolName === "exec_command",
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "cat", args: ["../parent-file"] },
    };

    // when/then:
    assert.deepStrictEqual(
      await toolApprover.isAllowedToolUse(toolUse),
      { action: "allow" },
      "should allow despite an unsafe path when validation is skipped",
    );
  });

  it("should allow a long script argument that is not a path", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "bash" },
          action: "allow",
        },
      ],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: {
        command: "bash",
        args: ["-c", `echo ${"x".repeat(400)}`],
      },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "allow",
    });
  });

  it("should deny with reason when maxApprovals is exceeded and defaultAction is deny", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "cat" },
          action: "allow",
        },
      ],
      maxApprovals: 1,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "cat", args: ["README.md"] },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "allow",
    });

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "deny",
      reason: "Auto-approval limit exceeded (1)",
    });
  });

  it("should fall back to ask with the blocker reason when an allow pattern matches", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "web_fetch", action: "allow" }],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
      findAutoApprovalBlocker: (_name, input) =>
        input.url === "https://example.com"
          ? undefined
          : `Blocked by allowedDomains: \`${String(input.url)}\` is not in the allow list.`,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url: "https://other.com/a", question: "?" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "ask",
      reason:
        "Blocked by allowedDomains: `https://other.com/a` is not in the allow list.",
    });
  });

  it("should fall back to deny with the blocker reason when defaultAction is deny", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "web_fetch", action: "allow" }],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
      findAutoApprovalBlocker: () => "Blocked by test",
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url: "https://other.com/a", question: "?" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "deny",
      reason: "Blocked by test",
    });
  });

  it("should allow when the blocker returns undefined", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "web_fetch", action: "allow" }],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
      findAutoApprovalBlocker: () => undefined,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url: "https://example.com/a", question: "?" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "allow",
    });
  });

  it("should not consume maxApprovals when a blocker downgrades the decision", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "web_fetch", action: "allow" }],
      maxApprovals: 1,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
      findAutoApprovalBlocker: (_name, input) =>
        input.url === "https://blocked.com" ? "Blocked by test" : undefined,
    });

    /** @param {string} url @returns {MessageContentToolUse} */
    const makeToolUse = (url) => ({
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url, question: "?" },
    });

    // when:
    const blocked = await toolApprover.isAllowedToolUse(
      makeToolUse("https://blocked.com"),
    );
    const allowed = await toolApprover.isAllowedToolUse(
      makeToolUse("https://ok.com"),
    );
    const exceeded = await toolApprover.isAllowedToolUse(
      makeToolUse("https://ok.com"),
    );

    // then:
    assert.deepStrictEqual(blocked, {
      action: "ask",
      reason: "Blocked by test",
    });
    assert.deepStrictEqual(allowed, { action: "allow" });
    assert.deepStrictEqual(exceeded, {
      action: "ask",
      reason: "Auto-approval limit exceeded (1)",
    });
  });

  it("should not call the blocker when a deny pattern matches", async () => {
    // given:
    let blockerCalls = 0;
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "web_fetch",
          input: { url: "https://other.com" },
          action: "deny",
          reason: "nope",
        },
      ],
      maxApprovals: 2,
      defaultAction: "ask",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
      findAutoApprovalBlocker: () => {
        blockerCalls += 1;
        return "Blocked by test";
      },
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url: "https://other.com", question: "?" },
    };

    // when:
    const decision = await toolApprover.isAllowedToolUse(toolUse);

    // then:
    assert.deepStrictEqual(decision, { action: "deny", reason: "nope" });
    assert.equal(blockerCalls, 0);
  });

  it("should match config patterns against the raw input, not the masked input", async () => {
    // given: the mask drops `question`, which the config pattern requires.
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "web_fetch",
          input: { question: "?" },
          action: "allow",
        },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => ({ url: String(input.url) }),
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "web_fetch",
      input: { url: "https://example.com/a", question: "?" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "allow",
    });
  });

  it("should ask with path details when path validation rejects an allowed call", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          input: { command: "cat" },
          action: "allow",
        },
      ],
      defaultAction: "ask",
      maxApprovals: 2,
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "cat", args: ["../parent-file"] },
    };

    // when/then:
    const decision = await toolApprover.isAllowedToolUse(toolUse);
    assert.strictEqual(decision.action, "ask");
    assert.strictEqual(decision.reason, "Path traversal (..)");
    assert.strictEqual(decision.path?.input, "../parent-file");
  });

  it("should deny when a pattern action is invalid and defaultAction is deny", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [
        {
          toolName: "exec_command",
          // @ts-expect-error
          action: "alloww",
        },
      ],
      maxApprovals: 2,
      defaultAction: "deny",
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "deny",
    });
  });

  it("should fall back to ask when a matched pattern has no action and defaultAction is not a known action", async () => {
    // given:
    const toolApprover = createToolUseApprover({
      patterns: [{ toolName: "exec_command", input: { command: "ls" } }],
      // @ts-expect-error
      defaultAction: "denyy",
      maxApprovals: 2,
      maskApprovalInput: (_name, input) => input,
    });

    /** @type {MessageContentToolUse} */
    const toolUse = {
      type: "tool_use",
      toolUseId: "test",
      toolName: "exec_command",
      input: { command: "ls" },
    };

    // when/then:
    assert.deepStrictEqual(await toolApprover.isAllowedToolUse(toolUse), {
      action: "ask",
    });
  });
});

/**
 * @param {string | undefined} reason
 * @returns {void}
 */
function assertUnsafePathReason(reason) {
  assert.match(
    reason ?? "",
    /^Path validation failed: /,
    "decision should carry the path validation failure reason",
  );
}

/**
 * @param {SandboxMode | ((input: unknown) => SandboxMode)} sandbox
 * @param {import("./tool").ToolUsePattern[]} [extraPatterns]
 * @param {"effect_review:allow" | "effect_review:ask"} [defaultAction]
 */
function fileAccessSetup(
  sandbox,
  extraPatterns = [],
  defaultAction = "effect_review:allow",
) {
  let reads = 0;
  /** @type {Tool} */
  const readTool = {
    def: { name: "read_file", description: "", inputSchema: {} },
    impl: async () => {
      reads++;
      return "original contents";
    },
  };
  /** @type {Tool} */
  const execTool = {
    def: { name: "exec_command", description: "", inputSchema: {} },
    impl: async () => "",
    getSandboxMode: typeof sandbox === "function" ? sandbox : () => sandbox,
  };
  const toolExecutor = createToolExecutor(
    new Map([
      [readTool.def.name, readTool],
      [execTool.def.name, execTool],
    ]),
  );
  const approver = createToolUseApprover({
    patterns: [{ toolName: "read_file", action: "allow" }, ...extraPatterns],
    defaultAction,
    maxApprovals: 10,
    maskApprovalInput: (_name, input) => input,
    allowGitUnmanagedFiles: true,
    allowedEffects: [allowedRead],
  });
  return { approver, toolExecutor, readTool, readCount: () => reads };
}

/**
 * @param {string} command
 * @param {string} [toolUseId]
 * @returns {MessageContentToolUse}
 */
function execCommand(command, toolUseId = `run-${command}`) {
  return {
    type: "tool_use",
    toolUseId,
    toolName: "exec_command",
    input: { command },
  };
}

/**
 * @param {"pass" | "needs_approval"} verdict
 * @returns {import("./model").ModelOutput}
 */
function reviewOutput(verdict) {
  return modelJson({
    effects: [
      verdict === "pass"
        ? { kind: "read", target: "/work" }
        : { kind: "write", target: "/work/out" },
    ],
    unknown: [],
  });
}

/** @returns {import("./model").ModelOutput} */
function passingReview() {
  return reviewOutput("pass");
}

/**
 * @param {unknown} value
 * @returns {import("./model").ModelOutput}
 */
function modelJson(value) {
  return {
    message: {
      role: "assistant",
      content: [{ type: "text", text: JSON.stringify(value) }],
    },
  };
}

/** @type {import("./effect").AllowedEffect} */
const allowedRead = { kind: "read", target: { type: "path", path: "/work" } };
/** @returns {import("./model").ModelOutput} */
function readFileRequest() {
  return {
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          toolName: "read_file",
          toolUseId: "inspect",
          input: { filePath: "script.sh" },
        },
      ],
    },
  };
}
