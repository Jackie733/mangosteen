//! Pure-Rust `ComposerDockModel` handling SQLite per-task draft sync, attachment chips,
//! `@` mention chips, large paste-block indicators, plan quotes, and mid-turn dispatch state.

use mgs_protocol::task::{PasteBlockKind, TaskFileMention, TaskPasteBlock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::state::{ComposerDraft, DiffReviewComment, PlanQuoteDraft};

/// Thresholds for folding pasted text into a compact paste-block indicator chip.
pub const LARGE_PASTE_THRESHOLD_BYTES: usize = 1_500;
pub const LARGE_PASTE_THRESHOLD_LINES: usize = 12;

/// Lightweight attachment chip rendered above the composer textarea.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerAttachmentChip {
    pub id: String,
    pub name: String,
    pub mime_type: Option<String>,
    #[serde(alias = "size")]
    pub size_bytes: Option<u64>,
    pub path: Option<String>,
}

/// Compact indicator chip representing a large pasted text/code block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerPasteChip {
    pub id: String,
    pub content: String,
    pub line_count: usize,
    pub kind: PasteBlockKind,
}

impl ComposerPasteChip {
    #[must_use]
    pub fn label(&self) -> String {
        let kind_label = match self.kind {
            PasteBlockKind::Code => "Code paste",
            PasteBlockKind::Text => "Text paste",
        };
        format!("{kind_label} · {} lines", self.line_count)
    }
}

/// Live mid-turn dispatch intent when the active task is currently running.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ComposerDispatchMode {
    Normal,
    Steer,
    Queue,
}

/// Pure-Rust state container for `ComposerDockView`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ComposerDockModel {
    pub text: String,
    pub skill_name: Option<String>,
    pub mentions: Vec<TaskFileMention>,
    pub attachments: Vec<ComposerAttachmentChip>,
    pub paste_chips: Vec<ComposerPasteChip>,
    pub plan_quotes: Vec<PlanQuoteDraft>,
    pub diff_comments: Vec<DiffReviewComment>,
    pub use_worktree: bool,
    pub branch: Option<String>,
    pub model_target: Option<Value>,
}

impl ComposerDockModel {
    #[must_use]
    pub fn new() -> Self {
        Self {
            use_worktree: true,
            ..Self::default()
        }
    }

    /// Loads state from a persisted SQLite [`ComposerDraft`].
    pub fn apply_persisted_draft(&mut self, draft: &ComposerDraft) {
        self.text = draft.text.clone();
        self.use_worktree = draft.use_worktree;
        self.branch = draft.branch.clone();
        self.model_target = draft.model_target.clone();
        self.skill_name = draft.skill_name.clone();
        self.plan_quotes = draft.plan_quotes.clone();
        self.diff_comments = draft.diff_comments.clone();
        self.mentions = draft
            .mentions
            .iter()
            .filter_map(|v| serde_json::from_value::<TaskFileMention>(v.clone()).ok())
            .collect();
        self.attachments = draft
            .attachments
            .iter()
            .filter_map(|v| serde_json::from_value::<ComposerAttachmentChip>(v.clone()).ok())
            .collect();
        self.paste_chips.clear();
    }

    /// Exports current state into a [`ComposerDraft`] for SQLite persistence.
    #[must_use]
    pub fn to_persisted_draft(&self) -> ComposerDraft {
        ComposerDraft {
            text: self.assemble_submission_text().0,
            use_worktree: self.use_worktree,
            branch: self.branch.clone(),
            model_target: self.model_target.clone(),
            skill_name: self.skill_name.clone(),
            attachments: self
                .attachments
                .iter()
                .filter_map(|a| serde_json::to_value(a).ok())
                .collect(),
            mentions: self
                .mentions
                .iter()
                .filter_map(|m| serde_json::to_value(m).ok())
                .collect(),
            plan_quotes: self.plan_quotes.clone(),
            diff_comments: self.diff_comments.clone(),
        }
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.text.trim().is_empty()
            && self.skill_name.is_none()
            && self.attachments.is_empty()
            && self.mentions.is_empty()
            && self.paste_chips.is_empty()
            && self.plan_quotes.is_empty()
            && self.diff_comments.is_empty()
    }

    /// True when the composer carries actionable payload that `submit()` can dispatch.
    #[must_use]
    pub fn has_sendable_content(&self) -> bool {
        !self.text.trim().is_empty()
            || !self.attachments.is_empty()
            || !self.paste_chips.is_empty()
            || !self.plan_quotes.is_empty()
            || !self.diff_comments.is_empty()
    }

    pub fn add_mention(&mut self, mention: TaskFileMention) {
        if !self.mentions.iter().any(|m| m.path == mention.path) {
            self.mentions.push(mention);
        }
    }

    pub fn remove_mention(&mut self, path: &str) {
        self.mentions.retain(|m| m.path != path);
    }

    pub fn add_attachment(&mut self, chip: ComposerAttachmentChip) {
        if !self.attachments.iter().any(|a| a.id == chip.id) {
            self.attachments.push(chip);
        }
    }

    pub fn remove_attachment(&mut self, id: &str) {
        self.attachments.retain(|a| a.id != id);
    }

    pub fn remove_plan_quote(&mut self, id: &str) {
        self.plan_quotes.retain(|q| q.id != id);
    }

    pub fn remove_diff_comment(&mut self, id: &str) {
        self.diff_comments.retain(|c| c.id != id);
    }

    pub fn remove_paste_chip(&mut self, id: &str) {
        self.paste_chips.retain(|p| p.id != id);
    }

    /// Evaluates pasted text; folds large pastes into a compact [`ComposerPasteChip`] indicator
    /// and returns `Some(chip)` when folded, or `None` when small enough for inline insertion.
    pub fn maybe_fold_paste(&mut self, pasted: &str) -> Option<ComposerPasteChip> {
        let normalized = pasted.replace("\r\n", "\n");
        let line_count = normalized.lines().count().max(1);
        if normalized.len() < LARGE_PASTE_THRESHOLD_BYTES
            && line_count < LARGE_PASTE_THRESHOLD_LINES
        {
            return None;
        }
        let kind = detect_paste_kind(&normalized);
        let chip = ComposerPasteChip {
            id: format!("paste-{}", &Uuid::new_v4().simple().to_string()[..8]),
            content: normalized,
            line_count,
            kind,
        };
        self.paste_chips.push(chip.clone());
        Some(chip)
    }

    /// Processes a textarea edit transition (`self.text -> next_text`).
    ///
    /// If the newly inserted delta qualifies as a large paste, it is folded exclusively into
    /// `self.paste_chips` and stripped back out of `self.text` so `assemble_submission_text()`
    /// never duplicates the pasted block. Returns `Some(restored_text)` when the view must sync
    /// the textarea widget back to `self.text`, or `None` for normal inline edits.
    pub fn apply_text_edit(&mut self, next_text: String) -> Option<String> {
        if next_text.len() > self.text.len() {
            let (prefix_bytes, suffix_bytes) = common_prefix_suffix_bytes(&self.text, &next_text);
            let inserted_end = next_text.len().saturating_sub(suffix_bytes);
            if inserted_end > prefix_bytes {
                let inserted = &next_text[prefix_bytes..inserted_end];
                if self.maybe_fold_paste(inserted).is_some() {
                    let mut kept = String::with_capacity(prefix_bytes + suffix_bytes);
                    kept.push_str(&next_text[..prefix_bytes]);
                    kept.push_str(&next_text[inserted_end..]);
                    self.text = kept.clone();
                    return Some(kept);
                }
            }
        }
        self.text = next_text;
        None
    }

    /// Assembles the final submission text + byte-range [`TaskPasteBlock`] metadata.
    #[must_use]
    pub fn assemble_submission_text(&self) -> (String, Vec<TaskPasteBlock>) {
        let mut out = self.text.trim().to_string();
        let mut blocks = Vec::new();
        for chip in &self.paste_chips {
            if !out.is_empty() {
                out.push_str("\n\n");
            }
            let start = out.len();
            out.push_str(&chip.content);
            let end = out.len();
            blocks.push(TaskPasteBlock {
                start,
                end,
                line_count: chip.line_count,
                kind: Some(chip.kind),
            });
        }
        (out, blocks)
    }

    /// Clears transient composer content after a successful send or `/clear`.
    pub fn clear_after_send(&mut self) {
        self.text.clear();
        self.skill_name = None;
        self.mentions.clear();
        self.attachments.clear();
        self.paste_chips.clear();
        self.plan_quotes.clear();
        self.diff_comments.clear();
    }

    /// Serializes mention chips for `SendTurnRequest::mentions` / `CreateTaskRequest::mentions`.
    #[must_use]
    pub fn mentions_json(&self) -> Option<Vec<Value>> {
        if self.mentions.is_empty() {
            return None;
        }
        Some(
            self.mentions
                .iter()
                .map(|m| json!({ "path": m.path }))
                .collect(),
        )
    }

    /// Serializes attachment chips for `SendTurnRequest::attachments`.
    #[must_use]
    pub fn attachments_json(&self) -> Option<Vec<Value>> {
        if self.attachments.is_empty() {
            return None;
        }
        Some(
            self.attachments
                .iter()
                .filter_map(|a| serde_json::to_value(a).ok())
                .collect(),
        )
    }
}

/// Heuristic classifier for pasted blocks (`Code` vs `Text`).
#[must_use]
pub fn detect_paste_kind(text: &str) -> PasteBlockKind {
    let code_signals = [
        "fn ",
        "pub fn ",
        "struct ",
        "impl ",
        "const ",
        "function ",
        "import ",
        "export ",
        "class ",
        "def ",
        "return ",
        "=>",
        "{\n",
        ";\n",
    ];
    let hits = code_signals
        .iter()
        .filter(|sig| text.contains(**sig))
        .count();
    if hits >= 2 || text.contains("```") {
        PasteBlockKind::Code
    } else {
        PasteBlockKind::Text
    }
}

/// Computes UTF-8 char-aligned common prefix and non-overlapping common suffix byte lengths.
fn common_prefix_suffix_bytes(prev: &str, next: &str) -> (usize, usize) {
    let mut prefix = 0usize;
    for (a, b) in prev.chars().zip(next.chars()) {
        if a == b {
            prefix += a.len_utf8();
        } else {
            break;
        }
    }

    let prev_rem = &prev[prefix..];
    let next_rem = &next[prefix..];
    let mut suffix = 0usize;
    for (a, b) in prev_rem.chars().rev().zip(next_rem.chars().rev()) {
        if a == b {
            suffix += a.len_utf8();
        } else {
            break;
        }
    }

    (prefix, suffix)
}
