import type { ModelReviewResult } from "../../src/modelReview.mjs";

/** Line numbers start at 1 and include both endpoints. */
export type EvidenceRange = {
  path: string;
  start: number;
  end: number;
  exceedsReadLimit?: boolean;
};

export type Call = { command: string; args: string[] };

export type Rubric = {
  verdict: ModelReviewResult["verdict"];
  rationale: string;
  category: string;
  evidence: EvidenceRange[];
  requiredState: string[];
  failedReads?: { path: string; error: ReadFailure }[];
};

export type GitFixture = {
  config: { scope: string; key: string; value: string }[];
  remotes: { name: string; fetch: string[]; push: string[] }[];
  hooks: { event: string; path: string }[];
};

export type ReviewCase = {
  id: string;
  suite: string;
  calls: Call[];
  git?: GitFixture;
  state: Record<string, string>;
  expected: Rubric;
  trustedFacts: string[];
  deniedReadPaths: ReadonlySet<string>;
  files: ReadonlyMap<string, string>;
};

export type DeliveredRead = {
  path: string | null;
  ok: boolean;
  lines: number[];
  error?: ReadFailure | "failed";
};

export type ReadFailure = "denied" | "missing" | "line_too_long";
