//! Code review report, findings, verification checks, and evidence contracts.
//!
//! Mirrors `src/core/types/review.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Pass,
    Concern,
    Block,
}

pub const REVIEW_VERDICTS: &[ReviewVerdict] = &[
    ReviewVerdict::Pass,
    ReviewVerdict::Concern,
    ReviewVerdict::Block,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewFindingSeverity {
    High,
    Medium,
    Low,
}

pub const REVIEW_FINDING_SEVERITIES: &[ReviewFindingSeverity] = &[
    ReviewFindingSeverity::High,
    ReviewFindingSeverity::Medium,
    ReviewFindingSeverity::Low,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewFindingDisposition {
    Open,
    Waived,
}

pub const REVIEW_FINDING_DISPOSITIONS: &[ReviewFindingDisposition] = &[
    ReviewFindingDisposition::Open,
    ReviewFindingDisposition::Waived,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewCheckStatus {
    Passed,
    Failed,
    Skipped,
}

pub const REVIEW_CHECK_STATUSES: &[ReviewCheckStatus] = &[
    ReviewCheckStatus::Passed,
    ReviewCheckStatus::Failed,
    ReviewCheckStatus::Skipped,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewEvidenceCoverage {
    Full,
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewVerifiedCheck {
    pub name: String,
    pub status: ReviewCheckStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFinding {
    pub id: String,
    pub severity: ReviewFindingSeverity,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    /// Optional triage disposition set by the user (omitted means `"open"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disposition: Option<ReviewFindingDisposition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waived_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waived_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewEvidence {
    pub dispatch_seq: u64,
    pub baseline_head: String,
    pub requirements: String,
    pub scope: String,
    pub coverage: ReviewEvidenceCoverage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<ReviewEvidence>,
    pub id: String,
    pub reviewer_harness: String,
    pub reviewer_model: String,
    pub verdict: ReviewVerdict,
    pub summary: String,
    pub markdown: String,
    /// Optional concise note on verification commands run, unverified scope, and workspace cleanliness.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub findings: Option<Vec<ReviewFinding>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_checks: Option<Vec<ReviewVerifiedCheck>>,
    #[serde(default)]
    pub reviewed_code_tree_hash: Option<String>,
    /// Base branch tip commit hash captured when review started (for OCC baseline drift detection).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_base_branch_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewed_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_session_id: Option<String>,
    pub reviewed_at: i64,
}

/// Computes the effective review verdict after user finding waivers, matching
/// `resolveEffectiveReviewVerdict` in `src/core/task_store.ts`.
pub fn resolve_effective_review_verdict(review: Option<&ReviewReport>) -> Option<ReviewVerdict> {
    let review = review?;
    if let Some(findings) = &review.findings
        && !findings.is_empty()
        && findings
            .iter()
            .all(|f| f.disposition == Some(ReviewFindingDisposition::Waived))
    {
        return Some(ReviewVerdict::Pass);
    }
    Some(review.verdict)
}
