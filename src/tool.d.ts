import type { AllowedEffect } from "./effect";
import type { EffectReviewResult } from "./effectReview.mjs";
import type { FileAccess, FileTargetPath } from "./fileAccess.mjs";
import type {
  CallModel,
  MessageContentToolResult,
  MessageContentToolUse,
} from "./model";
import type { ToolExecutor } from "./toolExecutor.mjs";

export type Tool = {
  def: ToolDefinition;
  impl: ToolImplementation;
  /** Resolve the input path in the filesystem that this tool uses for I/O. */
  resolveFileTarget?: (
    input: Record<string, unknown>,
  ) => Promise<FileTargetPath>;
  validateInput?: (input: Record<string, unknown>) => Error | undefined;
  getSandboxMode?: SandboxModeProvider["getSandboxMode"];
  maskApprovalInput?: (
    input: Record<string, unknown>,
  ) => Record<string, unknown>;
  /**
   * Return why this input must not be auto-approved even when an `allow`
   * pattern matches. The decision then falls back to
   * `autoApproval.defaultAction` (effect review can only advise in this case).
   * Return `undefined` when there is no restriction.
   *
   * Receives the masked input produced by `maskApprovalInput`. A rule that
   * must hold after manual approval belongs in `validateInput` or a config
   * `deny` pattern instead.
   */
  findAutoApprovalBlocker?: (
    input: Record<string, unknown>,
  ) => string | undefined;
  /**
   * Mask secrets in tool output and error messages.
   * Called by `toolExecutor` alongside every other tool's `maskSecrets`; mask
   * only the secrets this tool owns and return any other text unchanged.
   */
  maskSecrets?: (text: string) => string;
  injectImpl?(impl: InjectedToolImplementation): void;
};

export type SandboxMode =
  | {
      mode: "sandbox";
      additionalArgs?: string[];
    }
  | {
      mode: "unsandboxed";
    }
  | undefined;

export type SandboxModeProvider = {
  getSandboxMode: (input: unknown) => SandboxMode;
};

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type ToolImplementation = (input: Record) => Promise<ToolResult>;

/**
 * An implementation injected by the agent. Tools pass the FileAccess they use
 * for I/O as the second argument so implementations that read files resolve
 * and read them with the same backend as execution.
 */
export type InjectedToolImplementation = (
  input: Record,
  fileAccess: FileAccess,
) => Promise<ToolResult>;

export type ToolResult = string | StructuredToolResultContent[] | Error;

export type StructuredToolResultContent =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image";
      // base64 encoded
      data: string;
      // e.g., image/jpeg
      mimeType: string;
    };

/**
 * `allow` auto-approves only when every effect matches the allow list and file
 * access is verifiable, and asks otherwise. `ask` always asks, showing the
 * review as a hint.
 */
export type EffectReviewAction = "effect_review:allow" | "effect_review:ask";

export type DefaultApprovalAction = "deny" | "ask" | EffectReviewAction;

export type ToolUseApproverConfig = {
  patterns: ToolUsePattern[];
  maxApprovals: number;
  defaultAction: DefaultApprovalAction;
  /** Additional absolute paths to allow for auto-approval (outside working directory) */
  allowedPaths?: string[];
  /** Effects that may be auto-approved without asking. Empty means always ask. */
  allowedEffects?: AllowedEffect[];
  /** Allow access to git-unmanaged files (default: false) */
  allowGitUnmanagedFiles?: boolean;
  /** Resolve the declared file target using the same backend as execution. */
  resolveFileTarget?: (
    toolUse: MessageContentToolUse,
  ) => Promise<FileTargetPath> | undefined;

  /**
   * Mask the input before auto-approval checks.
   * Return a redacted object (e.g., keep only necessary fields) that will be used for:
   * - safety validation via findUnsafeToolInput
   * - passing to the tool's findAutoApprovalBlocker
   */
  maskApprovalInput: (
    toolName: string,
    input: Record<string, unknown>,
  ) => Record<string, unknown>;

  /**
   * Return why a tool input must not be auto-approved despite a matching
   * `allow` pattern. See `Tool.findAutoApprovalBlocker`.
   */
  findAutoApprovalBlocker?: (
    toolName: string,
    input: Record<string, unknown>,
  ) => string | undefined;

  shouldSkipPathValidation?: (
    toolName: string,
    input: Record<string, unknown>,
  ) => boolean;
};

export type ApprovalPath = { input: string; resolved?: string };

export type ToolUseDecision = {
  action: "allow" | DefaultApprovalAction;
  reason?: string;
  path?: ApprovalPath;
};

export type ToolUseCheckResult =
  | ToolUseDecision
  | { action: "path_resolution_error"; reason: string };

export type ManualToolApproval = {
  callNumber: number;
  toolName: string;
  reason?: string;
  path?: ApprovalPath;
};

export type ToolBatchApproval =
  | { action: "allow"; effectReview?: EffectReviewResult }
  | { action: "deny"; toolResults: MessageContentToolResult[] }
  | {
      action: "ask";
      manualApprovals: ManualToolApproval[];
      effectReview?: EffectReviewResult;
    };

export type ToolBatchApprovalContext = {
  callModel: CallModel;
  toolDefs: ToolDefinition[];
  toolExecutor: ToolExecutor;
  pauseSignal?: AbortSignal;
};

export type ToolUseApprover = {
  /**
   * Decide whether an already validated batch can run automatically.
   * Automatic calls consume `maxApprovals` only when the batch runs
   * automatically; a batch that waits for manual approval keeps the count.
   */
  approveBatch: (
    toolUses: MessageContentToolUse[],
    context: ToolBatchApprovalContext,
  ) => Promise<ToolBatchApproval>;
  isAllowedToolUse: (
    toolUse: MessageContentToolUse,
  ) => Promise<ToolUseCheckResult>;
  /** Check read_file against the configured rules and resolved path. Reviews have their own read limit. */
  canReadForEffectReview: (toolUse: MessageContentToolUse) => Promise<boolean>;
  /** Check whether a tool use would be auto-approved without consuming an approval, using sandbox facts when supplied. */
  canAutoApproveToolUse: (
    toolUse: Pick<MessageContentToolUse, "toolName" | "input">,
    target?: FileTargetPath,
  ) => boolean;
  resetApprovalCount: () => void;
};

export type ToolUsePattern = {
  toolName: ValuePattern;
  input?: ObjectPattern;
  action?: ToolUseDecision["action"];
  reason?: string;
};

export type ToolUse = {
  toolName: string;
  input: Record<string, unknown>;
};
