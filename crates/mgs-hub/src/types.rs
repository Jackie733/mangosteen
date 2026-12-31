//! Hub-level types: discovered harnesses/models, slash commands, hub.json configuration,
//! model visibility rules, notifications, terminal/Feishu/observability settings, daemon info,
//! and directory browsing entries.
//!
//! Mirrors `src/hub/types.ts`.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

pub use mgs_protocol::{
    HARNESS_IDS, HarnessId, ModelTarget, OutputLanguage, REASONING_EFFORTS, ReasoningEffort,
    RunBillingMode,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveredModelTier {
    Sota,
    Balanced,
    Fast,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveredModelSource {
    Detected,
    Builtin,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModelCost {
    pub input: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub tier: DiscoveredModelTier,
    pub source: DiscoveredModelSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    /// Optional capability metadata enriched from local caches (`models.db` / `models_cache.json`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<DiscoveredModelCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_free: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_legacy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    /// True when the model's effort is fixed/locked (e.g. single-effort variant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_locked: Option<bool>,
    /// For aggregated family models (e.g. agy), maps `reasoningEffort -> underlying CLI variant ID`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_variants: Option<HashMap<ReasoningEffort, String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessSlashCommandSource {
    Runtime,
    Builtin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSlashCommand {
    /// Command name without leading `/`, e.g. `"goal"` or `"usage"`.
    pub name: String,
    pub description: String,
    /// Optional argument placeholder hint from protocol metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_hint: Option<String>,
    /// Whether the command came from a live protocol update or built-in cold-start seed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<HarnessSlashCommandSource>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessInfo {
    pub id: HarnessId,
    pub label: String,
    pub subscription: String,
    pub installed: bool,
    pub executable: Option<String>,
    pub models: Vec<DiscoveredModel>,
    pub default_model: Option<String>,
    pub detected_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// Positively verified billing mode detected from local CLI auth config/env;
    /// absent or `"api"` fails closed to `"api"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<RunBillingMode>,
    /// Harness-native slash commands eligible for Composer discovery and protocol passthrough.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slash_commands: Option<Vec<HarnessSlashCommand>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubProjectEntry {
    pub id: String,
    pub name: String,
    pub root: String,
    pub added_at: i64,
    pub last_opened_at: i64,
    /// Whether the project is pinned/favorited in the sidebar project list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPriceOverride {
    pub input: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubObservabilityConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_overrides: Option<BTreeMap<String, RunBillingMode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_overrides: Option<BTreeMap<String, ModelPriceOverride>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessModelVisibilityMode {
    All,
    Allowlist,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessVisibilityRule {
    /// Whether this entire CLI harness is disabled in model pickers and fallback routing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    /// Disabled sub-provider ids inside multi-provider CLIs (e.g. `"anthropic"`, `"openrouter"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_providers: Option<Vec<String>>,
    /// Model visibility mode (`"all"` default, `"allowlist"` restricts to `allowed_models`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<HarnessModelVisibilityMode>,
    /// Effective when `mode == Some(HarnessModelVisibilityMode::Allowlist)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_models: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubModelVisibilityConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harnesses: Option<HashMap<HarnessId, HarnessVisibilityRule>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubNotificationsConfig {
    /// Enable outgoing webhook notifications when human attention is needed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_enabled: Option<bool>,
    /// Webhook endpoint (Feishu / DingTalk / WeCom / Slack / Discord / generic JSON).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url: Option<String>,
    /// Optional base URL (e.g. `http://192.168.1.10:4318`) used to build clickable task deep links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_base_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTerminalConfig {
    /// Allow non-loopback LAN clients to open Worktree PTY terminals (disabled by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_remote: Option<bool>,
}

/// Feishu private-chat bot settings. The App Secret is stored separately in a 0600 file, never here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubFeishuConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    /// The only Feishu user (`open_id`, `ou_...`) allowed to operate MGS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_id: Option<String>,
    /// Default workspace id for new conversations (`__general__` or a registered project id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_project_id: Option<String>,
}

const fn default_hub_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConfig {
    #[serde(default = "default_hub_schema_version")]
    pub schema_version: u32,
    pub active_project_id: Option<String>,
    #[serde(default)]
    pub projects: Vec<HubProjectEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_language: Option<OutputLanguage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_visibility: Option<HubModelVisibilityConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<HubNotificationsConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<HubTerminalConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feishu: Option<HubFeishuConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observability: Option<HubObservabilityConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonInfo {
    pub pid: u32,
    pub port: u16,
    pub hostname: String,
    pub url: String,
    pub started_at: i64,
    pub version: String,
    /// True when launched by systemd/launchd user service; unmanaged `stopDaemon` must not terminate it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_service: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub is_git_repo: bool,
    pub mangosteen_initialized: bool,
}
