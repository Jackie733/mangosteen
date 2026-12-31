//! Model target routing, effort clamping, AGY family variant resolution, provider-session
//! bucket keys, quota/rate-limit classification, and recovery hint parsing.
//!
//! Mirrors `src/hub/routing.ts`.

use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, SecondsFormat, Utc};
use mgs_protocol::{
    AgentAction, AgentRunRecord, HARNESS_IDS, HarnessId, ModelTarget, REASONING_EFFORTS,
    ReasoningEffort, RunBillingMode,
};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::acp_config::parse_custom_acp_model_id;
use crate::model_visibility::{is_harness_disabled, is_model_visible, pick_default_visible_model};
use crate::pricing::{ResolveQuotaPoolOptions, resolve_quota_pool};
use crate::telemetry::ActiveModelCooldown;
use crate::types::{DiscoveredModel, DiscoveredModelTier, HarnessInfo, HubModelVisibilityConfig};

const AGY_EFFORT_VALUES: &[ReasoningEffort] = &[
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
    ReasoningEffort::Xhigh,
    ReasoningEffort::Max,
];

static AGY_EFFORT_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^.+-(minimal|low|medium|high|xhigh|max)$")
        .expect("valid agy effort suffix regex")
});

static ACP_PROVIDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,31}$").expect("valid provider regex"));

static QUOTA_EXHAUSTED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(quota[_\s-]?(exceeded|exhausted|limit)|insufficient[_\s_]?quota|usage limit|credit balance|out of credits|billing|额度不足|配额已用完|额度已用完)",
    )
    .expect("valid quota exhausted regex")
});

static RATE_LIMIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(rate[_\s-]?limit|too many requests|\b429\b|触发限流|已限流|请求过于频繁)")
        .expect("valid rate limit regex")
});

static AUTH_FAILURE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:(?:http(?:/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|http[\s_-]?status)\s*[:=]?\s*401\b|\berror\s*[:=]?\s*401\b|\b401\s+(?:unauthorized|unauthenticated)\b|unauthenticated|invalid[_ -]?(?:api[_ -]?key|token)|login required|not logged in|登录已过期)",
    )
    .expect("valid auth failure regex")
});

static RECOVERY_DELAY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:retry[- ]after|try again in|resets? in)[:\s]+(\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:onds?)?)?|m(?:in(?:utes?)?)?|h(?:ours?)?)?\b",
    )
    .expect("valid recovery delay regex")
});

static RECOVERY_TIMESTAMP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:resets?(?:[_ -]at)?|retry-after)[:\s]+(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)|\d{10,13}\b)",
    )
    .expect("valid recovery timestamp regex")
});

fn effort_index(e: ReasoningEffort) -> usize {
    REASONING_EFFORTS.iter().position(|&x| x == e).unwrap_or(0)
}

fn parse_effort_lower(s: &str) -> Option<ReasoningEffort> {
    match s.to_ascii_lowercase().as_str() {
        "minimal" => Some(ReasoningEffort::Minimal),
        "low" => Some(ReasoningEffort::Low),
        "medium" => Some(ReasoningEffort::Medium),
        "high" => Some(ReasoningEffort::High),
        "xhigh" => Some(ReasoningEffort::Xhigh),
        "max" => Some(ReasoningEffort::Max),
        "ultra" => Some(ReasoningEffort::Ultra),
        "auto" => Some(ReasoningEffort::Auto),
        _ => None,
    }
}

fn supported_efforts_for(model: &DiscoveredModel) -> Option<Vec<ReasoningEffort>> {
    if let Some(supported) = &model.supported_efforts {
        return Some(supported.clone());
    }
    if let Some(variants) = &model.effort_variants {
        let mut keys: Vec<ReasoningEffort> = variants.keys().copied().collect();
        keys.sort_by_key(|e| effort_index(*e));
        return Some(keys);
    }
    None
}

/// Clamp a desired reasoning depth to a model's supported range so the persisted run record always
/// matches the variant the CLI actually launches. Unknown capabilities leave the depth untouched;
/// a locked or fixed-policy model drops it.
pub fn clamp_effort_to_model(
    effort: Option<ReasoningEffort>,
    model: Option<&DiscoveredModel>,
) -> Option<ReasoningEffort> {
    let effort = effort?;
    let Some(model) = model else {
        return Some(effort);
    };
    if model.effort_locked == Some(true) {
        return model.default_effort;
    }
    let Some(supported) = supported_efforts_for(model) else {
        return Some(effort);
    };
    if supported.is_empty() {
        return None;
    }
    if supported.contains(&effort) {
        return Some(effort);
    }
    let desired_idx = effort_index(effort) as isize;
    let mut best = supported[0];
    let mut best_dist = isize::MAX;
    for candidate in supported {
        let dist = (effort_index(candidate) as isize - desired_idx).abs();
        if dist < best_dist {
            best_dist = dist;
            best = candidate;
        }
    }
    Some(best)
}

fn extract_agy_effort_suffix(model: &str) -> Option<ReasoningEffort> {
    let caps = AGY_EFFORT_SUFFIX_RE.captures(model.trim())?;
    parse_effort_lower(caps.get(1)?.as_str())
}

/// Resolve a configured model id that names an AGY-style effort variant (e.g.
/// `gemini-4-hydrogen-low`) back to its family model plus the implied reasoning effort.
pub fn resolve_target_variant(target: &ModelTarget, harnesses: &[HarnessInfo]) -> ModelTarget {
    if let Some(harness_info) = harnesses.iter().find(|h| h.id == target.harness) {
        if let Some(exact) = harness_info.models.iter().find(|m| m.id == target.model) {
            if target.reasoning_effort.is_none() {
                return target.clone();
            }
            let adapted = clamp_effort_to_model(target.reasoning_effort, Some(exact));
            return ModelTarget {
                harness: target.harness,
                model: target.model.clone(),
                reasoning_effort: adapted,
            };
        }

        for family in &harness_info.models {
            let Some(variants) = &family.effort_variants else {
                continue;
            };
            if let Some((&implied, _)) = variants.iter().find(|(_, v)| v.as_str() == target.model) {
                let adapted =
                    clamp_effort_to_model(target.reasoning_effort.or(Some(implied)), Some(family))
                        .or(Some(implied));
                return ModelTarget {
                    harness: target.harness,
                    model: family.id.clone(),
                    reasoning_effort: adapted,
                };
            }
        }
    }

    if target.harness == HarnessId::Agy
        && let Some(suffix_effort) = extract_agy_effort_suffix(&target.model)
    {
        return ModelTarget {
            harness: target.harness,
            model: target.model.clone(),
            reasoning_effort: Some(suffix_effort),
        };
    }

    target.clone()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedVariant {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
}

/// Resolve the concrete effort-suffixed variant id associated with an AGY family model.
pub fn resolve_agy_variant(
    model: &str,
    effort: Option<ReasoningEffort>,
    model_info: Option<&DiscoveredModel>,
) -> ResolvedVariant {
    let suffix_effort = extract_agy_effort_suffix(model);
    let mut resolved_model = model.to_string();
    let mut resolved_effort = effort.filter(|e| AGY_EFFORT_VALUES.contains(e));

    if let Some(variants) = model_info.and_then(|m| m.effort_variants.as_ref()) {
        let target_eff = clamp_effort_to_model(effort, model_info)
            .or_else(|| model_info.and_then(|m| m.default_effort));
        if let Some(te) = target_eff
            && let Some(variant_id) = variants.get(&te)
        {
            resolved_model = variant_id.clone();
            resolved_effort = AGY_EFFORT_VALUES.contains(&te).then_some(te);
        } else if let Some(de) = model_info.and_then(|m| m.default_effort)
            && let Some(variant_id) = variants.get(&de)
        {
            resolved_model = variant_id.clone();
            resolved_effort = AGY_EFFORT_VALUES.contains(&de).then_some(de);
        } else {
            // Deterministic fallback: pick earliest effort in REASONING_EFFORTS order.
            let first = REASONING_EFFORTS
                .iter()
                .find_map(|e| variants.get(e).map(|v| (*e, v)));
            if let Some((eff, variant_id)) = first {
                resolved_model = variant_id.clone();
                resolved_effort = AGY_EFFORT_VALUES.contains(&eff).then_some(eff);
            } else {
                resolved_effort = None;
            }
        }
    } else if model_info.and_then(|m| m.effort_locked) == Some(true) {
        resolved_effort = model_info
            .and_then(|m| m.default_effort)
            .filter(|e| AGY_EFFORT_VALUES.contains(e));
    } else if model_info
        .and_then(|m| m.supported_efforts.as_ref())
        .is_some_and(Vec::is_empty)
    {
        resolved_effort = None;
    } else if let Some(se) = suffix_effort {
        resolved_effort = Some(se);
    }

    ResolvedVariant {
        model: resolved_model,
        reasoning_effort: resolved_effort,
    }
}

/// Stable runtime process identity for warm-worker pooling, slash-command isolation,
/// and provider session bucketing.
pub fn resolve_runtime_identity(harness: &str, model: &str) -> String {
    if harness == "acp"
        && let Some(parsed) = parse_custom_acp_model_id(model)
        && !parsed.agent_id.is_empty()
    {
        return format!("acp::{}", parsed.agent_id);
    }
    harness.to_string()
}

/// Provider-session runtime bucket identifier.
pub fn resolve_session_runtime_bucket(harness: &str, model: &str) -> String {
    if harness == "acp"
        && let Some(parsed) = parse_custom_acp_model_id(model)
        && !parsed.agent_id.is_empty()
    {
        let bare = parsed.model.as_deref().map(str::trim).unwrap_or("");
        if let Some(slash_idx) = bare.find('/')
            && slash_idx > 0
        {
            let provider = bare[..slash_idx].to_ascii_lowercase();
            if ACP_PROVIDER_RE.is_match(&provider) {
                return format!("acp::{}::{provider}", parsed.agent_id);
            }
        }
        return format!("acp::{}", parsed.agent_id);
    }
    harness.to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderSessionScope {
    Lead,
    Review,
}

impl ProviderSessionScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lead => "lead",
            Self::Review => "review",
        }
    }
}

/// Provider-session bucket keys to consult for a target, most preferred first.
pub fn provider_session_bucket_keys(
    scope: ProviderSessionScope,
    target: &ModelTarget,
    harnesses: &[HarnessInfo],
) -> Vec<String> {
    let mut keys = Vec::new();
    let mut push_unique = |k: String| {
        if !keys.contains(&k) {
            keys.push(k);
        }
    };
    let scope_str = scope.as_str();
    let harness_str = target.harness.as_str();
    push_unique(format!(
        "{scope_str}::{}",
        resolve_session_runtime_bucket(harness_str, &target.model)
    ));
    push_unique(format!("{scope_str}::{harness_str}::{}", target.model));

    let family = harnesses
        .iter()
        .find(|h| h.id == target.harness)
        .and_then(|h| h.models.iter().find(|m| m.id == target.model));
    let Some(family) = family else {
        return keys;
    };
    let Some(variants) = family.effort_variants.as_ref() else {
        return keys;
    };
    let launched_model = if target.harness == HarnessId::Agy {
        Some(resolve_agy_variant(&family.id, target.reasoning_effort, Some(family)).model)
    } else {
        target
            .reasoning_effort
            .and_then(|eff| variants.get(&eff).cloned())
    };
    if let Some(launched) = launched_model
        && launched != target.model
    {
        push_unique(format!("{scope_str}::{harness_str}::{launched}"));
    }
    keys
}

pub fn resolve_conversation_target(
    harnesses: &[HarnessInfo],
    runs: &[AgentRunRecord],
    visibility: Option<&HubModelVisibilityConfig>,
) -> ModelTarget {
    for run in runs.iter().rev() {
        if run.rewound == Some(true) || !matches!(run.action, AgentAction::Turn | AgentAction::Plan)
        {
            continue;
        }
        let Some(&harness) = HARNESS_IDS.iter().find(|&&id| id.as_str() == run.harness) else {
            continue;
        };
        let target = ModelTarget {
            harness,
            model: run.model.clone(),
            reasoning_effort: run.reasoning_effort.as_deref().and_then(parse_effort_lower),
        };
        return resolve_target_variant(&target, harnesses);
    }
    if visibility.is_some() {
        for item in harnesses {
            if !item.installed {
                continue;
            }
            if let Some(model) = pick_default_visible_model(item, visibility) {
                return ModelTarget {
                    harness: item.id,
                    model,
                    reasoning_effort: None,
                };
            }
        }
    }
    if let Some(harness) = harnesses
        .iter()
        .find(|item| item.installed && (item.default_model.is_some() || !item.models.is_empty()))
    {
        let model = harness
            .default_model
            .clone()
            .or_else(|| harness.models.first().map(|m| m.id.clone()))
            .unwrap_or_else(|| "default".to_string());
        return ModelTarget {
            harness: harness.id,
            model,
            reasoning_effort: None,
        };
    }
    ModelTarget {
        harness: HarnessId::Codex,
        model: "default".to_string(),
        reasoning_effort: None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RateLimitOrQuotaKind {
    QuotaExhausted,
    RateLimit,
}

fn tail_chars(s: &str, max_chars: usize) -> &str {
    let total = s.chars().count();
    if total <= max_chars {
        return s;
    }
    let skip = total - max_chars;
    match s.char_indices().nth(skip) {
        Some((byte_idx, _)) => &s[byte_idx..],
        None => s,
    }
}

pub fn classify_rate_limit_or_quota_error(
    output: &str,
    exit_code: Option<i32>,
) -> Option<RateLimitOrQuotaKind> {
    if exit_code == Some(0) {
        return None;
    }
    let tail = tail_chars(output, 4096);
    if QUOTA_EXHAUSTED_RE.is_match(tail) {
        return Some(RateLimitOrQuotaKind::QuotaExhausted);
    }
    if RATE_LIMIT_RE.is_match(tail) {
        return Some(RateLimitOrQuotaKind::RateLimit);
    }
    None
}

pub fn detect_rate_limit_or_quota_error(output: &str, exit_code: Option<i32>) -> bool {
    classify_rate_limit_or_quota_error(output, exit_code).is_some()
}

pub fn target_block_reason(
    target: &ModelTarget,
    harnesses: &[HarnessInfo],
    visibility: Option<&HubModelVisibilityConfig>,
    require_listed: bool,
) -> Option<&'static str> {
    let h = harnesses.iter().find(|h| h.id == target.harness);
    let model = h.and_then(|h| h.models.iter().find(|m| m.id == target.model));
    let provider = model.and_then(|m| m.provider.as_deref());
    if !is_model_visible(visibility, target.harness, &target.model, provider) {
        return Some("此节点已禁用目标模型");
    }
    if h.is_none() && harnesses.is_empty() && !require_listed {
        return None;
    }
    let Some(h) = h.filter(|h| h.installed) else {
        return Some("此节点未安装目标引擎");
    };
    let cold_default_allowed =
        h.models.is_empty() && h.default_model.as_deref() == Some(target.model.as_str());
    if model.is_none()
        && !cold_default_allowed
        && (require_listed
            || (!h.models.is_empty() && h.default_model.as_deref() != Some(target.model.as_str())))
    {
        return Some("此节点的模型目录中没有该模型，请刷新后重新选择");
    }
    None
}

#[derive(Debug, Clone, Default)]
pub struct PickEligibleTargetInput<'a> {
    pub current: Option<&'a ModelTarget>,
    pub allowed_targets: Option<&'a [ModelTarget]>,
    pub billing_overrides: Option<&'a BTreeMap<String, RunBillingMode>>,
    pub review_lead: Option<&'a ModelTarget>,
    pub harnesses: &'a [HarnessInfo],
    pub model_visibility: Option<&'a HubModelVisibilityConfig>,
    pub active_cooldowns: Option<&'a [ActiveModelCooldown]>,
    pub pool_cooldowns: Option<&'a BTreeMap<String, i64>>,
    pub now: Option<i64>,
}

/// New tasks preserve catalog order. A changed target for an existing run requires confirmation.
pub fn pick_eligible_target(input: &PickEligibleTargetInput<'_>) -> Option<ModelTarget> {
    let now = input.now.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    });
    let current_pool = input.current.map(|c| {
        resolve_quota_pool(
            c.harness.as_str(),
            &c.model,
            ResolveQuotaPoolOptions::default(),
        )
        .quota_pool
    });

    let is_cooling = |harness_id: &str, model_id: &str| -> bool {
        let model_until = input
            .active_cooldowns
            .and_then(|list| {
                list.iter()
                    .find(|c| c.harness == harness_id && c.model == model_id)
                    .map(|c| c.until)
            })
            .unwrap_or(0);
        if model_until > now {
            return true;
        }
        let pool =
            resolve_quota_pool(harness_id, model_id, ResolveQuotaPoolOptions::default()).quota_pool;
        let pool_until = input
            .pool_cooldowns
            .and_then(|m| m.get(&pool).copied())
            .unwrap_or(0);
        pool_until > now
    };

    struct Candidate {
        target: ModelTarget,
        independent: bool,
        diff_pool: bool,
        tier_score: u8,
    }

    let mut candidates: Vec<Candidate> = Vec::new();

    for h in input.harnesses {
        if !h.installed || is_harness_disabled(input.model_visibility, h.id) {
            continue;
        }
        let preferred_model = if input.model_visibility.is_some() {
            pick_default_visible_model(h, input.model_visibility)
        } else {
            h.default_model
                .clone()
                .or_else(|| h.models.first().map(|m| m.id.clone()))
        };
        let mut model_ids: Vec<String> = Vec::new();
        if let Some(pref) = preferred_model {
            model_ids.push(pref.clone());
            for m in &h.models {
                if m.id != pref {
                    model_ids.push(m.id.clone());
                }
            }
        } else {
            model_ids.extend(h.models.iter().map(|m| m.id.clone()));
        }

        for model_id in model_ids {
            if model_id.is_empty() {
                continue;
            }
            let info = h.models.iter().find(|m| m.id == model_id);
            let target = ModelTarget {
                harness: h.id,
                model: model_id.clone(),
                reasoning_effort: None,
            };
            if target_block_reason(&target, input.harnesses, input.model_visibility, true).is_some()
            {
                continue;
            }
            let billing = resolve_quota_pool(
                h.id.as_str(),
                &model_id,
                ResolveQuotaPoolOptions {
                    billing_overrides: input.billing_overrides,
                    is_free_hint: info.and_then(|i| i.is_free),
                    detected_billing_mode: h.billing_mode,
                },
            );
            if billing.billing_mode == RunBillingMode::Api {
                continue;
            }
            if let Some(cur) = input.current
                && cur.harness == h.id
                && cur.model == model_id
            {
                continue;
            }
            if let Some(allowed) = input.allowed_targets
                && !allowed
                    .iter()
                    .any(|t| t.harness == h.id && t.model == model_id)
            {
                continue;
            }
            if is_cooling(h.id.as_str(), &model_id) {
                continue;
            }
            if input.current.is_none() {
                return Some(target);
            }
            let tier_score = match info.map(|i| i.tier) {
                Some(DiscoveredModelTier::Sota) => 2,
                Some(DiscoveredModelTier::Balanced) => 1,
                _ => 0,
            };
            let independent = input
                .review_lead
                .is_some_and(|lead| h.id != lead.harness || model_id != lead.model);
            let diff_pool = current_pool.as_deref() != Some(billing.quota_pool.as_str());
            candidates.push(Candidate {
                target,
                independent,
                diff_pool,
                tier_score,
            });
            if h.id != HarnessId::Acp
                && (input.review_lead.is_none() || candidates.last().is_some_and(|c| c.independent))
            {
                break;
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.independent
            .cmp(&a.independent)
            .then_with(|| b.diff_pool.cmp(&a.diff_pool))
            .then_with(|| b.tier_score.cmp(&a.tier_score))
    });
    candidates.into_iter().next().map(|c| c.target)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryHint {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_ms: Option<i64>,
}

/// Only provider-reported times are user-visible. Local backoff is not a quota reset.
pub fn recovery_hint(
    raw: &str,
    kind: Option<RateLimitOrQuotaKind>,
    now: i64,
) -> Option<RecoveryHint> {
    let tail = tail_chars(raw, 4096);
    if let Some(kind) = kind {
        let delay_caps = RECOVERY_DELAY_RE.captures(tail);
        let ts_str = RECOVERY_TIMESTAMP_RE
            .captures(tail)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str());

        let until_ms: Option<f64> = if let Some(ts) = ts_str {
            if ts.bytes().all(|b| b.is_ascii_digit()) {
                ts.parse::<f64>()
                    .ok()
                    .map(|n| if ts.len() == 10 { n * 1000.0 } else { n })
            } else {
                DateTime::parse_from_rfc3339(ts)
                    .ok()
                    .map(|dt| dt.timestamp_millis() as f64)
            }
        } else if let Some(caps) = delay_caps {
            let amount = caps.get(1).and_then(|m| m.as_str().parse::<f64>().ok())?;
            let unit = caps.get(2).map(|m| m.as_str().to_ascii_lowercase());
            let factor = match unit.as_deref() {
                Some("ms") => 1.0,
                Some(u) if u.starts_with('m') => 60_000.0,
                Some(u) if u.starts_with('h') => 3_600_000.0,
                _ => 1000.0,
            };
            Some(now as f64 + amount * factor)
        } else {
            None
        };

        let max_window = 366.0 * 86_400_000.0;
        let cooldown_ms = until_ms.and_then(|u| {
            let diff = u - now as f64;
            if diff > 0.0 && diff <= max_window {
                Some(diff.ceil() as i64)
            } else {
                None
            }
        });

        let message = match kind {
            RateLimitOrQuotaKind::QuotaExhausted => {
                let reset_str = match (cooldown_ms, until_ms) {
                    (Some(_), Some(u)) => DateTime::<Utc>::from_timestamp_millis(u as i64)
                        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
                        .unwrap_or_else(|| "未知".to_string()),
                    _ => "未知".to_string(),
                };
                format!("额度已耗尽，重置时间{reset_str}")
            }
            RateLimitOrQuotaKind::RateLimit => match cooldown_ms {
                Some(ms) => format!(
                    "触发模型限流（429），约{} 秒后重试",
                    (ms as f64 / 1000.0).ceil() as i64
                ),
                None => "触发模型限流（429），请稍后重试".to_string(),
            },
        };
        return Some(RecoveryHint {
            message,
            cooldown_ms,
        });
    }

    if AUTH_FAILURE_RE.is_match(tail) {
        return Some(RecoveryHint {
            message: "模型认证失败，请重新登录或恢复连接后重试".to_string(),
            cooldown_ms: None,
        });
    }
    None
}
