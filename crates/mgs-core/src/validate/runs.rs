//! Validation for `AgentRunRecord` and `ProviderSessionCursor` maps.
//!
//! Mirrors `src/core/validate/runs.ts`.

use std::collections::BTreeMap;

use mgs_protocol::{
    AgentRunRecord, MangosteenError, MangosteenErrorCode, MangosteenResult, ProviderSessionCursor,
    RunHandoffMode,
};
use serde_json::Value;

use super::git::GIT_REF_RE;
use super::primitives::{
    SHA256_RE, TASK_ID_RE, TOKEN_ID_RE, as_safe_int, assert_safe_extension_keys, is_safe_int,
    is_safe_text,
};

pub const RUN_HANDOFF_MODES: &[RunHandoffMode] = &[
    RunHandoffMode::FirstRun,
    RunHandoffMode::NativeResume,
    RunHandoffMode::FreshHandoff,
];

const AGENT_ACTION_STRS: &[&str] = &["turn", "plan", "heal", "review", "ask", "summarize"];
const RUN_BILLING_MODE_STRS: &[&str] = &["subscription", "api", "free"];
const RUN_COST_SOURCE_STRS: &[&str] = &["reported", "estimated", "free", "unknown"];
const RUN_DISPATCH_REASON_STRS: &[&str] = &[
    "user",
    "queued_turn",
    "slash_plan",
    "slash_review",
    "slash_ask",
    "auto_heal",
    "auto_review",
    "auto_fallback",
    "session_affinity",
    "sota_escalate",
    "delivery_suggest",
];
const RUN_HANDOFF_MODE_STRS: &[&str] = &["first_run", "native_resume", "fresh_handoff"];
const RUN_STATUS_STRS: &[&str] = &["running", "succeeded", "failed", "cancelled"];
const RUN_FAILURE_CATEGORY_STRS: &[&str] = &[
    "rate_limit",
    "quota_exhausted",
    "hub_interrupted",
    "timeout",
    "context_overflow",
    "infra_error",
    "execution_error",
];

pub fn is_finite_non_neg(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}

fn validate_run_token_usage(raw: &Value) -> MangosteenResult<()> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "agentRun.usage 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "agentRun.usage",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    for field in [
        "inputTokens",
        "uncachedInputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "outputTokens",
        "reasoningTokens",
        "totalTokens",
    ] {
        if !obj.get(field).is_some_and(|v| is_safe_int(v, 0)) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "agentRun.usage 数值损坏",
            ));
        }
    }
    Ok(())
}

fn validate_run_cost_summary(raw: &Value) -> MangosteenResult<()> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "agentRun.cost 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "agentRun.cost",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    let ok = obj.get("apiCostUsd").is_some_and(is_finite_non_neg)
        && obj.get("equivalentCostUsd").is_some_and(is_finite_non_neg)
        && obj
            .get("billingMode")
            .and_then(Value::as_str)
            .is_some_and(|s| RUN_BILLING_MODE_STRS.contains(&s))
        && obj
            .get("costSource")
            .and_then(Value::as_str)
            .is_some_and(|s| RUN_COST_SOURCE_STRS.contains(&s))
        && obj
            .get("quotaPool")
            .is_some_and(|v| is_safe_text(v, 128, false))
        && obj.get("currency").and_then(Value::as_str) == Some("USD");
    if !ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "agentRun.cost 数值或枚举损坏",
        ));
    }
    Ok(())
}

pub fn validate_agent_run_record(raw: &Value) -> MangosteenResult<AgentRunRecord> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "agentRun 记录必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "agentRun", MangosteenErrorCode::CorruptRecord, 128)?;

    let input = obj.get("reviewInput");
    let retry = obj.get("reviewRetry");
    if let Some(inp) = input {
        let valid_input = (|| {
            if obj.get("action").and_then(Value::as_str) != Some("review") {
                return false;
            }
            let Some(iobj) = inp.as_object() else {
                return false;
            };
            let basic = iobj
                .get("sourceMessageId")
                .and_then(Value::as_str)
                .is_some_and(|s| TOKEN_ID_RE.is_match(s))
                && iobj
                    .get("codeTreeHash")
                    .and_then(Value::as_str)
                    .is_some_and(|s| SHA256_RE.is_match(s))
                && iobj
                    .get("baselineHead")
                    .and_then(Value::as_str)
                    .is_some_and(|s| GIT_REF_RE.is_match(s))
                && iobj
                    .get("baseBranchHead")
                    .and_then(Value::as_str)
                    .is_some_and(|s| GIT_REF_RE.is_match(s))
                && iobj.get("nativeReadOnly").is_some_and(Value::is_boolean);
            if !basic {
                return false;
            }
            if let Some(snap) = iobj.get("snapshot") {
                let Some(sobj) = snap.as_object() else {
                    return false;
                };
                let snap_ok = sobj
                    .get("runId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| TOKEN_ID_RE.is_match(s))
                    && sobj
                        .get("commit")
                        .and_then(Value::as_str)
                        .is_some_and(|s| GIT_REF_RE.is_match(s))
                    && ["requirements", "scope", "manifestHash"].iter().all(|k| {
                        sobj.get(*k)
                            .and_then(Value::as_str)
                            .is_some_and(|s| SHA256_RE.is_match(s))
                    })
                    && matches!(
                        sobj.get("coverage").and_then(Value::as_str),
                        Some("full" | "partial")
                    );
                if !snap_ok {
                    return false;
                }
            }
            true
        })();
        if !valid_input {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "审查输入记录损坏",
            ));
        }
        if let Some(iobj) = inp.as_object() {
            assert_safe_extension_keys(
                iobj,
                "agentRun.reviewInput",
                MangosteenErrorCode::CorruptRecord,
                128,
            )?;
            if let Some(sobj) = iobj.get("snapshot").and_then(Value::as_object) {
                assert_safe_extension_keys(
                    sobj,
                    "agentRun.reviewInput.snapshot",
                    MangosteenErrorCode::CorruptRecord,
                    128,
                )?;
            }
        }
    }

    if let Some(ret) = retry {
        let valid_retry = input.is_some()
            && ret.as_object().is_some_and(|robj| {
                robj.get("retryOfRunId")
                    .and_then(Value::as_str)
                    .is_some_and(|s| TOKEN_ID_RE.is_match(s))
                    && robj
                        .get("idempotencyKey")
                        .and_then(Value::as_str)
                        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
                    && robj
                        .get("requestHash")
                        .and_then(Value::as_str)
                        .is_some_and(|s| SHA256_RE.is_match(s))
            });
        if !valid_retry {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "审查重试记录损坏",
            ));
        }
        if let Some(robj) = ret.as_object() {
            assert_safe_extension_keys(
                robj,
                "agentRun.reviewRetry",
                MangosteenErrorCode::CorruptRecord,
                128,
            )?;
        }
    }

    let ended_at_ok = match obj.get("endedAt") {
        Some(Value::Null) => true,
        Some(v) => is_safe_int(v, 0),
        None => false,
    };
    let exit_code_ok = match obj.get("exitCode") {
        Some(Value::Null) => true,
        Some(v) => as_safe_int(v).is_some(),
        None => false,
    };

    let core_ok = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s))
        && obj
            .get("taskId")
            .and_then(Value::as_str)
            .is_some_and(|s| TASK_ID_RE.is_match(s))
        && obj
            .get("action")
            .and_then(Value::as_str)
            .is_some_and(|s| AGENT_ACTION_STRS.contains(&s))
        && obj
            .get("harness")
            .is_some_and(|v| is_safe_text(v, 64, false))
        && obj
            .get("model")
            .is_some_and(|v| is_safe_text(v, 200, false))
        && obj
            .get("effectiveModel")
            .is_none_or(|v| is_safe_text(v, 200, false))
        && obj.get("modelFallback").is_none_or(Value::is_boolean)
        && obj.get("hubPid").is_none_or(|v| is_safe_int(v, 1))
        && obj.get("childPid").is_none_or(|v| is_safe_int(v, 1))
        && obj
            .get("childIdentity")
            .is_none_or(|v| is_safe_text(v, 128, false))
        && obj
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| RUN_STATUS_STRS.contains(&s))
        && obj.get("startedAt").is_some_and(|v| is_safe_int(v, 0))
        && ended_at_ok
        && exit_code_ok
        && obj.get("durationMs").is_some_and(|v| is_safe_int(v, 0))
        && obj.get("failureCategory").is_none_or(|v| {
            v.as_str()
                .is_some_and(|s| RUN_FAILURE_CATEGORY_STRS.contains(&s))
        })
        && obj.get("handshakeFailed").is_none_or(Value::is_boolean)
        && obj.get("logPath").is_some_and(Value::is_string)
        && obj
            .get("quotaPool")
            .is_none_or(|v| is_safe_text(v, 128, false))
        && obj.get("billingMode").is_none_or(|v| {
            v.as_str()
                .is_some_and(|s| RUN_BILLING_MODE_STRS.contains(&s))
        })
        && obj.get("dispatchReason").is_none_or(|v| {
            v.as_str()
                .is_some_and(|s| RUN_DISPATCH_REASON_STRS.contains(&s))
        })
        && obj.get("handoffMode").is_none_or(|v| {
            v.as_str()
                .is_some_and(|s| RUN_HANDOFF_MODE_STRS.contains(&s))
        })
        && obj
            .get("parentRunId")
            .is_none_or(|v| v.as_str().is_some_and(|s| TOKEN_ID_RE.is_match(s)))
        && obj
            .get("usageSource")
            .is_none_or(|v| matches!(v.as_str(), Some("reported" | "estimated")))
        && obj.get("turnsCount").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("toolCallsCount").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("toolErrorCount").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("compactionCount").is_none_or(|v| is_safe_int(v, 0))
        && obj
            .get("peakContextTokens")
            .is_none_or(|v| is_safe_int(v, 0))
        && obj.get("contextWindow").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("llmDurationMs").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("toolDurationMs").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("ttftMs").is_none_or(|v| is_safe_int(v, 0))
        && obj.get("codeChanged").is_none_or(Value::is_boolean)
        && obj
            .get("wipCommitHash")
            .is_none_or(|v| v.as_str().is_some_and(|s| GIT_REF_RE.is_match(s)))
        && obj
            .get("tracePath")
            .is_none_or(|v| is_safe_text(v, 260, true))
        && obj
            .get("contextPath")
            .is_none_or(|v| is_safe_text(v, 260, true))
        && obj.get("traceTruncated").is_none_or(Value::is_boolean)
        && obj.get("rewound").is_none_or(Value::is_boolean)
        && obj.get("healthWarnings").is_none_or(|v| {
            v.as_array().is_some_and(|arr| {
                arr.len() <= 20 && arr.iter().all(|w| is_safe_text(w, 300, false))
            })
        });

    if !core_ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "agentRun 记录损坏",
        ));
    }

    if let Some(usage) = obj.get("usage") {
        validate_run_token_usage(usage)?;
    }
    if let Some(cost) = obj.get("cost") {
        validate_run_cost_summary(cost)?;
    }

    serde_json::from_value(raw.clone())
        .map_err(|_| MangosteenError::new(MangosteenErrorCode::CorruptRecord, "agentRun 记录损坏"))
}

pub fn validate_provider_sessions(
    raw: &Value,
) -> MangosteenResult<BTreeMap<String, ProviderSessionCursor>> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "providerSessions 必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "providerSessions",
        MangosteenErrorCode::CorruptRecord,
        260,
    )?;

    let mut out = BTreeMap::new();
    for (key, entry) in obj {
        let Some(eobj) = entry.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("providerSessions[{key}] 必须是对象"),
            ));
        };
        assert_safe_extension_keys(
            eobj,
            &format!("providerSessions[{key}]"),
            MangosteenErrorCode::CorruptRecord,
            128,
        )?;
        let opt_nullable_text = |field: &str, max_bytes: usize| -> bool {
            match eobj.get(field) {
                None | Some(Value::Null) => true,
                Some(v) => is_safe_text(v, max_bytes, false),
            }
        };
        let valid = eobj
            .get("harness")
            .is_some_and(|v| is_safe_text(v, 64, false))
            && eobj
                .get("model")
                .is_some_and(|v| is_safe_text(v, 200, false))
            && eobj
                .get("sessionId")
                .is_some_and(|v| is_safe_text(v, 256, false))
            && eobj.get("lastSyncedAt").is_some_and(|v| is_safe_int(v, 0))
            && eobj
                .get("lastDispatchId")
                .is_some_and(|v| is_safe_text(v, 128, false))
            && eobj.get("dispatchSeq").is_none_or(|v| is_safe_int(v, 0))
            && eobj.get("healthy").is_some_and(Value::is_boolean)
            && opt_nullable_text("lastSyncedPlanHash", 128)
            && opt_nullable_text("lastSyncedCodeTreeHash", 128)
            && opt_nullable_text("lastSyncedHead", 128)
            && opt_nullable_text("lastSyncedBaseBranchHead", 128)
            && eobj
                .get("lastSyncedMode")
                .is_none_or(|v| matches!(v.as_str(), Some("auto" | "plan")))
            && eobj
                .get("lastSyncedOutputLanguage")
                .is_none_or(|v| matches!(v.as_str(), Some("zh-CN" | "en" | "auto")))
            && eobj
                .get("reuseKey")
                .is_none_or(|v| v.as_str().is_some_and(|s| SHA256_RE.is_match(s)))
            && opt_nullable_text("lastSyncedMcpSignature", 128);
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("providerSessions[{key}] 字段损坏"),
            ));
        }
        let parsed: ProviderSessionCursor =
            serde_json::from_value(entry.clone()).map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("providerSessions[{key}] 字段损坏"),
                )
            })?;
        out.insert(key.clone(), parsed);
    }
    Ok(out)
}
