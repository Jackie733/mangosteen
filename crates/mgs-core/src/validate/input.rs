//! User input normalization, prompt title derivation, markdown validation, and output sanitization.
//!
//! Mirrors `src/core/validate/input.ts`.

use std::sync::LazyLock;

use mgs_protocol::{
    MAX_HANDOFF_BYTES, MAX_PLAN_BYTES, MAX_REASON_CHARS, MAX_TITLE_CHARS, MangosteenError,
    MangosteenErrorCode, MangosteenResult,
};
use regex::Regex;

use super::primitives::{has_control_chars, is_safe_text_str};

const DEFAULT_TASK_TITLES: &[&str] = &["新任务", "新对话", "New Task", "New Chat"];
const DERIVED_TITLE_MAX_CHARS: usize = 40;
const DERIVED_TITLE_MIN_BREAK_CHARS: usize = 14;
const MAX_HARNESS_TITLE_CHARS: usize = 80;

static LEADING_FILLER_ZH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:你好|您好|嗨|哈喽|请问一下|请问|麻烦帮我|麻烦帮忙|麻烦|请帮我|请帮忙|请|帮我看看|帮我看下|帮忙看看|帮我|帮忙|可以帮我|能不能帮我|能否帮我|我想让你帮我|我想让你)[，,、：:\s]*")
        .expect("valid regex")
});

static LEADING_FILLER_EN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:hi|hello|hey|please|pls|could you please|could you|can you please|can you|would you please|would you|help me|i want you to|i need you to)[\s,:-]+")
        .expect("valid regex")
});

static STACK_OR_NOISE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)^(?:traceback \(most recent call last\):?|at\s+\S+\s*\(.*:\d+|file\s+"[^"]+",\s+line\s+\d+|https?://\S+$|[-=_*~`#]{3,}$|[\[\]{}(),.;:]+$|\d+\s*\|\s*)"#)
        .expect("valid regex")
});

static CODE_STATEMENT_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?:import\s+(?:\*|\{|["'`]|[\w$]+\s+from\b|[\w$.]+(?:\s+as\s+[\w$]+)?\s*;?$)|export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|interface\b|type\b|async\b|\{|\*)|from\s+[\w.]+\s+import\b|(?:const|let|var)\s+[a-z_$][\w$]*\s*(?::|=)|(?:async\s+)?function\s+[a-z_$][\w$]*\s*\(|class\s+[A-Z][\w$]*\s*(?:extends\b|implements\b|\{|:)|interface\s+[A-Z][\w$]*\s*(?:extends\b|\{)|type\s+[A-Z][\w$]*\s*=|def\s+[a-z_]\w*\s*\(|return(?:\s*;?$|\s+[({\["'`0-9!]|\s+[a-z_$][\w$.(]*;)|raise\s+[A-Z]\w*|throw\s+new\s+|package\s+[\w.]+;?$|\#include\s*[<"]|<[A-Za-z][\w.-]*(?:\s[^>]*)?>)"#)
        .expect("valid regex")
});

static ERROR_SUMMARY_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:[A-Z]\w*(?:Error|Exception|Panic)|ERR_[A-Z0-9_]+|FATAL|FAIL(?:ED)?)\b\s*[:：]",
    )
    .expect("valid regex")
});

static FILE_MENTION_CORE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(^|[\s(（【])@((?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10})(?::\d+(?:-\d+)?)?")
        .expect("valid regex")
});

static PLACEHOLDER_HARNESS_TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:new\s+(?:session|chat|conversation|task)(?:\s*[-–—:·].*)?|empty\s+conversation|untitled(?:\s+(?:session|chat|conversation|task))?|新任务|新对话|未命名)$")
        .expect("valid regex")
});

static SYSTEM_WRAPPER_TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:you are (?:working inside mangosteen|collaborating in (?:a )?mangosteen|an ai assistant in (?:a )?mangosteen|an independent heterogeneous|drafting the final)|#\s*task handoff|###\s*user message|请接力执行工作台需求)")
        .expect("valid regex")
});

static FENCED_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)```.*?(?:```|$)").expect("valid regex"));

static HEADING_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#+\s*").expect("valid regex"));

static QUOTE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^>\s*").expect("valid regex"));

static LIST_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[-*•]|\d+[.)、])\s+").expect("valid regex"));

static SLASH_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/[a-z][a-z0-9_-]*(?:\s+|$)").expect("valid regex"));

static INLINE_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`([^`]{1,60})`").expect("valid regex"));

static WHITESPACE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));

static ANSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid regex"));

static PRIVATE_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
        .expect("valid regex")
});

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*").expect("valid regex"));

static SECRET_KV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b((?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*[:=]\s*)[^\s,;'"`&]+"#)
        .expect("valid regex")
});

static CREDENTIAL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})",
    )
    .expect("valid regex")
});

#[derive(Debug, Clone, Default)]
pub struct DeriveTitlePasteBlock {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, Default)]
pub struct DeriveTitleOptions {
    pub fallback: Option<String>,
    pub attachment_names: Vec<String>,
    pub mention_paths: Vec<String>,
    pub paste_blocks: Vec<DeriveTitlePasteBlock>,
}

pub fn is_default_task_title(title: &str) -> bool {
    DEFAULT_TASK_TITLES.contains(&title.trim())
}

fn utf16_offset_to_byte_index(text: &str, target_utf16: usize) -> Option<usize> {
    let mut u16_pos = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if u16_pos == target_utf16 {
            return Some(byte_idx);
        }
        u16_pos += ch.len_utf16();
        if u16_pos > target_utf16 {
            return None;
        }
    }
    if u16_pos == target_utf16 {
        Some(text.len())
    } else {
        None
    }
}

fn strip_paste_blocks(text: &str, paste_blocks: &[DeriveTitlePasteBlock]) -> String {
    if paste_blocks.is_empty() {
        return text.to_string();
    }
    let total_u16 = text.encode_utf16().count();
    let mut sorted: Vec<&DeriveTitlePasteBlock> = paste_blocks
        .iter()
        .filter(|b| b.end > b.start && b.end <= total_u16)
        .collect();
    sorted.sort_by_key(|b| b.start);
    if sorted.is_empty() {
        return text.to_string();
    }
    let mut out = String::new();
    let mut cursor_u16 = 0usize;
    for block in sorted {
        if block.start < cursor_u16 {
            continue;
        }
        if let (Some(c_byte), Some(s_byte)) = (
            utf16_offset_to_byte_index(text, cursor_u16),
            utf16_offset_to_byte_index(text, block.start),
        ) {
            out.push_str(&text[c_byte..s_byte]);
            out.push('\n');
            cursor_u16 = block.end;
        }
    }
    if let Some(c_byte) = utf16_offset_to_byte_index(text, cursor_u16) {
        out.push_str(&text[c_byte..]);
    }
    out
}

fn strip_fenced_code_blocks(text: &str) -> String {
    FENCED_CODE_RE.replace_all(text, "\n").into_owned()
}

fn path_basename_posix_or_win(p: &str) -> &str {
    let trimmed = p.trim();
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

fn is_mention_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ',' | '，' | '。' | '?' | '!' | '？' | '！' | ')' | '）' | '】' | ';' | '；'
        )
}

fn replace_file_mentions(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_end = 0usize;
    for caps in FILE_MENTION_CORE_RE.captures_iter(input) {
        let whole = caps.get(0).expect("group 0");
        let after = &input[whole.end()..];
        let boundary_ok = after.chars().next().is_none_or(is_mention_boundary);
        if !boundary_ok {
            continue;
        }
        let lead = caps.get(1).map_or("", |m| m.as_str());
        let file_path = caps.get(2).map_or("", |m| m.as_str());
        out.push_str(&input[last_end..whole.start()]);
        out.push_str(lead);
        out.push_str(path_basename_posix_or_win(file_path));
        last_end = whole.end();
    }
    out.push_str(&input[last_end..]);
    out
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c))
}

fn clean_prompt_line(raw_line: &str) -> String {
    let s = HEADING_PREFIX_RE.replace(raw_line, "");
    let s = QUOTE_PREFIX_RE.replace(&s, "");
    let s = LIST_PREFIX_RE.replace(&s, "");
    let s = SLASH_PREFIX_RE.replace(&s, "");
    let s = replace_file_mentions(&s);
    let s = INLINE_CODE_RE.replace_all(&s, "$1");
    let mut line = WHITESPACE_RE.replace_all(&s, " ").trim().to_string();
    if line.is_empty() {
        return String::new();
    }

    for _ in 0..2 {
        let after_zh = LEADING_FILLER_ZH_RE.replace(&line, "");
        let next = LEADING_FILLER_EN_RE
            .replace(&after_zh, "")
            .trim()
            .to_string();
        if next.is_empty() || next == line {
            break;
        }
        let next_len = next.chars().count();
        let cjk = has_cjk(&next);
        if (cjk && next_len >= 4) || (!cjk && next_len >= 6) {
            line = next;
        } else {
            break;
        }
    }

    line = line
        .trim_start_matches(['"', '“', '”', '\'', '‘', '《', '「', '【'])
        .trim_end_matches(['"', '“', '”', '\'', '’', '》', '」', '】'])
        .trim()
        .to_string();
    line = line
        .trim_end_matches(['。', '，', ',', ';', '；', '、', ':', '：'])
        .trim()
        .to_string();
    line
}

fn is_low_signal_line(line: &str) -> bool {
    if line.is_empty() {
        return true;
    }
    if STACK_OR_NOISE_LINE_RE.is_match(line) {
        return true;
    }
    if CODE_STATEMENT_LINE_RE.is_match(line) && !line.ends_with(['?', '？']) {
        return true;
    }
    false
}

fn pick_best_line(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }

    for raw in &lines {
        if raw.starts_with("```") {
            continue;
        }
        let cleaned = clean_prompt_line(raw);
        if !cleaned.is_empty() && !is_low_signal_line(&cleaned) {
            return cleaned;
        }
    }

    for raw in &lines {
        if ERROR_SUMMARY_LINE_RE.is_match(raw) {
            let cleaned = clean_prompt_line(raw);
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
    }

    for raw in &lines {
        if raw.starts_with("```") {
            continue;
        }
        let cleaned = clean_prompt_line(raw);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    String::new()
}

fn truncate_derived_title(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= DERIVED_TITLE_MAX_CHARS {
        return line.to_string();
    }

    let head: String = chars[..DERIVED_TITLE_MAX_CHARS].iter().collect();
    let break_sets: [&[char]; 2] = [
        &['。', '？', '！', '?', '!'],
        &['；', ';', '，', ',', '：', ':'],
    ];
    for set in break_sets {
        let mut best_char_end: Option<usize> = None;
        for (idx, ch) in head.chars().enumerate() {
            if set.contains(&ch) {
                let char_count = idx + 1;
                if (DERIVED_TITLE_MIN_BREAK_CHARS..=DERIVED_TITLE_MAX_CHARS).contains(&char_count) {
                    best_char_end = Some(char_count);
                }
            }
        }
        if let Some(end_chars) = best_char_end {
            let sliced: String = head.chars().take(end_chars).collect();
            let trimmed = sliced
                .trim_end_matches(['。', '，', ',', ';', '；', '、', ':', '：'])
                .trim();
            if trimmed.chars().count() >= DERIVED_TITLE_MIN_BREAK_CHARS {
                return trimmed.to_string();
            }
        }
    }

    let prefix_len = DERIVED_TITLE_MAX_CHARS - 3;
    let raw_cut: String = chars[..prefix_len].iter().collect();
    let mut cut = raw_cut.trim_end().to_string();
    if cut
        .chars()
        .last()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        && chars
            .get(prefix_len)
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && let Some(last_space) = cut.rfind(' ')
        && last_space >= (cut.len() * 55) / 100
    {
        cut = cut[..last_space].trim_end().to_string();
    }
    cut = cut
        .trim_end_matches(['，', ',', ';', '；', '、', ':', '：', '-', '–', '—'])
        .trim_end()
        .to_string();
    let stem = if cut.is_empty() { raw_cut } else { cut };
    format!("{stem}...")
}

fn fallback_title_from_context(opts: &DeriveTitleOptions) -> Option<String> {
    let mention_names: Vec<&str> = opts
        .mention_paths
        .iter()
        .map(|p| path_basename_posix_or_win(p))
        .filter(|s| !s.is_empty())
        .collect();
    if !mention_names.is_empty() {
        let first = mention_names[0];
        return Some(if mention_names.len() == 1 {
            format!("处理 {first}")
        } else {
            format!("处理 {first} 等 {} 个文件", mention_names.len())
        });
    }
    let att_names: Vec<&str> = opts
        .attachment_names
        .iter()
        .map(|n| path_basename_posix_or_win(n))
        .filter(|s| !s.is_empty())
        .collect();
    if !att_names.is_empty() {
        let first = att_names[0];
        return Some(if att_names.len() == 1 {
            format!("查看 {first}")
        } else {
            format!("查看 {first} 等 {} 个附件", att_names.len())
        });
    }
    None
}

/// Derives a clean single-line title from raw user prompt text and optional context hints.
pub fn derive_title_from_prompt(text: &str, opts: Option<&DeriveTitleOptions>) -> String {
    let default_opts = DeriveTitleOptions::default();
    let opts = opts.unwrap_or(&default_opts);
    let without_pastes = strip_paste_blocks(text, &opts.paste_blocks);
    let without_code = strip_fenced_code_blocks(&without_pastes);

    let picked = {
        let a = pick_best_line(&without_code);
        if !a.is_empty() {
            a
        } else {
            let b = pick_best_line(&without_pastes);
            if !b.is_empty() {
                b
            } else {
                pick_best_line(text)
            }
        }
    };
    if !picked.is_empty() {
        return truncate_derived_title(&picked);
    }
    fallback_title_from_context(opts)
        .or_else(|| opts.fallback.clone())
        .unwrap_or_else(|| "新任务".to_string())
}

/// Validates and cleans a protocol-native session title emitted by an upstream agent harness.
/// Returns `None` for placeholders, multiline/overlong raw prompts, or Mangosteen system wrapper text.
pub fn sanitize_harness_session_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return None;
    }

    let mut clean = WHITESPACE_RE.replace_all(trimmed, " ").into_owned();
    for _ in 0..4 {
        let unquoted = clean
            .trim_start_matches(['"', '“', '”', '\'', '‘', '《', '「'])
            .trim_end_matches(['"', '“', '”', '\'', '’', '》', '」'])
            .trim();
        if SYSTEM_WRAPPER_TITLE_RE.is_match(&clean) || SYSTEM_WRAPPER_TITLE_RE.is_match(unquoted) {
            return None;
        }
        let next = HEADING_PREFIX_RE
            .replace(unquoted, "")
            .trim_end_matches(['。', '；', ';'])
            .trim()
            .to_string();
        if next == clean {
            break;
        }
        clean = next;
    }
    if clean.is_empty() {
        return None;
    }

    let char_count = clean.chars().count();
    let max_len = MAX_HARNESS_TITLE_CHARS.min(MAX_TITLE_CHARS);
    if char_count < 2 || char_count > max_len {
        return None;
    }
    if has_control_chars(&clean) {
        return None;
    }
    if PLACEHOLDER_HARNESS_TITLE_RE.is_match(&clean) || SYSTEM_WRAPPER_TITLE_RE.is_match(&clean) {
        return None;
    }
    Some(clean)
}

pub fn normalize_title(title: &str) -> MangosteenResult<String> {
    let clean = WHITESPACE_RE.replace_all(title, " ").trim().to_string();
    if clean.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "任务标题不能为空",
        ));
    }
    if clean.chars().count() > MAX_TITLE_CHARS || has_control_chars(&clean) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("任务标题无效或超过 {MAX_TITLE_CHARS} 字符"),
        ));
    }
    Ok(clean)
}

pub fn normalize_reason(reason: &str, label: &str) -> MangosteenResult<String> {
    let clean = reason.trim();
    if clean.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}不能为空"),
        ));
    }
    if clean.chars().count() > MAX_REASON_CHARS || has_control_chars(clean) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}无效或超过 {MAX_REASON_CHARS} 字符"),
        ));
    }
    Ok(clean.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkdownKind {
    Plan,
    Handoff,
}

impl MarkdownKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Handoff => "handoff",
        }
    }

    pub const fn max_bytes(self) -> usize {
        match self {
            Self::Plan => MAX_PLAN_BYTES,
            Self::Handoff => MAX_HANDOFF_BYTES,
        }
    }
}

pub fn validate_markdown_content(
    content: &str,
    kind: MarkdownKind,
    allow_empty: bool,
) -> MangosteenResult<&str> {
    let max_bytes = kind.max_bytes();
    if !is_safe_text_str(content, max_bytes, allow_empty) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{}.md 内容无效或超出 {max_bytes} 字节上限", kind.as_str()),
        ));
    }
    Ok(content)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedOutput {
    pub text: String,
    pub truncated: bool,
}

/// Strips ANSI sequences, redacts common credentials, and truncates safely by UTF-8 byte limit.
pub fn sanitize_output(raw: &str, max_bytes: usize) -> SanitizedOutput {
    let s = ANSI_RE.replace_all(raw, "");
    let s: String = s
        .chars()
        .map(|c| {
            if matches!(c as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let s = PRIVATE_KEY_RE.replace_all(&s, "[PRIVATE KEY REDACTED]");
    let s = BEARER_RE.replace_all(&s, "${1}[REDACTED]");
    let s = SECRET_KV_RE.replace_all(&s, "${1}[REDACTED]");
    let cleaned = CREDENTIAL_RE
        .replace_all(&s, "[CREDENTIAL REDACTED]")
        .into_owned();

    if cleaned.len() <= max_bytes {
        return SanitizedOutput {
            text: cleaned,
            truncated: false,
        };
    }
    let mut end = max_bytes;
    while end > 0 && !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    SanitizedOutput {
        text: cleaned[..end].to_string(),
        truncated: true,
    }
}

fn slice_utf8_head(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn slice_utf8_tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClippedOutput {
    pub text: String,
    pub bytes: usize,
    pub truncated: bool,
}

pub fn clip_head_tail_utf8(
    raw: &str,
    head_bytes: usize,
    tail_bytes: usize,
    already_sanitized: bool,
) -> ClippedOutput {
    let cleaned = if already_sanitized {
        raw.to_string()
    } else {
        sanitize_output(raw, usize::MAX).text
    };
    let total_bytes = cleaned.len();
    let max_bytes = head_bytes.saturating_add(tail_bytes);
    if total_bytes <= max_bytes {
        return ClippedOutput {
            text: cleaned,
            bytes: total_bytes,
            truncated: false,
        };
    }
    let omitted = total_bytes.saturating_sub(max_bytes);
    let head = slice_utf8_head(&cleaned, head_bytes).trim_end();
    let tail = slice_utf8_tail(&cleaned, tail_bytes).trim_start();
    let sep =
        format!("\n\n… [已截断中间 {omitted} 字节，保留头 {head_bytes}B + 尾 {tail_bytes}B] …\n\n");
    ClippedOutput {
        text: format!("{head}{sep}{tail}"),
        bytes: total_bytes,
        truncated: true,
    }
}
