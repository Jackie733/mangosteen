export const REVIEW_VERDICTS = ["pass", "concern", "block"] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const REVIEW_FINDING_SEVERITIES = ["high", "medium", "low"] as const;

export type ReviewFindingSeverity = (typeof REVIEW_FINDING_SEVERITIES)[number];

export const REVIEW_FINDING_DISPOSITIONS = ["open", "waived"] as const;

export type ReviewFindingDisposition = (typeof REVIEW_FINDING_DISPOSITIONS)[number];

export const REVIEW_CHECK_STATUSES = ["passed", "failed", "skipped"] as const;

export type ReviewCheckStatus = (typeof REVIEW_CHECK_STATUSES)[number];

export interface ReviewVerifiedCheck {
  name: string;
  status: ReviewCheckStatus;
  method?: string;
  evidence?: string;
}

export interface ReviewFinding {
  id: string;
  severity: ReviewFindingSeverity;
  title: string;
  detail?: string;
  files?: string[];
  suggestion?: string;
  /** Optional triage disposition set by the user (omitted means "open"). */
  disposition?: ReviewFindingDisposition;
  waivedReason?: string;
  waivedAt?: number;
}

export interface ReviewReport {
  evidence?: {
    dispatchSeq: number;
    baselineHead: string;
    requirements: string;
    scope: string;
    coverage: "full" | "partial";
  };
  id: string;
  reviewerHarness: string;
  reviewerModel: string;
  verdict: ReviewVerdict;
  summary: string;
  markdown: string;
  /** Optional concise note on verification commands run, unverified scope, and workspace cleanliness. */
  verificationNote?: string;
  findings?: ReviewFinding[];
  verifiedChecks?: ReviewVerifiedCheck[];
  reviewedCodeTreeHash: string | null;
  /** Base branch tip commit hash captured when review started (for OCC baseline drift detection). */
  reviewedBaseBranchHead?: string | null;
  reviewedCommit?: string;
  reviewerSessionId?: string;
  reviewedAt: number;
}
