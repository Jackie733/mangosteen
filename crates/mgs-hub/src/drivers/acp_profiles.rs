//! Built-in ACP harness profiles (currently Antigravity `agy acp`) and model/effort normalization.
//!
//! Mirrors `src/hub/drivers/acp_profiles.ts`.

use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;

use mgs_protocol::{AgentAction, HarnessId, ModelTarget, ReasoningEffort};
use regex::Regex;

use crate::drivers::types::{DiscoveredModel, DriverResolveContext, clamp_effort_to_model};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcpConfigSelection {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

pub type LaunchModelArgsFn = fn(&ModelTarget, Option<&DiscoveredModel>) -> Vec<String>;
pub type ExtraSpawnArgsFn = fn(&DriverResolveContext) -> Vec<String>;
pub type ResolveConfigSelectionFn =
    fn(&ModelTarget, Option<&DiscoveredModel>) -> AcpConfigSelection;

#[derive(Clone)]
pub struct AcpHarnessProfile {
    pub harness: HarnessId,
    pub display_name: String,
    pub log_name: String,
    pub default_executable: String,
    pub spawn_args: Vec<String>,
    pub supported_actions: Vec<AgentAction>,
    pub protocol_only: bool,
    pub require_model_config: bool,
    pub auto_generates_session_title: bool,
    pub launch_model_args: Option<LaunchModelArgsFn>,
    pub extra_spawn_args: Option<ExtraSpawnArgsFn>,
    pub resolve_config_selection: Option<ResolveConfigSelectionFn>,
}

const FULL_PROTOCOL_ACTIONS: &[AgentAction] = &[
    AgentAction::Turn,
    AgentAction::Plan,
    AgentAction::Heal,
    AgentAction::Review,
    AgentAction::Summarize,
];

const AGY_ACP_EFFORT_VALUES: &[ReasoningEffort] = &[
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
    ReasoningEffort::Xhigh,
    ReasoningEffort::Max,
];

fn agy_effort_suffix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(.+)-(minimal|low|medium|high|xhigh|max)$").unwrap())
}

fn parse_reasoning_effort(raw: &str) -> Option<ReasoningEffort> {
    match raw.to_ascii_lowercase().as_str() {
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

pub fn reasoning_effort_as_str(effort: ReasoningEffort) -> &'static str {
    match effort {
        ReasoningEffort::Minimal => "minimal",
        ReasoningEffort::Low => "low",
        ReasoningEffort::Medium => "medium",
        ReasoningEffort::High => "high",
        ReasoningEffort::Xhigh => "xhigh",
        ReasoningEffort::Max => "max",
        ReasoningEffort::Ultra => "ultra",
        ReasoningEffort::Auto => "auto",
    }
}

/// Returns true when the harness is protocol-only (no headless CLI fallback path).
pub fn is_protocol_only_harness(harness: HarnessId) -> bool {
    matches!(harness, HarnessId::Agy | HarnessId::Acp)
}

/// Normalizes an AGY target model and reasoning effort into ACP `configOptions` values
/// (`model` base family ID + `thought_level`).
pub fn resolve_agy_acp_selection(
    model: &str,
    effort: Option<ReasoningEffort>,
    model_info: Option<&DiscoveredModel>,
) -> AcpConfigSelection {
    let trimmed = model.trim();
    let (suffix_base, suffix_effort) = match agy_effort_suffix_re().captures(trimmed) {
        Some(caps) => (
            caps.get(1).map(|m| m.as_str().to_string()),
            caps.get(2).and_then(|m| parse_reasoning_effort(m.as_str())),
        ),
        None => (None, None),
    };

    let mut resolved_model = trimmed.to_string();
    let mut resolved_effort = effort.filter(|e| AGY_ACP_EFFORT_VALUES.contains(e));

    if let Some(info) = model_info {
        if info.effort_variants.is_some() {
            resolved_model = info.id.clone();
            let clamped =
                clamp_effort_to_model(effort.or(suffix_effort), Some(info)).or(info.default_effort);
            resolved_effort = clamped.filter(|e| AGY_ACP_EFFORT_VALUES.contains(e));
        } else if info.effort_locked == Some(true) {
            resolved_model = suffix_base.unwrap_or_else(|| info.id.clone());
            let locked = info.default_effort.or(suffix_effort);
            resolved_effort = locked.filter(|e| AGY_ACP_EFFORT_VALUES.contains(e));
        } else if info.supported_efforts.as_ref().is_some_and(Vec::is_empty) {
            resolved_model = info.id.clone();
            resolved_effort = None;
        } else {
            resolved_model = info.id.clone();
            let clamped =
                clamp_effort_to_model(effort.or(suffix_effort), Some(info)).or(info.default_effort);
            resolved_effort = clamped.filter(|e| AGY_ACP_EFFORT_VALUES.contains(e));
        }
    } else if let (Some(base), Some(eff)) = (suffix_base, suffix_effort) {
        resolved_model = base;
        resolved_effort = AGY_ACP_EFFORT_VALUES.contains(&eff).then_some(eff);
    }

    AcpConfigSelection {
        model: (!resolved_model.is_empty()).then_some(resolved_model),
        reasoning_effort: resolved_effort.map(|e| reasoning_effort_as_str(e).to_string()),
    }
}

fn agy_extra_spawn_args(ctx: &DriverResolveContext) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for dir in &ctx.extra_dirs {
        if !dir.is_empty() && seen.insert(dir.as_str()) && Path::new(dir).exists() {
            out.push("--add-dir".to_string());
            out.push(dir.clone());
        }
    }
    out
}

fn agy_resolve_config_selection(
    target: &ModelTarget,
    model_info: Option<&DiscoveredModel>,
) -> AcpConfigSelection {
    resolve_agy_acp_selection(&target.model, target.reasoning_effort, model_info)
}

pub fn agy_acp_profile() -> AcpHarnessProfile {
    AcpHarnessProfile {
        harness: HarnessId::Agy,
        display_name: "Antigravity ACP".to_string(),
        log_name: "agy acp".to_string(),
        default_executable: "agy".to_string(),
        spawn_args: vec!["acp".to_string()],
        supported_actions: FULL_PROTOCOL_ACTIONS.to_vec(),
        protocol_only: true,
        require_model_config: true,
        auto_generates_session_title: true,
        launch_model_args: None,
        extra_spawn_args: Some(agy_extra_spawn_args),
        resolve_config_selection: Some(agy_resolve_config_selection),
    }
}

pub fn acp_profiles() -> Vec<AcpHarnessProfile> {
    vec![agy_acp_profile()]
}
