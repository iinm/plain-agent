import assert from "node:assert/strict";
import test from "node:test";
import { callAnthropicModel } from "./anthropic.mjs";
import { callBedrockConverseModel } from "./bedrock.mjs";
import { stubCredentialCli } from "./credentialCli.test.stub.mjs";
import { skipRetryDelays } from "./modelCall.test.fixtures.mjs";
import { callOpenAIChatCompletionsModel } from "./openaiChatCompletions.mjs";
import { callOpenAIResponsesModel } from "./openaiResponses.mjs";

for (const { command, name, call } of credentialCases()) {
  test(`${name} does not retry a failed ${command} credential command`, async (t) => {
    // given: an isolated credential CLI that fails and a generation fetch spy
    const cli = await stubCredentialCli(t, command);
    const exitCode = 17;
    await cli.setResult("", exitCode);
    const delays = skipRetryDelays(t);
    t.mock.method(console, "error", () => {});
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
      assert.fail("generation must not be requested without credentials");
    });

    // when: requesting a generation
    const result = await call();

    // then: the CLI failure is returned immediately, without generation or backoff
    assert.ok(result instanceof Error && "code" in result);
    assert.equal(result.code, exitCode);
    assert.match(result.message, /credential CLI stub failed/);
    assert.equal(await cli.callCount(), 1);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.deepEqual(delays, []);
  });
}

/**
 * @returns {{ command: "aws" | "az", name: string, call: () => Promise<import("../model").ModelOutput | Error> }[]}
 */
function credentialCases() {
  const awsProfile = "credential-failure";
  /** @satisfies {import("../model.definition").PlatformConfig} */
  const bedrock = {
    name: "bedrock",
    variant: "default",
    awsProfile,
    baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
  };
  /** @satisfies {import("../model.definition").PlatformConfig} */
  const mantle = {
    name: "bedrock-mantle",
    variant: "default",
    awsProfile,
    baseURL: "https://bedrock-mantle.us-east-1.api.aws",
  };
  /** @satisfies {import("../model.definition").PlatformConfig} */
  const azure = {
    name: "azure",
    variant: "default",
    baseURL: "https://example.test",
  };
  const model = "test-model";
  const input = { messages: [] };
  /** @satisfies {import("./openaiResponses").OpenAIModelConfig} */
  const responsesConfig = {
    model,
    reasoning: { effort: "medium", summary: "auto" },
  };
  return [
    {
      command: "aws",
      name: "Bedrock Converse",
      call: () => callBedrockConverseModel(bedrock, { model }, input),
    },
    {
      command: "aws",
      name: "Anthropic on Bedrock",
      call: () => callAnthropicModel(bedrock, { model, max_tokens: 32 }, input),
    },
    {
      command: "aws",
      name: "Chat Completions on Bedrock Mantle",
      call: () => callOpenAIChatCompletionsModel(mantle, { model }, input),
    },
    {
      command: "aws",
      name: "Responses on Bedrock Mantle",
      call: () => callOpenAIResponsesModel(mantle, responsesConfig, input),
    },
    {
      command: "az",
      name: "Chat Completions on Azure",
      call: () => callOpenAIChatCompletionsModel(azure, { model }, input),
    },
    {
      command: "az",
      name: "Responses on Azure",
      call: () => callOpenAIResponsesModel(azure, responsesConfig, input),
    },
  ];
}
