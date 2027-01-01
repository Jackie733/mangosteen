//! HTML/Artifact card extraction from Markdown fenced code blocks.
//!
//! Inline message cards NEVER mount a native WebView by default (0 WebViews inline).
//! Clicking "Preview in Inspector" stores the active artifact payload and instructs
//! `DesktopAppController` to open `RightPanelTab::SandboxPreview`.

use std::sync::{OnceLock, RwLock};

use serde::{Deserialize, Serialize};

use crate::sandbox_preview::{
    build_mermaid_sandbox_html, can_manually_preview_html, detect_sandbox_vendor_needs,
    extract_html_document_title, is_html_language, is_previewable_html_document,
};

fn is_mermaid_language(lang: &str) -> bool {
    lang.trim().eq_ignore_ascii_case("mermaid")
}

fn is_artifact_language(lang: &str) -> bool {
    is_html_language(lang) || is_mermaid_language(lang)
}

/// Lightweight pure-Rust descriptor for an HTML artifact card extracted from a Markdown message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlArtifactCard {
    pub id: String,
    pub title: String,
    pub language: String,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_source: Option<String>,
    pub line_count: usize,
    pub auto_previewable: bool,
    pub manually_previewable: bool,
    pub needs_chart_js: bool,
    pub needs_utility_css: bool,
    pub is_unclosed_streaming: bool,
}

impl HtmlArtifactCard {
    #[must_use]
    pub fn is_mermaid(&self) -> bool {
        is_mermaid_language(&self.language)
    }

    /// Returns the copyable source code (raw Mermaid DSL for diagrams, raw HTML for HTML cards).
    #[must_use]
    pub fn copyable_source(&self) -> &str {
        self.raw_source.as_deref().unwrap_or(&self.code)
    }
}

/// Global handoff slot holding the last HTML artifact sent from `ChatStageView` to the
/// `RightInspectorPanel` `SandboxPreview` tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectorArtifactRequest {
    pub task_id: Option<String>,
    pub card: HtmlArtifactCard,
}

static ACTIVE_INSPECTOR_ARTIFACT: OnceLock<RwLock<Option<InspectorArtifactRequest>>> =
    OnceLock::new();

fn artifact_slot() -> &'static RwLock<Option<InspectorArtifactRequest>> {
    ACTIVE_INSPECTOR_ARTIFACT.get_or_init(|| RwLock::new(None))
}

/// Publishes an HTML artifact for the `RightInspectorPanel` `SandboxPreview` tab.
pub fn set_active_inspector_artifact(task_id: Option<String>, card: HtmlArtifactCard) {
    if let Ok(mut guard) = artifact_slot().write() {
        *guard = Some(InspectorArtifactRequest { task_id, card });
    }
}

/// Reads the currently queued HTML artifact for the `RightInspectorPanel` `SandboxPreview` tab.
#[must_use]
pub fn active_inspector_artifact() -> Option<InspectorArtifactRequest> {
    artifact_slot().read().ok().and_then(|guard| guard.clone())
}

/// Clears the active inspector artifact slot.
pub fn clear_active_inspector_artifact() {
    if let Ok(mut guard) = artifact_slot().write() {
        *guard = None;
    }
}

/// Scans a Markdown string for fenced HTML blocks (`html`, `htm`, `xhtml`) and extracts
/// lightweight previewable artifact cards.
///
/// Supports both backtick (```` ``` ````) and tilde (`~~~`) fences with arbitrary fence length
/// (`>= 3`), optional info attributes (e.g. ```` ```html title="Sales Dashboard" ````), and
/// trailing unclosed fences while streaming (`streaming == true`).
#[must_use]
pub fn extract_html_artifacts_from_markdown(
    markdown: &str,
    streaming: bool,
) -> Vec<HtmlArtifactCard> {
    let mut cards = Vec::new();
    if markdown.is_empty() {
        return cards;
    }

    let mut in_fence: Option<(char, usize, String, Option<String>, String)> = None;
    let mut card_index = 0usize;

    for raw_line in markdown.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed_start = line.trim_start_matches(' ');
        let leading_spaces = line.len() - trimmed_start.len();

        if let Some((fence_char, fence_len, ref lang, ref title_hint, ref mut body)) = in_fence {
            if leading_spaces <= 3 && is_closing_fence(trimmed_start, fence_char, fence_len) {
                let finished_lang = lang.clone();
                let finished_title = title_hint.clone();
                let finished_body = std::mem::take(body);
                in_fence = None;
                if let Some(card) = build_artifact_card(
                    card_index,
                    &finished_lang,
                    finished_title.as_deref(),
                    &finished_body,
                    false,
                ) {
                    card_index += 1;
                    cards.push(card);
                }
            } else {
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(line);
            }
        } else if leading_spaces <= 3
            && let Some((fence_char, fence_len, info)) = parse_opening_fence(trimmed_start)
        {
            let (lang, title_hint) = parse_fence_info(info);
            in_fence = Some((fence_char, fence_len, lang, title_hint, String::new()));
        }
    }

    // Handle trailing unclosed HTML/Mermaid fence while streaming
    if streaming
        && let Some((_ch, _len, lang, title_hint, body)) = in_fence
        && is_artifact_language(&lang)
        && !body.trim().is_empty()
        && let Some(card) =
            build_artifact_card(card_index, &lang, title_hint.as_deref(), &body, true)
    {
        cards.push(card);
    }

    cards
}

fn parse_opening_fence(trimmed: &str) -> Option<(char, usize, &str)> {
    let first = trimmed.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let fence_len = trimmed.bytes().take_while(|&b| b == first as u8).count();
    if fence_len < 3 {
        return None;
    }
    let info = trimmed[fence_len..].trim();
    // CommonMark: backtick fence info strings cannot contain backticks
    if first == '`' && info.contains('`') {
        return None;
    }
    Some((first, fence_len, info))
}

fn is_closing_fence(trimmed: &str, fence_char: char, min_len: usize) -> bool {
    let count = trimmed
        .bytes()
        .take_while(|&b| b == fence_char as u8)
        .count();
    count >= min_len && trimmed[count..].trim().is_empty()
}

fn parse_fence_info(info: &str) -> (String, Option<String>) {
    let mut parts = info.splitn(2, char::is_whitespace);
    let lang = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let rest = parts.next().unwrap_or("").trim();
    let title = extract_title_attr(rest);
    (lang, title)
}

fn extract_title_attr(rest: &str) -> Option<String> {
    if rest.is_empty() {
        return None;
    }
    let lower = rest.to_ascii_lowercase();
    let idx = lower.find("title=")?;
    let after = &rest[idx + 6..];
    if let Some(stripped) = after.strip_prefix('"') {
        let end = stripped.find('"')?;
        let val = stripped[..end].trim();
        return (!val.is_empty()).then(|| val.to_string());
    }
    if let Some(stripped) = after.strip_prefix('\'') {
        let end = stripped.find('\'')?;
        let val = stripped[..end].trim();
        return (!val.is_empty()).then(|| val.to_string());
    }
    let val = after.split_whitespace().next()?.trim();
    (!val.is_empty()).then(|| val.to_string())
}

fn build_artifact_card(
    index: usize,
    lang: &str,
    title_hint: Option<&str>,
    code: &str,
    is_unclosed_streaming: bool,
) -> Option<HtmlArtifactCard> {
    if is_mermaid_language(lang) {
        let trimmed = code.trim();
        if trimmed.is_empty() {
            return None;
        }
        let line_count = trimmed.lines().count();
        let title = title_hint
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("Mermaid 流程图 #{}", index + 1));
        let wrapped_html = build_mermaid_sandbox_html(trimmed);
        return Some(HtmlArtifactCard {
            id: format!("mermaid-artifact-{index}-{}", fnv1a_short_hash(trimmed)),
            title,
            language: "mermaid".to_string(),
            code: wrapped_html,
            raw_source: Some(trimmed.to_string()),
            line_count,
            auto_previewable: true,
            manually_previewable: true,
            needs_chart_js: false,
            needs_utility_css: false,
            is_unclosed_streaming,
        });
    }

    if !is_html_language(lang) {
        return None;
    }
    let auto_previewable = is_previewable_html_document(code);
    let manually_previewable = can_manually_preview_html(code);
    if !is_unclosed_streaming && !auto_previewable && !manually_previewable {
        return None;
    }

    let vendor = detect_sandbox_vendor_needs(code);
    let title = title_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| extract_html_document_title(code))
        .unwrap_or_else(|| format!("HTML 产物 #{}", index + 1));
    let line_count = if code.is_empty() {
        0
    } else {
        code.lines().count()
    };

    Some(HtmlArtifactCard {
        id: format!("html-artifact-{index}-{}", fnv1a_short_hash(code)),
        title,
        language: lang.to_string(),
        code: code.to_string(),
        raw_source: None,
        line_count,
        auto_previewable,
        manually_previewable,
        needs_chart_js: vendor.needs_chart_js,
        needs_utility_css: vendor.needs_utility_css,
        is_unclosed_streaming,
    })
}

fn fnv1a_short_hash(input: &str) -> String {
    let mut hash: u32 = 2_166_136_261;
    for byte in input.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    format!("{hash:08x}-{}", input.len())
}
