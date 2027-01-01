//! Headless viewmodel for `ElicitationCard` (form / URL / approval prompts).
//!
//! Full parity with `src/web/components/mangosteen/ElicitationCard.tsx`:
//! - `(Recommended)` one-click apply via `mgs_core::elicitation::{can_apply_all_recommended, build_recommended_content}`
//! - Secret field masking (`••••••`) with per-field reveal toggle
//! - Full validation via `mgs_core::elicitation::validate_elicitation_response_content`
//! - Safe `http(s)` URL extraction for `ElicitationMode::Url`
//! - Risk classification (`detect_approval_risk`)
//! - Builds `AnswerElicitationRequest` ready for `DesktopAppController::answer_elicitation`.

use std::collections::BTreeMap;

use mgs_core::elicitation::{
    ElicitationValidationResult, build_recommended_content, can_apply_all_recommended,
    extract_url_host, field_allows_custom_replacement, parse_safe_http_url,
    validate_elicitation_response_content,
};
use mgs_protocol::runs::{
    ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationMode, ElicitationValue,
    PendingElicitationItem,
};
use serde_json::Value;

use crate::state::AnswerElicitationRequest;

/// Mask glyph shown when a secret field is hidden.
pub const SECRET_MASK_DISPLAY: &str = "••••••";

/// Visual risk tone for elicitation/approval cards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ApprovalRiskTone {
    Info,
    Danger,
}

/// Checks whether `word` appears in `hay_lower` on ASCII word boundaries
/// (neither preceded nor followed by an ASCII alphanumeric character).
fn contains_ascii_word(hay_lower: &str, word: &str) -> bool {
    let bytes = hay_lower.as_bytes();
    let wlen = word.len();
    let mut start = 0usize;
    while let Some(rel) = hay_lower[start..].find(word) {
        let idx = start + rel;
        let before_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let after_idx = idx + wlen;
        let after_ok = after_idx >= bytes.len() || !bytes[after_idx].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

/// Checks whether `remove` appears on word boundaries in a destructive context
/// (ignoring benign editing phrases like `"remove trailing spaces"`, `"remove unused imports"`).
fn contains_destructive_remove(hay_lower: &str) -> bool {
    const BENIGN_FOLLOWUPS: &[&str] = &[
        "trailing",
        "whitespace",
        "space",
        "spaces",
        "blank",
        "empty",
        "unused",
        "comment",
        "comments",
        "import",
        "imports",
        "debug",
        "warning",
        "warnings",
        "duplicate",
        "extra",
    ];
    let bytes = hay_lower.as_bytes();
    let word = "remove";
    let wlen = word.len();
    let mut start = 0usize;
    while let Some(rel) = hay_lower[start..].find(word) {
        let idx = start + rel;
        let before_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let after_idx = idx + wlen;
        let after_ok = after_idx >= bytes.len() || !bytes[after_idx].is_ascii_alphanumeric();
        if before_ok && after_ok {
            let next_word = hay_lower[after_idx..]
                .trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
                .split(|c: char| !c.is_ascii_alphanumeric())
                .next()
                .unwrap_or("");
            if !BENIGN_FOLLOWUPS.contains(&next_word) {
                return true;
            }
        }
        start = idx + 1;
    }
    false
}

/// Detects whether a pending elicitation carries elevated risk (secret inputs or destructive keywords).
#[must_use]
pub fn detect_approval_risk(item: &PendingElicitationItem) -> ApprovalRiskTone {
    if item.fields.iter().any(|f| f.secret == Some(true)) {
        return ApprovalRiskTone::Danger;
    }
    let hay = format!(
        "{} {}",
        item.server_name.as_deref().unwrap_or(""),
        item.message
    );
    const CJK_KEYWORDS: &[&str] = &[
        "删除",
        "清理",
        "强制",
        "覆盖",
        "销毁",
        "重置",
        "高风险",
        "危险",
    ];
    if CJK_KEYWORDS.iter().any(|kw| hay.contains(kw)) {
        return ApprovalRiskTone::Danger;
    }

    let lower = hay.to_ascii_lowercase();
    const PHRASE_KEYWORDS: &[&str] = &["rm -rf", "push --force", "--hard"];
    if PHRASE_KEYWORDS.iter().any(|kw| lower.contains(kw)) {
        return ApprovalRiskTone::Danger;
    }

    const ASCII_WORD_KEYWORDS: &[&str] = &[
        "delete",
        "force",
        "drop",
        "reset",
        "overwrite",
        "destroy",
        "purge",
        "wipe",
    ];
    if ASCII_WORD_KEYWORDS
        .iter()
        .any(|kw| contains_ascii_word(&lower, kw))
        || contains_destructive_remove(&lower)
    {
        ApprovalRiskTone::Danger
    } else {
        ApprovalRiskTone::Info
    }
}

/// Per-field interactive draft state inside an [`ElicitationCardModel`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ElicitationFieldDraft {
    pub value: Option<ElicitationValue>,
    pub custom_text: String,
    pub secret_revealed: bool,
}

/// Pure-Rust interactive state for a single pending elicitation card.
#[derive(Debug, Clone, PartialEq)]
pub struct ElicitationCardModel {
    pub item: PendingElicitationItem,
    pub drafts: BTreeMap<String, ElicitationFieldDraft>,
    pub active_field_index: usize,
    pub collapsed: bool,
    pub risk_tone: ApprovalRiskTone,
    pub submitting: bool,
    pub last_submit_error: Option<String>,
}

impl ElicitationCardModel {
    #[must_use]
    pub fn new(item: PendingElicitationItem) -> Self {
        let mut drafts = BTreeMap::new();
        for field in &item.fields {
            let value = match (&field.default_value, field.kind) {
                (Some(v), _) => Some(v.clone()),
                (None, ElicitationFieldKind::MultiSelect) => {
                    Some(ElicitationValue::StringArray(Vec::new()))
                }
                _ => None,
            };
            drafts.insert(
                field.key.clone(),
                ElicitationFieldDraft {
                    value,
                    custom_text: String::new(),
                    secret_revealed: false,
                },
            );
        }
        let risk_tone = detect_approval_risk(&item);
        Self {
            item,
            drafts,
            active_field_index: 0,
            collapsed: false,
            risk_tone,
            submitting: false,
            last_submit_error: None,
        }
    }

    #[must_use]
    pub fn mode(&self) -> ElicitationMode {
        self.item.mode.unwrap_or(ElicitationMode::Form)
    }

    #[must_use]
    pub fn is_url_mode(&self) -> bool {
        self.mode() == ElicitationMode::Url
    }

    #[must_use]
    pub fn is_multi_question(&self) -> bool {
        !self.is_url_mode() && self.item.fields.len() > 1
    }

    #[must_use]
    pub fn safe_url(&self) -> Option<String> {
        if self.is_url_mode() {
            parse_safe_http_url(self.item.url.as_deref())
        } else {
            None
        }
    }

    #[must_use]
    pub fn url_host(&self) -> Option<String> {
        if self.is_url_mode() {
            extract_url_host(self.item.url.as_deref())
        } else {
            None
        }
    }

    #[must_use]
    pub fn active_field(&self) -> Option<&ElicitationField> {
        self.item.fields.get(self.active_field_index)
    }

    pub fn select_field_index(&mut self, index: usize) {
        if index < self.item.fields.len() {
            self.active_field_index = index;
        }
    }

    pub fn set_single_select(&mut self, key: &str, value: impl Into<String>) {
        let allow_custom_replace = self
            .field_by_key(key)
            .is_some_and(field_allows_custom_replacement);
        let entry = self.drafts.entry(key.to_string()).or_default();
        entry.value = Some(ElicitationValue::String(value.into()));
        if allow_custom_replace {
            entry.custom_text.clear();
        }
    }

    pub fn toggle_multi_select(&mut self, key: &str, value: &str) {
        let entry = self.drafts.entry(key.to_string()).or_default();
        let mut selected = match &entry.value {
            Some(ElicitationValue::StringArray(arr)) => arr.clone(),
            _ => Vec::new(),
        };
        if let Some(pos) = selected.iter().position(|v| v == value) {
            selected.remove(pos);
        } else {
            selected.push(value.to_string());
        }
        entry.value = Some(ElicitationValue::StringArray(selected));
    }

    pub fn set_text(&mut self, key: &str, text: impl Into<String>) {
        let entry = self.drafts.entry(key.to_string()).or_default();
        let s = text.into();
        entry.value = if s.is_empty() {
            None
        } else {
            Some(ElicitationValue::String(s))
        };
    }

    pub fn set_number_from_str(&mut self, key: &str, raw: &str) {
        let entry = self.drafts.entry(key.to_string()).or_default();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            entry.value = None;
            return;
        }
        if let Ok(iv) = trimmed.parse::<i64>() {
            entry.value = Some(ElicitationValue::Int(iv));
        } else if let Ok(fv) = trimmed.parse::<f64>()
            && fv.is_finite()
        {
            entry.value = Some(ElicitationValue::Number(fv));
        } else {
            // Preserve invalid text so validation reports a clear numeric error.
            entry.value = Some(ElicitationValue::String(trimmed.to_string()));
        }
    }

    pub fn set_boolean(&mut self, key: &str, value: bool) {
        let entry = self.drafts.entry(key.to_string()).or_default();
        entry.value = Some(ElicitationValue::Bool(value));
    }

    pub fn set_custom_text(&mut self, key: &str, custom: impl Into<String>) {
        let (is_single, allow_replace) = self
            .field_by_key(key)
            .map(|f| {
                (
                    f.kind == ElicitationFieldKind::SingleSelect,
                    field_allows_custom_replacement(f),
                )
            })
            .unwrap_or((false, false));
        let entry = self.drafts.entry(key.to_string()).or_default();
        let text = custom.into();
        if is_single && allow_replace && !text.trim().is_empty() {
            entry.value = None;
        }
        entry.custom_text = text;
    }

    pub fn toggle_secret_reveal(&mut self, key: &str) {
        let entry = self.drafts.entry(key.to_string()).or_default();
        entry.secret_revealed = !entry.secret_revealed;
    }

    /// Returns display text for a text/secret field, masking secret inputs as `••••••`
    /// unless explicitly revealed.
    #[must_use]
    pub fn display_text_for_field(&self, key: &str) -> String {
        let is_secret = self
            .field_by_key(key)
            .is_some_and(|f| f.secret == Some(true));
        let Some(draft) = self.drafts.get(key) else {
            return String::new();
        };
        let raw = match &draft.value {
            Some(ElicitationValue::String(s)) => s.clone(),
            Some(ElicitationValue::Int(n)) => n.to_string(),
            Some(ElicitationValue::Number(v)) => v.to_string(),
            _ => String::new(),
        };
        if is_secret && !draft.secret_revealed && !raw.is_empty() {
            SECRET_MASK_DISPLAY.to_string()
        } else {
            raw
        }
    }

    /// True when one-click "Apply All Recommended" is supported for this form.
    #[must_use]
    pub fn can_apply_recommended(&self) -> bool {
        !self.is_url_mode() && can_apply_all_recommended(&self.item.fields)
    }

    /// Applies all `(Recommended)` options (and defaults) into local drafts and returns the
    /// synthesized response content map.
    pub fn apply_all_recommended(&mut self) -> BTreeMap<String, ElicitationValue> {
        let recommended = build_recommended_content(&self.item.fields);
        for (key, val) in &recommended {
            let entry = self.drafts.entry(key.clone()).or_default();
            entry.value = Some(val.clone());
            entry.custom_text.clear();
        }
        recommended
    }

    /// Builds the response content map matching `ElicitationCard.tsx`'s `buildResponseContent`.
    #[must_use]
    pub fn build_response_content(&self) -> BTreeMap<String, ElicitationValue> {
        let mut content = BTreeMap::new();
        for field in &self.item.fields {
            let Some(draft) = self.drafts.get(&field.key) else {
                continue;
            };
            let custom = draft.custom_text.trim();
            let allow_custom_replace = field_allows_custom_replacement(field);
            match field.kind {
                ElicitationFieldKind::SingleSelect => {
                    if let Some(custom_key) = field.custom_field_key.as_deref()
                        && !custom.is_empty()
                    {
                        content.insert(
                            custom_key.to_string(),
                            ElicitationValue::String(custom.to_string()),
                        );
                        if !allow_custom_replace
                            && let Some(ElicitationValue::String(s)) = &draft.value
                            && !s.is_empty()
                        {
                            content.insert(field.key.clone(), ElicitationValue::String(s.clone()));
                        }
                    } else if let Some(ElicitationValue::String(s)) = &draft.value
                        && !s.is_empty()
                    {
                        content.insert(field.key.clone(), ElicitationValue::String(s.clone()));
                    }
                }
                ElicitationFieldKind::MultiSelect => {
                    if let Some(ElicitationValue::StringArray(arr)) = &draft.value
                        && !arr.is_empty()
                    {
                        content.insert(
                            field.key.clone(),
                            ElicitationValue::StringArray(arr.clone()),
                        );
                    }
                    if let Some(custom_key) = field.custom_field_key.as_deref()
                        && !custom.is_empty()
                    {
                        content.insert(
                            custom_key.to_string(),
                            ElicitationValue::String(custom.to_string()),
                        );
                    }
                }
                ElicitationFieldKind::Text => {
                    if let Some(ElicitationValue::String(s)) = &draft.value
                        && !s.trim().is_empty()
                    {
                        content.insert(
                            field.key.clone(),
                            ElicitationValue::String(s.trim().to_string()),
                        );
                    }
                }
                ElicitationFieldKind::Number => {
                    if let Some(v) = &draft.value {
                        content.insert(field.key.clone(), v.clone());
                    }
                }
                ElicitationFieldKind::Boolean => {
                    if let Some(ElicitationValue::Bool(b)) = draft.value {
                        content.insert(field.key.clone(), ElicitationValue::Bool(b));
                    }
                }
            }
        }
        content
    }

    /// Returns raw unmasked draft string suitable for seeding a text/number input widget.
    #[must_use]
    pub fn initial_input_text(&self, key: &str) -> String {
        let Some(draft) = self.drafts.get(key) else {
            return String::new();
        };
        match &draft.value {
            Some(ElicitationValue::String(s)) => s.clone(),
            Some(ElicitationValue::Int(n)) => n.to_string(),
            Some(ElicitationValue::Number(v)) => v.to_string(),
            _ => String::new(),
        }
    }

    /// Validates current drafts via `mgs_core::elicitation::validate_elicitation_response_content`.
    #[must_use]
    pub fn validate(&self) -> ElicitationValidationResult {
        if self.is_url_mode() {
            if self.safe_url().is_none() {
                return ElicitationValidationResult {
                    ok: false,
                    error: Some("无效或不安全的授权链接（仅支持 http/https）".to_string()),
                    field_errors: None,
                };
            }
            return ElicitationValidationResult {
                ok: true,
                error: None,
                field_errors: None,
            };
        }
        let content = self.build_response_content();
        validate_elicitation_response_content(&self.item.fields, Some(&content))
    }

    #[must_use]
    pub fn is_field_answered(&self, field: &ElicitationField) -> bool {
        let Some(draft) = self.drafts.get(&field.key) else {
            return false;
        };
        let custom = draft.custom_text.trim();
        let allow_custom_replace = field_allows_custom_replacement(field);
        match field.kind {
            ElicitationFieldKind::SingleSelect => {
                matches!(&draft.value, Some(ElicitationValue::String(s)) if !s.is_empty())
                    || (allow_custom_replace && !custom.is_empty())
            }
            ElicitationFieldKind::MultiSelect => {
                if let Some(ElicitationValue::StringArray(arr)) = &draft.value
                    && !arr.is_empty()
                {
                    let count = arr.len() as u64;
                    if field.min_items.is_some_and(|m| count < m) {
                        return false;
                    }
                    if field.max_items.is_some_and(|m| count > m) {
                        return false;
                    }
                    return true;
                }
                allow_custom_replace && !custom.is_empty()
            }
            ElicitationFieldKind::Text => {
                let Some(ElicitationValue::String(s)) = &draft.value else {
                    return false;
                };
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    return false;
                }
                let chars = trimmed.chars().count() as u64;
                if field.min_length.is_some_and(|m| chars < m) {
                    return false;
                }
                if field.max_length.is_some_and(|m| chars > m) {
                    return false;
                }
                true
            }
            ElicitationFieldKind::Number => {
                let (num, is_int) = match &draft.value {
                    Some(ElicitationValue::Int(n)) => (*n as f64, true),
                    Some(ElicitationValue::Number(v)) if v.is_finite() => (*v, v.fract() == 0.0),
                    _ => return false,
                };
                if field.integer == Some(true) && !is_int {
                    return false;
                }
                if field.minimum.is_some_and(|m| num < m) {
                    return false;
                }
                if field.maximum.is_some_and(|m| num > m) {
                    return false;
                }
                true
            }
            ElicitationFieldKind::Boolean => matches!(draft.value, Some(ElicitationValue::Bool(_))),
        }
    }

    #[must_use]
    pub fn answered_count(&self) -> usize {
        self.item
            .fields
            .iter()
            .filter(|f| self.is_field_answered(f))
            .count()
    }

    /// Finds the next unanswered question index for stepped multi-question navigation.
    #[must_use]
    pub fn next_unanswered_field_index(&self) -> Option<usize> {
        let len = self.item.fields.len();
        if len <= 1 {
            return None;
        }
        for offset in 1..len {
            let idx = (self.active_field_index + offset) % len;
            if !self.is_field_answered(&self.item.fields[idx]) {
                return Some(idx);
            }
        }
        None
    }

    /// Builds an [`AnswerElicitationRequest`] suitable for `DesktopAppController::answer_elicitation`.
    /// Validates form drafts (and safe URL in URL mode) on `Accept`, returning `Err(validation)` when invalid.
    pub fn to_answer_request(
        &self,
        profile_id: Option<String>,
        action: ElicitationAction,
    ) -> Result<AnswerElicitationRequest, ElicitationValidationResult> {
        let action_str = match action {
            ElicitationAction::Accept => "accept",
            ElicitationAction::Decline => "decline",
            ElicitationAction::Cancel => "cancel",
        };

        let content_value = if action == ElicitationAction::Accept {
            let validation = self.validate();
            if !validation.ok {
                return Err(validation);
            }
            if self.is_url_mode() {
                None
            } else {
                let content = self.build_response_content();
                if content.is_empty() && self.item.fields.is_empty() {
                    None
                } else {
                    serde_json::to_value(content)
                        .ok()
                        .filter(|v| !matches!(v, Value::Null))
                }
            }
        } else {
            None
        };

        Ok(AnswerElicitationRequest {
            profile_id,
            run_id: self.item.run_id.clone(),
            elicitation_id: self.item.elicitation_id.clone(),
            action: action_str.to_string(),
            content: content_value,
        })
    }

    fn field_by_key(&self, key: &str) -> Option<&ElicitationField> {
        self.item.fields.iter().find(|f| f.key == key)
    }
}
