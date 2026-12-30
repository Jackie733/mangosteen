//! Markdown sanitization, rich fence degradation, tool progress formatting,
//! natural delivery intent detection, and elicitation text/form parsing for channels.
//!
//! Mirrors `src/hub/channels/format.ts`.

use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use mgs_core::elicitation::{
    field_allows_custom_replacement, validate_elicitation_response_content,
};
use mgs_protocol::{
    ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationResponsePayload,
    ElicitationValue, PendingElicitationItem, TaskDerivedStatus,
};
use regex::{Captures, Regex};
use serde_json::{Map, Value};

use crate::channels::router::DeliverIntentMode;

pub const MAX_REPLY_CHARS: usize = 6_000;

pub fn status_label(status: TaskDerivedStatus) -> &'static str {
    match status {
        TaskDerivedStatus::NeedsAttention => "待处理",
        TaskDerivedStatus::Running => "运行中",
        TaskDerivedStatus::ChecksFailed => "检查未通过",
        TaskDerivedStatus::ReviewConcern => "审查有疑问",
        TaskDerivedStatus::ReadyToDeliver => "待交付",
        TaskDerivedStatus::Idle => "空闲",
        TaskDerivedStatus::Closed => "已关闭",
    }
}

pub fn status_label_str(status: &str) -> &str {
    match status {
        "needs_attention" => "待处理",
        "running" => "运行中",
        "checks_failed" => "检查未通过",
        "review_concern" => "审查有疑问",
        "ready_to_deliver" => "待交付",
        "idle" => "空闲",
        "closed" => "已关闭",
        other => other,
    }
}

pub(crate) fn shorten(text: &str, max_chars: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = flat.chars().count();
    if count > max_chars && max_chars > 0 {
        let prefix: String = flat.chars().take(max_chars - 1).collect();
        format!("{prefix}…")
    } else {
        flat
    }
}

pub(crate) fn shorten_path_middle(rel_path: &str, max_chars: usize) -> String {
    let clean = rel_path.replace('\\', "/");
    let clean = clean.trim();
    if clean.chars().count() <= max_chars {
        return clean.to_string();
    }
    let parts: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 2 {
        let take_n = max_chars.saturating_sub(1);
        let tail: String = clean
            .chars()
            .rev()
            .take(take_n)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return format!("…{tail}");
    }
    let tail = format!("{}/{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    if tail.chars().count() + 2 >= max_chars {
        let last = parts[parts.len() - 1];
        let take_n = max_chars.saturating_sub(3);
        let last_tail: String = last
            .chars()
            .rev()
            .take(take_n)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return format!("…/{last_tail}");
    }
    let head_budget = max_chars - tail.chars().count() - 2;
    let mut head = String::new();
    for part in &parts[..parts.len() - 2] {
        let candidate = if head.is_empty() {
            format!("{part}/")
        } else {
            format!("{head}{part}/")
        };
        if candidate.chars().count() <= head_budget {
            head = candidate;
        } else {
            break;
        }
    }
    if head.is_empty() {
        format!("…/{tail}")
    } else {
        format!("{head}…/{tail}")
    }
}

/// Strips absolute worktree/project prefixes so paths stay concise and readable on mobile.
pub fn strip_local_path_prefix(raw_path: &str, code_root: Option<&str>) -> String {
    static FILE_URL_RE: OnceLock<Regex> = OnceLock::new();
    static WT_RE: OnceLock<Regex> = OnceLock::new();

    let file_re = FILE_URL_RE.get_or_init(|| Regex::new(r"(?i)^file://").unwrap());
    let wt_re = WT_RE.get_or_init(|| {
        Regex::new(r"(?i)/worktrees/[a-f0-9]{6,24}/task-[a-z0-9]{6,24}/(.+)$").unwrap()
    });

    let mut clean = file_re.replace(raw_path.trim(), "").to_string();
    if let Some(root) = code_root {
        let normalized_root = root.replace('\\', "/");
        let normalized_root = normalized_root.trim_end_matches('/');
        let normalized_clean = clean.replace('\\', "/");
        if !normalized_root.is_empty()
            && let Some(stripped) = normalized_clean.strip_prefix(&format!("{normalized_root}/"))
        {
            clean = stripped.to_string();
        }
    }
    let normalized_clean = clean.replace('\\', "/");
    if let Some(caps) = wt_re.captures(&normalized_clean)
        && let Some(rel) = caps.get(1)
    {
        return rel.as_str().to_string();
    }
    clean.trim_start_matches('/').to_string()
}

fn is_feishu_previewable_html(code: &str) -> bool {
    static DOCTYPE_RE: OnceLock<Regex> = OnceLock::new();
    static HTML_RE: OnceLock<Regex> = OnceLock::new();
    static BODY_RE: OnceLock<Regex> = OnceLock::new();
    static STYLE_SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static WIDGET_TAG_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = code.trim();
    if trimmed.chars().count() < 60 {
        return false;
    }
    let doctype = DOCTYPE_RE.get_or_init(|| Regex::new(r"(?i)<!doctype\s+html\b").unwrap());
    if doctype.is_match(trimmed) {
        return true;
    }
    let html_re = HTML_RE.get_or_init(|| Regex::new(r"(?is)<html\b.*</html>").unwrap());
    if html_re.is_match(trimmed) {
        return true;
    }
    let body_re = BODY_RE.get_or_init(|| Regex::new(r"(?is)<body\b.*</body>").unwrap());
    if body_re.is_match(trimmed) {
        return true;
    }
    let style_script =
        STYLE_SCRIPT_RE.get_or_init(|| Regex::new(r"(?i)<(?:style|script)\b").unwrap());
    let widget = WIDGET_TAG_RE.get_or_init(|| {
        Regex::new(
            r"(?i)<(?:div|main|section|article|header|nav|form|canvas|svg|table|button|input)\b",
        )
        .unwrap()
    });
    trimmed.chars().count() >= 160 && style_script.is_match(trimmed) && widget.is_match(trimmed)
}

fn extract_html_title_for_feishu(code: &str) -> Option<String> {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();

    let title_re =
        TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").unwrap());
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());
    let raw = title_re.captures(code)?.get(1)?.as_str();
    let stripped = tag_re.replace_all(raw, "");
    let clean = shorten(&stripped, 60);
    (!clean.is_empty()).then_some(clean)
}

fn degrade_single_rich_fence_for_feishu(lang: &str, body: &str) -> Option<String> {
    if matches!(lang, "html" | "htm" | "xhtml") && is_feishu_previewable_html(body) {
        let title = extract_html_title_for_feishu(body);
        let line_count = body.split('\n').count();
        let heading = title.map(|t| format!("「{t}」")).unwrap_or_default();
        return Some(format!(
            "> 🎨 **交互原型已生成**{heading}（{line_count} 行自包含 HTML）— 请在 Mangosteen Web / Desktop 端查看并操作实时预览。"
        ));
    }
    None
}

/// Replaces Web-only rich fenced blocks (self-contained HTML prototypes) with concise
/// mobile-friendly summaries respecting CommonMark fence boundaries.
pub fn degrade_rich_fences_for_feishu(text: &str) -> String {
    static OPEN_FENCE_RE: OnceLock<Regex> = OnceLock::new();
    if text.is_empty() || (!text.contains("```") && !text.contains("~~~")) {
        return text.to_string();
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let open_re =
        OPEN_FENCE_RE.get_or_init(|| Regex::new(r"^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$").unwrap());
    let mut out: Vec<String> = Vec::with_capacity(lines.len());

    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let Some(caps) = open_re.captures(line) else {
            out.push(line.to_string());
            i += 1;
            continue;
        };
        let marker = caps.get(1).map_or("", |m| m.as_str());
        let info = caps.get(2).map_or("", |m| m.as_str()).trim();
        let fence_char = marker.as_bytes()[0] as char;
        if fence_char == '`' && info.contains('`') {
            out.push(line.to_string());
            i += 1;
            continue;
        }
        let fence_len = marker.len();
        let lang = info
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();

        let mut body_lines: Vec<&str> = Vec::new();
        let mut close_idx: Option<usize> = None;
        for (j, candidate) in lines.iter().enumerate().skip(i + 1) {
            if is_closing_fence(candidate, fence_char, fence_len) {
                close_idx = Some(j);
                break;
            }
            body_lines.push(candidate);
        }

        let Some(end_idx) = close_idx else {
            for remain in &lines[i..] {
                out.push((*remain).to_string());
            }
            break;
        };

        let body = body_lines.join("\n");
        if let Some(degraded) = degrade_single_rich_fence_for_feishu(&lang, &body) {
            out.push(degraded);
        } else {
            for keep in &lines[i..=end_idx] {
                out.push((*keep).to_string());
            }
        }
        i = end_idx + 1;
    }

    out.join("\n")
}

fn is_closing_fence(line: &str, fence_char: char, min_len: usize) -> bool {
    let bytes = line.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() && idx < 3 && bytes[idx] == b' ' {
        idx += 1;
    }
    let mut count = 0usize;
    while idx < bytes.len() && bytes[idx] == fence_char as u8 {
        count += 1;
        idx += 1;
    }
    if count < min_len {
        return false;
    }
    bytes[idx..].iter().all(|&b| b == b' ' || b == b'\t')
}

fn percent_decode_best_effort(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Rewrites unclickable local `file://` and absolute-filesystem Markdown links into crisp
/// inline code spans with relative paths, while keeping real http(s) URLs intact,
/// and degrades Web-only rich widget fences into mobile-friendly summaries.
pub fn sanitize_markdown_for_feishu(text: &str, code_root: Option<&str>) -> String {
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static SAFE_SCHEME_RE: OnceLock<Regex> = OnceLock::new();
    static FILE_SCHEME_RE: OnceLock<Regex> = OnceLock::new();
    static WIN_ABS_RE: OnceLock<Regex> = OnceLock::new();
    static HASH_LINE_RE: OnceLock<Regex> = OnceLock::new();
    static COLON_LINE_RE: OnceLock<Regex> = OnceLock::new();

    if text.is_empty() {
        return String::new();
    }
    let degraded = degrade_rich_fences_for_feishu(text);
    let link_re = LINK_RE.get_or_init(|| Regex::new(r"\[([^\]]+)\]\(([^)\s]+)\)").unwrap());
    let safe_re =
        SAFE_SCHEME_RE.get_or_init(|| Regex::new(r"(?i)^(https?:|mailto:|tel:|#)").unwrap());
    let file_re = FILE_SCHEME_RE.get_or_init(|| Regex::new(r"(?i)^file://").unwrap());
    let win_re = WIN_ABS_RE.get_or_init(|| Regex::new(r"^[A-Za-z]:[\\/]").unwrap());
    let hash_line_re = HASH_LINE_RE.get_or_init(|| Regex::new(r"(?i)#L(\d+(?:-L?\d+)?)$").unwrap());
    let colon_line_re = COLON_LINE_RE.get_or_init(|| Regex::new(r":(\d+(?:-\d+)?)$").unwrap());

    link_re
        .replace_all(&degraded, |caps: &Captures<'_>| {
            let full = caps.get(0).map_or("", |m| m.as_str());
            let href = caps.get(2).map_or("", |m| m.as_str()).trim();
            if safe_re.is_match(href) {
                return full.to_string();
            }
            let is_file_url = file_re.is_match(href);
            let is_abs_posix = href.starts_with('/') && !href.starts_with("//");
            let is_abs_win = win_re.is_match(href);
            if !is_file_url && !is_abs_posix && !is_abs_win {
                return full.to_string();
            }

            let mut path_part = href.to_string();
            let mut line_suffix = String::new();
            if let Some(m) = hash_line_re.captures(&path_part) {
                let raw_range = m.get(1).map_or("", |g| g.as_str());
                let cleaned_range = raw_range.replace(['L', 'l'], "");
                line_suffix = format!(":{cleaned_range}");
                let start = m.get(0).map_or(path_part.len(), |g| g.start());
                path_part.truncate(start);
            } else if let Some(m) = colon_line_re.captures(&path_part) {
                let raw_range = m.get(1).map_or("", |g| g.as_str());
                line_suffix = format!(":{raw_range}");
                let start = m.get(0).map_or(path_part.len(), |g| g.start());
                path_part.truncate(start);
            }

            let decoded = percent_decode_best_effort(&path_part);
            let rel = strip_local_path_prefix(&decoded, code_root);
            format!("`{rel}{line_suffix}`")
        })
        .into_owned()
}

fn strip_shell_wrapper(cmd: &str) -> String {
    static SHELL_WRAP_RE: OnceLock<Regex> = OnceLock::new();
    let flat = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
    let re = SHELL_WRAP_RE.get_or_init(|| {
        Regex::new(r"(?is)^(?:/[\w/.-]+/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+(.+)$").unwrap()
    });
    let Some(caps) = re.captures(&flat) else {
        return flat;
    };
    let mut inner = caps.get(1).map_or("", |m| m.as_str()).trim();
    if (inner.starts_with('\'') && inner.ends_with('\'') && inner.len() >= 2)
        || (inner.starts_with('"') && inner.ends_with('"') && inner.len() >= 2)
    {
        inner = inner[1..inner.len() - 1].trim();
    }
    inner.to_string()
}

#[derive(Debug, Clone, Default)]
pub struct ToolProgressInput<'a> {
    pub tool_name: Option<&'a str>,
    pub category: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub files_touched: Option<&'a [String]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedToolProgress {
    pub label: String,
    pub silent: bool,
}

/// Formats a run trace `tool.start` into a clean mobile-friendly Chinese progress line.
pub fn format_tool_progress_label(
    trace: ToolProgressInput<'_>,
    code_root: Option<&str>,
) -> FormattedToolProgress {
    let tool_name = trace.tool_name.unwrap_or("").trim();
    let lower = tool_name.to_ascii_lowercase();
    if matches!(lower.as_str(), "update_steps" | "todo_write" | "todowrite") {
        return FormattedToolProgress {
            label: "更新执行步骤".to_string(),
            silent: true,
        };
    }

    let raw_summary = trace.summary.unwrap_or("").trim();
    let primary_file = trace
        .files_touched
        .and_then(|files| files.first())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let category = trace.category.unwrap_or("");

    if category == "read"
        || matches!(
            lower.as_str(),
            "read_file" | "view_file" | "read" | "open_file"
        )
    {
        let target = primary_file.or((!raw_summary.is_empty()).then_some(raw_summary));
        let label = match target {
            Some(t) => format!(
                "读取 {}",
                shorten_path_middle(&strip_local_path_prefix(t, code_root), 42)
            ),
            None => "读取文件".to_string(),
        };
        return FormattedToolProgress {
            label,
            silent: false,
        };
    }

    if category == "write"
        || matches!(
            lower.as_str(),
            "edit_file" | "write_file" | "replace_file" | "file_change" | "apply_patch"
        )
    {
        let target = primary_file.or((!raw_summary.is_empty()).then_some(raw_summary));
        let label = match target {
            Some(t) => format!(
                "修改 {}",
                shorten_path_middle(&strip_local_path_prefix(t, code_root), 42)
            ),
            None => "修改文件".to_string(),
        };
        return FormattedToolProgress {
            label,
            silent: false,
        };
    }

    if category == "search"
        || matches!(
            lower.as_str(),
            "grep" | "glob" | "find_by_name" | "grep_search" | "list_dir"
        )
    {
        let target = (!raw_summary.is_empty())
            .then_some(raw_summary)
            .or(primary_file);
        let label = match target {
            Some(t) => format!(
                "搜索 {}",
                shorten(&strip_local_path_prefix(t, code_root), 40)
            ),
            None => "检索代码".to_string(),
        };
        return FormattedToolProgress {
            label,
            silent: false,
        };
    }

    if category == "bash"
        || matches!(
            lower.as_str(),
            "run_command" | "exec" | "bash" | "shell" | "command_execution"
        )
    {
        let clean_cmd = strip_shell_wrapper(raw_summary);
        let label = if clean_cmd.is_empty() {
            "执行命令".to_string()
        } else {
            format!("执行：{}", shorten(&clean_cmd, 44))
        };
        return FormattedToolProgress {
            label,
            silent: false,
        };
    }

    if category == "web"
        || matches!(
            lower.as_str(),
            "search_web" | "web_search" | "read_url" | "fetch"
        )
    {
        let label = if raw_summary.is_empty() {
            "联网查询".to_string()
        } else {
            format!("联网查询：{}", shorten(raw_summary, 40))
        };
        return FormattedToolProgress {
            label,
            silent: false,
        };
    }

    let fallback = if !raw_summary.is_empty() {
        shorten(&strip_local_path_prefix(raw_summary, code_root), 44)
    } else if !tool_name.is_empty() {
        tool_name.to_string()
    } else {
        "工具调用".to_string()
    };
    FormattedToolProgress {
        label: format!("正在执行：{fallback}"),
        silent: false,
    }
}

/// Extracts top-level Markdown headings for long plan outlines.
pub fn extract_markdown_outline(markdown: &str, max_items: usize) -> Vec<String> {
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();
    static TRAILING_HASH_RE: OnceLock<Regex> = OnceLock::new();

    let heading_re = HEADING_RE.get_or_init(|| Regex::new(r"^(#{1,3})\s+(.+)$").unwrap());
    let trailing_re = TRAILING_HASH_RE.get_or_init(|| Regex::new(r"\s+#+\s*$").unwrap());

    let mut headings = Vec::new();
    let mut in_fence = false;
    for raw_line in markdown.lines() {
        let line = raw_line.trim();
        if line.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let Some(caps) = heading_re.captures(line) else {
            continue;
        };
        let level = caps.get(1).map_or(1, |m| m.as_str().len());
        let raw_title = caps.get(2).map_or("", |m| m.as_str());
        let title = trailing_re.replace(raw_title, "").trim().to_string();
        if title.is_empty() {
            continue;
        }
        let indent = match level {
            1 => "",
            2 => "  ",
            _ => "    ",
        };
        headings.push(format!("{indent}- {}", shorten(&title, 56)));
        if headings.len() >= max_items {
            break;
        }
    }
    headings
}

/// Splits long Markdown text into readable chunks along heading/paragraph boundaries.
pub fn split_markdown_chunks(markdown: &str, max_chunk_chars: usize) -> Vec<String> {
    static PARA_SPLIT_RE: OnceLock<Regex> = OnceLock::new();

    let clean = markdown.trim();
    if clean.is_empty() {
        return Vec::new();
    }
    if clean.chars().count() <= max_chunk_chars {
        return vec![clean.to_string()];
    }

    let split_re = PARA_SPLIT_RE.get_or_init(|| Regex::new(r"\n{2,}").unwrap());
    let mut chunks = Vec::new();
    let mut current = String::new();

    let push_current = |cur: &mut String, out: &mut Vec<String>| {
        let trimmed = cur.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
        cur.clear();
    };

    for block in split_re.split(clean) {
        let block_chars: Vec<char> = block.chars().collect();
        if block_chars.len() > max_chunk_chars {
            push_current(&mut current, &mut chunks);
            let mut offset = 0usize;
            while offset < block_chars.len() {
                let end = (offset + max_chunk_chars).min(block_chars.len());
                let slice: String = block_chars[offset..end].iter().collect();
                let trimmed = slice.trim();
                if !trimmed.is_empty() {
                    chunks.push(trimmed.to_string());
                }
                offset = end;
            }
            continue;
        }
        let candidate = if current.is_empty() {
            block.to_string()
        } else {
            format!("{current}\n\n{block}")
        };
        if candidate.chars().count() > max_chunk_chars {
            push_current(&mut current, &mut chunks);
            current = block.to_string();
        } else {
            current = candidate;
        }
    }
    push_current(&mut current, &mut chunks);
    chunks
}

/// Conservative natural-language delivery intent detector for mobile chat.
/// Only intercepts short, unambiguous standalone delivery requests so normal
/// coding instructions are never falsely caught.
pub fn detect_natural_delivery_intent(text: &str) -> Option<DeliverIntentMode> {
    static TRAILING_PUNCT_RE: OnceLock<Regex> = OnceLock::new();
    static PR_RE_1: OnceLock<Regex> = OnceLock::new();
    static PR_RE_2: OnceLock<Regex> = OnceLock::new();
    static MERGE_RE_1: OnceLock<Regex> = OnceLock::new();
    static MERGE_RE_2: OnceLock<Regex> = OnceLock::new();
    static MERGE_RE_3: OnceLock<Regex> = OnceLock::new();
    static MERGE_RE_4: OnceLock<Regex> = OnceLock::new();

    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 36
        || trimmed.contains('\n')
        || trimmed.starts_with('/')
    {
        return None;
    }
    let punct_re = TRAILING_PUNCT_RE.get_or_init(|| Regex::new(r"[。！!？?，,\s]+$").unwrap());
    let clean = punct_re.replace(trimmed, "").trim().to_string();
    if clean.is_empty() {
        return None;
    }

    let pr1 = PR_RE_1.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:请|帮我|麻烦)?(?:直接)?(?:创建|新建|发起|提交|提|更新)(?:一个|个)?\s*pr$",
        )
        .unwrap()
    });
    let pr2 = PR_RE_2.get_or_init(|| {
        Regex::new(r"(?i)^(?:请|帮我|麻烦)?推送并?(?:创建|发起|提|更新)\s*pr$").unwrap()
    });
    if pr1.is_match(&clean) || pr2.is_match(&clean) {
        return Some(DeliverIntentMode::Pr);
    }

    let m1 = MERGE_RE_1.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:请|帮我|麻烦)?(?:直接|确认)?(?:合并|合入)(?:到|入|进)?(?:本地)?(?:主分支|主干|main|master)(?:(?:分支)?(?:并|且|并?且|然后)?(?:提交|推送|push)(?:到?(?:远端|远程|origin))?)?$",
        )
        .unwrap()
    });
    let m2 = MERGE_RE_2.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:请|帮我|麻烦)?(?:直接|确认)?(?:合并|合入)(?:到|入|进)?(?:本地)?(?:主分支|主干|main|master)(?:并|且)?(?:提交|推送)(?:并|且)?(?:推送|提交)$",
        )
        .unwrap()
    });
    let m3 = MERGE_RE_3.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:请|帮我|麻烦)?(?:直接)?(?:合并并?推送|合入并?推送|提交并?推送)(?:到?(?:主分支|主干|远端|远程|origin|main|master))?$",
        )
        .unwrap()
    });
    let m4 = MERGE_RE_4.get_or_init(|| {
        Regex::new(r"(?i)^(?:请|帮我|麻烦)?(?:交付|合并交付|交付当前任务|合入并推送)$").unwrap()
    });
    if m1.is_match(&clean) || m2.is_match(&clean) || m3.is_match(&clean) || m4.is_match(&clean) {
        return Some(DeliverIntentMode::Merge);
    }
    None
}

/// Context header on every task-bound reply, e.g. `【通用 · 飞书接入方案】 #3`.
pub fn task_header(workspace_name: &str, title: &str, index: Option<usize>) -> String {
    let idx_suffix = match index {
        Some(n) if n > 0 => format!(" #{n}"),
        _ => String::new(),
    };
    let display_title = if title.trim().is_empty() {
        "未命名任务"
    } else {
        title
    };
    format!(
        "【{} · {}】{idx_suffix}",
        shorten(workspace_name, 12),
        shorten(display_title, 24)
    )
}

pub fn truncate_body(text: &str, max_chars: usize) -> String {
    if text.chars().count() > max_chars {
        let head: String = text.chars().take(max_chars).collect();
        format!("{head}\n… 完整内容请在 MGS 查看。")
    } else {
        text.to_string()
    }
}

fn option_lines(field: &ElicitationField) -> Vec<String> {
    field
        .options
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .map(|(i, opt)| {
            let desc = opt
                .description
                .as_deref()
                .filter(|d| !d.is_empty())
                .map(|d| format!(" — {}", shorten(d, 60)))
                .unwrap_or_default();
            format!("  {}. {}{desc}", i + 1, opt.label)
        })
        .collect()
}

fn field_hint(field: &ElicitationField) -> &'static str {
    match field.kind {
        ElicitationFieldKind::SingleSelect => {
            if field.custom_field_key.is_some() {
                "回复编号，或直接输入自定义答案"
            } else {
                "回复编号"
            }
        }
        ElicitationFieldKind::MultiSelect => "回复一个或多个编号，用逗号或空格分隔",
        ElicitationFieldKind::Boolean => "回复 是 / 否",
        ElicitationFieldKind::Number => {
            if field.integer == Some(true) {
                "回复整数"
            } else {
                "回复数字"
            }
        }
        ElicitationFieldKind::Text => "回复文本",
    }
}

pub fn format_elicitation(item: &PendingElicitationItem) -> String {
    let mut lines = vec![format!("🟡 AI 需要你确认：{}", item.message)];
    let multi = item.fields.len() > 1;
    if item.fields.is_empty() {
        lines.push(String::new());
        lines.push("回复「确认」继续，或回复「拒绝」/「取消」放弃。".to_string());
        return lines.join("\n").trim().to_string();
    }
    for (i, field) in item.fields.iter().enumerate() {
        lines.push(String::new());
        if multi {
            lines.push(format!(
                "{}) {}{}",
                i + 1,
                field.title,
                if field.required { "" } else { "（可选）" }
            ));
        } else if field.title != item.message {
            lines.push(field.title.clone());
        } else {
            lines.push(String::new());
        }
        if let Some(desc) = field.description.as_deref().filter(|d| !d.is_empty()) {
            lines.push(shorten(desc, 200));
        }
        lines.extend(option_lines(field));
        lines.push(format!("→ {}", field_hint(field)));
    }
    lines.push(String::new());
    lines.push(if multi {
        "可直接回复答案（每行依次回答一题），或引用本消息回复。回复「取消」放弃回答。".to_string()
    } else {
        "可直接回复答案，或引用本消息回复。回复「取消」放弃回答。".to_string()
    });

    let mut deduped = Vec::with_capacity(lines.len());
    for line in lines {
        if line.is_empty() && deduped.last().is_some_and(|prev: &String| prev.is_empty()) {
            continue;
        }
        deduped.push(line);
    }
    deduped.join("\n").trim().to_string()
}

fn is_yes_token(lower: &str) -> bool {
    matches!(
        lower,
        "是" | "y" | "yes" | "true" | "1" | "好" | "确认" | "同意" | "ok"
    )
}

fn is_no_token(lower: &str) -> bool {
    matches!(
        lower,
        "否" | "n" | "no" | "false" | "0" | "不" | "不要" | "拒绝"
    )
}

fn parse_field(
    field: &ElicitationField,
    raw: &str,
) -> Result<BTreeMap<String, ElicitationValue>, String> {
    let answer = raw.trim();
    if answer.is_empty() {
        return if field.required {
            Err(format!("「{}」需要回答", field.title))
        } else {
            Ok(BTreeMap::new())
        };
    }

    let options = field.options.as_deref().unwrap_or(&[]);
    let pick = |token: &str| -> Option<String> {
        if let Ok(n) = token.parse::<usize>()
            && n >= 1
            && n <= options.len()
        {
            return Some(options[n - 1].value.clone());
        }
        let lower = token.to_lowercase();
        options
            .iter()
            .find(|o| o.value.to_lowercase() == lower || o.label.to_lowercase() == lower)
            .map(|o| o.value.clone())
    };

    match field.kind {
        ElicitationFieldKind::SingleSelect => {
            if let Some(val) = pick(answer) {
                let mut map = BTreeMap::new();
                map.insert(field.key.clone(), ElicitationValue::String(val));
                return Ok(map);
            }
            if field_allows_custom_replacement(field)
                && let Some(custom_key) = field.custom_field_key.as_ref()
            {
                let mut map = BTreeMap::new();
                map.insert(
                    custom_key.clone(),
                    ElicitationValue::String(answer.to_string()),
                );
                return Ok(map);
            }
            Err(format!(
                "「{}」请回复 1-{} 之间的编号",
                field.title,
                options.len()
            ))
        }
        ElicitationFieldKind::MultiSelect => {
            static MULTI_SPLIT_RE: OnceLock<Regex> = OnceLock::new();
            let split_re = MULTI_SPLIT_RE.get_or_init(|| Regex::new(r"[\s,，、]+").unwrap());
            let tokens: Vec<&str> = split_re.split(answer).filter(|s| !s.is_empty()).collect();
            let mut resolved = Vec::new();
            let mut seen = HashSet::new();
            let mut all_valid = !tokens.is_empty();
            for tok in tokens {
                if let Some(v) = pick(tok) {
                    if seen.insert(v.clone()) {
                        resolved.push(v);
                    }
                } else {
                    all_valid = false;
                    break;
                }
            }
            if all_valid {
                let mut map = BTreeMap::new();
                map.insert(field.key.clone(), ElicitationValue::StringArray(resolved));
                return Ok(map);
            }
            if field_allows_custom_replacement(field)
                && let Some(custom_key) = field.custom_field_key.as_ref()
            {
                let mut map = BTreeMap::new();
                map.insert(
                    custom_key.clone(),
                    ElicitationValue::String(answer.to_string()),
                );
                return Ok(map);
            }
            Err(format!(
                "「{}」请回复 1-{} 之间的编号",
                field.title,
                options.len()
            ))
        }
        ElicitationFieldKind::Boolean => {
            let lower = answer.to_lowercase();
            if is_yes_token(&lower) {
                let mut map = BTreeMap::new();
                map.insert(field.key.clone(), ElicitationValue::Bool(true));
                return Ok(map);
            }
            if is_no_token(&lower) {
                let mut map = BTreeMap::new();
                map.insert(field.key.clone(), ElicitationValue::Bool(false));
                return Ok(map);
            }
            Err(format!("「{}」请回复 是 或 否", field.title))
        }
        ElicitationFieldKind::Number => {
            let Ok(n) = answer.parse::<f64>() else {
                return Err(format!(
                    "「{}」请回复{}",
                    field.title,
                    if field.integer == Some(true) {
                        "整数"
                    } else {
                        "数字"
                    }
                ));
            };
            if !n.is_finite() || (field.integer == Some(true) && n.fract() != 0.0) {
                return Err(format!(
                    "「{}」请回复{}",
                    field.title,
                    if field.integer == Some(true) {
                        "整数"
                    } else {
                        "数字"
                    }
                ));
            }
            if field.minimum.is_some_and(|min| n < min) || field.maximum.is_some_and(|max| n > max)
            {
                return Err(format!("「{}」超出允许范围", field.title));
            }
            let mut map = BTreeMap::new();
            let val = if n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
                ElicitationValue::Int(n as i64)
            } else {
                ElicitationValue::Number(n)
            };
            map.insert(field.key.clone(), val);
            Ok(map)
        }
        ElicitationFieldKind::Text => {
            let mut map = BTreeMap::new();
            map.insert(
                field.key.clone(),
                ElicitationValue::String(answer.to_string()),
            );
            Ok(map)
        }
    }
}

pub type ElicitationAnswer = Result<ElicitationResponsePayload, String>;

/// Parses a quoted or direct text reply into an elicitation response.
pub fn parse_elicitation_answer(fields: &[ElicitationField], text: &str) -> ElicitationAnswer {
    static CANCEL_RE: OnceLock<Regex> = OnceLock::new();
    static DECLINE_RE: OnceLock<Regex> = OnceLock::new();
    static LINE_PREFIX_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = text.trim();
    let cancel_re = CANCEL_RE.get_or_init(|| Regex::new(r"(?i)^(取消|/cancel|cancel)$").unwrap());
    let decline_re =
        DECLINE_RE.get_or_init(|| Regex::new(r"(?i)^(拒绝|/decline|decline)$").unwrap());

    if cancel_re.is_match(trimmed) {
        return Ok(ElicitationResponsePayload {
            action: ElicitationAction::Cancel,
            content: None,
        });
    }
    if decline_re.is_match(trimmed) {
        return Ok(ElicitationResponsePayload {
            action: ElicitationAction::Decline,
            content: None,
        });
    }
    if fields.is_empty() {
        let lower = trimmed.to_lowercase();
        if is_yes_token(&lower) || lower == "继续" || lower == "accept" {
            return Ok(ElicitationResponsePayload {
                action: ElicitationAction::Accept,
                content: Some(BTreeMap::new()),
            });
        }
        if is_no_token(&lower) {
            return Ok(ElicitationResponsePayload {
                action: ElicitationAction::Decline,
                content: None,
            });
        }
        return Err("请回复「确认」继续，或回复「拒绝」/「取消」放弃".to_string());
    }

    let prefix_re = LINE_PREFIX_RE.get_or_init(|| Regex::new(r"^\s*\d+[)）]\s*").unwrap());
    let lines: Vec<String> = if fields.len() > 1 {
        trimmed
            .split('\n')
            .filter(|l| !l.is_empty())
            .map(|line| prefix_re.replace(line, "").into_owned())
            .collect()
    } else {
        vec![trimmed.to_string()]
    };

    let mut content = BTreeMap::new();
    for (i, field) in fields.iter().enumerate() {
        let line = lines.get(i).map(String::as_str).unwrap_or("");
        let parsed = parse_field(field, line)?;
        content.extend(parsed);
    }

    let validation = validate_elicitation_response_content(fields, Some(&content));
    if !validation.ok {
        return Err(validation
            .error
            .unwrap_or_else(|| "回答不符合要求".to_string()));
    }
    Ok(ElicitationResponsePayload {
        action: ElicitationAction::Accept,
        content: Some(content),
    })
}

/// Parses Feishu Card 2.0 `form_value` submission (keyed by `f_0`, `f_1`, `f_0_custom`, ...).
pub fn parse_elicitation_form_values(
    fields: &[ElicitationField],
    form_value: &Map<String, Value>,
) -> ElicitationAnswer {
    let mut content = BTreeMap::new();
    for (i, field) in fields.iter().enumerate() {
        let raw = form_value.get(&format!("f_{i}"));
        let custom_text = field
            .custom_field_key
            .as_ref()
            .and_then(|_| form_value.get(&format!("f_{i}_custom")))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");

        if field.kind == ElicitationFieldKind::MultiSelect {
            let mut selected = Vec::new();
            let mut seen = HashSet::new();
            match raw {
                Some(Value::Array(arr)) => {
                    for item in arr {
                        if let Some(s) = item.as_str()
                            && !s.trim().is_empty()
                            && seen.insert(s.to_string())
                        {
                            selected.push(s.to_string());
                        }
                    }
                }
                Some(Value::String(s)) if !s.trim().is_empty() => {
                    selected.push(s.trim().to_string());
                }
                _ => {}
            }
            if !selected.is_empty() {
                content.insert(
                    field.key.clone(),
                    ElicitationValue::StringArray(selected.clone()),
                );
            }
            if !custom_text.is_empty()
                && let Some(custom_key) = field.custom_field_key.as_ref()
            {
                content.insert(
                    custom_key.clone(),
                    ElicitationValue::String(custom_text.to_string()),
                );
            }
            let has_custom_satisfy =
                !custom_text.is_empty() && field_allows_custom_replacement(field);
            if selected.is_empty() && !has_custom_satisfy && field.required {
                return Err(format!("「{}」需要至少选择一项", field.title));
            }
            continue;
        }

        if !custom_text.is_empty()
            && let Some(custom_key) = field.custom_field_key.as_ref()
        {
            content.insert(
                custom_key.clone(),
                ElicitationValue::String(custom_text.to_string()),
            );
            if field.kind == ElicitationFieldKind::SingleSelect
                && field_allows_custom_replacement(field)
            {
                continue;
            }
        }

        if field.kind == ElicitationFieldKind::Boolean {
            if let Some(Value::Bool(b)) = raw {
                content.insert(field.key.clone(), ElicitationValue::Bool(*b));
                continue;
            }
            let as_str = raw.and_then(Value::as_str).unwrap_or("");
            content.extend(parse_field(field, as_str)?);
            continue;
        }

        if field.kind == ElicitationFieldKind::Number {
            let as_str = match raw {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            };
            content.extend(parse_field(field, &as_str)?);
            continue;
        }

        let as_str = raw.and_then(Value::as_str).unwrap_or("");
        content.extend(parse_field(field, as_str)?);
    }

    let validation = validate_elicitation_response_content(fields, Some(&content));
    if !validation.ok {
        return Err(validation
            .error
            .unwrap_or_else(|| "表单回答不符合要求".to_string()));
    }
    Ok(ElicitationResponsePayload {
        action: ElicitationAction::Accept,
        content: Some(content),
    })
}
