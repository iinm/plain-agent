/** @import { ModelDefinition } from "../../src/model.definition" */

import assert from "node:assert/strict";
import test from "node:test";
import {
  benchmarkBaseURL,
  resolveBenchmarkTarget,
} from "./benchmark-target.mjs";

/** @type {ModelDefinition} */
const openaiCompatible = {
  name: "test-model",
  variant: "test",
  platform: {
    name: "openai-compatible",
    variant: "test",
    baseURL: "https://example.test/v1",
    apiKey: "test",
  },
  model: { format: "openai-chat-completions", config: { model: "test" } },
};

test("accepts a platform the runner does not special-case", () => {
  // given:
  /** @type {ModelDefinition} */
  const modelDef = {
    ...openaiCompatible,
    platform: {
      name: "bedrock-mantle",
      variant: "test",
      baseURL: "https://example.test",
      awsProfile: "test",
    },
  };

  // when:
  const { platform } = resolveBenchmarkTarget(modelDef);

  // then:
  assert.equal(platform.name, "bedrock-mantle");
  assert.equal(platform.baseURL, "https://example.test");
});

test("rejects a platform without a usable baseURL", () => {
  // given:
  /** @type {ModelDefinition} */
  const modelDef = {
    ...openaiCompatible,
    platform: {
      name: "openai-compatible",
      variant: "test",
      baseURL: "",
      apiKey: "test",
    },
  };

  // when / then:
  assert.throws(() => resolveBenchmarkTarget(modelDef), /baseURL/);
});

test("accepts the ChatGPT platform, which carries no baseURL", () => {
  // given:
  /** @type {ModelDefinition} */
  const modelDef = {
    ...openaiCompatible,
    platform: { name: "openai-codex", variant: "test" },
  };

  // when:
  const { platform } = resolveBenchmarkTarget(modelDef);

  // then:
  assert.equal(platform.name, "openai-codex");
});

test("rejects a bedrock-converse model", () => {
  // given:
  /** @type {ModelDefinition} */
  const modelDef = {
    ...openaiCompatible,
    model: {
      format: "bedrock-converse",
      config: { model: "test" },
    },
  };

  // when / then:
  assert.throws(() => resolveBenchmarkTarget(modelDef), /bedrock-converse/);
});

test("keeps the path and drops trailing slashes from the base URL", () => {
  assert.equal(
    benchmarkBaseURL("https://example.test/inference///"),
    "https://example.test/inference",
  );
});

test("rejects plain HTTP outside loopback", () => {
  assert.throws(
    () => benchmarkBaseURL("http://example.test"),
    /HTTPS platform URL/,
  );
});

test("accepts loopback HTTP", () => {
  assert.equal(
    benchmarkBaseURL("http://127.0.0.1:8080/v1"),
    "http://127.0.0.1:8080/v1",
  );
});

test("rejects credentials, queries, and fragments", () => {
  for (const url of [
    "https://user:secret@example.test",
    "https://example.test?token=secret",
    "https://example.test#fragment",
  ]) {
    assert.throws(
      () => benchmarkBaseURL(url),
      /credentials, queries, or fragments/,
    );
  }
});
