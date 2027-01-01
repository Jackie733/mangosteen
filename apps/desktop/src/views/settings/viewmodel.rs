//! Pure-Rust headless viewmodels for `SettingsCanvas` (General, Connections, Models, MCP,
//! Nodes, Feishu, Mobile Export, About) and `AutomationView` (scheduled/manual Gitee & `/ask`
//! automations, preview trials, and run history).
//!
//! Compiles identically with and without the `gui` feature so all settings & automation
//! validation and state transitions are tested headlessly under `--no-default-features`.

use std::collections::{BTreeMap, HashMap};

use mgs_client::app_settings::{
    DesktopAppPreferencesView, SanitizedDesktopMcpServer, UpdateAppPreferencesInput,
    UpsertDesktopMcpServerInput,
};
use mgs_hub::channels::{
    FeishuConfigSource, FeishuConnectionState, FeishuFocusView, FeishuSettingsUpdate,
    FeishuSettingsView,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::platform::hotkey::parse_shortcut;
use crate::state::SettingsSection;
use crate::theme::{MangosteenThemeMode, MotionPreference};
use crate::views::shell::viewmodel::{MobilePairingState, parse_mobile_status_json};

// =============================================================================
// Settings Tabs & Navigation Mapping
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SettingsTab {
    #[default]
    General,
    Connections,
    Models,
    Mcp,
    Nodes,
    Feishu,
    MobileExport,
    About,
}

impl SettingsTab {
    pub const ALL: &'static [Self] = &[
        Self::General,
        Self::Connections,
        Self::Models,
        Self::Mcp,
        Self::Nodes,
        Self::Feishu,
        Self::MobileExport,
        Self::About,
    ];

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::General => "通用与外观",
            Self::Connections => "设备与连接",
            Self::Models => "模型与 Harness",
            Self::Mcp => "MCP 服务",
            Self::Nodes => "远端节点",
            Self::Feishu => "飞书机器人",
            Self::MobileExport => "移动端共享",
            Self::About => "关于",
        }
    }

    #[must_use]
    pub const fn description(self) -> &'static str {
        match self {
            Self::General => "语言、系统通知、Webhook、Plum 主题、减弱动效与全局快捷键",
            Self::Connections => "多设备 Hub 配置、加入/退出工作空间与状态管理",
            Self::Models => "已发现 CLI Harness、模型可见性开关与默认目标模型",
            Self::Mcp => "全局与设备级 MCP 服务器增删改查与连通性探测",
            Self::Nodes => "已连接的远端节点列表、签发接入令牌与移除节点",
            Self::Feishu => "进程内原生 Rust 飞书长连接机器人配置、聚焦任务与连通测试",
            Self::MobileExport => "Relay 转发、Bark 推送、iOS 配对 URI 与 SAS 审批",
            Self::About => "Mangosteen GPUI 原生桌面端版本与运行环境信息",
        }
    }

    #[must_use]
    pub const fn from_section(section: SettingsSection) -> Self {
        match section {
            SettingsSection::General | SettingsSection::Notifications => Self::General,
            SettingsSection::Connections => Self::Connections,
            SettingsSection::Models => Self::Models,
            SettingsSection::Mcp => Self::Mcp,
            SettingsSection::Nodes => Self::Nodes,
            SettingsSection::Channels => Self::Feishu,
            SettingsSection::MobileExport => Self::MobileExport,
            SettingsSection::About => Self::About,
        }
    }

    #[must_use]
    pub const fn to_section(self) -> SettingsSection {
        match self {
            Self::General => SettingsSection::General,
            Self::Connections => SettingsSection::Connections,
            Self::Models => SettingsSection::Models,
            Self::Mcp => SettingsSection::Mcp,
            Self::Nodes => SettingsSection::Nodes,
            Self::Feishu => SettingsSection::Channels,
            Self::MobileExport => SettingsSection::MobileExport,
            Self::About => SettingsSection::About,
        }
    }
}

// =============================================================================
// 1. General Settings Form (Language, Notifications, Webhook, Theme, Motion, Hotkey)
// =============================================================================

pub const OUTPUT_LANGUAGE_OPTIONS: &[(&str, &str)] = &[
    ("auto", "跟随系统 / 自动"),
    ("zh-CN", "简体中文"),
    ("en", "English"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneralSettingsForm {
    pub output_language: String,
    pub notifications_enabled: bool,
    pub webhook_enabled: bool,
    pub webhook_url: String,
    pub public_base_url: String,
    pub default_general_profile_id: Option<String>,
    pub theme_mode: MangosteenThemeMode,
    pub motion_preference: MotionPreference,
    pub quick_bar_shortcut: String,
    pub close_to_tray: bool,
    pub preferred_editor: Option<String>,
}

impl Default for GeneralSettingsForm {
    fn default() -> Self {
        Self {
            output_language: "auto".to_string(),
            notifications_enabled: true,
            webhook_enabled: false,
            webhook_url: String::new(),
            public_base_url: String::new(),
            default_general_profile_id: None,
            theme_mode: MangosteenThemeMode::System,
            motion_preference: MotionPreference::Full,
            quick_bar_shortcut: crate::platform::DEFAULT_SHORTCUT.to_string(),
            close_to_tray: true,
            preferred_editor: None,
        }
    }
}

impl GeneralSettingsForm {
    #[must_use]
    pub fn from_preferences(
        prefs: &DesktopAppPreferencesView,
        theme_mode: MangosteenThemeMode,
        motion_preference: MotionPreference,
        quick_bar_shortcut: impl Into<String>,
    ) -> Self {
        Self {
            output_language: if prefs.output_language.trim().is_empty() {
                "auto".to_string()
            } else {
                prefs.output_language.clone()
            },
            notifications_enabled: prefs.notifications_enabled,
            webhook_enabled: prefs.webhook_enabled,
            webhook_url: prefs.webhook_url.clone(),
            public_base_url: prefs.public_base_url.clone(),
            default_general_profile_id: prefs.default_general_profile_id.clone(),
            theme_mode,
            motion_preference,
            quick_bar_shortcut: quick_bar_shortcut.into(),
            close_to_tray: true,
            preferred_editor: None,
        }
    }

    pub fn validate(&self, is_macos: bool) -> Result<UpdateAppPreferencesInput, String> {
        let _ = parse_shortcut(&self.quick_bar_shortcut, is_macos)?;

        let clean_webhook = self.webhook_url.trim().to_string();
        if self.webhook_enabled || !clean_webhook.is_empty() {
            validate_optional_http_url(&clean_webhook, "Webhook 地址", self.webhook_enabled)?;
        }

        let clean_public = self.public_base_url.trim().to_string();
        if !clean_public.is_empty() {
            validate_optional_http_url(&clean_public, "对外访问基地址", false)?;
        }

        Ok(UpdateAppPreferencesInput {
            notifications_enabled: Some(self.notifications_enabled),
            output_language: Some(self.output_language.trim().to_string()),
            webhook_enabled: Some(self.webhook_enabled),
            webhook_url: Some(clean_webhook),
            public_base_url: Some(clean_public),
            default_general_profile_id: Some(self.default_general_profile_id.clone()),
        })
    }
}

fn validate_optional_http_url(raw: &str, label: &str, required: bool) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if required {
            return Err(format!("已启用通知 Webhook，请填写{label}"));
        }
        return Ok(());
    }
    let parsed =
        Url::parse(trimmed).map_err(|_| format!("{label}格式无效，请使用 http:// 或 https://"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(format!("{label}必须为有效的 http:// 或 https:// 地址"));
    }
    Ok(())
}

// =============================================================================
// 2. Models & Harness Visibility Settings
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelItemView {
    pub id: String,
    pub label: String,
    pub visible: bool,
    pub supports_reasoning: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessModelsView {
    pub harness_id: String,
    pub display_name: String,
    pub available: bool,
    pub version: Option<String>,
    pub default_model: Option<String>,
    pub models: Vec<ModelItemView>,
}

#[derive(Debug, Clone, Default)]
pub struct ModelsSettingsState {
    pub selected_profile_id: Option<String>,
    pub harnesses: Vec<HarnessModelsView>,
    pub default_target: Option<(String, String)>,
    pub dirty: bool,
    pub loading: bool,
    pub error: Option<String>,
}

impl ModelsSettingsState {
    pub fn hydrate_from_json(&mut self, value: &Value) {
        let visibility_harnesses = value
            .get("modelVisibility")
            .and_then(|v| v.get("harnesses").or(Some(v)))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let mut parsed = Vec::new();
        if let Some(arr) = value.get("harnesses").and_then(Value::as_array) {
            for h in arr {
                let Some(harness_id) = h
                    .get("id")
                    .or_else(|| h.get("harness"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                let display_name = h
                    .get("name")
                    .or_else(|| h.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or(harness_id)
                    .to_string();
                let available = h
                    .get("installed")
                    .or_else(|| h.get("available"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let version = h
                    .get("version")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let default_model = h
                    .get("defaultModel")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);

                let vis_entry = visibility_harnesses.get(harness_id);
                let harness_disabled = vis_entry
                    .and_then(|v| v.get("disabled"))
                    .and_then(Value::as_bool)
                    == Some(true);
                let allowlist: Option<Vec<String>> = vis_entry
                    .filter(|v| v.get("mode").and_then(Value::as_str) == Some("allowlist"))
                    .and_then(|v| v.get("allowedModels"))
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(ToString::to_string))
                            .collect()
                    });
                let legacy_hidden: Vec<String> = vis_entry
                    .and_then(|v| v.get("hidden"))
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();

                let mut models = Vec::new();
                if let Some(m_arr) = h.get("models").and_then(Value::as_array) {
                    for m in m_arr {
                        let (mid, mlabel, supports_reasoning) = if let Some(s) = m.as_str() {
                            (s.to_string(), s.to_string(), false)
                        } else if let Some(obj) = m.as_object() {
                            let id = obj
                                .get("id")
                                .or_else(|| obj.get("model"))
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            if id.is_empty() {
                                continue;
                            }
                            let lbl = obj
                                .get("label")
                                .or_else(|| obj.get("name"))
                                .and_then(Value::as_str)
                                .unwrap_or(&id)
                                .to_string();
                            let reasoning = obj
                                .get("supportsReasoning")
                                .or_else(|| obj.get("reasoning"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            (id, lbl, reasoning)
                        } else {
                            continue;
                        };
                        let visible = if harness_disabled {
                            false
                        } else if let Some(ref allowed) = allowlist {
                            allowed.iter().any(|x| x == &mid)
                        } else {
                            !legacy_hidden.iter().any(|x| x == &mid)
                        };
                        models.push(ModelItemView {
                            id: mid,
                            label: mlabel,
                            visible,
                            supports_reasoning,
                        });
                    }
                }

                parsed.push(HarnessModelsView {
                    harness_id: harness_id.to_string(),
                    display_name,
                    available,
                    version,
                    default_model,
                    models,
                });
            }
        }

        if let Some(dt) = value.get("defaultTarget") {
            self.default_target = dt
                .get("harness")
                .and_then(Value::as_str)
                .zip(dt.get("model").and_then(Value::as_str))
                .filter(|(h, m)| !h.trim().is_empty() && !m.trim().is_empty())
                .map(|(h, m)| (h.trim().to_string(), m.trim().to_string()));
        }

        self.harnesses = parsed;
        self.dirty = false;
        self.error = None;
    }

    #[must_use]
    pub fn is_default_model(&self, harness_id: &str, model_id: &str) -> bool {
        if let Some((ref dh, ref dm)) = self.default_target {
            dh == harness_id && dm == model_id
        } else {
            self.harnesses
                .iter()
                .find(|h| h.harness_id == harness_id)
                .and_then(|h| h.default_model.as_deref())
                == Some(model_id)
        }
    }

    pub fn toggle_model_visibility(&mut self, harness_id: &str, model_id: &str) -> bool {
        for h in &mut self.harnesses {
            if h.harness_id == harness_id {
                for m in &mut h.models {
                    if m.id == model_id {
                        m.visible = !m.visible;
                        self.dirty = true;
                        return m.visible;
                    }
                }
            }
        }
        false
    }

    pub fn set_default_target(
        &mut self,
        harness_id: impl Into<String>,
        model_id: impl Into<String>,
    ) {
        let h_id = harness_id.into();
        let m_id = model_id.into();
        for h in &mut self.harnesses {
            if h.harness_id == h_id {
                h.default_model = Some(m_id.clone());
            }
        }
        self.default_target = Some((h_id, m_id));
        self.dirty = true;
    }

    #[must_use]
    pub fn build_visibility_payload(&self) -> Value {
        let mut harnesses = serde_json::Map::new();
        for h in &self.harnesses {
            let total = h.models.len();
            let visible_models: Vec<String> = h
                .models
                .iter()
                .filter(|m| m.visible)
                .map(|m| m.id.clone())
                .collect();
            let mut entry = serde_json::Map::new();
            if total > 0 && visible_models.is_empty() {
                entry.insert("disabled".into(), Value::Bool(true));
                entry.insert("mode".into(), Value::String("allowlist".to_string()));
                entry.insert("allowedModels".into(), json!([]));
            } else if visible_models.len() < total {
                entry.insert("disabled".into(), Value::Bool(false));
                entry.insert("mode".into(), Value::String("allowlist".to_string()));
                entry.insert("allowedModels".into(), json!(visible_models));
            } else {
                entry.insert("disabled".into(), Value::Bool(false));
                entry.insert("mode".into(), Value::String("all".to_string()));
            }
            harnesses.insert(h.harness_id.clone(), Value::Object(entry));
        }
        json!({ "harnesses": Value::Object(harnesses) })
    }
}

// =============================================================================
// 3. MCP Server CRUD & Live Probe Settings
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum McpTransportKind {
    #[default]
    Stdio,
    Http,
    Sse,
}

impl McpTransportKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Sse => "sse",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "http" | "streamable-http" => Self::Http,
            "sse" => Self::Sse,
            _ => Self::Stdio,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpProbeOutcome {
    pub ok: bool,
    pub message: String,
    pub tool_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerFormState {
    pub editing_id: Option<String>,
    pub id: String,
    pub name: String,
    pub transport: McpTransportKind,
    pub enabled: bool,
    pub command: String,
    pub args_line: String,
    pub cwd: String,
    pub env_lines: String,
    pub url: String,
    pub header_lines: String,
    pub scope: String,
    pub target_profile_ids: Vec<String>,
}

impl Default for McpServerFormState {
    fn default() -> Self {
        Self {
            editing_id: None,
            id: String::new(),
            name: String::new(),
            transport: McpTransportKind::Stdio,
            enabled: true,
            command: String::new(),
            args_line: String::new(),
            cwd: String::new(),
            env_lines: String::new(),
            url: String::new(),
            header_lines: String::new(),
            scope: "all".to_string(),
            target_profile_ids: Vec::new(),
        }
    }
}

impl McpServerFormState {
    #[must_use]
    pub fn from_existing(srv: &SanitizedDesktopMcpServer) -> Self {
        Self {
            editing_id: Some(srv.id.clone()),
            id: srv.id.clone(),
            name: srv.name.clone(),
            transport: McpTransportKind::parse(&srv.transport),
            enabled: srv.enabled,
            command: srv.command.clone().unwrap_or_default(),
            args_line: srv.args.join(" "),
            cwd: srv.cwd.clone().unwrap_or_default(),
            env_lines: String::new(),
            url: srv.url.clone().unwrap_or_default(),
            header_lines: String::new(),
            scope: srv.scope.clone(),
            target_profile_ids: srv.target_profile_ids.clone(),
        }
    }

    pub fn validate(&self) -> Result<UpsertDesktopMcpServerInput, String> {
        let id = self.id.trim().to_string();
        if id.is_empty() {
            return Err("MCP 服务器 ID 不能为空".to_string());
        }
        if !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err("MCP 服务器 ID 仅支持字母、数字、-、_、.".to_string());
        }
        let name = self.name.trim().to_string();
        if name.is_empty() {
            return Err("MCP 服务器显示名称不能为空".to_string());
        }

        let (command, args, cwd, env, url, headers) = match self.transport {
            McpTransportKind::Stdio => {
                let cmd = self.command.trim().to_string();
                if cmd.is_empty() {
                    return Err("stdio 模式必须填写启动命令 (command)".to_string());
                }
                let args: Vec<String> = self
                    .args_line
                    .split_whitespace()
                    .map(ToString::to_string)
                    .collect();
                let cwd = {
                    let c = self.cwd.trim();
                    if c.is_empty() {
                        None
                    } else {
                        Some(c.to_string())
                    }
                };
                let env = parse_kv_lines(&self.env_lines, "环境变量")?;
                (Some(cmd), args, cwd, env, None, BTreeMap::new())
            }
            McpTransportKind::Http | McpTransportKind::Sse => {
                let raw_url = self.url.trim().to_string();
                validate_optional_http_url(&raw_url, "MCP 服务地址", true)?;
                let headers = parse_kv_lines(&self.header_lines, "HTTP Header")?;
                (
                    None,
                    Vec::new(),
                    None,
                    BTreeMap::new(),
                    Some(raw_url),
                    headers,
                )
            }
        };

        let scope = if self.scope == "selected" {
            if self.target_profile_ids.is_empty() {
                return Err("指定设备范围模式下请至少选择一个目标设备".to_string());
            }
            "selected".to_string()
        } else {
            "all".to_string()
        };

        Ok(UpsertDesktopMcpServerInput {
            id,
            name,
            transport: self.transport.as_str().to_string(),
            enabled: self.enabled,
            command,
            args,
            cwd,
            env,
            remove_env_keys: Vec::new(),
            url,
            headers,
            remove_header_keys: Vec::new(),
            scope: Some(scope),
            target_profile_ids: self.target_profile_ids.clone(),
        })
    }
}

fn parse_kv_lines(raw: &str, label: &str) -> Result<BTreeMap<String, String>, String> {
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            return Err(format!("{label}「{trimmed}」格式应为 KEY=VALUE"));
        };
        let key = k.trim();
        if key.is_empty() {
            return Err(format!("{label}键名不能为空"));
        }
        map.insert(key.to_string(), v.trim().to_string());
    }
    Ok(map)
}

#[derive(Debug, Clone, Default)]
pub struct McpSettingsState {
    pub managed: bool,
    pub servers: Vec<SanitizedDesktopMcpServer>,
    pub form: McpServerFormState,
    pub form_open: bool,
    pub probe_results: HashMap<String, McpProbeOutcome>,
}

// =============================================================================
// 4. Remote Nodes Settings
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteNodeItem {
    pub node_id: String,
    pub name: String,
    pub is_local: bool,
    pub online: bool,
    pub project_count: usize,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct NodesSettingsState {
    pub nodes: Vec<RemoteNodeItem>,
    pub new_node_name: String,
    pub latest_enrollment_token: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
}

impl NodesSettingsState {
    pub fn hydrate_from_json(&mut self, value: &Value) {
        let arr = value
            .get("nodes")
            .and_then(Value::as_array)
            .or_else(|| value.as_array());
        let mut items = Vec::new();
        if let Some(list) = arr {
            for item in list {
                let Some(node_id) = item
                    .get("id")
                    .or_else(|| item.get("nodeId"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(node_id)
                    .to_string();
                let is_local = item
                    .get("isLocal")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let online = item.get("online").and_then(Value::as_bool).unwrap_or(false);
                let project_count = item
                    .get("projects")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                let last_seen_at = item
                    .get("lastSeenAt")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                items.push(RemoteNodeItem {
                    node_id: node_id.to_string(),
                    name,
                    is_local,
                    online,
                    project_count,
                    last_seen_at,
                });
            }
        }
        self.nodes = items;
        self.error = None;
    }
}

// =============================================================================
// 5. Feishu Native Rust In-Process Settings
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeishuSettingsForm {
    pub source: FeishuConfigSource,
    pub enabled: bool,
    pub app_id: String,
    pub open_id: String,
    pub default_project_id: String,
    /// Never pre-populated; empty means keep existing stored secret.
    pub app_secret_draft: String,
    pub clear_secret: bool,
    pub secret_set: bool,
    pub connection_state: FeishuConnectionState,
    pub last_error: Option<String>,
    pub focus: Option<FeishuFocusView>,
}

impl Default for FeishuSettingsForm {
    fn default() -> Self {
        Self {
            source: FeishuConfigSource::Settings,
            enabled: false,
            app_id: String::new(),
            open_id: String::new(),
            default_project_id: String::new(),
            app_secret_draft: String::new(),
            clear_secret: false,
            secret_set: false,
            connection_state: FeishuConnectionState::Disabled,
            last_error: None,
            focus: None,
        }
    }
}

impl FeishuSettingsForm {
    #[must_use]
    pub fn from_view(view: &FeishuSettingsView) -> Self {
        Self {
            source: view.source,
            enabled: view.enabled,
            app_id: view.app_id.clone(),
            open_id: view.open_id.clone(),
            default_project_id: view.default_project_id.clone(),
            app_secret_draft: String::new(),
            clear_secret: false,
            secret_set: view.secret_set,
            connection_state: view.state,
            last_error: view.error.clone(),
            focus: view.focus.clone(),
        }
    }

    #[must_use]
    pub fn is_read_only(&self) -> bool {
        self.source == FeishuConfigSource::Env
    }

    #[must_use]
    pub fn state_label(&self) -> &'static str {
        match self.connection_state {
            FeishuConnectionState::Connected => "已连接",
            FeishuConnectionState::Connecting => "连接中",
            FeishuConnectionState::Reconnecting => "重连中",
            FeishuConnectionState::Failed => "连接失败",
            FeishuConnectionState::Incomplete => "配置不完整",
            FeishuConnectionState::Disabled => "未启用",
        }
    }

    pub fn validate_and_build_update(&self) -> Result<FeishuSettingsUpdate, String> {
        if self.is_read_only() {
            return Err("当前由 MANGOSTEEN_FEISHU_* 环境变量接管，界面为只读模式".to_string());
        }
        let app_id = self.app_id.trim().to_string();
        let open_id = self.open_id.trim().to_string();
        let secret = self.app_secret_draft.trim().to_string();

        if self.enabled {
            if app_id.is_empty() {
                return Err("启用飞书机器人前请填写 App ID".to_string());
            }
            if !open_id.starts_with("ou_") || open_id.len() < 6 {
                return Err("请填写有效的飞书用户 Open ID（需以 ou_ 开头）".to_string());
            }
            if !self.secret_set && secret.is_empty() {
                return Err("首次启用飞书机器人需要填写 App Secret".to_string());
            }
        } else if !open_id.is_empty() && !open_id.starts_with("ou_") {
            return Err("飞书用户 Open ID 必须以 ou_ 开头".to_string());
        }

        Ok(FeishuSettingsUpdate {
            enabled: Some(self.enabled),
            app_id: Some(app_id),
            open_id: Some(open_id),
            default_project_id: Some(self.default_project_id.trim().to_string()),
            app_secret: if secret.is_empty() {
                None
            } else {
                Some(secret)
            },
            clear_secret: if self.clear_secret { Some(true) } else { None },
        })
    }
}

// =============================================================================
// 6. Mobile Export Settings State (Relay / Bark / Pairing)
// =============================================================================

#[derive(Debug, Clone, Default)]
pub struct MobileExportSettingsState {
    pub pairing: MobilePairingState,
    pub export_enabled: bool,
    pub export_connected: bool,
    pub export_node_id: Option<String>,
    pub export_hub_url: Option<String>,
    pub bark_server_url: String,
    pub error: Option<String>,
}

impl MobileExportSettingsState {
    pub fn hydrate_export_status(&mut self, value: &Value) {
        self.export_enabled = value
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.export_connected = value
            .get("connected")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.export_node_id = value
            .get("nodeId")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.export_hub_url = value
            .get("hubUrl")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        self.error = None;
    }

    pub fn hydrate_mobile_status(&mut self, value: &Value) {
        self.pairing = parse_mobile_status_json(value);
        if !self.pairing.bark_url.is_empty() {
            self.bark_server_url = self.pairing.bark_url.clone();
        } else if value.get("barkUrl").is_some() {
            self.bark_server_url.clear();
        }
        self.error = None;
    }

    pub fn validate_bark_url(&self) -> Result<(), String> {
        validate_optional_http_url(&self.bark_server_url, "Bark 推送地址", false)
    }
}

/// Complete headless state container for `SettingsCanvas`.
#[derive(Debug, Clone, Default)]
pub struct SettingsCanvasState {
    pub active_tab: SettingsTab,
    pub general: GeneralSettingsForm,
    pub models: ModelsSettingsState,
    pub mcp: McpSettingsState,
    pub nodes: NodesSettingsState,
    pub feishu: FeishuSettingsForm,
    pub mobile_export: MobileExportSettingsState,
    pub feedback: Option<(String, bool)>,
}

impl SettingsCanvasState {
    pub fn select_tab(&mut self, tab: SettingsTab) {
        self.active_tab = tab;
        self.feedback = None;
    }
}

// =============================================================================
// Automations ViewModel (Schedule List, Create/Edit, Preview Trial, Manual Run, History)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutomationActionKind {
    #[default]
    Digest,
    Changes,
    Ask,
}

impl AutomationActionKind {
    pub const ALL: &'static [Self] = &[Self::Digest, Self::Changes, Self::Ask];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Digest => "digest",
            Self::Changes => "changes",
            Self::Ask => "ask",
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Digest => "Gitee 工作日晨报",
            Self::Changes => "Gitee 变更提醒",
            Self::Ask => "定时只读 /ask 对话",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "changes" => Self::Changes,
            "ask" => Self::Ask,
            _ => Self::Digest,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutomationScheduleKind {
    Manual,
    Daily,
    #[default]
    Weekdays,
    Interval,
    Cron,
}

impl AutomationScheduleKind {
    pub const ALL: &'static [Self] = &[Self::Manual, Self::Daily, Self::Weekdays, Self::Interval];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Daily => "daily",
            Self::Weekdays => "weekdays",
            Self::Interval => "interval",
            Self::Cron => "cron",
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Manual => "仅手动",
            Self::Daily => "每天",
            Self::Weekdays => "工作日 (周一至周五)",
            Self::Interval => "每隔 N 小时",
            Self::Cron => "自定义 Cron",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "manual" => Self::Manual,
            "daily" => Self::Daily,
            "interval" => Self::Interval,
            "cron" => Self::Cron,
            _ => Self::Weekdays,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationRunRecord {
    pub at: i64,
    pub trigger: String,
    pub status: String,
    pub summary: String,
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationRuleSummary {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub notify: bool,
    pub running: bool,
    pub action_kind: AutomationActionKind,
    pub schedule_kind: AutomationScheduleKind,
    pub schedule_summary: String,
    pub schedule_raw: Value,
    pub action_raw: Value,
    pub repos: Vec<String>,
    pub ask_project_id: Option<String>,
    pub ask_task_id: Option<String>,
    pub ask_prompt: Option<String>,
    pub attention: Option<String>,
    pub last_run: Option<AutomationRunRecord>,
    pub next_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationFormState {
    pub editing_id: Option<String>,
    pub name: String,
    pub enabled: bool,
    pub notify: bool,
    pub action_kind: AutomationActionKind,
    pub schedule_kind: AutomationScheduleKind,
    /// `HH:MM` (24-hour) for `Daily` / `Weekdays`.
    pub time_hhmm: String,
    pub time_zone: String,
    /// `1..=168` hours for `Interval`.
    pub interval_hours: String,
    /// 5-field cron expression for `Cron`.
    pub cron_expr: String,
    /// Comma/newline separated `owner/repo` list for Gitee `Digest` / `Changes`.
    pub gitee_repos: String,
    /// Optional write-only Gitee API personal access token for private repos / higher rate limits.
    pub gitee_token: String,
    /// Target project/task/prompt for `Ask` automations.
    pub ask_project_id: String,
    pub ask_task_id: String,
    pub ask_prompt: String,
}

impl Default for AutomationFormState {
    fn default() -> Self {
        Self {
            editing_id: None,
            name: String::new(),
            enabled: true,
            notify: true,
            action_kind: AutomationActionKind::Digest,
            schedule_kind: AutomationScheduleKind::Weekdays,
            time_hhmm: "09:00".to_string(),
            time_zone: "Asia/Shanghai".to_string(),
            interval_hours: "4".to_string(),
            cron_expr: "0 9 * * 1-5".to_string(),
            gitee_repos: String::new(),
            gitee_token: String::new(),
            ask_project_id: String::new(),
            ask_task_id: String::new(),
            ask_prompt: String::new(),
        }
    }
}

impl AutomationFormState {
    #[must_use]
    pub fn from_rule(rule: &AutomationRuleSummary) -> Self {
        let sched = rule.schedule_raw.as_object();
        let time_hhmm = sched
            .and_then(|s| s.get("time"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("09:00")
            .to_string();
        let time_zone = sched
            .and_then(|s| s.get("timeZone"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Asia/Shanghai")
            .to_string();
        let interval_hours = sched
            .and_then(|s| s.get("hours"))
            .and_then(Value::as_u64)
            .map(|h| h.to_string())
            .unwrap_or_else(|| "4".to_string());
        let cron_expr = sched
            .and_then(|s| s.get("expression"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("0 9 * * 1-5")
            .to_string();
        let schedule_kind = if sched
            .and_then(|s| s.get("weekdays"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            AutomationScheduleKind::Weekdays
        } else {
            rule.schedule_kind
        };

        Self {
            editing_id: Some(rule.id.clone()),
            name: rule.name.clone(),
            enabled: rule.enabled,
            notify: rule.notify,
            action_kind: rule.action_kind,
            schedule_kind,
            time_hhmm,
            time_zone,
            interval_hours,
            cron_expr,
            gitee_repos: rule.repos.join(", "),
            // Write-only token is never pre-populated from an existing rule.
            gitee_token: String::new(),
            ask_project_id: rule.ask_project_id.clone().unwrap_or_default(),
            ask_task_id: rule.ask_task_id.clone().unwrap_or_default(),
            ask_prompt: rule.ask_prompt.clone().unwrap_or_default(),
        }
    }

    #[must_use]
    pub fn schedule_label(&self) -> String {
        match self.schedule_kind {
            AutomationScheduleKind::Manual => "仅手动".to_string(),
            AutomationScheduleKind::Daily => {
                format!("每天 {} ({})", self.time_hhmm, self.time_zone)
            }
            AutomationScheduleKind::Weekdays => {
                format!("工作日 {} ({})", self.time_hhmm, self.time_zone)
            }
            AutomationScheduleKind::Interval => format!("每 {} 小时", self.interval_hours),
            AutomationScheduleKind::Cron => format!("Cron: {}", self.cron_expr),
        }
    }

    /// Validates all fields and builds the Hub API JSON body for create/update/preview.
    pub fn validate_and_build_payload(&self) -> Result<Value, String> {
        let name = self.name.trim().to_string();
        if name.is_empty() {
            return Err("自动化任务名称不能为空".to_string());
        }

        let schedule_json = match self.schedule_kind {
            AutomationScheduleKind::Manual => json!({ "kind": "manual" }),
            AutomationScheduleKind::Daily | AutomationScheduleKind::Weekdays => {
                validate_hhmm(&self.time_hhmm)?;
                let tz = self.time_zone.trim();
                let tz = if tz.is_empty() { "Asia/Shanghai" } else { tz };
                json!({
                    "kind": self.schedule_kind.as_str(),
                    "time": self.time_hhmm.trim(),
                    "timeZone": tz,
                })
            }
            AutomationScheduleKind::Interval => {
                let hours: u32 = self
                    .interval_hours
                    .trim()
                    .parse()
                    .map_err(|_| "间隔小时数必须为 1-168 的整数".to_string())?;
                if !(1..=168).contains(&hours) {
                    return Err("间隔小时数必须在 1 到 168 之间".to_string());
                }
                json!({ "kind": "interval", "hours": hours })
            }
            AutomationScheduleKind::Cron => {
                return Err(
                    "当前后端不支持自定义 Cron 表达式，请选择仅手动、每天、工作日或每隔 N 小时"
                        .to_string(),
                );
            }
        };

        let (action_json, top_level_token) = match self.action_kind {
            AutomationActionKind::Digest | AutomationActionKind::Changes => {
                let repos = parse_gitee_repos(&self.gitee_repos)?;
                let action = json!({
                    "kind": self.action_kind.as_str(),
                    "repos": repos,
                });
                let tok = self.gitee_token.trim();
                let token = if tok.is_empty() {
                    None
                } else {
                    Some(tok.to_string())
                };
                (action, token)
            }
            AutomationActionKind::Ask => {
                let project_id = self.ask_project_id.trim();
                let task_id = self.ask_task_id.trim();
                let question = self.ask_prompt.trim();
                if project_id.is_empty() || task_id.is_empty() {
                    return Err("/ask 自动化需要指定目标项目 ID 和任务 ID".to_string());
                }
                if question.is_empty() {
                    return Err("/ask 自动化提问内容不能为空".to_string());
                }
                (
                    json!({
                        "kind": "ask",
                        "projectId": project_id,
                        "taskId": task_id,
                        "question": question,
                    }),
                    None,
                )
            }
        };

        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), Value::String(name));
        payload.insert("enabled".into(), Value::Bool(self.enabled));
        payload.insert("notify".into(), Value::Bool(self.notify));
        payload.insert("schedule".into(), schedule_json);
        payload.insert("action".into(), action_json);
        if let Some(tok) = top_level_token {
            payload.insert("token".into(), Value::String(tok));
        }

        Ok(Value::Object(payload))
    }
}

fn validate_hhmm(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    let Some((h, m)) = trimmed.split_once(':') else {
        return Err("触发时间格式必须为 HH:MM（例如 09:00）".to_string());
    };
    let hour: u32 = h
        .parse()
        .map_err(|_| "触发时间小时格式无效（00-23）".to_string())?;
    let minute: u32 = m
        .parse()
        .map_err(|_| "触发时间分钟格式无效（00-59）".to_string())?;
    if hour > 23 || minute > 59 {
        return Err("触发时间超出有效范围（00:00-23:59）".to_string());
    }
    Ok(())
}

fn parse_gitee_repos(raw: &str) -> Result<Vec<String>, String> {
    let repos: Vec<String> = raw
        .split([',', '\n', '、', ';'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    if repos.is_empty() {
        return Err("请至少填写一个 Gitee 仓库（格式：owner/repo）".to_string());
    }
    for repo in &repos {
        let parts: Vec<&str> = repo.split('/').collect();
        if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
            return Err(format!("仓库「{repo}」格式无效，应为 owner/repo"));
        }
    }
    Ok(repos)
}

fn parse_automation_run_json(r: &Value) -> AutomationRunRecord {
    AutomationRunRecord {
        at: r.get("at").and_then(Value::as_i64).unwrap_or(0),
        trigger: r
            .get("trigger")
            .and_then(Value::as_str)
            .unwrap_or("scheduled")
            .to_string(),
        status: r
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("success")
            .to_string(),
        summary: r
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        text: r
            .get("text")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    }
}

/// Parses `/api/hub/automations/:id/history` JSON response into [`AutomationRunRecord`] items.
#[must_use]
pub fn parse_automation_history_json(value: &Value) -> Vec<AutomationRunRecord> {
    let arr = value
        .get("runs")
        .or_else(|| value.get("history"))
        .and_then(Value::as_array)
        .or_else(|| value.as_array());
    let Some(list) = arr else {
        return Vec::new();
    };
    list.iter().map(parse_automation_run_json).collect()
}

/// Localizes automation run trigger identifiers (`manual`, `scheduled`, etc.) to Chinese.
#[must_use]
pub fn format_automation_trigger_zh(raw: &str) -> &str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "manual" => "手动",
        "scheduled" | "schedule" => "定时",
        "preview" => "预览",
        _ => raw,
    }
}

/// Localizes automation run status identifiers (`success`, `error`, etc.) to Chinese.
#[must_use]
pub fn format_automation_status_zh(raw: &str) -> &str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "success" | "ok" | "completed" => "成功",
        "error" | "failed" | "failure" => "失败",
        "running" => "运行中",
        "skipped" | "noop" | "unchanged" => "无变更",
        "cancelled" | "canceled" => "已取消",
        _ => raw,
    }
}

/// Formats a Unix epoch timestamp (milliseconds or seconds) in local time (`MM-DD HH:MM`).
#[must_use]
pub fn format_automation_timestamp_zh(raw_ts: i64) -> String {
    if raw_ts <= 0 {
        return String::new();
    }
    let dt = if raw_ts > 10_000_000_000 {
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(raw_ts)
    } else {
        chrono::DateTime::<chrono::Utc>::from_timestamp(raw_ts, 0)
    };
    dt.map(|utc| {
        utc.with_timezone(&chrono::Local)
            .format("%m-%d %H:%M")
            .to_string()
    })
    .unwrap_or_default()
}

/// Parses `/api/hub/automations` JSON response into [`AutomationRuleSummary`] items.
#[must_use]
pub fn parse_automations_json(value: &Value) -> Vec<AutomationRuleSummary> {
    let arr = value
        .get("rules")
        .or_else(|| value.get("automations"))
        .and_then(Value::as_array)
        .or_else(|| value.as_array());
    let Some(list) = arr else {
        return Vec::new();
    };

    list.iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let notify = item.get("notify").and_then(Value::as_bool).unwrap_or(true);
            let running = item
                .get("running")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let action_obj = item.get("action");
            let action_kind = action_obj
                .and_then(|a| a.get("kind"))
                .and_then(Value::as_str)
                .map(AutomationActionKind::parse)
                .unwrap_or(AutomationActionKind::Digest);
            let repos = action_obj
                .and_then(|a| a.get("repos"))
                .and_then(Value::as_array)
                .map(|r| {
                    r.iter()
                        .filter_map(|v| v.as_str().map(ToString::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let ask_project_id = action_obj
                .and_then(|a| a.get("projectId"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let ask_task_id = action_obj
                .and_then(|a| a.get("taskId"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let ask_prompt = action_obj
                .and_then(|a| a.get("question").or_else(|| a.get("prompt")))
                .and_then(Value::as_str)
                .map(ToString::to_string);

            let sched_obj = item.get("schedule");
            let schedule_kind = sched_obj
                .and_then(|s| s.get("kind"))
                .and_then(Value::as_str)
                .map(AutomationScheduleKind::parse)
                .unwrap_or(AutomationScheduleKind::Manual);
            let schedule_summary = format_schedule_json(schedule_kind, sched_obj);
            let schedule_raw = sched_obj
                .cloned()
                .unwrap_or_else(|| json!({ "kind": "manual" }));
            let action_raw = action_obj.cloned().unwrap_or_else(|| json!({}));

            let last_run = item.get("lastRun").map(parse_automation_run_json);

            Some(AutomationRuleSummary {
                id,
                name,
                enabled,
                notify,
                running,
                action_kind,
                schedule_kind,
                schedule_summary,
                schedule_raw,
                action_raw,
                repos,
                ask_project_id,
                ask_task_id,
                ask_prompt,
                attention: item
                    .get("attention")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                last_run,
                next_at: item.get("nextAt").and_then(Value::as_i64),
            })
        })
        .collect()
}

fn format_schedule_json(kind: AutomationScheduleKind, obj: Option<&Value>) -> String {
    match kind {
        AutomationScheduleKind::Manual => "仅手动".to_string(),
        AutomationScheduleKind::Interval => {
            let hrs = obj
                .and_then(|o| o.get("hours"))
                .and_then(Value::as_u64)
                .unwrap_or(1);
            format!("每 {hrs} 小时")
        }
        AutomationScheduleKind::Cron => {
            let expr = obj
                .and_then(|o| o.get("expression"))
                .and_then(Value::as_str)
                .unwrap_or("* * * * *");
            format!("Cron {expr}")
        }
        AutomationScheduleKind::Daily | AutomationScheduleKind::Weekdays => {
            let prefix = if kind == AutomationScheduleKind::Daily {
                "每天"
            } else {
                "工作日"
            };
            let time = obj
                .and_then(|o| o.get("time"))
                .and_then(Value::as_str)
                .unwrap_or("09:00");
            let tz = obj
                .and_then(|o| o.get("timeZone"))
                .and_then(Value::as_str)
                .unwrap_or("Asia/Shanghai");
            format!("{prefix} {time} ({tz})")
        }
    }
}

/// Complete headless state container for `AutomationView`.
#[derive(Debug, Clone, Default)]
pub struct AutomationViewState {
    pub selected_profile_id: Option<String>,
    pub rules: Vec<AutomationRuleSummary>,
    pub form: AutomationFormState,
    pub editor_open: bool,
    pub preview_summary: Option<String>,
    pub history_rule_id: Option<String>,
    pub history_runs: Vec<AutomationRunRecord>,
    pub loading: bool,
    pub error: Option<String>,
}
