//! Model visibility normalization, sub-provider extraction, filtering, and default picking.
//!
//! Mirrors `src/hub/model_visibility.ts`.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::types::{
    DiscoveredModel, HARNESS_IDS, HarnessId, HarnessInfo, HarnessModelVisibilityMode,
    HarnessVisibilityRule, HubModelVisibilityConfig,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelVisibilityStatus {
    Visible,
    HarnessDisabled,
    ProviderDisabled,
    ModelHidden,
}

fn normalize_string_list_value(
    raw: Option<&Value>,
    max_items: usize,
    max_len: usize,
) -> Vec<String> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            continue;
        };
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.len() > max_len || !seen.insert(trimmed.to_string()) {
            continue;
        }
        out.push(trimmed.to_string());
        if out.len() >= max_items {
            break;
        }
    }
    out
}

fn normalize_string_slice(raw: &[String], max_items: usize, max_len: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for s in raw {
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.len() > max_len || !seen.insert(trimmed.to_string()) {
            continue;
        }
        out.push(trimmed.to_string());
        if out.len() >= max_items {
            break;
        }
    }
    out
}

pub fn normalize_harness_visibility_rule_value(raw: &Value) -> Option<HarnessVisibilityRule> {
    let obj = raw.as_object()?;
    let disabled = obj.get("disabled").and_then(Value::as_bool) == Some(true);
    let disabled_providers = normalize_string_list_value(obj.get("disabledProviders"), 200, 120);
    let mode = if obj.get("mode").and_then(Value::as_str) == Some("allowlist") {
        Some(HarnessModelVisibilityMode::Allowlist)
    } else {
        None
    };
    let allowed_models = if mode == Some(HarnessModelVisibilityMode::Allowlist) {
        Some(normalize_string_list_value(
            obj.get("allowedModels"),
            1000,
            240,
        ))
    } else {
        None
    };

    if !disabled && disabled_providers.is_empty() && mode.is_none() {
        return None;
    }

    Some(HarnessVisibilityRule {
        disabled: disabled.then_some(true),
        disabled_providers: (!disabled_providers.is_empty()).then_some(disabled_providers),
        mode,
        allowed_models: if mode.is_some() {
            Some(allowed_models.unwrap_or_default())
        } else {
            None
        },
    })
}

pub fn normalize_harness_visibility_rule(
    raw: &HarnessVisibilityRule,
) -> Option<HarnessVisibilityRule> {
    let disabled = raw.disabled == Some(true);
    let disabled_providers = raw
        .disabled_providers
        .as_deref()
        .map(|list| normalize_string_slice(list, 200, 120))
        .unwrap_or_default();
    let mode = if raw.mode == Some(HarnessModelVisibilityMode::Allowlist) {
        Some(HarnessModelVisibilityMode::Allowlist)
    } else {
        None
    };
    let allowed_models = if mode == Some(HarnessModelVisibilityMode::Allowlist) {
        Some(
            raw.allowed_models
                .as_deref()
                .map(|list| normalize_string_slice(list, 1000, 240))
                .unwrap_or_default(),
        )
    } else {
        None
    };

    if !disabled && disabled_providers.is_empty() && mode.is_none() {
        return None;
    }

    Some(HarnessVisibilityRule {
        disabled: disabled.then_some(true),
        disabled_providers: (!disabled_providers.is_empty()).then_some(disabled_providers),
        mode,
        allowed_models,
    })
}

pub fn normalize_model_visibility_config_value(raw: &Value) -> Option<HubModelVisibilityConfig> {
    let obj = raw.as_object()?;
    let raw_harnesses = obj.get("harnesses")?.as_object()?;
    let mut harnesses = HashMap::new();
    for &id in HARNESS_IDS {
        if let Some(rule_val) = raw_harnesses.get(id.as_str())
            && let Some(normalized) = normalize_harness_visibility_rule_value(rule_val)
        {
            harnesses.insert(id, normalized);
        }
    }
    (!harnesses.is_empty()).then_some(HubModelVisibilityConfig {
        harnesses: Some(harnesses),
    })
}

pub fn normalize_model_visibility_config(
    raw: Option<&HubModelVisibilityConfig>,
) -> Option<HubModelVisibilityConfig> {
    let raw_harnesses = raw?.harnesses.as_ref()?;
    let mut harnesses = HashMap::new();
    for &id in HARNESS_IDS {
        if let Some(rule) = raw_harnesses.get(&id)
            && let Some(normalized) = normalize_harness_visibility_rule(rule)
        {
            harnesses.insert(id, normalized);
        }
    }
    (!harnesses.is_empty()).then_some(HubModelVisibilityConfig {
        harnesses: Some(harnesses),
    })
}

pub fn has_active_model_visibility_filter(visibility: Option<&HubModelVisibilityConfig>) -> bool {
    normalize_model_visibility_config(visibility)
        .and_then(|c| c.harnesses)
        .is_some_and(|h| !h.is_empty())
}

fn canonical_rule_signature(rule: Option<&HarnessVisibilityRule>) -> String {
    let Some(rule) = rule else {
        return String::new();
    };
    let mut disabled_providers = rule.disabled_providers.clone().unwrap_or_default();
    disabled_providers.sort();
    let is_allowlist = rule.mode == Some(HarnessModelVisibilityMode::Allowlist);
    let mut allowed_models = if is_allowlist {
        rule.allowed_models.clone().unwrap_or_default()
    } else {
        Vec::new()
    };
    allowed_models.sort();
    serde_json::json!({
        "disabled": rule.disabled == Some(true),
        "disabledProviders": disabled_providers,
        "mode": if is_allowlist { "allowlist" } else { "all" },
        "allowedModels": allowed_models,
    })
    .to_string()
}

pub fn are_model_visibility_configs_equal(
    a: Option<&HubModelVisibilityConfig>,
    b: Option<&HubModelVisibilityConfig>,
) -> bool {
    let norm_a = normalize_model_visibility_config(a);
    let norm_b = normalize_model_visibility_config(b);
    for &id in HARNESS_IDS {
        let ra = norm_a
            .as_ref()
            .and_then(|c| c.harnesses.as_ref())
            .and_then(|m| m.get(&id));
        let rb = norm_b
            .as_ref()
            .and_then(|c| c.harnesses.as_ref())
            .and_then(|m| m.get(&id));
        if canonical_rule_signature(ra) != canonical_rule_signature(rb) {
            return false;
        }
    }
    true
}

pub fn resolve_model_sub_provider(model_id: &str, provider: Option<&str>) -> Option<String> {
    if let Some(explicit) = provider
        .and_then(|p| p.trim().split(':').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(explicit.to_string());
    }
    if let Some(slash) = model_id.find('/')
        && slash > 0
    {
        let prefix = model_id[..slash].trim();
        if !prefix.is_empty() {
            return Some(prefix.to_string());
        }
    }
    None
}

pub fn collect_harness_sub_providers(
    models: &[DiscoveredModel],
    rule: Option<&HarnessVisibilityRule>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for model in models {
        if let Some(sub) = resolve_model_sub_provider(&model.id, model.provider.as_deref())
            && seen.insert(sub.clone())
        {
            out.push(sub);
        }
    }
    if let Some(disabled_list) = rule.and_then(|r| r.disabled_providers.as_deref()) {
        for disabled in disabled_list {
            if !disabled.is_empty() && seen.insert(disabled.clone()) {
                out.push(disabled.clone());
            }
        }
    }
    out
}

pub fn get_harness_visibility_rule(
    visibility: Option<&HubModelVisibilityConfig>,
    harness_id: HarnessId,
) -> Option<&HarnessVisibilityRule> {
    visibility?.harnesses.as_ref()?.get(&harness_id)
}

pub fn is_harness_disabled(
    visibility: Option<&HubModelVisibilityConfig>,
    harness_id: HarnessId,
) -> bool {
    get_harness_visibility_rule(visibility, harness_id).and_then(|r| r.disabled) == Some(true)
}

pub fn is_sub_provider_disabled(
    visibility: Option<&HubModelVisibilityConfig>,
    harness_id: HarnessId,
    sub_provider: Option<&str>,
) -> bool {
    let Some(sub) = sub_provider else {
        return false;
    };
    get_harness_visibility_rule(visibility, harness_id)
        .and_then(|r| r.disabled_providers.as_deref())
        .is_some_and(|list| list.iter().any(|p| p == sub))
}

pub fn get_model_visibility_status(
    visibility: Option<&HubModelVisibilityConfig>,
    harness_id: HarnessId,
    model_id: &str,
    provider: Option<&str>,
) -> ModelVisibilityStatus {
    let Some(rule) = get_harness_visibility_rule(visibility, harness_id) else {
        return ModelVisibilityStatus::Visible;
    };
    if rule.disabled == Some(true) {
        return ModelVisibilityStatus::HarnessDisabled;
    }
    if let Some(sub) = resolve_model_sub_provider(model_id, provider)
        && rule
            .disabled_providers
            .as_deref()
            .is_some_and(|list| list.iter().any(|p| p == &sub))
    {
        return ModelVisibilityStatus::ProviderDisabled;
    }
    if rule.mode == Some(HarnessModelVisibilityMode::Allowlist)
        && !rule
            .allowed_models
            .as_deref()
            .is_some_and(|list| list.iter().any(|m| m == model_id))
    {
        return ModelVisibilityStatus::ModelHidden;
    }
    ModelVisibilityStatus::Visible
}

pub fn is_model_visible(
    visibility: Option<&HubModelVisibilityConfig>,
    harness_id: HarnessId,
    model_id: &str,
    provider: Option<&str>,
) -> bool {
    get_model_visibility_status(visibility, harness_id, model_id, provider)
        == ModelVisibilityStatus::Visible
}

pub fn get_visible_models_for_harness(
    harness: &HarnessInfo,
    visibility: Option<&HubModelVisibilityConfig>,
) -> Vec<DiscoveredModel> {
    let Some(rule) = get_harness_visibility_rule(visibility, harness.id) else {
        return harness.models.clone();
    };
    if rule.disabled == Some(true) {
        return Vec::new();
    }
    harness
        .models
        .iter()
        .filter(|m| is_model_visible(visibility, harness.id, &m.id, m.provider.as_deref()))
        .cloned()
        .collect()
}

pub fn pick_default_visible_model(
    harness: &HarnessInfo,
    visibility: Option<&HubModelVisibilityConfig>,
) -> Option<String> {
    if is_harness_disabled(visibility, harness.id) {
        return None;
    }
    let visible = get_visible_models_for_harness(harness, visibility);
    if let Some(default_model) = harness.default_model.as_deref() {
        if let Some(exact) = visible.iter().find(|m| m.id == default_model) {
            return Some(exact.id.clone());
        }
        if harness.models.is_empty()
            && is_model_visible(visibility, harness.id, default_model, None)
        {
            return Some(default_model.to_string());
        }
    }
    visible.first().map(|m| m.id.clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VisibleModelsCount {
    pub visible: usize,
    pub total: usize,
}

pub fn count_visible_models(
    harnesses: &[HarnessInfo],
    visibility: Option<&HubModelVisibilityConfig>,
    installed_only: bool,
) -> VisibleModelsCount {
    let mut visible = 0;
    let mut total = 0;
    for harness in harnesses {
        if installed_only && !harness.installed {
            continue;
        }
        total += harness.models.len();
        visible += get_visible_models_for_harness(harness, visibility).len();
    }
    VisibleModelsCount { visible, total }
}
