//! In-memory model & quota-pool cooldown telemetry.
//!
//! Mirrors `src/hub/telemetry.ts`.

use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{AgentAction, RunStatus};
use serde::{Deserialize, Serialize};

use crate::pricing::{ResolveQuotaPoolOptions, resolve_quota_pool};

const DEFAULT_COOLDOWN_MS: i64 = 15 * 60_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTelemetrySnapshot {
    pub schema_version: u32,
    pub updated_at: i64,
    pub cooldowns: BTreeMap<String, i64>,
    pub pool_cooldowns: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveModelCooldown {
    pub harness: String,
    pub model: String,
    pub until: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummary {
    pub entries: Vec<serde_json::Value>,
    pub active_cooldowns: Vec<ActiveModelCooldown>,
    pub pool_cooldowns: BTreeMap<String, i64>,
}

#[derive(Debug, Clone)]
pub struct ModelRunOutcomeInput {
    pub harness: String,
    pub model: String,
    pub action: AgentAction,
    pub status: RunStatus,
    pub duration_ms: u64,
    pub quota_pool: Option<String>,
    pub rate_limited: bool,
    pub timed_out: bool,
    pub model_fallback: bool,
    pub model_unavailable: bool,
    pub cooldown_ms: Option<i64>,
    pub now: Option<i64>,
    pub tokens: Option<u64>,
    pub input_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub api_cost_usd: Option<f64>,
    pub equivalent_cost_usd: Option<f64>,
    pub tool_calls: Option<u64>,
}

struct TelemetryState {
    model_cooldowns: BTreeMap<String, i64>,
    pool_cooldowns: BTreeMap<String, i64>,
    last_updated_at: i64,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

static STATE: LazyLock<Mutex<TelemetryState>> = LazyLock::new(|| {
    Mutex::new(TelemetryState {
        model_cooldowns: BTreeMap::new(),
        pool_cooldowns: BTreeMap::new(),
        last_updated_at: now_millis(),
    })
});

fn snapshot_locked(state: &TelemetryState) -> ModelTelemetrySnapshot {
    ModelTelemetrySnapshot {
        schema_version: 1,
        updated_at: state.last_updated_at,
        cooldowns: state.model_cooldowns.clone(),
        pool_cooldowns: state.pool_cooldowns.clone(),
    }
}

pub fn record_model_run_outcome(input: &ModelRunOutcomeInput) -> ModelTelemetrySnapshot {
    let now = input.now.unwrap_or_else(now_millis);
    let model_key = format!("{}::{}", input.harness, input.model);
    let pool = input.quota_pool.clone().unwrap_or_else(|| {
        resolve_quota_pool(
            &input.harness,
            &input.model,
            ResolveQuotaPoolOptions::default(),
        )
        .quota_pool
    });

    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let cooldown_ms = input.cooldown_ms.unwrap_or(DEFAULT_COOLDOWN_MS);
    if input.rate_limited {
        let until = now + cooldown_ms;
        state.model_cooldowns.insert(model_key, until);
        state.pool_cooldowns.insert(pool, until);
    } else if input.model_fallback || input.model_unavailable {
        state.model_cooldowns.insert(model_key, now + cooldown_ms);
    } else if input.status == RunStatus::Succeeded {
        state.model_cooldowns.remove(&model_key);
        state.pool_cooldowns.remove(&pool);
    }
    state.last_updated_at = now;
    snapshot_locked(&state)
}

pub fn clear_model_cooldown(harness: Option<&str>, model: Option<&str>) -> ModelTelemetrySnapshot {
    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    match (harness, model) {
        (Some(h), Some(m)) => {
            state.model_cooldowns.remove(&format!("{h}::{m}"));
            let pool = resolve_quota_pool(h, m, ResolveQuotaPoolOptions::default()).quota_pool;
            state.pool_cooldowns.remove(&pool);
        }
        _ => {
            state.model_cooldowns.clear();
            state.pool_cooldowns.clear();
        }
    }
    state.last_updated_at = now_millis();
    snapshot_locked(&state)
}

pub fn summarize_telemetry(now: Option<i64>) -> TelemetrySummary {
    let now = now.unwrap_or_else(now_millis);
    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());

    let mut active_cooldowns = Vec::new();
    let mut expired_models = Vec::new();
    for (key, &until) in &state.model_cooldowns {
        if until > now {
            let (harness, model) = match key.split_once("::") {
                Some((h, m)) => (h.to_string(), m.to_string()),
                None => (key.clone(), String::new()),
            };
            active_cooldowns.push(ActiveModelCooldown {
                harness,
                model,
                until,
            });
        } else {
            expired_models.push(key.clone());
        }
    }
    for key in expired_models {
        state.model_cooldowns.remove(&key);
    }

    let mut active_pool_cooldowns = BTreeMap::new();
    let mut expired_pools = Vec::new();
    for (pool, &until) in &state.pool_cooldowns {
        if until > now {
            active_pool_cooldowns.insert(pool.clone(), until);
        } else {
            expired_pools.push(pool.clone());
        }
    }
    for pool in expired_pools {
        state.pool_cooldowns.remove(&pool);
    }

    TelemetrySummary {
        entries: Vec::new(),
        active_cooldowns,
        pool_cooldowns: active_pool_cooldowns,
    }
}
