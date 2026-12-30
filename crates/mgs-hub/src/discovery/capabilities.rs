//! Model tier classification, effort inference, capability cache indexing, and AGY family aggregation.
//!
//! Mirrors `src/hub/discovery/capabilities.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::types::{
    DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, REASONING_EFFORTS, ReasoningEffort,
};

const EFFORT_ORDER: &[ReasoningEffort] = &[
    ReasoningEffort::Minimal,
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
    ReasoningEffort::Xhigh,
    ReasoningEffort::Max,
    ReasoningEffort::Ultra,
    ReasoningEffort::Auto,
];

const CUSTOM_ACP_DEFAULT_EFFORTS: &[ReasoningEffort] = &[
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
];

pub static REVIEW_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[-_/])(auto-review|code-review|reviewer)(?:$|[-_/])")
        .expect("valid review token regex")
});

static FAST_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[-_/])(flash|fast|small|mini|lite|luna|haiku|free|lightning)(?:$|[-_/])")
        .expect("valid fast token regex")
});

static SOTA_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:^|[-_/])(sol|astra|hydrogen|opus|ultra|pro|max|orchestrator|sonnet|argon)(?:$|[-_/])",
    )
    .expect("valid sota token regex")
});

static CANONICAL_SEP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^a-z0-9.]+").expect("valid canonical sep regex"));

static STRIP_EFFORT_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(.+)-(minimal|low|medium|high|xhigh|max)$").expect("valid suffix regex")
});

static CLEAN_LABEL_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\s*\((minimal|low|medium|high|xhigh|max)\)\s*$")
        .expect("valid clean label suffix regex")
});

pub fn parse_reasoning_effort(raw: &str) -> Option<ReasoningEffort> {
    match raw {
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

pub fn is_reasoning_effort(v: &str) -> bool {
    parse_reasoning_effort(v).is_some()
}

pub fn sort_efforts(efforts: impl IntoIterator<Item = ReasoningEffort>) -> Vec<ReasoningEffort> {
    let uniq: HashSet<ReasoningEffort> = efforts.into_iter().collect();
    let mut out: Vec<ReasoningEffort> = uniq.into_iter().collect();
    out.sort_by_key(|e| {
        EFFORT_ORDER
            .iter()
            .position(|x| x == e)
            .unwrap_or(REASONING_EFFORTS.len())
    });
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilityMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_legacy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
}

pub fn classify_tier(model_id: &str) -> DiscoveredModelTier {
    let lower = model_id.trim().to_ascii_lowercase();
    if REVIEW_TOKEN_RE.is_match(&lower) {
        return DiscoveredModelTier::Review;
    }
    if lower == "fast" || FAST_TOKEN_RE.is_match(&lower) {
        return DiscoveredModelTier::Fast;
    }
    if SOTA_TOKEN_RE.is_match(&lower) {
        return DiscoveredModelTier::Sota;
    }
    DiscoveredModelTier::Balanced
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawModelSpec {
    pub id: String,
    pub label: Option<String>,
    pub provider: Option<String>,
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    pub default_effort: Option<ReasoningEffort>,
    pub context_window: Option<u64>,
    pub is_legacy: Option<bool>,
    pub priority: Option<i64>,
    pub effort_locked: Option<bool>,
    pub effort_variants: Option<HashMap<ReasoningEffort, String>>,
}

fn canonical_model_key(raw_id: &str) -> String {
    let trimmed = raw_id.trim().to_ascii_lowercase();
    let bare = match trimmed.find('/') {
        Some(idx) => &trimmed[idx + 1..],
        None => &trimmed,
    };
    CANONICAL_SEP_RE
        .replace_all(bare, "-")
        .trim_matches('-')
        .to_string()
}

fn strip_effort_suffix(id: &str) -> (String, Option<ReasoningEffort>) {
    let trimmed = id.trim();
    let Some(caps) = STRIP_EFFORT_SUFFIX_RE.captures(trimmed) else {
        return (trimmed.to_string(), None);
    };
    let eff_str = caps
        .get(2)
        .map(|m| m.as_str().to_ascii_lowercase())
        .unwrap_or_default();
    match parse_reasoning_effort(&eff_str) {
        Some(eff) => (
            caps.get(1)
                .map(|m| m.as_str())
                .unwrap_or(trimmed)
                .to_string(),
            Some(eff),
        ),
        None => (trimmed.to_string(), None),
    }
}

pub type CapabilityIndex = HashMap<String, ModelCapabilityMeta>;

pub fn create_capability_index() -> CapabilityIndex {
    HashMap::new()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InferredEffortSpec {
    pub supported_efforts: Vec<ReasoningEffort>,
    pub default_effort: Option<ReasoningEffort>,
    pub effort_locked: Option<bool>,
}

/// Infers vendor/model-family reasoning effort tiers for models without explicit CLI capability metadata.
pub fn infer_vendor_model_effort_spec(
    model_id: &str,
    _provider: Option<&str>,
) -> Option<InferredEffortSpec> {
    static CLAUDE_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^claude(?:[-_.]|$)").unwrap());
    static CLAUDE_3_LEGACY_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^claude-3(?:[.-]0|[.-]5)?-(?:opus|sonnet|haiku)\b").unwrap());
    static CLAUDE_OPUS_NEW_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^claude-opus-(?:4[.-][6-9]|[5-9])").unwrap());
    static GPT_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:gpt|chatgpt|codex|o[134])(?:[-_.]|$)").unwrap());
    static GPT_LEGACY_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:gpt-3\.5|gpt-4(?:o|[-.]1|-turbo)?(?:[-_.]|$)|chatgpt-4o)").unwrap()
    });
    static O_SERIES_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^o[134](?:[-_.]|$)").unwrap());
    static GPT_FRONTIER_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:gpt-6|gpt-5\.[2-9]|gpt-5-codex|codex)").unwrap());
    static GEMINI_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^gemini(?:[-_.]|$|\d)").unwrap());
    static GEMINI_LEGACY_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^gemini-(?:1\.|2\.0)").unwrap());
    static DEEPSEEK_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^deepseek(?:[-_.]|$)").unwrap());
    static DEEPSEEK_REASONER_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"deepseek-(?:r\d|reasoner|v4-pro)").unwrap());
    static DEEPSEEK_NON_REASONER_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"deepseek-(?:chat|v2|v3)(?:$|([-_.])(.*))").unwrap());
    static QWEN_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:qwen|qwq)").unwrap());
    static QWEN_LEGACY_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^qwen-?2(?:\.5)?(?:[-_.]|$)").unwrap());
    static OTHER_REASONING_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^(?:glm-?(?:4\.[5-9]|[5-9])|zai-glm|kimi-?k[2-9]|moonshot|minimax-?m[1-9]|grok-(?:3-mini|[4-9])|step-?[3-9])",
        )
        .unwrap()
    });
    static OLD_OPEN_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:llama-?[23]|codellama|mistral-7b|mixtral|glm-?4(?:\.0)?(?:$|[-_.]))")
            .unwrap()
    });

    let trimmed = model_id.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return None;
    }
    let bare = match trimmed.rfind('/') {
        Some(idx) => trimmed[idx + 1..].trim(),
        None => trimmed,
    };
    if bare.is_empty() || bare.eq_ignore_ascii_case("default") {
        return None;
    }

    let (_, suffix_effort) = strip_effort_suffix(bare);
    if let Some(eff) = suffix_effort {
        return Some(InferredEffortSpec {
            supported_efforts: vec![eff],
            default_effort: Some(eff),
            effort_locked: Some(true),
        });
    }

    let lower = bare.to_ascii_lowercase();

    if CLAUDE_PREFIX_RE.is_match(&lower) {
        if CLAUDE_3_LEGACY_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: Vec::new(),
                default_effort: None,
                effort_locked: None,
            });
        }
        if CLAUDE_OPUS_NEW_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                    ReasoningEffort::Xhigh,
                    ReasoningEffort::Max,
                ],
                default_effort: Some(ReasoningEffort::High),
                effort_locked: None,
            });
        }
        if lower.starts_with("claude-haiku-") {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ],
                default_effort: Some(ReasoningEffort::Medium),
                effort_locked: None,
            });
        }
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
                ReasoningEffort::Max,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if GPT_PREFIX_RE.is_match(&lower) {
        if GPT_LEGACY_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: Vec::new(),
                default_effort: None,
                effort_locked: None,
            });
        }
        if O_SERIES_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ],
                default_effort: Some(ReasoningEffort::Medium),
                effort_locked: None,
            });
        }
        if GPT_FRONTIER_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                    ReasoningEffort::Xhigh,
                ],
                default_effort: Some(ReasoningEffort::Medium),
                effort_locked: None,
            });
        }
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Minimal,
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if GEMINI_PREFIX_RE.is_match(&lower) {
        if GEMINI_LEGACY_RE.is_match(&lower) && !lower.contains("thinking") {
            return Some(InferredEffortSpec {
                supported_efforts: Vec::new(),
                default_effort: None,
                effort_locked: None,
            });
        }
        if lower.contains("orchestrator") {
            return Some(InferredEffortSpec {
                supported_efforts: Vec::new(),
                default_effort: None,
                effort_locked: None,
            });
        }
        if lower.contains("hydrogen") || lower.contains("ultra") {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                    ReasoningEffort::Xhigh,
                ],
                default_effort: Some(ReasoningEffort::High),
                effort_locked: None,
            });
        }
        if lower.contains("flash") {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Minimal,
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ],
                default_effort: Some(ReasoningEffort::Medium),
                effort_locked: None,
            });
        }
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if DEEPSEEK_PREFIX_RE.is_match(&lower) {
        if DEEPSEEK_REASONER_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ],
                default_effort: Some(ReasoningEffort::High),
                effort_locked: None,
            });
        }
        if let Some(caps) = DEEPSEEK_NON_REASONER_RE.captures(&lower) {
            let after_sep = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            if !after_sep.starts_with("reasoner") {
                return Some(InferredEffortSpec {
                    supported_efforts: Vec::new(),
                    default_effort: None,
                    effort_locked: None,
                });
            }
        }
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if QWEN_PREFIX_RE.is_match(&lower) {
        if QWEN_LEGACY_RE.is_match(&lower) {
            return Some(InferredEffortSpec {
                supported_efforts: Vec::new(),
                default_effort: None,
                effort_locked: None,
            });
        }
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if OTHER_REASONING_RE.is_match(&lower) {
        return Some(InferredEffortSpec {
            supported_efforts: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
            ],
            default_effort: Some(ReasoningEffort::Medium),
            effort_locked: None,
        });
    }

    if OLD_OPEN_RE.is_match(&lower) {
        return Some(InferredEffortSpec {
            supported_efforts: Vec::new(),
            default_effort: None,
            effort_locked: None,
        });
    }

    None
}

#[derive(Debug, Clone, Default)]
pub struct CustomAcpEffortOverride<'a> {
    pub supported_efforts: Option<&'a [ReasoningEffort]>,
    pub default_effort: Option<ReasoningEffort>,
    pub effort_locked: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct CustomAcpAgentEffortDefaults<'a> {
    pub supported_efforts: Option<&'a [ReasoningEffort]>,
    pub default_effort: Option<ReasoningEffort>,
}

pub struct ResolveCustomAcpModelEffortInput<'a> {
    pub bare_model: &'a str,
    pub agent_id: &'a str,
    pub model_override: Option<CustomAcpEffortOverride<'a>>,
    pub agent_defaults: Option<CustomAcpAgentEffortDefaults<'a>>,
    pub cap_index: Option<&'a CapabilityIndex>,
}

pub fn resolve_custom_acp_model_effort(
    input: &ResolveCustomAcpModelEffortInput<'_>,
) -> InferredEffortSpec {
    // 1. Explicit per-model override in acp.json
    if let Some(ov) = &input.model_override {
        let efforts = ov
            .supported_efforts
            .map(|list| sort_efforts(list.iter().copied()));
        if ov.effort_locked == Some(true) {
            let locked = ov
                .default_effort
                .or_else(|| efforts.as_ref().and_then(|e| e.first().copied()));
            return InferredEffortSpec {
                supported_efforts: locked.into_iter().collect(),
                default_effort: locked,
                effort_locked: Some(true),
            };
        }
        if let Some(efforts) = efforts {
            let def = ov.default_effort.filter(|d| efforts.contains(d));
            return InferredEffortSpec {
                supported_efforts: efforts,
                default_effort: def,
                effort_locked: None,
            };
        }
    }

    // 2. Explicit agent-level supportedEfforts in acp.json
    if let Some(agent_effs) = input
        .agent_defaults
        .as_ref()
        .and_then(|d| d.supported_efforts)
    {
        let efforts = sort_efforts(agent_effs.iter().copied());
        let def = input
            .model_override
            .as_ref()
            .and_then(|o| o.default_effort)
            .filter(|d| efforts.contains(d))
            .or_else(|| {
                input
                    .agent_defaults
                    .as_ref()
                    .and_then(|d| d.default_effort)
                    .filter(|d| efforts.contains(d))
            });
        return InferredEffortSpec {
            supported_efforts: efforts,
            default_effort: def,
            effort_locked: None,
        };
    }

    // 3. Local capability cache match
    if let Some(cap_index) = input.cap_index
        && let Some(meta) = lookup_capability(cap_index, input.bare_model)
        && let Some(meta_effs) = &meta.supported_efforts
    {
        let efforts = sort_efforts(meta_effs.iter().copied());
        let def = input
            .model_override
            .as_ref()
            .and_then(|o| o.default_effort)
            .filter(|d| efforts.contains(d))
            .or_else(|| meta.default_effort.filter(|d| efforts.contains(d)));
        return InferredEffortSpec {
            supported_efforts: efforts,
            default_effort: def,
            effort_locked: None,
        };
    }

    // 4. Automatic vendor / model-family effort inference
    if let Some(mut inferred) =
        infer_vendor_model_effort_spec(input.bare_model, Some(input.agent_id))
    {
        let def = input
            .model_override
            .as_ref()
            .and_then(|o| o.default_effort)
            .filter(|d| inferred.supported_efforts.contains(d))
            .or_else(|| {
                input
                    .agent_defaults
                    .as_ref()
                    .and_then(|d| d.default_effort)
                    .filter(|d| inferred.supported_efforts.contains(d))
            })
            .or(inferred.default_effort);
        inferred.default_effort = def;
        return inferred;
    }

    // 5. Sensible 3-tier default for unrecognized / generic "default" custom ACP models
    let def = input
        .model_override
        .as_ref()
        .and_then(|o| o.default_effort)
        .filter(|d| CUSTOM_ACP_DEFAULT_EFFORTS.contains(d))
        .or_else(|| {
            input
                .agent_defaults
                .as_ref()
                .and_then(|d| d.default_effort)
                .filter(|d| CUSTOM_ACP_DEFAULT_EFFORTS.contains(d))
        });
    InferredEffortSpec {
        supported_efforts: CUSTOM_ACP_DEFAULT_EFFORTS.to_vec(),
        default_effort: def,
        effort_locked: None,
    }
}

fn lookup_capability<'a>(
    index: &'a CapabilityIndex,
    model_id: &str,
) -> Option<&'a ModelCapabilityMeta> {
    let clean = model_id.trim();
    let bare_lower = match clean.find('/') {
        Some(idx) if idx > 0 => clean[idx + 1..].to_ascii_lowercase(),
        _ => clean.to_ascii_lowercase(),
    };
    let canonical = canonical_model_key(clean);
    let (base_id, _) = strip_effort_suffix(clean);
    let stripped_canonical = canonical_model_key(&base_id);
    index
        .get(&bare_lower)
        .or_else(|| index.get(&canonical))
        .or_else(|| index.get(&stripped_canonical))
}

fn merge_capability(
    mut spec: RawModelSpec,
    index: &CapabilityIndex,
    preferred_provider: Option<&str>,
) -> RawModelSpec {
    let Some(meta) = lookup_capability(index, &spec.id) else {
        return spec;
    };
    let is_codex = spec.provider.as_deref().or(preferred_provider) == Some("openai-codex");
    if spec.supported_efforts.is_none() && is_codex {
        spec.supported_efforts = meta.supported_efforts.clone();
    }
    if spec.default_effort.is_none() && is_codex {
        spec.default_effort = meta.default_effort;
    }
    if spec.context_window.is_none() {
        spec.context_window = meta.context_window.filter(|&w| w > 0);
    }
    if spec.is_legacy.is_none() && meta.is_legacy == Some(true) {
        spec.is_legacy = Some(true);
    }
    if spec.priority.is_none() && is_codex {
        spec.priority = meta.priority;
    }
    spec
}

pub fn merge_models(
    detected: Vec<RawModelSpec>,
    source: DiscoveredModelSource,
    cap_index: Option<&CapabilityIndex>,
    preferred_provider: Option<&str>,
) -> Vec<DiscoveredModel> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for mut raw_spec in detected {
        let clean = raw_spec.id.trim().to_string();
        if clean.is_empty() || !seen.insert(clean.clone()) {
            continue;
        }
        raw_spec.id = clean.clone();
        let spec = match cap_index {
            Some(idx) => merge_capability(raw_spec, idx, preferred_provider),
            None => raw_spec,
        };
        out.push(DiscoveredModel {
            id: clean.clone(),
            label: spec.label,
            provider: spec.provider,
            tier: classify_tier(&clean),
            source,
            supported_efforts: spec.supported_efforts,
            default_effort: spec.default_effort,
            intelligence: None,
            cost: None,
            context_window: spec.context_window,
            is_free: None,
            is_legacy: (spec.is_legacy == Some(true)).then_some(true),
            priority: spec.priority,
            effort_locked: (spec.effort_locked == Some(true)).then_some(true),
            effort_variants: spec.effort_variants,
        });
    }
    out
}

/// Aggregates AGY effort-suffixed variant IDs (e.g. `gemini-4-hydrogen-high`) into
/// a single logical family model (`gemini-4-hydrogen`) when multiple variants exist,
/// while locking single-variant models and leaving fixed-policy models with no effort selector.
pub fn normalize_agy_models(specs: Vec<RawModelSpec>) -> Vec<RawModelSpec> {
    struct Entry {
        raw: RawModelSpec,
        effort: Option<ReasoningEffort>,
    }
    let mut groups: HashMap<String, Vec<Entry>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for spec in specs {
        let (base_id, effort) = strip_effort_suffix(&spec.id);
        let group_key = if effort.is_some() {
            base_id
        } else {
            spec.id.clone()
        };
        if !groups.contains_key(&group_key) {
            order.push(group_key.clone());
        }
        groups
            .entry(group_key)
            .or_default()
            .push(Entry { raw: spec, effort });
    }

    let mut out = Vec::new();
    for group_key in order {
        let entries = groups.remove(&group_key).unwrap_or_default();
        let effort_entries: Vec<(&RawModelSpec, ReasoningEffort)> = entries
            .iter()
            .filter_map(|e| e.effort.map(|eff| (&e.raw, eff)))
            .collect();

        if effort_entries.len() >= 2 {
            let mut variants: HashMap<ReasoningEffort, String> = HashMap::new();
            for &(raw, eff) in &effort_entries {
                variants.entry(eff).or_insert_with(|| raw.id.clone());
            }
            let supported_efforts = sort_efforts(variants.keys().copied());
            let clean_label = effort_entries
                .first()
                .and_then(|(r, _)| r.label.as_deref())
                .map(|l| CLEAN_LABEL_SUFFIX_RE.replace(l, "").trim().to_string())
                .filter(|s| !s.is_empty());
            let default_effort = if (group_key.contains("hydrogen") || group_key.contains("opus"))
                && supported_efforts.contains(&ReasoningEffort::High)
            {
                ReasoningEffort::High
            } else if supported_efforts.contains(&ReasoningEffort::Medium) {
                ReasoningEffort::Medium
            } else {
                supported_efforts[0]
            };
            out.push(RawModelSpec {
                id: group_key,
                label: clean_label,
                provider: Some("google-antigravity".to_string()),
                supported_efforts: Some(supported_efforts),
                default_effort: Some(default_effort),
                effort_variants: Some(variants),
                ..Default::default()
            });
        } else if effort_entries.len() == 1 {
            let (only_raw, eff) = effort_entries[0];
            let mut next = only_raw.clone();
            next.provider = Some("google-antigravity".to_string());
            next.supported_efforts = Some(vec![eff]);
            next.default_effort = Some(eff);
            next.effort_locked = Some(true);
            out.push(next);
        } else if let Some(single_entry) = entries.into_iter().next() {
            let single = single_entry.raw;
            let inferred = if single.supported_efforts.is_some() {
                None
            } else if single.id.to_ascii_lowercase().contains("orchestrator") {
                Some(InferredEffortSpec {
                    supported_efforts: Vec::new(),
                    default_effort: None,
                    effort_locked: None,
                })
            } else {
                infer_vendor_model_effort_spec(&single.id, None)
            };
            let effective_efforts = single
                .supported_efforts
                .or_else(|| inferred.as_ref().map(|i| i.supported_efforts.clone()));
            let effective_default = single
                .default_effort
                .or_else(|| inferred.as_ref().and_then(|i| i.default_effort));
            out.push(RawModelSpec {
                provider: Some("google-antigravity".to_string()),
                supported_efforts: effective_efforts,
                default_effort: effective_default,
                ..single
            });
        }
    }
    out
}

pub fn enrich_codex_index(index: &mut CapabilityIndex, codex_models: &[RawModelSpec]) {
    for m in codex_models {
        let meta = ModelCapabilityMeta {
            priority: m.priority,
            context_window: m.context_window,
            is_legacy: (m.is_legacy == Some(true)).then_some(true),
            supported_efforts: m.supported_efforts.clone(),
            default_effort: m.default_effort,
        };
        index.insert(m.id.trim().to_ascii_lowercase(), meta.clone());
        index.insert(canonical_model_key(&m.id), meta);
    }
}
