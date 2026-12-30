//! Review evidence keys and applicable-review selection across task message archives.
//!
//! Mirrors `src/core/review_evidence.ts`.

use mgs_protocol::{
    ReviewEvidenceCoverage, ReviewReport, SlashCommandKind, TaskMessageRole, TaskState, TaskStatus,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewKeys {
    pub requirements: String,
    pub scope: String,
}

fn sha256_json<T: Serialize>(value: &T) -> String {
    let encoded =
        serde_json::to_string(value).expect("review evidence payload is JSON-serializable");
    let digest = Sha256::digest(encoded.as_bytes());
    hex::encode(digest)
}

/// Computes deterministic SHA-256 `requirements` and `scope` digests matching `reviewKeys`
/// in `src/core/review_evidence.ts`.
pub fn review_keys(task: &TaskState, focus: &str) -> ReviewKeys {
    // Serialize typed tuples directly (not via `serde_json::Value`) so nested struct fields
    // preserve declaration order matching TypeScript `JSON.stringify`.
    let requests: Vec<_> = task
        .messages
        .iter()
        .filter(|m| {
            m.role == TaskMessageRole::User
                && (m.slash_command.is_none() || m.slash_command == Some(SlashCommandKind::Plan))
        })
        .map(|m| (&m.id, &m.text, &m.attachments, &m.mentions))
        .collect();

    let scope_payload = (
        "project-v1",
        &task.worktree.base_head,
        &task.worktree.base_ref,
        &task.worktree.base_branch,
        focus.trim(),
    );

    ReviewKeys {
        requirements: sha256_json(&requests),
        scope: sha256_json(&scope_payload),
    }
}

/// Selects the latest applicable full-coverage [`ReviewReport`] for the given `(tree, tip, baseline)`
/// snapshot from the task's message archive and `latest_review`.
///
/// Mirrors `selectReview(task, tree?, tip?, baseline?)`:
/// - `baseline: None` corresponds to JS `undefined` (skips `baseline_head` matching).
/// - `baseline: Some(None)` corresponds to JS `null` (matches `evidence.baseline_head == tip`).
/// - `baseline: Some(Some(b))` matches `evidence.baseline_head == b`.
pub fn select_review<'a>(
    task: &'a TaskState,
    tree: Option<&str>,
    tip: Option<&str>,
    baseline: Option<Option<&str>>,
) -> Option<&'a ReviewReport> {
    let previous = task.latest_review.as_ref();
    if task.status == TaskStatus::Closed {
        return previous;
    }

    let mut reports: Vec<&'a ReviewReport> = task
        .messages
        .iter()
        .filter_map(|m| {
            if m.delegation.is_some() {
                return None;
            }
            let report = m.review_report.as_ref()?;
            report.evidence.as_ref()?;
            Some(report)
        })
        .collect();
    if let Some(prev) = previous
        && prev.evidence.is_some()
    {
        reports.push(prev);
    }
    if reports.is_empty() {
        return previous;
    }

    let keys = review_keys(task, "");
    let mut best: Option<&'a ReviewReport> = None;

    for report in reports {
        let Some(e) = report.evidence.as_ref() else {
            continue;
        };
        let (Some(tree_hash), Some(tip_hash)) = (tree, tip) else {
            continue;
        };
        if tree_hash.is_empty() || tip_hash.is_empty() {
            continue;
        }
        if report.reviewed_code_tree_hash.as_deref() != Some(tree_hash)
            || report.reviewed_base_branch_head.as_deref() != Some(tip_hash)
            || e.coverage != ReviewEvidenceCoverage::Full
            || e.scope != keys.scope
            || e.requirements != keys.requirements
        {
            continue;
        }
        if let Some(expected_baseline_opt) = baseline {
            let expected = expected_baseline_opt.unwrap_or(tip_hash);
            if e.baseline_head != expected {
                continue;
            }
        }
        let is_newer = match best {
            None => true,
            Some(current) => {
                e.dispatch_seq > current.evidence.as_ref().map_or(0, |ce| ce.dispatch_seq)
            }
        };
        if is_newer {
            best = Some(report);
        }
    }

    best
}
