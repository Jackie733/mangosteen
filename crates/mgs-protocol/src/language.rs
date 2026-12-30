//! Output language normalization, detection, and resolution helpers.
//!
//! Mirrors `src/core/language.ts`.

use serde::{Deserialize, Serialize};

use crate::project::OutputLanguage;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ResolvedOutputLanguage {
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en")]
    En,
}

impl ResolvedOutputLanguage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::En => "en",
        }
    }
}

pub const DEFAULT_OUTPUT_LANGUAGE: OutputLanguage = OutputLanguage::Auto;

/// Normalizes a raw language string into a valid [`OutputLanguage`], or `None` if unrecognized.
pub fn normalize_output_language(raw: &str) -> Option<OutputLanguage> {
    match raw.trim() {
        "zh-CN" => Some(OutputLanguage::ZhCn),
        "en" => Some(OutputLanguage::En),
        "auto" => Some(OutputLanguage::Auto),
        _ => None,
    }
}

fn strip_code_blocks_and_inline_code(text: &str) -> String {
    // 1. Replace ```...``` (non-greedy across newlines) with " ".
    let mut after_fenced = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        after_fenced.push_str(&rest[..start]);
        let after_open = &rest[start + 3..];
        if let Some(end) = after_open.find("```") {
            after_fenced.push(' ');
            rest = &after_open[end + 3..];
        } else {
            // Unclosed fence: keep verbatim just like regex `/```[\s\S]*?```/g`.
            after_fenced.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    after_fenced.push_str(rest);

    // 2. Replace `[^`\n]+` with " ".
    let mut after_inline = String::with_capacity(after_fenced.len());
    let bytes = after_fenced.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != b'`' && bytes[j] != b'\n' {
                j += 1;
            }
            if j > i + 1 && j < bytes.len() && bytes[j] == b'`' {
                after_inline.push(' ');
                i = j + 1;
                continue;
            }
        }
        let ch = after_fenced[i..].chars().next().unwrap();
        after_inline.push(ch);
        i += ch.len_utf8();
    }

    // 3. Replace https?://\S+ with " ".
    let mut out = String::with_capacity(after_inline.len());
    let mut idx = 0;
    while idx < after_inline.len() {
        let slice = &after_inline[idx..];
        let is_url = slice.starts_with("http://") || slice.starts_with("https://");
        if is_url {
            let prefix_len = if slice.starts_with("https://") { 8 } else { 7 };
            let after_scheme = &slice[prefix_len..];
            let non_ws_len = after_scheme
                .find(char::is_whitespace)
                .unwrap_or(after_scheme.len());
            if non_ws_len > 0 {
                out.push(' ');
                idx += prefix_len + non_ws_len;
                continue;
            }
        }
        let ch = slice.chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }

    out
}

fn count_cjk(text: &str) -> usize {
    text.chars()
        .filter(|&c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        .count()
}

/// Counts tokens matching JS `/\b[A-Za-z]{2,}\b/g`.
fn count_latin_words(text: &str) -> usize {
    let mut count = 0usize;
    let mut chars = text.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_ascii_alphanumeric() || c == '_' {
            let mut all_alpha = true;
            let mut len = 0usize;
            while let Some(&wc) = chars.peek() {
                if wc.is_ascii_alphanumeric() || wc == '_' {
                    if !wc.is_ascii_alphabetic() {
                        all_alpha = false;
                    }
                    len += 1;
                    chars.next();
                } else {
                    break;
                }
            }
            if all_alpha && len >= 2 {
                count += 1;
            }
        } else {
            chars.next();
        }
    }
    count
}

/// Detects whether freeform text is Chinese (`zh-CN`) or English (`en`),
/// matching `detectLanguageFromText` in `src/core/language.ts`.
pub fn detect_language_from_text(text: Option<&str>) -> ResolvedOutputLanguage {
    let Some(raw) = text else {
        return ResolvedOutputLanguage::ZhCn;
    };
    if raw.trim().is_empty() {
        return ResolvedOutputLanguage::ZhCn;
    }
    let prose = strip_code_blocks_and_inline_code(raw);
    let cjk_count = count_cjk(&prose);
    let latin_words = count_latin_words(&prose);
    if cjk_count >= 2 || (cjk_count > 0 && (cjk_count as f64) >= (latin_words as f64) * 0.2) {
        return ResolvedOutputLanguage::ZhCn;
    }
    if latin_words >= 4 && cjk_count == 0 {
        return ResolvedOutputLanguage::En;
    }
    ResolvedOutputLanguage::ZhCn
}

/// Resolves the configured output language preference:
/// `project_language -> hub_language -> DEFAULT_OUTPUT_LANGUAGE ("auto")`.
pub fn resolve_configured_output_language(
    project_language: Option<OutputLanguage>,
    hub_language: Option<OutputLanguage>,
) -> OutputLanguage {
    project_language
        .or(hub_language)
        .unwrap_or(DEFAULT_OUTPUT_LANGUAGE)
}
