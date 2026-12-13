import type { AgentRole } from "./context/loadAgentRoles.mjs";
import type { EffectReviewResult } from "./effectReview.mjs";
import type { CostSummary } from "./metrics/costTracker.mjs";
import type {
  CallModel,
  Message,
  MessageContentImage,
  MessageContentText,
  PartialMessageContent,
  ProviderTokenUsage,
} from "./model";
import type { SessionState } from "./sessionStore.mjs";
import type { ManualToolApproval, Tool, ToolUseApprover } from "./tool";

export type AgentInput = (MessageContentText | MessageContentImage)[];

/**
 * Outcome of a pending tool-approval request, applied to the whole batch.
 * - `allow`: run the tools once
 * - `deny`: reject the tools; `content` is appended as a user message so the
 *   model receives it as an instruction. Set stop to return to the prompt.
 */
export type ToolApprovalDecision =
  | { action: "allow" }
  | { action: "deny"; content: AgentInput; stop?: boolean };

export type Agent = {
  start: () => AsyncIterable<AgentEvent>;
  send: (input: AgentInput) => void;
  /**
   * Answer a pending tool-approval request (emitted as `tool_use_request`).
   */
  respondToToolApproval: (decision: ToolApprovalDecision) => void;
  /**
   * Resume the conversation without adding new user input, e.g. after a
   * model provider error.
   */
  resume: () => void;
  stop: () => void;
  pauseAutoApprove: () => void;
  getActiveSubagent: () => { name: string } | undefined;
};

export type MemoryDisplay =
  | { kind: "compaction" | "subagent_report"; memoryPath: string }
  | {
      kind: "compaction_results";
      results: { toolUseId: string; memoryPath: string; applied: boolean }[];
    };

/**
 * Discriminated union of events emitted by the agent, distinguished by the
 * `type` field. Consumed via `Agent["start"]`.
 */
export type AgentEvent = { timestamp: Date } & (
  | {
      type: "session_start";
      sessionFormatVersion: number;
      sessionId: string;
      modelName: string;
      workingDir: string;
      startTime: string;
    }
  | { type: "message"; message: Message; memoryDisplay?: MemoryDisplay }
  | { type: "partial_message_content"; partialContent: PartialMessageContent }
  | { type: "error"; error: Error }
  | {
      type: "tool_use_request";
      toolUseCount: number;
      effectReview?: EffectReviewResult;
      manualApprovals: ManualToolApproval[];
    }
  | { type: "effect_review"; effectReview: EffectReviewResult }
  | { type: "turn_end" }
  | { type: "session_end"; cost: CostSummary }
  /** `source` identifies the call that produced the usage; omitted for the main model. */
  | { type: "token_usage"; usage: ProviderTokenUsage; source?: "effect_review" }
  | {
      type: "subagent_switched";
      subagent: {
        name: string;
        goal: string;
        switchMessageIndex: number;
      } | null;
    }
  | { type: "messages_reset"; messages: Message[] }
);

/** Sink used by the agent loop to push events onto the output stream. */
export type AgentEventSink = (event: AgentEvent) => void;

export type AgentConfig = {
  callModel: CallModel;
  reviewCallModel?: CallModel;
  prompt: string;
  tools: Tool[];
  toolUseApprover: ToolUseApprover;
  agentRoles: Map<string, AgentRole>;
  /** Metadata used when persisting session state. */
  sessionMetadata: {
    sessionId: string;
    modelName: string;
    workingDir: string;
    startTime: Date;
  };
  /** When provided, the agent restores its state from this snapshot. */
  initialState?: SessionState;
  /** Soft limit on input tokens; triggers auto-compact prompt when exceeded. */
  contextSoftLimit?: number;
  /** Keys in providerTokenUsage to sum for input token count. */
  inputTokensKeys?: string[];
  budget?: AgentBudgetConfig;
};

export type AgentBudgetConfig = {
  softLimits: AgentBudget[];
  promptOnSoftLimitExceeded: string;
};

type AgentBudget =
  | {
      type: "time";
      seconds: number;
    }
  | {
      type: "turns";
      turns: number;
    };
