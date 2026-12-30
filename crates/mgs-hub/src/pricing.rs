//! Quota pool resolution, built-in/catalog/override model pricing, run cost calculation,
//! and CJK-aware token estimation.
//!
//! Mirrors `src/hub/pricing.ts`.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use mgs_protocol::{RunBillingMode, RunCostSource, RunCostSummary, RunCurrency, RunTokenUsage};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::types::{HarnessInfo, HubObservabilityConfig, ModelPriceOverride};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPoolResolution {
    pub quota_pool: String,
    pub billing_mode: RunBillingMode,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelPriceSource {
    Override,
    Catalog,
    Builtin,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedModelPriceSpec {
    /// USD per 1M input tokens.
    pub input: f64,
    /// USD per 1M output/reasoning tokens.
    pub output: f64,
    /// USD per 1M cached input read tokens.
    pub cache_read: f64,
    /// USD per 1M cache creation/write tokens.
    pub cache_write: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    pub source: ModelPriceSource,
}

pub const QUOTA_POOL_LABELS: &[(&str, &str)] = &[
    ("openai-codex", "ChatGPT Plus (Codex)"),
    ("google-antigravity", "Antigravity 订阅"),
    ("deepseek", "DeepSeek API"),
    ("openai", "OpenAI API"),
    ("anthropic", "Anthropic API"),
    ("moonshot", "Moonshot API"),
    ("zai", "Z.ai / GLM API"),
    ("minimax", "MiniMax API"),
    ("minimax-cn", "MiniMax CN API"),
];

struct BuiltinModelPriceRule {
    pattern: Regex,
    input: f64,
    output: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    context_window: u64,
}

static FREE_MODEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)-free(?::|$)").expect("valid free model regex"));

type BuiltinRuleTuple<'a> = (&'a str, f64, f64, Option<f64>, Option<f64>, u64);

static BUILTIN_MODEL_PRICING: LazyLock<Vec<BuiltinModelPriceRule>> = LazyLock::new(|| {
    let rules: &[BuiltinRuleTuple<'_>] = &[
        (
            r"(?i)gpt-6\.2-astra|gpt-6-astra",
            2.5,
            15.0,
            Some(0.25),
            None,
            400_000,
        ),
        (
            r"(?i)gpt-6\.2-sol|gpt-6\.1-sol|gpt-6-sol",
            1.75,
            14.0,
            Some(0.175),
            None,
            400_000,
        ),
        (
            r"(?i)gpt-6\.1-terra|gpt-6-luna|gpt-5\.6",
            0.5,
            3.0,
            Some(0.05),
            None,
            256_000,
        ),
        (
            r"(?i)codex-auto-review",
            1.75,
            14.0,
            Some(0.175),
            None,
            400_000,
        ),
        (
            r"(?i)claude-opus-(?:4[.-][6-9]|[5-9])",
            15.0,
            75.0,
            Some(1.5),
            Some(18.75),
            1_000_000,
        ),
        (
            r"(?i)claude-sonnet-(?:4[.-][5-9]|[5-9])",
            3.0,
            15.0,
            Some(0.3),
            Some(3.75),
            1_000_000,
        ),
        (
            r"(?i)claude-opus",
            15.0,
            75.0,
            Some(1.5),
            Some(18.75),
            200_000,
        ),
        (
            r"(?i)claude-sonnet",
            3.0,
            15.0,
            Some(0.3),
            Some(3.75),
            200_000,
        ),
        (
            r"(?i)claude-haiku",
            0.8,
            4.0,
            Some(0.08),
            Some(1.0),
            200_000,
        ),
        (
            r"(?i)gemini-4-hydrogen|gemini-4-carbon|gemini-pro-orchestrator",
            2.0,
            12.0,
            Some(0.2),
            None,
            1_000_000,
        ),
        (
            r"(?i)gemini-4-neon|gemini-4-argon|gemini-4-pro",
            1.25,
            10.0,
            Some(0.125),
            None,
            1_000_000,
        ),
        (
            r"(?i)gemini-4-flash|gemini-3\.8-flash|gemini-.*flash",
            0.15,
            0.6,
            Some(0.015),
            None,
            1_000_000,
        ),
        (
            r"(?i)deepseek-v4-pro|deepseek-r",
            0.55,
            2.19,
            Some(0.055),
            None,
            128_000,
        ),
        (
            r"(?i)deepseek-v4|deepseek-flash|deepseek-chat",
            0.27,
            1.1,
            Some(0.027),
            None,
            128_000,
        ),
        (
            r"(?i)qwen4-max|qwen3\.8-max",
            1.2,
            4.8,
            Some(0.12),
            None,
            256_000,
        ),
        (
            r"(?i)qwen3\.8-flash|qwen.*flash",
            0.15,
            0.6,
            Some(0.015),
            None,
            256_000,
        ),
        (r"(?i)kimi-k3|kimi-k2", 0.6, 2.5, Some(0.06), None, 256_000),
        (r"(?i)glm-5\.3-flash", 0.12, 0.5, Some(0.012), None, 200_000),
        (r"(?i)glm-5", 0.5, 2.0, Some(0.05), None, 200_000),
        (r"(?i)minimax", 0.2, 0.8, Some(0.02), None, 200_000),
        (r"(?i)step-5", 0.8, 3.2, Some(0.08), None, 200_000),
    ];
    rules
        .iter()
        .map(
            |&(pat, input, output, cache_read, cache_write, context_window)| {
                BuiltinModelPriceRule {
                    pattern: Regex::new(pat).expect("valid builtin pricing regex"),
                    input,
                    output,
                    cache_read,
                    cache_write,
                    context_window,
                }
            },
        )
        .collect()
});

pub fn format_quota_pool_label(quota_pool: &str) -> String {
    QUOTA_POOL_LABELS
        .iter()
        .find_map(|&(k, v)| (k == quota_pool).then(|| v.to_string()))
        .unwrap_or_else(|| quota_pool.to_string())
}

fn normalize_provider_pool(raw_provider: &str) -> String {
    let lower = raw_provider.trim().to_ascii_lowercase();
    match lower.as_str() {
        "codex" | "openai-codex" => "openai-codex".to_string(),
        "google-antigravity" | "antigravity" | "agy" => "google-antigravity".to_string(),
        "" => "unknown".to_string(),
        _ => lower,
    }
}

fn default_billing_for_pool(
    model: &str,
    is_free_hint: bool,
    detected_billing_mode: Option<RunBillingMode>,
) -> RunBillingMode {
    if is_free_hint || FREE_MODEL_RE.is_match(model.trim()) {
        return RunBillingMode::Free;
    }
    detected_billing_mode.unwrap_or(RunBillingMode::Api)
}

#[derive(Debug, Clone, Default)]
pub struct ResolveQuotaPoolOptions<'a> {
    pub billing_overrides: Option<&'a BTreeMap<String, RunBillingMode>>,
    pub is_free_hint: Option<bool>,
    pub detected_billing_mode: Option<RunBillingMode>,
}

/// Resolves the underlying provider quota pool and billing mode for a run.
/// Defaults fail-closed to `RunBillingMode::Api` unless subscription/free is positively verified
/// or explicitly overridden.
pub fn resolve_quota_pool(
    harness: &str,
    model: &str,
    options: ResolveQuotaPoolOptions<'_>,
) -> QuotaPoolResolution {
    let h = harness.trim().to_ascii_lowercase();
    let m = model.trim();
    let prefix = match m.find('/') {
        Some(idx) if idx > 0 => &m[..idx],
        _ => "",
    };
    let is_free_model = options.is_free_hint.unwrap_or(false) || FREE_MODEL_RE.is_match(m);

    let quota_pool = if h == "codex" {
        "openai-codex".to_string()
    } else if h == "agy" {
        "google-antigravity".to_string()
    } else if !prefix.is_empty() {
        normalize_provider_pool(prefix)
    } else if !h.is_empty() {
        h.clone()
    } else {
        "unknown".to_string()
    };

    let override_mode = options
        .billing_overrides
        .and_then(|map| map.get(&quota_pool).or_else(|| map.get(&h)).copied());
    let billing_mode = override_mode.unwrap_or_else(|| {
        default_billing_for_pool(m, is_free_model, options.detected_billing_mode)
    });

    let label = format_quota_pool_label(&quota_pool);
    QuotaPoolResolution {
        quota_pool,
        billing_mode,
        label,
    }
}

fn find_pricing_override<'a>(
    harness: &str,
    model: &str,
    quota_pool: &str,
    overrides: Option<&'a BTreeMap<String, ModelPriceOverride>>,
) -> Option<&'a ModelPriceOverride> {
    let overrides = overrides?;
    let short_model = match model.find('/') {
        Some(idx) if idx > 0 => &model[idx + 1..],
        _ => model,
    };
    overrides
        .get(&format!("{quota_pool}::{model}"))
        .or_else(|| overrides.get(&format!("{quota_pool}::{short_model}")))
        .or_else(|| overrides.get(&format!("{harness}::{model}")))
        .or_else(|| overrides.get(model))
        .or_else(|| overrides.get(short_model))
        .or_else(|| overrides.get(quota_pool))
}

fn round_4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

pub fn resolve_model_spec(
    harness: &str,
    model: &str,
    harnesses_catalog: &[HarnessInfo],
    observability: Option<&HubObservabilityConfig>,
) -> ResolvedModelPriceSpec {
    let h_info = harnesses_catalog.iter().find(|h| h.id.as_str() == harness);
    let quota = resolve_quota_pool(
        harness,
        model,
        ResolveQuotaPoolOptions {
            billing_overrides: observability.and_then(|o| o.billing_overrides.as_ref()),
            is_free_hint: None,
            detected_billing_mode: h_info.and_then(|h| h.billing_mode),
        },
    );
    let m_info = h_info.and_then(|h| {
        h.models.iter().find(|m| m.id == model).or_else(|| {
            h.models.iter().find(|m| {
                m.effort_variants
                    .as_ref()
                    .is_some_and(|variants| variants.values().any(|v| v == model))
            })
        })
    });

    let builtin = BUILTIN_MODEL_PRICING
        .iter()
        .find(|r| r.pattern.is_match(model));

    if let Some(ov) = find_pricing_override(
        harness,
        model,
        &quota.quota_pool,
        observability.and_then(|o| o.pricing_overrides.as_ref()),
    ) {
        return ResolvedModelPriceSpec {
            input: ov.input,
            output: ov.output,
            cache_read: ov.cache_read.unwrap_or_else(|| round_4(ov.input * 0.1)),
            cache_write: ov.cache_write.unwrap_or_else(|| round_4(ov.input * 1.25)),
            context_window: ov
                .context_window
                .or_else(|| m_info.and_then(|m| m.context_window))
                .or_else(|| builtin.map(|b| b.context_window)),
            source: ModelPriceSource::Override,
        };
    }

    if let Some(cost) = m_info.and_then(|m| m.cost.as_ref())
        && (cost.input > 0.0 || cost.output > 0.0)
    {
        return ResolvedModelPriceSpec {
            input: cost.input,
            output: cost.output,
            cache_read: cost.cache_read.unwrap_or_else(|| round_4(cost.input * 0.1)),
            cache_write: cost
                .cache_write
                .unwrap_or_else(|| round_4(cost.input * 1.25)),
            context_window: m_info
                .and_then(|m| m.context_window)
                .or_else(|| builtin.map(|b| b.context_window)),
            source: ModelPriceSource::Catalog,
        };
    }

    if quota.billing_mode == RunBillingMode::Free {
        return ResolvedModelPriceSpec {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: 0.0,
            context_window: m_info
                .and_then(|m| m.context_window)
                .or_else(|| builtin.map(|b| b.context_window)),
            source: ModelPriceSource::Builtin,
        };
    }

    if let Some(b) = builtin {
        return ResolvedModelPriceSpec {
            input: b.input,
            output: b.output,
            cache_read: b.cache_read.unwrap_or_else(|| round_4(b.input * 0.1)),
            cache_write: b.cache_write.unwrap_or_else(|| round_4(b.input * 1.25)),
            context_window: m_info
                .and_then(|m| m.context_window)
                .or(Some(b.context_window)),
            source: ModelPriceSource::Builtin,
        };
    }

    ResolvedModelPriceSpec {
        input: 0.0,
        output: 0.0,
        cache_read: 0.0,
        cache_write: 0.0,
        context_window: m_info.and_then(|m| m.context_window),
        source: ModelPriceSource::Fallback,
    }
}

pub fn compute_run_cost(
    usage: Option<&RunTokenUsage>,
    spec: &ResolvedModelPriceSpec,
    billing_mode: RunBillingMode,
    quota_pool: &str,
    reported_cost_usd: Option<f64>,
) -> RunCostSummary {
    if billing_mode == RunBillingMode::Free {
        return RunCostSummary {
            api_cost_usd: 0.0,
            equivalent_cost_usd: 0.0,
            billing_mode,
            cost_source: RunCostSource::Free,
            quota_pool: quota_pool.to_string(),
            currency: RunCurrency::Usd,
        };
    }

    let valid_reported = reported_cost_usd.filter(|v| v.is_finite() && *v >= 0.0);
    let mut raw_cost = valid_reported.unwrap_or(0.0);
    let mut cost_source = if valid_reported.is_some() {
        RunCostSource::Reported
    } else {
        RunCostSource::Unknown
    };

    if valid_reported.is_none()
        && spec.source != ModelPriceSource::Fallback
        && let Some(u) = usage
    {
        let uncached_in = u.uncached_input_tokens as f64;
        let cache_read = u.cache_read_tokens as f64;
        let cache_write = u.cache_write_tokens as f64;
        let out_all = (u.output_tokens.saturating_add(u.reasoning_tokens)) as f64;
        raw_cost = (uncached_in * spec.input
            + cache_read * spec.cache_read
            + cache_write * spec.cache_write
            + out_all * spec.output)
            / 1_000_000.0;
        cost_source = RunCostSource::Estimated;
    }

    let rounded = (raw_cost * 1_000_000.0).round() / 1_000_000.0;
    RunCostSummary {
        api_cost_usd: if billing_mode == RunBillingMode::Api {
            rounded
        } else {
            0.0
        },
        equivalent_cost_usd: rounded,
        billing_mode,
        cost_source,
        quota_pool: quota_pool.to_string(),
        currency: RunCurrency::Usd,
    }
}

/// Fast CJK-aware token count estimator for handoff budgets and tool payload inflation analysis.
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    // Count UTF-16 code units matching JS `text.length` / `charCodeAt` semantics.
    let mut cjk = 0usize;
    let mut total_units = 0usize;
    for unit in text.encode_utf16() {
        total_units += 1;
        if (0x4e00..=0x9fff).contains(&unit)
            || (0x3400..=0x4dbf).contains(&unit)
            || (0x3040..=0x30ff).contains(&unit)
            || (0xac00..=0xd7af).contains(&unit)
        {
            cjk += 1;
        }
    }
    let non_cjk = total_units - cjk;
    let est = (cjk as f64 * 0.72 + non_cjk as f64 * 0.26).ceil() as usize;
    est.max(1)
}
