//! Verbatim prompt generators for check fixes, review fixes, and cross-model consultation adoption.
//!
//! Mirrors `src/core/check_fix_prompt.ts`, `src/core/review_fix_prompt.ts`, and
//! `src/core/consultation_adopt_prompt.ts`.

use std::sync::OnceLock;

use mgs_protocol::{
    CheckOutcome, ConsultationRecommendation, ReviewFinding, ReviewFindingSeverity,
    TaskCheckResult, TaskConsultationReport,
};
use regex::Regex;

// ============================================================================
// check_fix_prompt.ts
// ============================================================================

pub const CHECK_FIX_GUIDANCE: &str = "执行原则：针对上述检查失败的根因采用最简、可逆、低维护成本的修复方案，不要进行无关重构；修复完成后请运行对应的失败检查命令确认通过。";

const MAX_OUTPUT_SNIPPET_CHARS: usize = 1200;

pub fn is_generated_check_fix_prompt(text: &str) -> bool {
    static MULTI_CHECK_FIX_RE: OnceLock<Regex> = OnceLock::new();
    let trimmed = text.trim();
    if trimmed.starts_with("请修复检查失败项：") {
        return true;
    }
    let re =
        MULTI_CHECK_FIX_RE.get_or_init(|| Regex::new(r"^请修复以下 \d+ 个检查失败项：").unwrap());
    re.is_match(trimmed)
}

pub fn is_failed_check_result(result: &TaskCheckResult) -> bool {
    if result.skipped == Some(true)
        || result.cancelled == Some(true)
        || result.outcome == Some(CheckOutcome::Cancelled)
    {
        return false;
    }
    !result.passed
}

fn summarize_check_output(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let char_count = trimmed.chars().count();
    if char_count <= MAX_OUTPUT_SNIPPET_CHARS {
        return trimmed.to_string();
    }
    let tail: String = trimmed
        .chars()
        .skip(char_count - MAX_OUTPUT_SNIPPET_CHARS)
        .collect();
    format!("…\n{tail}")
}

fn format_failure_reason(result: &TaskCheckResult) -> String {
    if result.timed_out || result.outcome == Some(CheckOutcome::TimedOut) {
        return "超时".to_string();
    }
    match result.exit_code {
        Some(code) => format!("退出码 {code}"),
        None => "退出码 ?".to_string(),
    }
}

pub fn format_check_fix_prompt(results: &[TaskCheckResult]) -> String {
    let failed: Vec<&TaskCheckResult> = results
        .iter()
        .filter(|r| is_failed_check_result(r))
        .collect();
    if failed.is_empty() {
        return String::new();
    }

    if failed.len() == 1 {
        let item = failed[0];
        let snippet = summarize_check_output(&item.output_preview);
        let mut lines = vec![format!(
            "请修复检查失败项：**{}**（`{}`，{}）。",
            item.name,
            item.command,
            format_failure_reason(item)
        )];
        if !snippet.is_empty() {
            lines.push(String::new());
            lines.push("错误输出摘要：".to_string());
            lines.push("```".to_string());
            lines.push(snippet);
            lines.push("```".to_string());
        }
        lines.push(String::new());
        lines.push(CHECK_FIX_GUIDANCE.to_string());
        return lines.join("\n");
    }

    let mut lines = vec![
        format!("请修复以下 {} 个检查失败项：", failed.len()),
        String::new(),
    ];
    for (index, item) in failed.iter().enumerate() {
        lines.push(format!(
            "{}. **{}**（`{}`，{}）",
            index + 1,
            item.name,
            item.command,
            format_failure_reason(item)
        ));
        let snippet = summarize_check_output(&item.output_preview);
        if !snippet.is_empty() {
            lines.push("```".to_string());
            lines.push(snippet);
            lines.push("```".to_string());
        }
    }
    lines.push(String::new());
    lines.push(CHECK_FIX_GUIDANCE.to_string());
    lines.join("\n")
}

// ============================================================================
// review_fix_prompt.ts
// ============================================================================

pub const REVIEW_FIX_GUIDANCE: &str = "执行原则：优先采用最简、可逆、低维护成本的修复方案；若某条建议需要引入新的持久化存储、接口或复杂跨锁机制，先评估是否过度设计，优先给出更简降级方案或说明利弊后再决定，不要为极低概率的理论边界堆砌复杂度。";

const GENERATED_FIX_PREFIXES: &[&str] = &[
    "请修复审查中指出的问题 [",
    "请一并修复异构审查中指出的以下 ",
];

pub fn is_generated_review_fix_prompt(text: &str) -> bool {
    let trimmed = text.trim();
    GENERATED_FIX_PREFIXES
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
}

fn format_files_hint(files: Option<&[String]>) -> String {
    match files {
        Some(list) if !list.is_empty() => format!("（涉及文件：{}）", list.join(", ")),
        _ => String::new(),
    }
}

const fn severity_wire_str(sev: ReviewFindingSeverity) -> &'static str {
    match sev {
        ReviewFindingSeverity::High => "high",
        ReviewFindingSeverity::Medium => "medium",
        ReviewFindingSeverity::Low => "low",
    }
}

pub fn format_review_fix_prompt(findings: &[ReviewFinding]) -> String {
    if findings.is_empty() {
        return String::new();
    }

    if findings.len() == 1 {
        let finding = &findings[0];
        let files_hint = format_files_hint(finding.files.as_deref());
        let detail = finding.detail.as_deref().unwrap_or("").trim();
        let suggestion = finding.suggestion.as_deref().unwrap_or("").trim();
        if !detail.is_empty() && !suggestion.is_empty() && detail != suggestion {
            return [
                format!(
                    "请修复审查中指出的问题 [{}] {}{}：",
                    finding.id, finding.title, files_hint
                ),
                format!("问题说明：{detail}"),
                format!("修复建议：{suggestion}"),
                String::new(),
                REVIEW_FIX_GUIDANCE.to_string(),
            ]
            .join("\n");
        }
        let body = if !suggestion.is_empty() {
            suggestion
        } else {
            detail
        };
        let headline = if !body.is_empty() {
            format!(
                "请修复审查中指出的问题 [{}] {}{}：{}",
                finding.id, finding.title, files_hint, body
            )
        } else {
            format!(
                "请修复审查中指出的问题 [{}] {}{}",
                finding.id, finding.title, files_hint
            )
        };
        return format!("{headline}\n\n{REVIEW_FIX_GUIDANCE}");
    }

    let mut lines = vec![
        format!("请一并修复异构审查中指出的以下 {} 个问题：", findings.len()),
        String::new(),
    ];
    for (index, finding) in findings.iter().enumerate() {
        let files_hint = format_files_hint(finding.files.as_deref());
        lines.push(format!(
            "{}. [{}] [{}] {}{}",
            index + 1,
            severity_wire_str(finding.severity),
            finding.id,
            finding.title,
            files_hint
        ));
        let detail = finding.detail.as_deref().unwrap_or("").trim();
        let suggestion = finding.suggestion.as_deref().unwrap_or("").trim();
        if !detail.is_empty() {
            lines.push(format!("   问题说明：{detail}"));
        }
        if !suggestion.is_empty() && suggestion != detail {
            lines.push(format!("   修复建议：{suggestion}"));
        }
    }
    lines.push(String::new());
    lines.push(REVIEW_FIX_GUIDANCE.to_string());
    lines.join("\n")
}

// ============================================================================
// consultation_adopt_prompt.ts
// ============================================================================

pub fn format_consultation_adopt_prompt(
    report: &TaskConsultationReport,
    selected_recommendations: Option<&[ConsultationRecommendation]>,
) -> String {
    let oracle_label = format!("{}/{}", report.oracle_harness, report.oracle_model);
    let question = report.question.trim();
    let recs = selected_recommendations
        .or(report.recommendations.as_deref())
        .unwrap_or(&[]);

    if !recs.is_empty() {
        let mut lines = vec![
            format!(
                "请采纳跨模型会诊（{oracle_label}）针对问题「{question}」的以下 {} 条建议并继续执行：",
                recs.len()
            ),
            String::new(),
        ];
        for (index, rec) in recs.iter().enumerate() {
            let files_hint = format_files_hint(rec.files.as_deref());
            lines.push(format!(
                "{}. [{}] {}{}",
                index + 1,
                rec.id,
                rec.title,
                files_hint
            ));
            let detail = rec.detail.as_deref().unwrap_or("").trim();
            if !detail.is_empty() {
                lines.push(format!("   说明：{detail}"));
            }
        }
        lines.push(String::new());
        lines
            .push("请结合当前代码实际核实上述建议，采用最简可逆方案落地并做对应验证。".to_string());
        return lines.join("\n");
    }

    let body = {
        let md = report.markdown.trim();
        if !md.is_empty() {
            md
        } else {
            report.summary.trim()
        }
    };
    let clipped_body = if body.chars().count() > 6000 {
        let head: String = body.chars().take(6000).collect();
        format!("{head}\n…")
    } else {
        body.to_string()
    };

    [
        format!("请采纳跨模型会诊（{oracle_label}）针对问题「{question}」的结论并继续执行："),
        String::new(),
        clipped_body,
        String::new(),
        "请结合当前代码实际核实上述结论，采用最简可逆方案落地并做对应验证。".to_string(),
    ]
    .join("\n")
}
