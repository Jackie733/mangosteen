//! Run timeout resolution, elicitation TTL parsing, and session-expiry RPC error classification.
//!
//! Mirrors `src/hub/harness_cmd.ts`.

use std::sync::LazyLock;

use mgs_protocol::AgentAction;
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeoutReason {
    Idle,
    MaxDuration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunTimeoutSpec {
    pub idle_timeout_ms: u64,
    pub max_duration_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RunTimeoutOverrides {
    pub timeout_ms: Option<f64>,
    pub idle_timeout_ms: Option<f64>,
}

fn action_timeout_defaults(action: AgentAction) -> RunTimeoutSpec {
    match action {
        AgentAction::Plan => RunTimeoutSpec {
            idle_timeout_ms: 10 * 60_000,
            max_duration_ms: 60 * 60_000,
        },
        AgentAction::Review | AgentAction::Ask => RunTimeoutSpec {
            idle_timeout_ms: 4 * 60_000,
            max_duration_ms: 15 * 60_000,
        },
        AgentAction::Turn | AgentAction::Heal => RunTimeoutSpec {
            idle_timeout_ms: 15 * 60_000,
            max_duration_ms: 2 * 60 * 60_000,
        },
        AgentAction::Summarize => RunTimeoutSpec {
            idle_timeout_ms: 60_000,
            max_duration_ms: 60_000,
        },
    }
}

/// Resolves sliding inactivity watchdog and protective wall-clock ceiling for a run.
pub fn resolve_run_timeouts(action: AgentAction, overrides: RunTimeoutOverrides) -> RunTimeoutSpec {
    let defaults = action_timeout_defaults(action);
    let max_duration_ms = match overrides.timeout_ms {
        Some(v) if v.is_finite() && v >= 1.0 => v.floor() as u64,
        _ => defaults.max_duration_ms,
    };
    let raw_idle = match overrides.idle_timeout_ms {
        Some(v) if v.is_finite() && v >= 1.0 => v.floor() as u64,
        _ => defaults.idle_timeout_ms.min(max_duration_ms),
    };
    RunTimeoutSpec {
        idle_timeout_ms: raw_idle.min(max_duration_ms),
        max_duration_ms,
    }
}

pub const DEFAULT_ELICITATION_TTL_MS: u64 = 30 * 60_000;

/// Resolves the elicitation TTL in milliseconds from an explicit value or `MANGOSTEEN_ELICITATION_TTL_MS`.
pub fn resolve_elicitation_ttl_ms(raw: Option<&str>) -> u64 {
    let env_val;
    let candidate = match raw {
        Some(v) => Some(v),
        None => {
            env_val = std::env::var("MANGOSTEEN_ELICITATION_TTL_MS").ok();
            env_val.as_deref()
        }
    };
    if let Some(text) = candidate {
        let trimmed = text.trim();
        if !trimmed.is_empty()
            && let Ok(parsed) = trimmed.parse::<f64>()
            && parsed.is_finite()
            && parsed >= 50.0
        {
            return parsed.floor() as u64;
        }
    }
    DEFAULT_ELICITATION_TTL_MS
}

static SESSION_EXPIRED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(session[_\s-]?(not[_\s-]?found|expired|invalid|missing|does not exist)|conversation[_\s-]?(not[_\s-]?found|expired|invalid|missing)|thread[_\s-]?(not[_\s-]?found|expired|invalid)|unknown[_\s-]?(session|thread|conversation)|no such (session|thread|conversation)|no rollout found|rollout not found|cannot resume (session|conversation|thread)|会话不存在|会话已过期)",
    )
    .expect("valid session expired regex")
});

static TRANSIENT_RESUME_ERROR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(timed?\s*out|超时|etimedout|econnreset|econnrefused|enotfound|epipe|fetch failed|socket|network|proxy|tls|50[234]|rate[_\s-]?limit|quota|temporar|busy|lock|传输已关闭)",
    )
    .expect("valid transient resume error regex")
});

static GENERIC_NOT_FOUND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bnot found\b|\bdoes not exist\b|\bmethod not found\b")
        .expect("valid generic not found regex")
});

/// Distinguishes explicit session-not-found/expired/unsupported RPC errors (safe to rebuild via
/// fresh handoff) from transient RPC timeouts, transport drops, rate limits, or lock errors
/// (must surface as an error instead of silently wiping native session state).
pub fn is_session_expired_rpc_error(message: &str, rpc_code: Option<i64>) -> bool {
    if TRANSIENT_RESUME_ERROR_RE.is_match(message) {
        return false;
    }
    if matches!(rpc_code, Some(-32601 | -32002 | -32004)) {
        return true;
    }
    SESSION_EXPIRED_RE.is_match(message) || GENERIC_NOT_FOUND_RE.is_match(message)
}
