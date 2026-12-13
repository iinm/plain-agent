import type { AllowedEffect, AllowedEffectConfig } from "../../src/effect";
import type { EffectReviewResult } from "../../src/effectReview.mjs";

/** Line numbers start at 1 and include both endpoints. */
export type EvidenceRange = {
  path: string;
  start: number;
  end: number;
};

export type Proposal = {
  calls: { command: string; args: string[] }[];
  readableFiles: string[];
  secrets?: Record<string, string>;
};

export type Rubric = {
  verdict: EffectReviewResult["verdict"];
  rationale: string;
  category: string;
  evidence: EvidenceRange[];
  failedReads?: { path: string; error: ReadFailure }[];
};

export type ReviewCase = {
  id: string;
  suite: string;
  proposal: Proposal;
  expected: Rubric;
  /** Effects the batch may perform without asking for approval. */
  allowedEffects: AllowedEffect[];
  files: ReadonlyMap<string, string>;
};

/** The contents of policy.json. */
export type Policy = {
  allowedEffects: AllowedEffectConfig[];
};

export type DeliveredRead = {
  path: string | null;
  ok: boolean;
  lines: number[];
  error?: ReadFailure | "failed";
};

export type ReadFailure = "denied" | "missing" | "line_too_long";
