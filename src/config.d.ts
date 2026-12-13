import { ClaudeCodePluginRepo } from "./claudeCodePlugin.mjs";
import type { AllowedEffectConfig } from "./effect";
import { ModelDefinition, PlatformConfig } from "./model.definition";
import { DefaultApprovalAction, ToolUsePattern } from "./tool";
import {
  WebFetchToolCommonOptions,
  WebFetchToolGeminiOptions,
  WebFetchToolGeminiVertexAIOptions,
} from "./tools/webFetch.mjs";
import {
  WebSearchToolAgentCoreJsonOptions,
  WebSearchToolGeminiOptions,
  WebSearchToolGeminiVertexAIOptions,
} from "./tools/webSearch.mjs";

/**
 * JSON-serializable webFetch configuration.
 *
 * The `command` provider runs an arbitrary local command per fetch to
 * download a URL's content; the agent's main model is then used to answer
 * based on the dumped output. The runtime tool factory receives a resolved
 * `modelCaller` instead — see `WebFetchToolOptions` in `tools/webFetch.mjs`.
 *
 * `allowedDomains` lists hosts eligible for auto-approval for every provider;
 * a fetch to any other host can require manual approval or be denied.
 * Matching rules live on `WebFetchToolCommonOptions`. Later config files
 * replace the whole field.
 */
export type WebFetchToolConfig = WebFetchToolCommonOptions &
  (
    | WebFetchToolGeminiOptions
    | WebFetchToolGeminiVertexAIOptions
    | WebFetchToolCommandJsonConfig
  );

export type WebFetchToolCommandJsonConfig = {
  provider: "command";
  /** Executable used to fetch the URL (e.g., `"w3m"`, `"curl"`). */
  command: string;
  /** Arguments passed before the URL (e.g., `["-dump"]`). The URL is appended automatically. */
  args: string[];
  /** Per-call timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Extra environment variables, merged on top of PATH / HOME / LANG. */
  env?: Record<string, string>;
  maxLength?: number;
};

/**
 * JSON-serializable webSearch configuration.
 *
 * The `command` provider runs an arbitrary local command per keyword set
 * to perform a search, and the `bedrock-agentcore` provider calls the
 * AgentCore `InvokeWebSearch` API. In both cases the agent's main model is
 * then used to extract the information relevant to the question. The
 * runtime tool factory receives a resolved `modelCaller` instead — see
 * `WebSearchToolOptions` in `tools/webSearch.mjs`.
 */
export type WebSearchToolConfig =
  | WebSearchToolGeminiOptions
  | WebSearchToolGeminiVertexAIOptions
  | WebSearchToolAgentCoreJsonOptions
  | WebSearchToolCommandJsonConfig;

export type WebSearchToolCommandJsonConfig = {
  provider: "command";
  /** Executable used to perform each search (e.g., a wrapper around a search API). */
  command: string;
  /** Arguments passed before each keyword set (e.g., `["-n", "5"]`). Keywords are appended automatically. */
  args: string[];
  /** Per-search timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Extra environment variables, merged on top of PATH / HOME / LANG. */
  env?: Record<string, string>;
  maxLengthPerSearch?: number;
  maxTotalLength?: number;
};

export type SandboxConfig = {
  command: string;
  args?: string[];
  separator?: string;
  rules?: {
    pattern: {
      command: string;
      args?: string[];
    };
    mode: "sandbox" | "unsandboxed";
    additionalArgs?: string[];
  }[];
};

export type AppConfig = {
  model?: string;
  models?: ModelDefinition[];
  platforms?: PlatformConfig[];
  autoApproval?: {
    patterns?: ToolUsePattern[];
    tests?: AutoApprovalTestCase[];
    maxApprovals?: number;
    defaultAction?: DefaultApprovalAction;
    /** Additional absolute paths to allow for auto-approval (outside working directory) */
    allowedPaths?: string[];
    /** Allow access to git-unmanaged files (default: false) */
    allowGitUnmanagedFiles?: boolean;
    /**
     * Effects that may be auto-approved without asking. Entries match on the
     * effect kind and a parsed resource name; anything not listed asks.
     */
    allowedEffects?: AllowedEffectConfig[];
  };
  sandbox?: SandboxConfig;
  tools?: {
    webSearch?: WebSearchToolConfig;
    webFetch?: WebFetchToolConfig;
    tmux?: { enabled: boolean };
    execCommand?: {
      env?: Record<string, string>;
      secrets?: Record<string, string>;
    };
  };
  mcpServers?: Record<string, MCPServerConfig>;
  notifyCmd?: { command: string; args?: string[] };
  autoCompact?: {
    softLimit?: number;
    softLimitPerModelPrefix?: Record<string, number>;
  };
  claudeCodePlugins?: ClaudeCodePluginRepo[];
  systemPrompt?: {
    userPreferences?: string[];
  };
};

export type AutoApprovalTestCase = {
  desc: string;
  toolUse: { toolName: string; input?: Record<string, unknown> };
  expectedAction: NonNullable<ToolUsePattern["action"]> | null;
};

export type MCPServerConfig = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  options?: {
    enabledTools?: string[];
  };
};
