//! Pure-Rust viewmodel for `SelectionIsland` and quote-to-composer helper.
//!
//! Mirrors `src/web/components/mangosteen/conversation/SelectionIsland.tsx` so selected
//! conversation or plan prose can be quoted into the active task's `ComposerDraft` or
//! immediately converted into a follow-up question.

use uuid::Uuid;

use crate::state::PlanQuoteDraft;

/// Floating selection-action island state bound to a conversation/task identity.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SelectionIslandState {
    pub identity: String,
    pub selected_text: Option<String>,
    pub ask_mode: bool,
    pub question_draft: String,
}

impl SelectionIslandState {
    #[must_use]
    pub fn new(identity: impl Into<String>) -> Self {
        Self {
            identity: identity.into(),
            selected_text: None,
            ask_mode: false,
            question_draft: String::new(),
        }
    }

    #[must_use]
    pub fn is_visible(&self) -> bool {
        self.selected_text.is_some()
    }

    /// Captures a new text selection if non-empty after normalizing excessive blank lines.
    pub fn capture(&mut self, identity: impl Into<String>, raw_text: &str) -> bool {
        let normalized = normalize_selection_text(raw_text);
        if normalized.is_empty() {
            self.clear();
            return false;
        }
        self.identity = identity.into();
        self.selected_text = Some(normalized);
        self.ask_mode = false;
        self.question_draft.clear();
        true
    }

    /// Switches into the inline follow-up question input mode.
    pub fn enter_ask_mode(&mut self) {
        if self.selected_text.is_some() {
            self.ask_mode = true;
        }
    }

    /// Resets transient selection when task identity changes or user dismisses.
    pub fn reset_for_identity(&mut self, next_identity: impl Into<String>) {
        let next = next_identity.into();
        if self.identity != next {
            self.identity = next;
            self.clear();
        }
    }

    pub fn clear(&mut self) {
        self.selected_text = None;
        self.ask_mode = false;
        self.question_draft.clear();
    }

    /// Compact single-line snippet for the floating island preview header.
    #[must_use]
    pub fn preview_snippet(&self, max_chars: usize) -> Option<String> {
        let text = self.selected_text.as_deref()?;
        let compact: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let count = compact.chars().count();
        if count <= max_chars {
            Some(compact)
        } else {
            let truncated: String = compact.chars().take(max_chars.saturating_sub(1)).collect();
            Some(format!("{truncated}…"))
        }
    }

    /// Converts the active selection into a [`PlanQuoteDraft`] ready to append to `ComposerDraft`.
    #[must_use]
    pub fn build_quote_draft(&self) -> Option<PlanQuoteDraft> {
        let text = self.selected_text.clone()?;
        Some(PlanQuoteDraft {
            id: format!("quote-{}", &Uuid::new_v4().simple().to_string()[..10]),
            text,
        })
    }

    /// Formats the active selection (and optional follow-up question) as a Markdown blockquote
    /// suitable for direct insertion into the composer text.
    #[must_use]
    pub fn format_composer_insertion(&self) -> Option<String> {
        let text = self.selected_text.as_deref()?;
        let quoted = text
            .lines()
            .map(|line| format!("> {line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let q = self.question_draft.trim();
        if q.is_empty() {
            Some(format!("{quoted}\n\n"))
        } else {
            Some(format!("{quoted}\n\n{q}"))
        }
    }
}

fn normalize_selection_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut consecutive_newlines = 0usize;
    for ch in raw.replace("\r\n", "\n").chars() {
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                out.push('\n');
            }
        } else {
            consecutive_newlines = 0;
            out.push(ch);
        }
    }
    out.trim().to_string()
}
