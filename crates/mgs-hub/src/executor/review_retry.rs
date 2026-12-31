//! Review retry request validation, idempotent receipt matching, and launch-option resolution.
//!
//! Mirrors `src/hub/executor/review_retry.ts`.

use std::path::Path;
use std::sync::LazyLock;

use mgs_core::validate::validate_model_target;
use mgs_protocol::{
    AgentAction, MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget,
    RunDispatchReason, RunReviewRetry, RunStatus, SlashCommandKind, TaskMessageRole, TaskState,
    TaskStatus,
};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::types::{ReviewRetryLaunch, StartRunOptions, parse_slash_command};

static TOKEN_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$").expect("valid token re"));

fn invalid<T>() -> MangosteenResult<T> {
    Err(MangosteenError::new(
        MangosteenErrorCode::InvalidInput,
        "审查重试参数无效",
    ))
}

pub fn unavailable_review<T>() -> MangosteenResult<T> {
    Err(MangosteenError::new(
        MangosteenErrorCode::Conflict,
        "原审查版本不可用，请使用 /review 重新审查当前版本",
    ))
}

#[derive(Debug, Clone)]
pub struct ParsedReviewRetry {
    pub receipt: RunReviewRetry,
    pub revision: u64,
    pub target: Option<ModelTarget>,
}

pub fn parse_review_retry(raw: &Value) -> MangosteenResult<ParsedReviewRetry> {
    let Some(obj) = raw.as_object() else {
        return invalid();
    };
    const ALLOWED_KEYS: &[&str] = &["runId", "revision", "idempotencyKey", "target"];
    if obj.keys().any(|k| !ALLOWED_KEYS.contains(&k.as_str())) {
        return invalid();
    }
    let Some(run_id) = obj.get("runId").and_then(Value::as_str) else {
        return invalid();
    };
    let Some(revision_val) = obj.get("revision").and_then(Value::as_u64) else {
        return invalid();
    };
    let Some(idempotency_key) = obj.get("idempotencyKey").and_then(Value::as_str) else {
        return invalid();
    };
    if !TOKEN_ID_RE.is_match(run_id) || revision_val < 1 || !TOKEN_ID_RE.is_match(idempotency_key) {
        return invalid();
    }
    let target = if let Some(raw_target) = obj.get("target") {
        if raw_target.is_null() {
            return invalid();
        }
        let Some(target_obj) = raw_target.as_object() else {
            return invalid();
        };
        const ALLOWED_TARGET_KEYS: &[&str] = &["harness", "model", "reasoningEffort"];
        if target_obj
            .keys()
            .any(|k| !ALLOWED_TARGET_KEYS.contains(&k.as_str()))
        {
            return invalid();
        }
        match validate_model_target(raw_target, "target") {
            Ok(t) => Some(t),
            Err(_) => return invalid(),
        }
    } else {
        None
    };

    // Match JS `JSON.stringify([runId, revision, target])` where `undefined` becomes `null`.
    let hash_payload =
        serde_json::to_string(&json!([run_id, revision_val, target])).unwrap_or_default();
    let request_hash = hex::encode(Sha256::digest(hash_payload.as_bytes()));

    Ok(ParsedReviewRetry {
        receipt: RunReviewRetry {
            retry_of_run_id: run_id.to_string(),
            idempotency_key: idempotency_key.to_string(),
            request_hash,
        },
        revision: revision_val,
        target,
    })
}

pub enum ResolvedReviewRetry {
    ExistingRun(String),
    Launch(Box<StartRunOptions>),
}

/// A retry never appends a user turn or interprets client text as a command.
pub fn resolve_review_retry(
    root: &Path,
    task: &TaskState,
    request: &ParsedReviewRetry,
) -> MangosteenResult<ResolvedReviewRetry> {
    let receipt = &request.receipt;
    let source = task
        .runs
        .iter()
        .find(|run| run.id == receipt.retry_of_run_id);
    let Some(source) = source else {
        return unavailable_review();
    };
    if task.status != TaskStatus::Open
        || source.task_id != task.id
        || source.rewound == Some(true)
        || source.action != AgentAction::Review
        || source.status != RunStatus::Failed
        || source.dispatch_reason != Some(RunDispatchReason::SlashReview)
        || source.review_input.is_none()
    {
        return unavailable_review();
    }

    // Look up a lost response before comparing revisions. Acceptance itself advances the task.
    if let Some(accepted) = task.runs.iter().find(|run| {
        run.review_retry
            .as_ref()
            .is_some_and(|r| r.idempotency_key == receipt.idempotency_key)
    }) {
        if accepted.rewound == Some(true)
            || accepted
                .review_retry
                .as_ref()
                .map(|r| r.request_hash.as_str())
                != Some(receipt.request_hash.as_str())
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Conflict,
                "重试请求已失效或参数不同",
            ));
        }
        return Ok(ResolvedReviewRetry::ExistingRun(accepted.id.clone()));
    }

    let last_non_aux = task
        .runs
        .iter()
        .rfind(|run| run.action != AgentAction::Summarize && run.action != AgentAction::Ask);
    if task.revision != request.revision
        || last_non_aux.map(|r| r.id.as_str()) != Some(source.id.as_str())
        || task.runs.iter().any(|run| {
            run.review_retry
                .as_ref()
                .is_some_and(|r| r.retry_of_run_id == source.id)
        })
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::RevisionConflict,
            "任务已更新，请刷新后重试",
        ));
    }

    let input = source.review_input.clone().unwrap();
    let message = task
        .messages
        .iter()
        .find(|m| m.id == input.source_message_id);
    let Some(message) = message else {
        return unavailable_review();
    };
    let wt_exists = task.worktree.enabled
        && task
            .worktree
            .path
            .as_deref()
            .is_some_and(|p| Path::new(p).exists());
    if message.role != TaskMessageRole::User
        || message.slash_command != Some(SlashCommandKind::Review)
        || !wt_exists
    {
        return unavailable_review();
    }

    let parsed = parse_slash_command(&message.text);
    if parsed.command != Some(SlashCommandKind::Review) {
        return unavailable_review();
    }

    let runner_override = match &request.target {
        Some(t) => t.clone(),
        None => {
            let mut source_obj = serde_json::Map::new();
            source_obj.insert("harness".into(), Value::String(source.harness.clone()));
            source_obj.insert("model".into(), Value::String(source.model.clone()));
            if let Some(ref eff) = source.reasoning_effort {
                source_obj.insert("reasoningEffort".into(), Value::String(eff.clone()));
            }
            validate_model_target(&Value::Object(source_obj), "原审查模型")?
        }
    };

    Ok(ResolvedReviewRetry::Launch(Box::new(StartRunOptions {
        root: root.to_path_buf(),
        task_id: task.id.clone(),
        action: AgentAction::Review,
        dispatch_reason: RunDispatchReason::SlashReview,
        user_text: parsed.rest,
        consultation_question: None,
        automation: false,
        mode: None,
        attachments: None,
        mentions: None,
        skill_name: None,
        runner_override: Some(runner_override),
        user_message_id: Some(message.id.clone()),
        retry: Some(ReviewRetryLaunch {
            input,
            receipt: receipt.clone(),
            revision: request.revision,
        }),
        force_fresh_handoff: false,
        force_native_compact: false,
        // An explicit retry owns exactly one attempt. Do not silently add an ACP retry.
        retried_transient_handshake: true,
        parent_run_id: None,
        summarize_token: None,
        summary_signal: None,
        consume_queued_turn_id: None,
    })))
}
