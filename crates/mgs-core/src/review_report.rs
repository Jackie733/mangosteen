//! Review report verdict/severity display labels, prefix stripping, redundancy detection,
//! and single-source Markdown rendering.
//!
//! Mirrors `src/core/review_report.ts`.

use std::sync::OnceLock;

use mgs_protocol::{
    ReviewFinding, ReviewFindingDisposition, ReviewFindingSeverity, ReviewReport, ReviewVerdict,
};
use regex::Regex;

pub const fn review_verdict_label(verdict: ReviewVerdict) -> &'static str {
    match verdict {
        ReviewVerdict::Block => "建议修复",
        ReviewVerdict::Concern => "关注点",
        ReviewVerdict::Pass => "通过",
    }
}

pub const fn review_severity_label(severity: ReviewFindingSeverity) -> &'static str {
    match severity {
        ReviewFindingSeverity::High => "高",
        ReviewFindingSeverity::Medium => "中",
        ReviewFindingSeverity::Low => "低",
    }
}

/// Removes redundant verdict prefixes like `"结论 block。"` or `"Verdict: concern -"`
/// when the UI already displays a structured verdict badge.
pub fn strip_review_verdict_prefix(text: &str) -> String {
    static PREFIX_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let re = PREFIX_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:\*\*)?(?:结论|审查结论|verdict)(?:\*\*)?\s*[:：]?\s*(?:`|\*\*)?(?:block|concern|pass|建议修复|关注点|通过)(?:`|\*\*)?\s*[。.:：\-—–]?\s*",
        )
        .unwrap()
    });
    let stripped = re.replace(trimmed, "").trim().to_string();
    if stripped.is_empty() {
        trimmed.to_string()
    } else {
        stripped
    }
}

fn normalize_comparable_text(text: &str) -> String {
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    let ws = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());
    let stripped = strip_review_verdict_prefix(text);
    ws.replace_all(&stripped, " ").trim().to_string()
}

/// Returns true when `markdown` carries meaningful prose beyond the structured
/// `summary` / `verification_note` fields (e.g. historical reviews or extra reviewer notes).
pub fn is_review_markdown_substantive(
    summary: &str,
    markdown: &str,
    verification_note: Option<&str>,
) -> bool {
    let raw = markdown.trim();
    if raw.is_empty() {
        return false;
    }
    let norm_raw = normalize_comparable_text(raw);
    if norm_raw.is_empty() {
        return false;
    }
    let norm_summary = normalize_comparable_text(summary);
    if norm_raw == norm_summary {
        return false;
    }
    let norm_note = normalize_comparable_text(verification_note.unwrap_or(""));
    if !norm_note.is_empty() {
        let combined = format!("{norm_summary} {norm_note}");
        if norm_raw == norm_note || norm_raw == combined.trim() {
            return false;
        }
    }
    true
}

/// Convenience overload accepting a full [`ReviewReport`].
pub fn is_review_markdown_substantive_report(report: &ReviewReport) -> bool {
    is_review_markdown_substantive(
        &report.summary,
        &report.markdown,
        report.verification_note.as_deref(),
    )
}

/// Detects whether free-form `markdown` already repeats the structured `findings` list
/// (as legacy/verbose reviews do), so formatters can preserve genuinely non-redundant
/// cross-cutting notes without duplicating the findings checklist.
pub fn is_review_markdown_redundant_with_findings(
    raw_markdown: &str,
    findings: &[ReviewFinding],
) -> bool {
    let trimmed = raw_markdown.trim();
    if trimmed.is_empty() || findings.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    for f in findings {
        let id = f.id.trim();
        if !id.is_empty() {
            let pattern = format!(
                "(?i)(?:^|[^a-z0-9_-]){}(?:$|[^a-z0-9_-])",
                regex::escape(&id.to_lowercase())
            );
            if let Ok(re) = Regex::new(&pattern)
                && re.is_match(trimmed)
            {
                return true;
            }
        }
        let title = f.title.trim().to_lowercase();
        if title.chars().count() >= 4 && lower.contains(&title) {
            return true;
        }
    }
    false
}

/// Renders a clean, single-source Markdown representation of a [`ReviewReport`] for
/// clipboard copy, message text searchability, and external channels (e.g. Feishu).
pub fn format_review_report_markdown(report: &ReviewReport) -> String {
    let verdict_text = review_verdict_label(report.verdict);
    let summary = strip_review_verdict_prefix(&report.summary);
    let verification_note = report.verification_note.as_deref().unwrap_or("").trim();
    let raw_markdown = report.markdown.trim();
    let has_substantive_markdown = is_review_markdown_substantive_report(report);
    let findings = report.findings.as_deref().unwrap_or(&[]);

    if !findings.is_empty() {
        let mut lines: Vec<String> = Vec::new();
        if !summary.is_empty() {
            lines.push(format!("**代码审查 · {verdict_text}**：{summary}"));
        } else {
            lines.push(format!("**代码审查 · {verdict_text}**"));
        }
        if has_substantive_markdown
            && !is_review_markdown_redundant_with_findings(raw_markdown, findings)
        {
            lines.push(String::new());
            lines.push(raw_markdown.to_string());
        }
        lines.push(String::new());
        for f in findings {
            let sev = review_severity_label(f.severity);
            let waived_suffix = if f.disposition == Some(ReviewFindingDisposition::Waived) {
                "（已忽略）"
            } else {
                ""
            };
            lines.push(format!(
                "- **[{sev}] [{}] {}**{waived_suffix}",
                f.id, f.title
            ));
            let detail = f.detail.as_deref().unwrap_or("").trim();
            let suggestion = f.suggestion.as_deref().unwrap_or("").trim();
            if !detail.is_empty() {
                lines.push(format!("  {detail}"));
            }
            if !suggestion.is_empty() && suggestion != detail {
                lines.push(format!("  建议：{suggestion}"));
            }
            if let Some(files) = &f.files
                && !files.is_empty()
            {
                let formatted_files = files
                    .iter()
                    .map(|file| format!("`{file}`"))
                    .collect::<Vec<_>>()
                    .join(" · ");
                lines.push(format!("  文件：{formatted_files}"));
            }
        }
        if !verification_note.is_empty() {
            lines.push(String::new());
            lines.push(verification_note.to_string());
        }
        return lines.join("\n");
    }

    let mut parts: Vec<String> = Vec::new();
    let markdown_includes_summary =
        !summary.is_empty() && !raw_markdown.is_empty() && raw_markdown.contains(&summary);
    if !summary.is_empty() && !markdown_includes_summary {
        parts.push(format!("**代码审查 · {verdict_text}**：{summary}"));
    }
    if has_substantive_markdown {
        parts.push(raw_markdown.to_string());
    } else if parts.is_empty() {
        if !raw_markdown.is_empty() {
            parts.push(raw_markdown.to_string());
        } else if !summary.is_empty() {
            parts.push(format!("**代码审查 · {verdict_text}**：{summary}"));
        } else {
            parts.push(format!("**代码审查 · {verdict_text}**"));
        }
    }
    if !verification_note.is_empty() && !parts.iter().any(|p| p.contains(verification_note)) {
        parts.push(verification_note.to_string());
    }
    parts.join("\n\n")
}
