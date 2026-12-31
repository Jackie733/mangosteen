//! Validation for tasks, messages, queued turns, review/consultation reports, checks, and index files.
//!
//! Mirrors `src/core/validate/task.ts`.

use mgs_protocol::{
    AttachmentMeta, MAX_AGENT_RUNS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_CAPTION_CHARS,
    MAX_ATTACHMENT_NAME_CHARS, MAX_ATTACHMENTS_PER_ITEM, MAX_PASTE_BLOCKS, MAX_QUEUED_TURNS,
    MAX_TASK_MESSAGES, MangosteenError, MangosteenErrorCode, MangosteenResult, QueuedTurn,
    ReviewReport, SCHEMA_VERSION, SlashCommandKind, TaskChecksSnapshot, TaskConsultationReport,
    TaskHandoffOrigin, TaskHandoffTarget, TaskIndexEntry, TaskIndexFile, TaskMessage,
    TaskPromotionRecord, TaskState,
};
use serde_json::Value;

use super::git::{GIT_REF_RE, MAX_GIT_BRANCH_BYTES, MAX_GIT_REF_BYTES};
use super::primitives::{
    SHA256_RE, TASK_ID_RE, TOKEN_ID_RE, as_safe_int, assert_safe_extension_keys, is_safe_int,
    is_safe_text, is_safe_text_str,
};
use super::project::validate_model_target;
use super::runs::{validate_agent_run_record, validate_provider_sessions};

pub const MAX_MESSAGE_BLOCKS: usize = 128;

const REVIEW_VERDICT_STRS: &[&str] = &["pass", "concern", "block"];
const REVIEW_FINDING_SEVERITY_STRS: &[&str] = &["high", "medium", "low"];
const REVIEW_FINDING_DISPOSITION_STRS: &[&str] = &["open", "waived"];
const REVIEW_CHECK_STATUS_STRS: &[&str] = &["passed", "failed", "skipped"];
const CHECK_OUTCOME_STRS: &[&str] = &["passed", "failed", "skipped", "timed_out", "cancelled"];
const TASK_STATUS_STRS: &[&str] = &["open", "closed"];
const TASK_INTERACTION_MODE_STRS: &[&str] = &["auto", "plan"];
const TASK_TIER_STRS: &[&str] = &["standard", "sota"];
const TASK_TITLE_SOURCE_STRS: &[&str] = &["default", "derived", "harness", "user"];
const TASK_BRANCH_MODE_STRS: &[&str] = &["spawn", "attach", "main_dir"];
const TASK_WORKTREE_SETUP_STATUS_STRS: &[&str] = &["pending", "ok", "failed", "skipped"];
const TASK_HANDOFF_ORIGIN_MODE_STRS: &[&str] = &["base", "current_branch", "current_state"];
const SLASH_COMMAND_STRS: &[&str] = &["plan", "review", "check", "compact", "ask"];
const HARNESS_ID_STRS: &[&str] = &["codex", "agy", "acp"];
const GIT_REMOTE_PROVIDER_STRS: &[&str] = &["github", "gitee"];
const PR_SUMMARY_STATES: &[&str] = &["open", "merged", "closed"];
const PR_CI_STATUSES: &[&str] = &["pending", "success", "failure", "neutral"];
const ELICITATION_FIELD_KINDS: &[&str] =
    &["single_select", "multi_select", "text", "number", "boolean"];

pub fn is_slash_command(raw: &str) -> bool {
    SLASH_COMMAND_STRS.contains(&raw)
}

pub fn parse_slash_command(raw: &str) -> Option<SlashCommandKind> {
    match raw {
        "plan" => Some(SlashCommandKind::Plan),
        "review" => Some(SlashCommandKind::Review),
        "check" => Some(SlashCommandKind::Check),
        "compact" => Some(SlashCommandKind::Compact),
        "ask" => Some(SlashCommandKind::Ask),
        _ => None,
    }
}

pub fn validate_attachment_meta(raw: &Value) -> MangosteenResult<AttachmentMeta> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "attachment 元数据必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "attachment", MangosteenErrorCode::CorruptRecord, 128)?;
    let size_ok = obj
        .get("size")
        .and_then(as_safe_int)
        .is_some_and(|s| s >= 0 && (s as usize) <= MAX_ATTACHMENT_BYTES);
    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj
            .get("name")
            .is_some_and(|v| is_safe_text(v, MAX_ATTACHMENT_NAME_CHARS, false))
        && obj
            .get("mimeType")
            .is_some_and(|v| is_safe_text(v, 120, false))
        && size_ok
        && obj
            .get("sha256")
            .and_then(Value::as_str)
            .is_some_and(|s| SHA256_RE.is_match(s))
        && obj.get("addedAt").is_some_and(|v| is_safe_int(v, 0))
        && obj
            .get("source")
            .is_none_or(|v| matches!(v.as_str(), Some("user" | "assistant")))
        && obj
            .get("caption")
            .is_none_or(|v| is_safe_text(v, MAX_ATTACHMENT_CAPTION_CHARS, true));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "attachment 元数据字段损坏",
        ));
    }
    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "attachment 元数据字段损坏",
        )
    })
}

pub fn validate_review_report(raw: &Value) -> MangosteenResult<ReviewReport> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "reviewReport 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "reviewReport", MangosteenErrorCode::CorruptRecord, 128)?;

    let evidence_ok = match obj.get("evidence") {
        None => true,
        Some(ev) => ev.as_object().is_some_and(|eobj| {
            eobj.get("dispatchSeq").is_some_and(|v| is_safe_int(v, 1))
                && eobj
                    .get("baselineHead")
                    .and_then(Value::as_str)
                    .is_some_and(|s| GIT_REF_RE.is_match(s))
                && eobj
                    .get("requirements")
                    .and_then(Value::as_str)
                    .is_some_and(|s| SHA256_RE.is_match(s))
                && eobj
                    .get("scope")
                    .and_then(Value::as_str)
                    .is_some_and(|s| SHA256_RE.is_match(s))
                && matches!(
                    eobj.get("coverage").and_then(Value::as_str),
                    Some("full" | "partial")
                )
        }),
    };

    let opt_nullable_text = |field: &str, max_bytes: usize| -> bool {
        match obj.get(field) {
            None | Some(Value::Null) => true,
            Some(v) => is_safe_text(v, max_bytes, false),
        }
    };

    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj
            .get("reviewerHarness")
            .is_some_and(|v| is_safe_text(v, 64, false))
        && obj
            .get("reviewerModel")
            .is_some_and(|v| is_safe_text(v, 200, false))
        && obj
            .get("verdict")
            .and_then(Value::as_str)
            .is_some_and(|s| REVIEW_VERDICT_STRS.contains(&s))
        && obj
            .get("summary")
            .is_some_and(|v| is_safe_text(v, 4000, false))
        && obj
            .get("markdown")
            .is_some_and(|v| is_safe_text(v, 256 * 1024, true))
        && obj
            .get("verificationNote")
            .is_none_or(|v| is_safe_text(v, 2000, true))
        && opt_nullable_text("reviewedCodeTreeHash", 128)
        && opt_nullable_text("reviewedBaseBranchHead", 128)
        && evidence_ok
        && obj.get("reviewedAt").is_some_and(|v| is_safe_int(v, 0));

    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "reviewReport 字段损坏",
        ));
    }

    if let Some(findings) = obj.get("findings") {
        let Some(arr) = findings.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "reviewReport.findings 必须是数组",
            ));
        };
        if arr.len() > 64 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "reviewReport.findings 必须是数组",
            ));
        }
        for f in arr {
            let valid = f.as_object().is_some_and(|fobj| {
                fobj.get("id").is_some_and(|v| is_safe_text(v, 64, false))
                    && fobj
                        .get("severity")
                        .and_then(Value::as_str)
                        .is_some_and(|s| REVIEW_FINDING_SEVERITY_STRS.contains(&s))
                    && fobj
                        .get("title")
                        .is_some_and(|v| is_safe_text(v, 400, false))
                    && fobj.get("disposition").is_none_or(|v| {
                        v.as_str()
                            .is_some_and(|s| REVIEW_FINDING_DISPOSITION_STRS.contains(&s))
                    })
                    && fobj
                        .get("waivedReason")
                        .is_none_or(|v| is_safe_text(v, 400, true))
                    && fobj.get("waivedAt").is_none_or(|v| is_safe_int(v, 0))
            });
            if !valid {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "reviewReport.findings 项损坏",
                ));
            }
        }
    }

    if let Some(checks) = obj.get("verifiedChecks") {
        let Some(arr) = checks.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "reviewReport.verifiedChecks 必须是数组",
            ));
        };
        if arr.len() > 64 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "reviewReport.verifiedChecks 必须是数组",
            ));
        }
        for c in arr {
            let valid = c.as_object().is_some_and(|cobj| {
                cobj.get("name")
                    .is_some_and(|v| is_safe_text(v, 200, false))
                    && cobj
                        .get("status")
                        .and_then(Value::as_str)
                        .is_some_and(|s| REVIEW_CHECK_STATUS_STRS.contains(&s))
            });
            if !valid {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "reviewReport.verifiedChecks 项损坏",
                ));
            }
        }
    }

    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "reviewReport 字段损坏")
    })
}

pub fn validate_consultation_report(raw: &Value) -> MangosteenResult<TaskConsultationReport> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "consultation 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "consultation", MangosteenErrorCode::CorruptRecord, 128)?;
    let hash_ok = match obj.get("consultedCodeTreeHash") {
        None | Some(Value::Null) => true,
        Some(v) => is_safe_text(v, 128, false),
    };
    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj
            .get("oracleHarness")
            .is_some_and(|v| is_safe_text(v, 64, false))
        && obj
            .get("oracleModel")
            .is_some_and(|v| is_safe_text(v, 200, false))
        && obj
            .get("question")
            .is_some_and(|v| is_safe_text(v, 32 * 1024, true))
        && obj
            .get("summary")
            .is_some_and(|v| is_safe_text(v, 4000, true))
        && obj
            .get("markdown")
            .is_some_and(|v| is_safe_text(v, 256 * 1024, true))
        && hash_ok
        && obj.get("consultedAt").is_some_and(|v| is_safe_int(v, 0));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "consultation 字段损坏",
        ));
    }

    if let Some(recs) = obj.get("recommendations") {
        let Some(arr) = recs.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "consultation.recommendations 必须是数组",
            ));
        };
        if arr.len() > 32 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "consultation.recommendations 必须是数组",
            ));
        }
        for rec in arr {
            let Some(robj) = rec.as_object() else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "consultation.recommendations 项损坏",
                ));
            };
            let valid = robj.get("id").is_some_and(|v| is_safe_text(v, 64, false))
                && robj
                    .get("title")
                    .is_some_and(|v| is_safe_text(v, 400, false))
                && robj
                    .get("detail")
                    .is_none_or(|v| is_safe_text(v, 4000, true))
                && robj.get("files").is_none_or(|v| {
                    v.as_array().is_some_and(|files| {
                        files.len() <= 16 && files.iter().all(|f| is_safe_text(f, 512, false))
                    })
                });
            if !valid {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "consultation.recommendations 项损坏",
                ));
            }
            assert_safe_extension_keys(
                robj,
                "consultation.recommendations",
                MangosteenErrorCode::CorruptRecord,
                128,
            )?;
        }
    }

    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "consultation 字段损坏")
    })
}

pub fn validate_task_checks_snapshot(raw: &Value) -> MangosteenResult<TaskChecksSnapshot> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "checksSnapshot 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "checksSnapshot",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    let tree_hash_ok = match obj.get("codeTreeHash") {
        Some(Value::Null) => true,
        Some(v) => is_safe_text(v, 128, false),
        None => false,
    };
    let base_head_ok = match obj.get("baseBranchHead") {
        None | Some(Value::Null) => true,
        Some(v) => is_safe_text(v, 128, false),
    };
    let Some(results) = obj.get("results").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "checksSnapshot 字段损坏",
        ));
    };
    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj.get("ranAt").is_some_and(|v| is_safe_int(v, 0))
        && tree_hash_ok
        && base_head_ok
        && obj.get("allPassed").is_some_and(Value::is_boolean)
        && obj.get("partial").is_none_or(Value::is_boolean)
        && obj.get("applicableCount").is_none_or(|v| is_safe_int(v, 0));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "checksSnapshot 字段损坏",
        ));
    }
    for item in results {
        let valid = item.as_object().is_some_and(|iobj| {
            iobj.get("outcome")
                .is_none_or(|v| v.as_str().is_some_and(|s| CHECK_OUTCOME_STRS.contains(&s)))
                && iobj.get("reusedFromRun").is_none_or(Value::is_boolean)
        });
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "checksSnapshot.results 项损坏",
            ));
        }
    }
    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "checksSnapshot 字段损坏",
        )
    })
}

fn validate_paste_blocks(raw: &Value, text_utf16_len: usize, label: &str) -> MangosteenResult<()> {
    let Some(arr) = raw.as_array() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label}.pasteBlocks 损坏"),
        ));
    };
    if arr.len() > MAX_PASTE_BLOCKS {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label}.pasteBlocks 损坏"),
        ));
    }
    let mut prev_end: i64 = 0;
    for item in arr {
        let Some(iobj) = item.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label}.pasteBlocks 项损坏"),
            ));
        };
        let start = iobj.get("start").and_then(as_safe_int);
        let end = iobj.get("end").and_then(as_safe_int);
        let line_count_ok = iobj.get("lineCount").is_some_and(|v| is_safe_int(v, 1));
        let kind_ok = iobj
            .get("kind")
            .is_none_or(|v| matches!(v.as_str(), Some("code" | "text")));
        match (start, end) {
            (Some(s), Some(e))
                if s >= 0
                    && e >= 1
                    && line_count_ok
                    && s < e
                    && (e as usize) <= text_utf16_len
                    && s >= prev_end
                    && kind_ok =>
            {
                prev_end = e;
            }
            _ => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("{label}.pasteBlocks 项损坏"),
                ));
            }
        }
    }
    Ok(())
}

fn validate_message_step_summary(raw: Option<&Value>, label: &str) -> MangosteenResult<()> {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是对象"),
        ));
    };
    assert_safe_extension_keys(obj, label, MangosteenErrorCode::CorruptRecord, 128)?;
    let Some(edited_files) = obj.get("editedFiles").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 字段损坏"),
        ));
    };
    let ok = obj.get("readFiles").is_some_and(|v| is_safe_int(v, 0))
        && obj.get("commandsRun").is_some_and(|v| is_safe_int(v, 0))
        && obj.get("commandsFailed").is_some_and(|v| is_safe_int(v, 0))
        && obj.get("totalTools").is_some_and(|v| is_safe_int(v, 0))
        && edited_files.len() <= 500
        && obj.get("thinkingMs").is_none_or(|v| is_safe_int(v, 0))
        && obj
            .get("editedFilesCount")
            .is_none_or(|v| is_safe_int(v, 0));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 字段损坏"),
        ));
    }
    for file in edited_files {
        if !is_safe_text(file, 1024, false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label}.editedFiles 项损坏"),
            ));
        }
    }
    Ok(())
}

pub fn validate_message_blocks(raw: &Value, label: &str) -> MangosteenResult<()> {
    let Some(arr) = raw.as_array() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是长度不超过 {MAX_MESSAGE_BLOCKS} 的数组"),
        ));
    };
    if arr.len() > MAX_MESSAGE_BLOCKS {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是长度不超过 {MAX_MESSAGE_BLOCKS} 的数组"),
        ));
    }
    for block in arr {
        let Some(bobj) = block.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label} 项必须是对象"),
            ));
        };
        assert_safe_extension_keys(bobj, label, MangosteenErrorCode::CorruptRecord, 128)?;
        match bobj.get("kind").and_then(Value::as_str) {
            Some("steps") => {
                validate_message_step_summary(bobj.get("summary"), &format!("{label}.summary"))?;
            }
            Some("prose") => {
                let ok = bobj
                    .get("text")
                    .is_some_and(|v| is_safe_text(v, 512 * 1024, true))
                    && bobj.get("commentary").is_none_or(Value::is_boolean);
                if !ok {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        format!("{label}.text 损坏"),
                    ));
                }
            }
            Some("question") => {
                let ok = bobj
                    .get("callId")
                    .is_some_and(|v| is_safe_text(v, 256, false))
                    && bobj
                        .get("title")
                        .is_some_and(|v| is_safe_text(v, 4096, false))
                    && bobj
                        .get("answerSummary")
                        .is_none_or(|v| is_safe_text(v, 64 * 1024, true))
                    && bobj.get("durationMs").is_none_or(|v| is_safe_int(v, 0));
                if !ok {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        format!("{label}.question 字段损坏"),
                    ));
                }
            }
            _ => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("{label}.kind 非法"),
                ));
            }
        }
    }
    Ok(())
}

fn validate_message_questions(raw: &Value, label: &str) -> MangosteenResult<()> {
    let Some(arr) = raw.as_array() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是长度不超过 24 的数组"),
        ));
    };
    if arr.len() > 24 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是长度不超过 24 的数组"),
        ));
    }
    for field in arr {
        let Some(fobj) = field.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label} 项必须是对象"),
            ));
        };
        assert_safe_extension_keys(fobj, label, MangosteenErrorCode::CorruptRecord, 128)?;
        let ok = fobj.get("key").is_some_and(|v| is_safe_text(v, 128, false))
            && fobj
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|s| ELICITATION_FIELD_KINDS.contains(&s))
            && fobj
                .get("title")
                .is_some_and(|v| is_safe_text(v, 4096, false))
            && fobj.get("required").is_some_and(Value::is_boolean)
            && fobj
                .get("header")
                .is_none_or(|v| is_safe_text(v, 256, true))
            && fobj
                .get("description")
                .is_none_or(|v| is_safe_text(v, 4096, true))
            && fobj
                .get("customFieldKey")
                .is_none_or(|v| is_safe_text(v, 160, false))
            && fobj
                .get("customPlaceholder")
                .is_none_or(|v| is_safe_text(v, 512, true))
            && fobj
                .get("customReplacesSelection")
                .is_none_or(Value::is_boolean)
            && fobj.get("secret").is_none_or(Value::is_boolean)
            && fobj
                .get("format")
                .is_none_or(|v| is_safe_text(v, 64, false))
            && fobj.get("minLength").is_none_or(|v| is_safe_int(v, 0))
            && fobj.get("maxLength").is_none_or(|v| is_safe_int(v, 0))
            && fobj.get("minItems").is_none_or(|v| is_safe_int(v, 0))
            && fobj.get("maxItems").is_none_or(|v| is_safe_int(v, 0))
            && fobj
                .get("minimum")
                .is_none_or(|v| v.as_f64().is_some_and(f64::is_finite))
            && fobj
                .get("maximum")
                .is_none_or(|v| v.as_f64().is_some_and(f64::is_finite))
            && fobj.get("integer").is_none_or(Value::is_boolean);
        if !ok {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label} 字段损坏"),
            ));
        }
        if let Some(opts) = fobj.get("options") {
            let Some(oarr) = opts.as_array() else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("{label}.options 损坏"),
                ));
            };
            if oarr.len() > 64 {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("{label}.options 损坏"),
                ));
            }
            for opt in oarr {
                let Some(oobj) = opt.as_object() else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        format!("{label}.options 项必须是对象"),
                    ));
                };
                assert_safe_extension_keys(
                    oobj,
                    &format!("{label}.options"),
                    MangosteenErrorCode::CorruptRecord,
                    128,
                )?;
                let opt_ok = oobj
                    .get("value")
                    .is_some_and(|v| is_safe_text(v, 2048, false))
                    && oobj
                        .get("label")
                        .is_some_and(|v| is_safe_text(v, 2048, false))
                    && oobj
                        .get("description")
                        .is_none_or(|v| is_safe_text(v, 4096, true))
                    && oobj.get("recommended").is_none_or(Value::is_boolean);
                if !opt_ok {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        format!("{label}.options 项字段损坏"),
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn validate_task_message(raw: &Value) -> MangosteenResult<TaskMessage> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "taskMessage 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "taskMessage", MangosteenErrorCode::CorruptRecord, 128)?;

    let role_str = obj.get("role").and_then(Value::as_str);
    let text_str = obj.get("text").and_then(Value::as_str);
    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && matches!(role_str, Some("user" | "assistant" | "reviewer" | "system"))
        && obj.get("at").is_some_and(|v| is_safe_int(v, 0))
        && text_str.is_some_and(|s| is_safe_text_str(s, 512 * 1024, true));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "taskMessage 字段损坏",
        ));
    }
    let text_utf16_len = text_str.unwrap().encode_utf16().count();

    if let Some(atts) = obj.get("attachments") {
        let Some(arr) = atts.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "taskMessage.attachments 损坏",
            ));
        };
        if arr.len() > MAX_ATTACHMENTS_PER_ITEM {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "taskMessage.attachments 损坏",
            ));
        }
        for att in arr {
            validate_attachment_meta(att)?;
        }
    }

    if let Some(pb) = obj.get("pasteBlocks") {
        validate_paste_blocks(pb, text_utf16_len, "taskMessage")?;
    }

    if let Some(cp) = obj.get("checkpoint") {
        let Some(cpobj) = cp.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "taskMessage.checkpoint 必须是对象",
            ));
        };
        assert_safe_extension_keys(
            cpobj,
            "taskMessage.checkpoint",
            MangosteenErrorCode::CorruptRecord,
            128,
        )?;
        let opt_git_ref = |k: &str| -> bool {
            match cpobj.get(k) {
                None | Some(Value::Null) => true,
                Some(v) => v.as_str().is_some_and(|s| GIT_REF_RE.is_match(s)),
            }
        };
        let opt_text = |k: &str, max: usize| -> bool {
            match cpobj.get(k) {
                None | Some(Value::Null) => true,
                Some(v) => is_safe_text(v, max, false),
            }
        };
        let opt_sha = |k: &str| -> bool {
            match cpobj.get(k) {
                None | Some(Value::Null) => true,
                Some(v) => v.as_str().is_some_and(|s| SHA256_RE.is_match(s)),
            }
        };
        let cp_ok = cpobj.get("capturedAt").is_some_and(|v| is_safe_int(v, 0))
            && opt_git_ref("gitCommit")
            && opt_git_ref("baseHead")
            && opt_git_ref("worktreeBaseHead")
            && opt_git_ref("indexTree")
            && opt_text("refName", 200)
            && opt_text("codeTreeHash", 128)
            && opt_sha("planHash");
        if !cp_ok {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "taskMessage.checkpoint 字段损坏",
            ));
        }
    }

    if let Some(del) = obj.get("delegation") {
        let is_token = |v: Option<&Value>| {
            v.and_then(Value::as_str)
                .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        };
        let valid_del = del.as_object().is_some_and(|d| {
            let kind = d.get("kind").and_then(Value::as_str);
            let status = d.get("status").and_then(Value::as_str);
            let basic = is_token(obj.get("runId"))
                && is_token(d.get("delegatedByRunId"))
                && is_token(d.get("sourceMessageId"))
                && matches!(kind, Some("review" | "research"))
                && matches!(
                    status,
                    Some("running" | "succeeded" | "failed" | "cancelled")
                )
                && d.get("dispatchSeq").is_some_and(|v| is_safe_int(v, 1))
                && d.get("tree")
                    .and_then(Value::as_str)
                    .is_some_and(|s| SHA256_RE.is_match(s))
                && ["commit", "tip", "baseline"].iter().all(|k| {
                    d.get(*k)
                        .and_then(Value::as_str)
                        .is_some_and(|s| GIT_REF_RE.is_match(s))
                })
                && d.get("files").and_then(Value::as_array).is_some_and(|f| {
                    !f.is_empty() && f.len() <= 8 && f.iter().all(|x| is_safe_text(x, 512, false))
                })
                && d.get("objective")
                    .is_some_and(|v| is_safe_text(v, 1000, false))
                && d.get("evidence")
                    .is_none_or(|v| is_safe_text(v, 8000, false))
                && d.get("decision")
                    .is_none_or(|v| is_safe_text(v, 500, false))
                && d.get("deliveredToRunId")
                    .is_none_or(|v| is_token(Some(v)) && status == Some("succeeded"))
                && d.get("deliveryAttemptRunId")
                    .is_none_or(|v| is_token(Some(v)) && status == Some("succeeded"))
                && d.get("hubPid").is_none_or(|v| is_safe_int(v, 1))
                && d.get("hubBootId").is_none_or(|v| is_token(Some(v)))
                && d.get("needsVerification").is_none_or(Value::is_boolean);
            if !basic {
                return false;
            }
            if kind == Some("review") && status == Some("succeeded") {
                role_str == Some("reviewer")
                    && obj
                        .get("reviewReport")
                        .and_then(Value::as_object)
                        .is_some_and(|rr| {
                            rr.get("evidence")
                                .and_then(Value::as_object)
                                .and_then(|e| e.get("coverage"))
                                .and_then(Value::as_str)
                                == Some("partial")
                                && rr.get("reviewedCodeTreeHash") == d.get("tree")
                        })
            } else {
                role_str == Some("system") && obj.get("reviewReport").is_none()
            }
        });
        if !valid_del {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "只读委派记录损坏",
            ));
        }
    }

    if let Some(rr) = obj.get("reviewReport") {
        validate_review_report(rr)?;
    }
    if let Some(c) = obj.get("consultation") {
        validate_consultation_report(c)?;
    }
    if let Some(cs) = obj.get("checksSnapshot") {
        validate_task_checks_snapshot(cs)?;
    }
    if let Some(q) = obj.get("questions") {
        validate_message_questions(q, "taskMessage.questions")?;
    }
    if let Some(b) = obj.get("blocks") {
        validate_message_blocks(b, "taskMessage.blocks")?;
    }

    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "taskMessage 字段损坏")
    })
}

pub fn validate_queued_turn(raw: &Value) -> MangosteenResult<QueuedTurn> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "queuedTurn 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "queuedTurn", MangosteenErrorCode::CorruptRecord, 128)?;

    let text_str = obj.get("text").and_then(Value::as_str);
    let ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj.get("createdAt").is_some_and(|v| is_safe_int(v, 0))
        && text_str.is_some_and(|s| is_safe_text_str(s, 256 * 1024, true))
        && obj
            .get("mode")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_INTERACTION_MODE_STRS.contains(&s));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "queuedTurn 字段损坏",
        ));
    }

    let mut normalized_runner_override = None;
    let mut drop_stale_runner_override = false;
    if let Some(raw_target) = obj.get("runnerOverride") {
        if let Some(tobj) = raw_target.as_object()
            && let Some(h) = tobj.get("harness").and_then(Value::as_str)
            && is_safe_text_str(h.trim(), 64, false)
            && !HARNESS_ID_STRS.contains(&h.trim())
        {
            assert_safe_extension_keys(
                tobj,
                "queuedTurn.runnerOverride",
                MangosteenErrorCode::CorruptRecord,
                128,
            )?;
            drop_stale_runner_override = true;
        } else {
            normalized_runner_override = Some(validate_model_target(
                raw_target,
                "queuedTurn.runnerOverride",
            )?);
        }
    }

    if let Some(pb) = obj.get("pasteBlocks") {
        validate_paste_blocks(pb, text_str.unwrap().encode_utf16().count(), "queuedTurn")?;
    }
    if let Some(sc) = obj.get("slashCommand")
        && !sc.as_str().is_some_and(|s| SLASH_COMMAND_STRS.contains(&s))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "queuedTurn.slashCommand 无效",
        ));
    }

    let mut cloned = obj.clone();
    if drop_stale_runner_override {
        cloned.remove("runnerOverride");
    } else if let Some(target) = normalized_runner_override {
        cloned.insert(
            "runnerOverride".into(),
            serde_json::to_value(&target).unwrap(),
        );
    }

    serde_json::from_value(Value::Object(cloned)).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "queuedTurn 字段损坏")
    })
}

pub fn validate_task_promotion_record(raw: &Value) -> MangosteenResult<TaskPromotionRecord> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "promotedTo 条目必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "promotedTo", MangosteenErrorCode::CorruptRecord, 128)?;
    let ok = obj
        .get("profileId")
        .is_none_or(|v| is_safe_text(v, 256, false))
        && obj
            .get("projectId")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && obj
            .get("projectName")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && obj
            .get("taskId")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_ID_RE.is_match(s))
        && obj
            .get("taskTitle")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && obj.get("promotedAt").is_some_and(|v| is_safe_int(v, 0));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json promotedTo 条目损坏",
        ));
    }
    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json promotedTo 条目损坏",
        )
    })
}

pub fn validate_task_handoff_origin(raw: &Value) -> MangosteenResult<TaskHandoffOrigin> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "handedOffFrom 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "handedOffFrom",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    let branch_ok = match obj.get("branch") {
        None | Some(Value::Null) => true,
        Some(v) => is_safe_text(v, MAX_GIT_BRANCH_BYTES, false),
    };
    let ok = obj
        .get("taskId")
        .and_then(Value::as_str)
        .is_some_and(|s| TASK_ID_RE.is_match(s))
        && obj
            .get("taskTitle")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && branch_ok
        && obj.get("handedOffAt").is_some_and(|v| is_safe_int(v, 0))
        && obj
            .get("originMode")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_HANDOFF_ORIGIN_MODE_STRS.contains(&s));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json handedOffFrom 字段损坏",
        ));
    }
    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json handedOffFrom 字段损坏",
        )
    })
}

pub fn validate_task_handoff_target(raw: &Value) -> MangosteenResult<TaskHandoffTarget> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "handedOffTo 条目必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "handedOffTo", MangosteenErrorCode::CorruptRecord, 128)?;
    let ok = obj
        .get("taskId")
        .and_then(Value::as_str)
        .is_some_and(|s| TASK_ID_RE.is_match(s))
        && obj
            .get("taskTitle")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && obj.get("handedOffAt").is_some_and(|v| is_safe_int(v, 0));
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json handedOffTo 条目损坏",
        ));
    }
    serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json handedOffTo 条目损坏",
        )
    })
}

pub fn validate_task_state(raw: &Value) -> MangosteenResult<TaskState> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "task.json", MangosteenErrorCode::CorruptRecord, 128)?;
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION as u64) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SchemaMismatch,
            format!(
                "不支持的 task.json schemaVersion: {:?}（当前需要 v{SCHEMA_VERSION}）",
                obj.get("schemaVersion")
            ),
        ));
    }

    let Some(worktree) = obj.get("worktree").and_then(Value::as_object) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    };
    let Some(messages) = obj.get("messages").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    };
    let Some(queued_turns_raw) = obj.get("queuedTurns").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    };
    let Some(runs) = obj.get("runs").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    };
    let Some(attachments) = obj.get("attachments").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    };

    let core_ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TASK_ID_RE.is_match(s))
        && obj
            .get("title")
            .is_some_and(|v| is_safe_text(v, 256, false))
        && obj
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_STATUS_STRS.contains(&s))
        && obj.get("revision").is_some_and(|v| is_safe_int(v, 1))
        && obj
            .get("mode")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_INTERACTION_MODE_STRS.contains(&s))
        && obj
            .get("tier")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_TIER_STRS.contains(&s))
        && worktree.get("enabled").is_some_and(Value::is_boolean)
        && messages.len() <= MAX_TASK_MESSAGES
        && queued_turns_raw.len() <= MAX_QUEUED_TURNS
        && runs.len() <= MAX_AGENT_RUNS
        && obj.get("createdAt").is_some_and(|v| is_safe_int(v, 0))
        && obj.get("updatedAt").is_some_and(|v| is_safe_int(v, 0));

    if !core_ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        ));
    }

    if let Some(ts) = obj.get("titleSource")
        && !ts
            .as_str()
            .is_some_and(|s| TASK_TITLE_SOURCE_STRS.contains(&s))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json titleSource 字段损坏",
        ));
    }
    if let Some(bm) = worktree.get("branchMode")
        && !bm
            .as_str()
            .is_some_and(|s| TASK_BRANCH_MODE_STRS.contains(&s))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json worktree.branchMode 字段损坏",
        ));
    }
    if let Some(bo) = worktree.get("branchOwned")
        && !bo.is_boolean()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json worktree.branchOwned 字段损坏",
        ));
    }
    if let Some(br) = worktree.get("baseRef")
        && !br.is_null()
        && !is_safe_text(br, MAX_GIT_REF_BYTES, false)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json worktree.baseRef 字段损坏",
        ));
    }
    if let Some(ss) = worktree.get("setupStatus")
        && !ss
            .as_str()
            .is_some_and(|s| TASK_WORKTREE_SETUP_STATUS_STRS.contains(&s))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json worktree.setupStatus 字段损坏",
        ));
    }

    for msg in messages {
        validate_task_message(msg)?;
    }
    let mut queued_turns = Vec::with_capacity(queued_turns_raw.len());
    for qt in queued_turns_raw {
        queued_turns.push(validate_queued_turn(qt)?);
    }
    for run in runs {
        validate_agent_run_record(run)?;
    }
    for att in attachments {
        validate_attachment_meta(att)?;
    }
    let empty_obj = Value::Object(serde_json::Map::new());
    let provider_sessions =
        validate_provider_sessions(obj.get("providerSessions").unwrap_or(&empty_obj))?;

    if let Some(pinned) = obj.get("pinned")
        && !pinned.is_boolean()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json pinned 字段损坏",
        ));
    }
    if let Some(seq) = obj.get("nextDispatchSeq")
        && !is_safe_int(seq, 0)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json nextDispatchSeq 字段损坏",
        ));
    }
    if let Some(cm) = obj.get("compactedUpToMessageId")
        && !cm.is_null()
        && !is_safe_text(cm, 128, false)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json compactedUpToMessageId 字段损坏",
        ));
    }
    if let Some(cf) = obj.get("compactedFiles")
        && !cf.is_null()
    {
        let valid = cf.as_object().is_some_and(|cfobj| {
            cfobj
                .get("modified")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.len() <= 200 && arr.iter().all(|p| is_safe_text(p, 512, false))
                })
                && cfobj
                    .get("read")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.len() <= 200 && arr.iter().all(|p| is_safe_text(p, 512, false))
                    })
        });
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "task.json compactedFiles 字段损坏",
            ));
        }
    }
    if let Some(promoted) = obj.get("promotedTo") {
        let Some(arr) = promoted.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "task.json promotedTo 字段损坏",
            ));
        };
        if arr.len() > 100 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "task.json promotedTo 字段损坏",
            ));
        }
        for rec in arr {
            validate_task_promotion_record(rec)?;
        }
    }
    if let Some(hof) = obj.get("handedOffFrom") {
        validate_task_handoff_origin(hof)?;
    }
    if let Some(hot) = obj.get("handedOffTo") {
        let Some(arr) = hot.as_array() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "task.json handedOffTo 字段损坏",
            ));
        };
        if arr.len() > 50 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "task.json handedOffTo 字段损坏",
            ));
        }
        for target in arr {
            validate_task_handoff_target(target)?;
        }
    }
    if let Some(lc) = obj.get("latestChecks")
        && !lc.is_null()
    {
        validate_task_checks_snapshot(lc)?;
    }
    if let Some(lr) = obj.get("latestReview")
        && !lr.is_null()
    {
        validate_review_report(lr)?;
    }

    let mut sanitized = obj.clone();
    sanitized.remove("permissionMode");
    sanitized.insert(
        "queuedTurns".into(),
        serde_json::to_value(&queued_turns).unwrap(),
    );
    sanitized.insert(
        "providerSessions".into(),
        serde_json::to_value(&provider_sessions).unwrap(),
    );

    serde_json::from_value(Value::Object(sanitized)).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "task.json 字段损坏或缺失",
        )
    })
}

fn is_valid_task_pr_summary(raw: Option<&Value>) -> bool {
    let Some(raw) = raw else {
        return true;
    };
    if raw.is_null() {
        return true;
    }
    let Some(obj) = raw.as_object() else {
        return false;
    };
    obj.get("provider")
        .and_then(Value::as_str)
        .is_some_and(|s| GIT_REMOTE_PROVIDER_STRS.contains(&s))
        && obj.get("number").is_some_and(|v| is_safe_int(v, 1))
        && obj.get("url").is_some_and(|v| is_safe_text(v, 2048, false))
        && obj
            .get("state")
            .and_then(Value::as_str)
            .is_some_and(|s| PR_SUMMARY_STATES.contains(&s))
        && match obj.get("ciStatus") {
            None | Some(Value::Null) => true,
            Some(v) => v.as_str().is_some_and(|s| PR_CI_STATUSES.contains(&s)),
        }
}

pub fn validate_task_index(raw: &Value) -> MangosteenResult<TaskIndexFile> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "tasks/index.json 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "tasks/index.json",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION as u64) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "tasks/index.json 版本或结构不合法",
        ));
    }
    let Some(raw_tasks) = obj.get("tasks").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "tasks/index.json 版本或结构不合法",
        ));
    };

    let mut tasks = Vec::with_capacity(raw_tasks.len());
    for item in raw_tasks {
        let Some(iobj) = item.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "tasks/index.json 条目损坏",
            ));
        };
        let opt_nullable_text = |field: &str, max_bytes: usize| -> bool {
            match iobj.get(field) {
                None | Some(Value::Null) => true,
                Some(v) => is_safe_text(v, max_bytes, false),
            }
        };
        let valid = iobj
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_ID_RE.is_match(s))
            && iobj
                .get("title")
                .is_some_and(|v| is_safe_text(v, 256, false))
            && iobj.get("pinned").is_none_or(Value::is_boolean)
            && iobj
                .get("mode")
                .is_none_or(|v| matches!(v.as_str(), Some("auto" | "plan")))
            && opt_nullable_text("baseBranch", MAX_GIT_BRANCH_BYTES)
            && iobj.get("branchMode").is_none_or(|v| {
                v.as_str()
                    .is_some_and(|s| TASK_BRANCH_MODE_STRS.contains(&s))
            })
            && iobj
                .get("hasPendingQuestions")
                .is_none_or(Value::is_boolean)
            && iobj
                .get("hasUndeliveredChanges")
                .is_none_or(Value::is_boolean)
            && opt_nullable_text("observedCodeTreeHash", 128)
            && opt_nullable_text("observedBaselineHead", 128)
            && opt_nullable_text("observedBaseBranchHead", 128)
            && is_valid_task_pr_summary(iobj.get("pr"));
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "tasks/index.json 条目损坏",
            ));
        }
        let parsed: TaskIndexEntry = serde_json::from_value(item.clone()).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "tasks/index.json 条目损坏",
            )
        })?;
        tasks.push(parsed);
    }

    Ok(TaskIndexFile {
        schema_version: SCHEMA_VERSION,
        tasks,
    })
}
