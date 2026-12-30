import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  isAutoCompactMisconfigured,
  loadConfiguredModel,
  mergeAppConfig,
  resolveContextSoftLimit,
} from "./config.mjs";

describe("loadConfiguredModel", () => {
  it("loads a Fireworks preset and resolves only the selected platform", async (t) => {
    // given:
    const dir = await mkdtemp(path.join(tmpdir(), "plain-model-config-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "config.json");
    await writeFile(
      file,
      JSON.stringify({
        platforms: [
          {
            name: "openai-compatible",
            variant: "fireworks",
            baseURL: "https://example.test/inference",
            apiKey: "test",
          },
          {
            name: "anthropic",
            variant: "default",
            apiKey: { $env: "UNSET_PLAIN_TEST_OTHER_PLATFORM" },
          },
        ],
        tools: {
          execCommand: {
            secrets: { OTHER: { $env: "UNSET_PLAIN_TEST_TOOL" } },
          },
        },
      }),
    );

    // when:
    const model = await loadConfiguredModel("glm-5.3+fireworks", [file]);

    // then:
    assert.equal(model.model.format, "openai-chat-completions");
    assert.equal(model.model.config.model, "accounts/fireworks/models/glm-5p3");
    assert.equal(model.platform.name, "openai-compatible");
    assert.equal(model.platform.variant, "fireworks");
    assert.equal(model.platform.baseURL, "https://example.test/inference");
    assert.ok(model.cost?.prices.prompt_tokens);
  });

  it("resolves environment-based names without loading unrelated credentials", async (t) => {
    // given:
    const dir = await mkdtemp(path.join(tmpdir(), "plain-model-identity-"));
    const file = path.join(dir, "config.json");
    const env = {
      PLAIN_TEST_MODEL_NAME: "fixture",
      PLAIN_TEST_PLATFORM_VARIANT: "private",
      PLAIN_TEST_PROVIDER_MODEL: "fixture-test",
    };
    t.after(() => rm(dir, { recursive: true, force: true }));
    const platform = {
      name: "openai-compatible",
      variant: { $env: "PLAIN_TEST_PLATFORM_VARIANT" },
    };
    await writeFile(
      file,
      JSON.stringify({
        models: [
          {
            name: { $env: "PLAIN_TEST_MODEL_NAME" },
            variant: "test",
            platform,
            model: {
              format: "openai-chat-completions",
              config: { model: { $env: "PLAIN_TEST_PROVIDER_MODEL" } },
            },
          },
        ],
        platforms: [
          {
            ...platform,
            baseURL: "https://example.test",
            apiKey: "fixture-secret",
          },
          {
            ...platform,
            variant: "unrelated",
            apiKey: { $env: "UNSET_PLAIN_TEST_OTHER_PLATFORM" },
          },
        ],
      }),
    );

    // when:
    const model = await loadConfiguredModel("fixture+test", [file], env);

    // then:
    assert.equal(model.name, "fixture");
    assert.equal(model.platform.variant, "private");
    assert.equal(model.model.config.model, "fixture-test");
  });

  it("reports when an explicitly selected config file is missing", async (t) => {
    // given:
    const dir = await mkdtemp(path.join(tmpdir(), "plain-model-config-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const missing = path.join(dir, "missing.json");

    // when and then:
    await assert.rejects(
      loadConfiguredModel("glm-5.3+fireworks", [missing]),
      /Config file not found/,
    );
  });
});

describe("mergeAppConfig", () => {
  it("concatenates userPreferences across configs", () => {
    // given:
    const first = mergeAppConfig(
      {},
      { systemPrompt: { userPreferences: ["user A"] } },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      { systemPrompt: { userPreferences: ["cli B"] } },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.systemPrompt, {
      userPreferences: ["cli B", "user A"],
    });
  });

  it("keeps userPreferences empty when no config defines them", () => {
    // given:
    const base = mergeAppConfig({}, {}, "a.json");

    // when:
    const result = mergeAppConfig(base, { systemPrompt: undefined }, "b.json");

    // then:
    assert.deepEqual(result.systemPrompt, { userPreferences: [] });
  });

  it("tags autoApproval patterns with their source and concats later files first", () => {
    // given:
    const first = mergeAppConfig(
      {},
      {
        autoApproval: {
          patterns: [{ toolName: "bash", action: "allow" }],
        },
      },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      {
        autoApproval: {
          patterns: [{ toolName: "bash", action: "allow" }],
        },
      },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.autoApproval?.patterns, [
      { toolName: "bash", action: "allow", source: "b.json" },
      { toolName: "bash", action: "allow", source: "a.json" },
    ]);
  });

  it("merges review preferences separately from agent preferences", () => {
    // given:
    const first = mergeAppConfig(
      {},
      {
        systemPrompt: { userPreferences: ["Use short answers."] },
        autoApproval: {
          modelReview: {
            userPreferences: ["Ask before running AWS CLI commands."],
          },
        },
      },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      {
        autoApproval: {
          modelReview: { userPreferences: ["Write reasons in Japanese."] },
        },
      },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.autoApproval?.modelReview?.userPreferences, [
      "Write reasons in Japanese.",
      "Ask before running AWS CLI commands.",
    ]);
    assert.deepEqual(merged.systemPrompt?.userPreferences, [
      "Use short answers.",
    ]);
  });

  it("lets the later file override earlier tool settings", () => {
    // given:
    const first = mergeAppConfig(
      {},
      {
        tools: {
          webSearch: { provider: "command", command: "x", args: ["x"] },
        },
      },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      {
        tools: {
          webSearch: {
            provider: "command",
            command: "y",
            args: ["y"],
            timeoutMs: 5,
          },
        },
      },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.tools?.webSearch, {
      provider: "command",
      command: "y",
      args: ["y"],
      timeoutMs: 5,
    });
  });
  it("merges execCommand env with earlier keys taking precedence", () => {
    // given:
    const first = mergeAppConfig(
      {},
      {
        tools: {
          execCommand: {
            env: { GIT_PAGER: "cat", GIT_CONFIG_COUNT: "1" },
          },
        },
      },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      {
        tools: {
          execCommand: {
            env: { GIT_PAGER: "less", USER_VAR: "x" },
          },
        },
      },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.tools?.execCommand?.env, {
      GIT_PAGER: "cat",
      GIT_CONFIG_COUNT: "1",
      USER_VAR: "x",
    });
  });

  it("keeps execCommand env when a later file sets only secrets", () => {
    // given:
    const first = mergeAppConfig(
      {},
      {
        tools: {
          execCommand: {
            env: { GIT_PAGER: "cat" },
            secrets: { GH_TOKEN: "a" },
          },
        },
      },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      {
        tools: {
          execCommand: {
            secrets: { GH_TOKEN: "b" },
          },
        },
      },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.tools?.execCommand, {
      env: { GIT_PAGER: "cat" },
      secrets: { GH_TOKEN: "b" },
    });
  });

  it("lets the later file override mcpServers with the same key", () => {
    // given:
    const first = mergeAppConfig(
      {},
      { mcpServers: { db: { command: "a" } } },
      "a.json",
    );

    // when:
    const merged = mergeAppConfig(
      first,
      { mcpServers: { db: { command: "b" } } },
      "b.json",
    );

    // then:
    assert.deepEqual(merged.mcpServers?.db, { command: "b" });
  });
});

describe("resolveContextSoftLimit", () => {
  it("returns softLimit when no prefix matches", () => {
    // given:
    const autoCompact = { softLimit: 120000 };

    // when:
    const result = resolveContextSoftLimit(
      autoCompact,
      "claude-sonnet-4-6+thinking-high",
    );

    // then:
    assert.strictEqual(result, 120000);
  });

  it("returns prefix match over softLimit", () => {
    // given:
    const autoCompact = {
      softLimit: 120000,
      softLimitPerModelPrefix: { "gemini-2.5-pro": 500000 },
    };

    // when:
    const result = resolveContextSoftLimit(
      autoCompact,
      "gemini-2.5-pro+thinking",
    );

    // then:
    assert.strictEqual(result, 500000);
  });

  it("falls back to softLimit when prefix does not match", () => {
    // given:
    const autoCompact = {
      softLimit: 120000,
      softLimitPerModelPrefix: { "gemini-2.5-pro": 500000 },
    };

    // when:
    const result = resolveContextSoftLimit(
      autoCompact,
      "claude-sonnet-4-6+default",
    );

    // then:
    assert.strictEqual(result, 120000);
  });

  it("returns undefined when autoCompact is undefined", () => {
    // given:
    const autoCompact = undefined;

    // when:
    const result = resolveContextSoftLimit(autoCompact, "claude-sonnet-4-6");

    // then:
    assert.strictEqual(result, undefined);
  });

  it("returns undefined when neither softLimit nor prefix is set", () => {
    // given:
    const autoCompact = {};

    // when:
    const result = resolveContextSoftLimit(autoCompact, "claude-sonnet-4-6");

    // then:
    assert.strictEqual(result, undefined);
  });
});

describe("isAutoCompactMisconfigured", () => {
  /** @type {Array<[string, number | undefined, string[] | undefined, boolean]>} */
  const cases = [
    ["softLimit set, inputTokensKeys undefined", 120000, undefined, true],
    ["softLimit set, inputTokensKeys empty", 120000, [], true],
    ["softLimit set, inputTokensKeys present", 120000, ["input_tokens"], false],
    ["softLimit undefined", undefined, undefined, false],
  ];
  for (const [desc, softLimit, keys, expected] of cases) {
    it(desc, () => {
      assert.strictEqual(isAutoCompactMisconfigured(softLimit, keys), expected);
    });
  }
});
