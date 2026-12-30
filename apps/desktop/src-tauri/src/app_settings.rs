use crate::profiles::{DesktopConfig, DesktopWebhookConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

const MAX_MCP_SERVERS: usize = 32;
const MAX_MCP_ARGS: usize = 64;
const MAX_MCP_KV_ENTRIES: usize = 64;
const WEBHOOK_TIMEOUT_SECS: u64 = 6;
const SYNC_TIMEOUT_SECS: u64 = 8;

fn default_true() -> bool {
    true
}

fn default_mcp_scope() -> String {
    "all".to_string()
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAppPreferencesView {
    pub notifications_enabled: bool,
    pub output_language: String,
    pub output_language_configured: bool,
    pub webhook_enabled: bool,
    pub webhook_url: String,
    pub public_base_url: String,
    pub webhook_configured: bool,
    pub default_general_profile_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAppPreferencesInput {
    pub notifications_enabled: Option<bool>,
    pub output_language: Option<String>,
    pub webhook_enabled: Option<bool>,
    pub webhook_url: Option<String>,
    pub public_base_url: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub default_general_profile_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppSyncReport {
    pub synced_count: usize,
    pub failed_profiles: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAppPreferencesResponse {
    pub preferences: DesktopAppPreferencesView,
    pub sync: AppSyncReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTestResult {
    pub ok: bool,
    pub status: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMcpServerConfig {
    pub id: String,
    pub name: String,
    pub transport: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// `"all"` syncs to every online device; `"selected"` restricts sync strictly to `target_profile_ids`.
    #[serde(default = "default_mcp_scope")]
    pub scope: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub target_profile_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMcpConfigFile {
    pub schema_version: u32,
    #[serde(default)]
    pub managed: bool,
    /// Tracks MCP server IDs that Desktop has actually written to each profile, so deletion
    /// only removes Desktop-owned entries on that profile and never touches unrelated Hub servers.
    #[serde(default)]
    pub managed_by_profile: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub servers: Vec<DesktopMcpServerConfig>,
}

impl Default for DesktopMcpConfigFile {
    fn default() -> Self {
        Self {
            schema_version: 1,
            managed: false,
            managed_by_profile: BTreeMap::new(),
            servers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedDesktopMcpServer {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub env_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub header_keys: Vec<String>,
    pub scope: String,
    pub target_profile_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMcpListResponse {
    pub managed: bool,
    pub servers: Vec<SanitizedDesktopMcpServer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync: Option<AppSyncReport>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertDesktopMcpServerInput {
    pub id: String,
    pub name: String,
    pub transport: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub remove_env_keys: Vec<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub remove_header_keys: Vec<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub target_profile_ids: Vec<String>,
}

pub fn build_app_preferences_view(cfg: &DesktopConfig) -> DesktopAppPreferencesView {
    let wh = cfg.webhook.clone().unwrap_or_default();
    DesktopAppPreferencesView {
        notifications_enabled: cfg.desktop_notifications_enabled,
        output_language: cfg
            .output_language
            .clone()
            .unwrap_or_else(|| "auto".to_string()),
        output_language_configured: cfg.output_language.is_some(),
        webhook_enabled: wh.enabled,
        webhook_url: wh.webhook_url,
        public_base_url: wh.public_base_url,
        webhook_configured: cfg.webhook.is_some(),
        default_general_profile_id: cfg.default_general_profile_id.clone(),
    }
}

pub fn normalize_output_language(raw: &str) -> Result<String, String> {
    match raw.trim() {
        "auto" => Ok("auto".to_string()),
        "zh-CN" => Ok("zh-CN".to_string()),
        "en" => Ok("en".to_string()),
        other => Err(format!("不支持的输出语言: {other}")),
    }
}

pub fn validate_http_url(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| format!("{label} 不是有效的 URL"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!("{label} 仅支持 http:// 或 https:// 协议"));
    }
    Ok(trimmed.to_string())
}

fn extract_url_origin(raw: Option<&str>) -> Option<String> {
    let parsed = Url::parse(raw?.trim()).ok()?;
    let host = parsed.host_str()?;
    let port = parsed.port_or_known_default()?;
    Some(format!("{}://{}:{}", parsed.scheme(), host.to_ascii_lowercase(), port))
}

pub fn validate_public_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let parsed = Url::parse(&trimmed).map_err(|_| "外部访问地址格式不正确".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" && scheme != "mangosteen" {
        return Err("外部访问地址仅支持 http://、https:// 或 mangosteen://".to_string());
    }
    Ok(trimmed)
}

/// Validates and commits preference updates atomically so a rejected save never leaves partial mutations.
pub fn apply_preferences_update(
    cfg: &mut DesktopConfig,
    input: UpdateAppPreferencesInput,
) -> Result<(), String> {
    let mut next = cfg.clone();
    if let Some(enabled) = input.notifications_enabled {
        next.desktop_notifications_enabled = enabled;
    }
    if let Some(lang) = input.output_language {
        next.output_language = Some(normalize_output_language(&lang)?);
    }
    if input.webhook_enabled.is_some()
        || input.webhook_url.is_some()
        || input.public_base_url.is_some()
    {
        let mut wh = next.webhook.clone().unwrap_or(DesktopWebhookConfig::default());
        if let Some(enabled) = input.webhook_enabled {
            wh.enabled = enabled;
        }
        if let Some(url) = input.webhook_url {
            let trimmed = url.trim().to_string();
            if !trimmed.is_empty() {
                validate_http_url(&trimmed, "Webhook URL")?;
            }
            wh.webhook_url = trimmed;
        }
        if let Some(pub_url) = input.public_base_url {
            wh.public_base_url = validate_public_base_url(&pub_url)?;
        }
        if wh.enabled && wh.webhook_url.is_empty() {
            return Err("启用 Webhook 推送前请填写 Webhook URL".to_string());
        }
        next.webhook = Some(wh);
    }
    if let Some(default_general_opt) = input.default_general_profile_id {
        let normalized = default_general_opt
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());
        if let Some(ref pid) = normalized {
            if !next.profiles.iter().any(|p| &p.id == pid) {
                return Err("所选默认通用对话设备不存在".to_string());
            }
        }
        next.default_general_profile_id = normalized;
    }
    *cfg = next;
    Ok(())
}

pub fn format_webhook_test_payload(webhook_url: &str, public_base_url: &str) -> Value {
    let host = Url::parse(webhook_url)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_lowercase()))
        .unwrap_or_default();
    let deep_link = if public_base_url.trim().is_empty() {
        None
    } else {
        let base = public_base_url.trim().trim_end_matches('/');
        Some(if base == "mangosteen://" {
            "mangosteen://open".to_string()
        } else {
            base.to_string()
        })
    };
    let mut lines = vec![
        "Mangosteen · 测试通知".to_string(),
        "任务：通知链路连通性测试".to_string(),
        "这是一条来自 Mangosteen Desktop 的测试推送，配置已生效。".to_string(),
    ];
    if let Some(ref link) = deep_link {
        lines.push(format!("直达链接：{link}"));
    }
    let text = lines.join("\n");

    if host.contains("feishu.cn") || host.contains("larksuite.com") {
        json!({ "msg_type": "text", "content": { "text": text } })
    } else if host.contains("dingtalk.com") {
        json!({ "msgtype": "text", "text": { "content": text } })
    } else if host.contains("qyapi.weixin.qq.com") {
        json!({ "msgtype": "text", "text": { "content": text } })
    } else {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        json!({
            "text": text,
            "content": text,
            "event": {
                "kind": "attention",
                "title": "Mangosteen · 测试通知",
                "body": "这是一条来自 Mangosteen Desktop 的测试推送，配置已生效。",
                "url": deep_link,
                "at": now,
            }
        })
    }
}

pub async fn send_test_webhook(
    client: &reqwest::Client,
    webhook_url: &str,
    public_base_url: &str,
) -> Result<WebhookTestResult, String> {
    let url = validate_http_url(webhook_url, "Webhook URL")?;
    let pub_url = validate_public_base_url(public_base_url)?;
    let payload = format_webhook_test_payload(&url, &pub_url);
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(WEBHOOK_TIMEOUT_SECS))
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Webhook 请求失败: {e}"))?;
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        let body = resp.text().await.unwrap_or_default();
        let snippet: String = body.trim().chars().take(160).collect();
        return Err(if snippet.is_empty() {
            format!("Webhook 返回 HTTP {status}")
        } else {
            format!("Webhook 返回 HTTP {status}: {snippet}")
        });
    }
    Ok(WebhookTestResult {
        ok: true,
        status: Some(status),
    })
}

pub fn mcp_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("mcp.json")
}

pub fn load_desktop_mcp(config_dir: &Path) -> DesktopMcpConfigFile {
    let path = mcp_file_path(config_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return DesktopMcpConfigFile::default();
    };
    let mut file = serde_json::from_str::<DesktopMcpConfigFile>(&raw).unwrap_or_default();
    for s in &mut file.servers {
        if s.scope != "selected" && !s.target_profile_ids.is_empty() {
            s.scope = "selected".to_string();
        }
    }
    file
}

pub fn save_desktop_mcp(config_dir: &Path, file: &DesktopMcpConfigFile) -> Result<(), String> {
    fs::create_dir_all(config_dir).map_err(|e| format!("创建桌面配置目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(config_dir, fs::Permissions::from_mode(0o700));
    }
    let target = mcp_file_path(config_dir);
    let tmp = config_dir.join(format!("mcp.json.tmp-{}", Uuid::new_v4()));
    let json = serde_json::to_string_pretty(file).map_err(|e| format!("序列化 MCP 配置失败: {e}"))?;
    fs::write(&tmp, format!("{json}\n")).map_err(|e| format!("写入 MCP 临时配置失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存 MCP 配置失败: {e}")
    })
}

pub fn sanitize_mcp_server(server: &DesktopMcpServerConfig) -> SanitizedDesktopMcpServer {
    SanitizedDesktopMcpServer {
        id: server.id.clone(),
        name: server.name.clone(),
        transport: server.transport.clone(),
        enabled: server.enabled,
        command: server.command.clone(),
        args: server.args.clone(),
        cwd: server.cwd.clone(),
        env_keys: server.env.keys().cloned().collect(),
        url: server.url.clone(),
        header_keys: server.headers.keys().cloned().collect(),
        scope: server.scope.clone(),
        target_profile_ids: server.target_profile_ids.clone(),
    }
}

fn is_valid_mcp_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn is_valid_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
}

fn is_valid_header_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first = bytes[0];
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn upsert_desktop_mcp(
    file: &mut DesktopMcpConfigFile,
    input: UpsertDesktopMcpServerInput,
) -> Result<DesktopMcpServerConfig, String> {
    let id = input.id.trim().to_string();
    if !is_valid_mcp_id(&id) {
        return Err("MCP ID 仅允许 1-48 位小写字母、数字、连字符或下划线".to_string());
    }
    let name = input.name.trim().to_string();
    if name.is_empty() || name.len() > 80 {
        return Err("MCP 名称不能为空且不超过 80 字".to_string());
    }
    let transport = input.transport.trim().to_string();
    if transport != "stdio" && transport != "http" {
        return Err("MCP 传输方式仅支持 stdio 或 http".to_string());
    }

    let existing = file.servers.iter().find(|s| s.id == id).cloned();
    if existing.is_none() && file.servers.len() >= MAX_MCP_SERVERS {
        return Err(format!("最多支持配置 {MAX_MCP_SERVERS} 个全局 MCP Server"));
    }

    let target_profile_ids: Vec<String> = input
        .target_profile_ids
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let scope = match input.scope.as_deref().map(str::trim) {
        Some("selected") => "selected".to_string(),
        Some("all") => "all".to_string(),
        Some(other) => return Err(format!("不支持的生效范围: {other}")),
        None => {
            if target_profile_ids.is_empty() {
                "all".to_string()
            } else {
                "selected".to_string()
            }
        }
    };
    if scope == "selected" && target_profile_ids.is_empty() {
        return Err("选择「仅指定设备」时请至少勾选一台设备".to_string());
    }
    let effective_targets = if scope == "all" {
        Vec::new()
    } else {
        target_profile_ids
    };

    let server = if transport == "stdio" {
        let cmd = input
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "stdio 类型必须填写启动命令".to_string())?
            .to_string();
        if cmd.contains('\n') || cmd.contains('\r') || cmd.contains('\0') {
            return Err("启动命令包含非法控制字符".to_string());
        }
        if input.args.len() > MAX_MCP_ARGS {
            return Err(format!("命令参数最多 {MAX_MCP_ARGS} 项"));
        }
        let cwd = input
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // Never carry old credentials across a transport switch or command change (matches Hub mcp_config.ts).
        let keep_existing_env = existing.as_ref().is_some_and(|e| {
            e.transport == "stdio" && e.command.as_deref().map(str::trim) == Some(cmd.as_str())
        });
        let mut merged_env = if keep_existing_env {
            existing.as_ref().map(|e| e.env.clone()).unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        for rm in &input.remove_env_keys {
            merged_env.remove(rm);
        }
        for (k, v) in input.env {
            let kt = k.trim().to_string();
            if !is_valid_env_key(&kt) {
                return Err(format!("环境变量名不合法: {kt}"));
            }
            merged_env.insert(kt, v);
        }
        if merged_env.len() > MAX_MCP_KV_ENTRIES {
            return Err(format!("环境变量最多 {MAX_MCP_KV_ENTRIES} 项"));
        }
        DesktopMcpServerConfig {
            id: id.clone(),
            name,
            transport,
            enabled: input.enabled,
            command: Some(cmd),
            args: input.args,
            cwd,
            env: merged_env,
            url: None,
            headers: BTreeMap::new(),
            scope,
            target_profile_ids: effective_targets,
        }
    } else {
        let raw_url = input
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "http 类型必须填写服务 URL".to_string())?;
        let url = validate_http_url(raw_url, "MCP URL")?;

        // Never carry old headers across a transport switch or HTTP origin change (matches Hub mcp_config.ts).
        let keep_existing_headers = existing.as_ref().is_some_and(|e| {
            e.transport == "http"
                && extract_url_origin(e.url.as_deref()) == extract_url_origin(Some(&url))
        });
        let mut merged_headers = if keep_existing_headers {
            existing
                .as_ref()
                .map(|e| e.headers.clone())
                .unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        for rm in &input.remove_header_keys {
            merged_headers.remove(rm);
        }
        for (k, v) in input.headers {
            let kt = k.trim().to_string();
            if !is_valid_header_key(&kt) {
                return Err(format!("请求头名称不合法: {kt}"));
            }
            merged_headers.insert(kt, v);
        }
        if merged_headers.len() > MAX_MCP_KV_ENTRIES {
            return Err(format!("请求头最多 {MAX_MCP_KV_ENTRIES} 项"));
        }
        DesktopMcpServerConfig {
            id: id.clone(),
            name,
            transport,
            enabled: input.enabled,
            command: None,
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            url: Some(url),
            headers: merged_headers,
            scope,
            target_profile_ids: effective_targets,
        }
    };

    if let Some(slot) = file.servers.iter_mut().find(|s| s.id == id) {
        *slot = server.clone();
    } else {
        file.servers.push(server.clone());
    }
    file.managed = true;
    Ok(server)
}

pub fn delete_desktop_mcp(file: &mut DesktopMcpConfigFile, id: &str) -> bool {
    let before = file.servers.len();
    file.servers.retain(|s| s.id != id);
    file.managed = true;
    file.servers.len() != before
}

pub fn mcp_applies_to_profile(server: &DesktopMcpServerConfig, profile_id: &str) -> bool {
    if server.scope == "selected" {
        server.target_profile_ids.iter().any(|id| id == profile_id)
    } else {
        true
    }
}

fn with_auth(
    req: reqwest::RequestBuilder,
    bearer_token: Option<&str>,
) -> reqwest::RequestBuilder {
    if let Some(tok) = bearer_token.filter(|t| !t.trim().is_empty()) {
        req.header("Authorization", format!("Bearer {}", tok.trim()))
    } else {
        req
    }
}

async fn format_hub_http_error(prefix: &str, resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let detail = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| {
                    e.as_str()
                        .or_else(|| e.get("message").and_then(|m| m.as_str()))
                })
                .or_else(|| v.get("message").and_then(|m| m.as_str()))
                .map(str::to_string)
        })
        .unwrap_or_else(|| body.trim().to_string());
    let snippet: String = detail.trim().chars().take(160).collect();
    if snippet.is_empty() {
        format!("{prefix}返回 HTTP {status}")
    } else {
        format!("{prefix}返回 HTTP {status}: {snippet}")
    }
}

#[derive(Default)]
struct RemoteMcpMeta {
    env_keys: Vec<String>,
    header_keys: Vec<String>,
}

/// Pushes configured Desktop app-level preferences (outputLanguage, webhook) and managed MCP servers
/// to a single online Hub profile.
/// Returns `Ok(Some(owned_ids))` with the updated set of Desktop-managed MCP IDs on `profile_id`
/// whenever `mcp_file.managed == true`.
pub async fn sync_app_settings_to_profile(
    client: &reqwest::Client,
    base_url: &str,
    bearer_token: Option<&str>,
    profile_id: &str,
    cfg: &DesktopConfig,
    mcp_file: &DesktopMcpConfigFile,
) -> Result<Option<Vec<String>>, String> {
    let base = base_url.trim_end_matches('/');

    // 1. Sync outputLanguage & webhook notifications if configured in Desktop.
    if cfg.output_language.is_some() || cfg.webhook.is_some() {
        let mut body = serde_json::Map::new();
        if let Some(ref lang) = cfg.output_language {
            body.insert("outputLanguage".to_string(), json!(lang));
        }
        if let Some(ref wh) = cfg.webhook {
            let mut notif = serde_json::Map::new();
            notif.insert("webhookEnabled".to_string(), json!(wh.enabled));
            if !wh.webhook_url.is_empty() {
                notif.insert("webhookUrl".to_string(), json!(wh.webhook_url));
            }
            if !wh.public_base_url.is_empty() {
                notif.insert("publicBaseUrl".to_string(), json!(wh.public_base_url));
            }
            body.insert("notifications".to_string(), Value::Object(notif));
        }
        let resp = with_auth(
            client
                .put(format!("{base}/api/hub/preferences"))
                .timeout(Duration::from_secs(SYNC_TIMEOUT_SECS))
                .json(&Value::Object(body)),
            bearer_token,
        )
        .send()
        .await
        .map_err(|e| format!("同步应用偏好失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format_hub_http_error("同步应用偏好", resp).await);
        }
    }

    // 2. Reconcile desktop-managed MCP servers on this profile.
    if !mcp_file.managed {
        return Ok(None);
    }

    let list_resp = with_auth(
        client
            .get(format!("{base}/api/hub/mcp"))
            .timeout(Duration::from_secs(SYNC_TIMEOUT_SECS)),
        bearer_token,
    )
    .send()
    .await
    .map_err(|e| format!("读取设备 MCP 列表失败: {e}"))?;

    if !list_resp.status().is_success() {
        return Err(format_hub_http_error("读取设备 MCP 列表", list_resp).await);
    }

    let list_val = list_resp.json::<Value>().await.unwrap_or(Value::Null);
    let mut remote_servers: BTreeMap<String, RemoteMcpMeta> = BTreeMap::new();
    if let Some(arr) = list_val.get("servers").and_then(|v| v.as_array()) {
        for item in arr {
            let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let env_keys = item
                .get("envKeys")
                .and_then(|v| v.as_array())
                .map(|ks| {
                    ks.iter()
                        .filter_map(|k| k.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let header_keys = item
                .get("headerKeys")
                .and_then(|v| v.as_array())
                .map(|ks| {
                    ks.iter()
                        .filter_map(|k| k.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            remote_servers.insert(
                id.to_string(),
                RemoteMcpMeta {
                    env_keys,
                    header_keys,
                },
            );
        }
    }

    let prev_owned: BTreeSet<String> = mcp_file
        .managed_by_profile
        .get(profile_id)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut next_owned = prev_owned.clone();
    let mut desired_ids = BTreeSet::new();

    for server in &mcp_file.servers {
        if !mcp_applies_to_profile(server, profile_id) {
            continue;
        }
        desired_ids.insert(server.id.clone());

        let existing_remote = remote_servers.get(&server.id);
        let payload = if server.transport == "stdio" {
            let remove_env_keys: Vec<String> = existing_remote
                .map(|r| {
                    r.env_keys
                        .iter()
                        .filter(|k| !server.env.contains_key(*k))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            let mut body = json!({
                "id": server.id,
                "name": server.name,
                "transport": "stdio",
                "enabled": server.enabled,
                "command": server.command,
                "args": server.args,
                "env": server.env,
                "removeEnvKeys": remove_env_keys,
            });
            if let Some(cwd) = server
                .cwd
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                body["cwd"] = json!(cwd);
            }
            body
        } else {
            let remove_header_keys: Vec<String> = existing_remote
                .map(|r| {
                    r.header_keys
                        .iter()
                        .filter(|k| !server.headers.contains_key(*k))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "id": server.id,
                "name": server.name,
                "transport": "http",
                "enabled": server.enabled,
                "url": server.url,
                "headers": server.headers,
                "removeHeaderKeys": remove_header_keys,
            })
        };

        // Hub registers both create (POST) and update (PUT) at `/api/hub/mcp`.
        let req = if existing_remote.is_some() {
            client.put(format!("{base}/api/hub/mcp"))
        } else {
            client.post(format!("{base}/api/hub/mcp"))
        };
        let resp = with_auth(
            req.timeout(Duration::from_secs(SYNC_TIMEOUT_SECS))
                .json(&payload),
            bearer_token,
        )
        .send()
        .await
        .map_err(|e| format!("同步 MCP {} 失败: {e}", server.id))?;
        if !resp.status().is_success() {
            return Err(format_hub_http_error(&format!("同步 MCP {}", server.id), resp).await);
        }
        next_owned.insert(server.id.clone());
    }

    // Only delete IDs that Desktop actually owns on THIS specific profile.
    for owned_id in prev_owned {
        if desired_ids.contains(&owned_id) {
            continue;
        }
        if !remote_servers.contains_key(&owned_id) {
            next_owned.remove(&owned_id);
            continue;
        }
        let resp = with_auth(
            client
                .delete(format!("{base}/api/hub/mcp/{owned_id}"))
                .timeout(Duration::from_secs(SYNC_TIMEOUT_SECS)),
            bearer_token,
        )
        .send()
        .await
        .map_err(|e| format!("删除设备 MCP {owned_id} 失败: {e}"))?;
        if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
            return Err(format_hub_http_error(&format!("删除设备 MCP {owned_id}"), resp).await);
        }
        next_owned.remove(&owned_id);
    }

    Ok(Some(next_owned.into_iter().collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preferences_update_is_atomic_on_validation_error() {
        let mut cfg = DesktopConfig::default();
        assert!(cfg.desktop_notifications_enabled);

        // Invalid webhook (enabled without URL) must NOT mutate notifications_enabled or output_language.
        let err = apply_preferences_update(
            &mut cfg,
            UpdateAppPreferencesInput {
                notifications_enabled: Some(false),
                output_language: Some("zh-CN".into()),
                webhook_enabled: Some(true),
                webhook_url: Some("".into()),
                public_base_url: None,
                default_general_profile_id: None,
            },
        );
        assert!(err.is_err());
        assert!(cfg.desktop_notifications_enabled);
        assert!(cfg.output_language.is_none());
        assert!(cfg.webhook.is_none());

        apply_preferences_update(
            &mut cfg,
            UpdateAppPreferencesInput {
                notifications_enabled: Some(false),
                output_language: Some("zh-CN".into()),
                webhook_enabled: Some(true),
                webhook_url: Some("https://open.feishu.cn/open-apis/bot/v2/hook/abc".into()),
                public_base_url: Some("mangosteen://open/".into()),
                default_general_profile_id: None,
            },
        )
        .unwrap();

        let view = build_app_preferences_view(&cfg);
        assert!(!view.notifications_enabled);
        assert_eq!(view.output_language, "zh-CN");
        assert!(view.output_language_configured);
        assert!(view.webhook_enabled);
        assert!(view.webhook_configured);
        assert_eq!(view.public_base_url, "mangosteen://open");
        assert_eq!(view.default_general_profile_id, None);
    }

    #[test]
    fn default_general_profile_preference_validates_and_clears() {
        let mut cfg = DesktopConfig::default();
        cfg.profiles.push(crate::profiles::HubProfile {
            id: "local-mac".into(),
            name: "本机 macOS".into(),
            url: "http://127.0.0.1:4318".into(),
            kind: crate::profiles::HubProfileKind::LocalMac,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: None,
            include_in_workspace: true,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        });

        // Unknown profile ID is rejected cleanly.
        assert!(apply_preferences_update(
            &mut cfg,
            UpdateAppPreferencesInput {
                default_general_profile_id: Some(Some("non-existent".into())),
                ..Default::default()
            },
        )
        .is_err());
        assert_eq!(cfg.default_general_profile_id, None);

        // Existing profile ID is accepted.
        apply_preferences_update(
            &mut cfg,
            UpdateAppPreferencesInput {
                default_general_profile_id: Some(Some("local-mac".into())),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(cfg.default_general_profile_id.as_deref(), Some("local-mac"));

        // Omitting field preserves existing selection.
        let omitted: UpdateAppPreferencesInput = serde_json::from_str(r#"{"notificationsEnabled":false}"#).unwrap();
        assert!(omitted.default_general_profile_id.is_none());
        apply_preferences_update(&mut cfg, omitted).unwrap();
        assert_eq!(cfg.default_general_profile_id.as_deref(), Some("local-mac"));

        // Explicit null clears back to auto.
        let clear: UpdateAppPreferencesInput = serde_json::from_str(r#"{"defaultGeneralProfileId":null}"#).unwrap();
        assert_eq!(clear.default_general_profile_id, Some(None));
        apply_preferences_update(&mut cfg, clear).unwrap();
        assert_eq!(cfg.default_general_profile_id, None);
    }

    #[test]
    fn mcp_upsert_clears_credentials_on_destination_change_and_rejects_empty_selected_scope() {
        let mut file = DesktopMcpConfigFile::default();

        // Selected scope with empty targets must be rejected (never silently widens to all devices).
        assert!(upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "bad-scope".into(),
                name: "Bad Scope".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: None,
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("selected".into()),
                target_profile_ids: vec![],
            },
        )
        .is_err());

        // Create stdio MCP with secret env
        let mut env = BTreeMap::new();
        env.insert("API_KEY".into(), "secret-123".into());
        upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "my-mcp".into(),
                name: "My MCP".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec!["-y".into(), "demo".into()],
                cwd: None,
                env,
                remove_env_keys: vec![],
                url: None,
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("selected".into()),
                target_profile_ids: vec!["prof-a".into()],
            },
        )
        .unwrap();

        // Same command -> preserves secret env
        let same_cmd = upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "my-mcp".into(),
                name: "My MCP v2".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec!["-y".into(), "demo".into()],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: None,
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("selected".into()),
                target_profile_ids: vec!["prof-a".into()],
            },
        )
        .unwrap();
        assert_eq!(same_cmd.env.get("API_KEY").map(String::as_str), Some("secret-123"));
        assert!(mcp_applies_to_profile(&same_cmd, "prof-a"));
        assert!(!mcp_applies_to_profile(&same_cmd, "prof-b"));

        // Changing command -> MUST clear old env secrets!
        let changed_cmd = upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "my-mcp".into(),
                name: "My MCP v3".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("uvx".into()),
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: None,
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("selected".into()),
                target_profile_ids: vec!["prof-a".into()],
            },
        )
        .unwrap();
        assert!(changed_cmd.env.is_empty());

        // HTTP origin change -> MUST clear old headers!
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer tok".into());
        upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "http-mcp".into(),
                name: "HTTP MCP".into(),
                transport: "http".into(),
                enabled: true,
                command: None,
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: Some("https://a.example.com/mcp".into()),
                headers,
                remove_header_keys: vec![],
                scope: Some("all".into()),
                target_profile_ids: vec![],
            },
        )
        .unwrap();

        let moved_origin = upsert_desktop_mcp(
            &mut file,
            UpsertDesktopMcpServerInput {
                id: "http-mcp".into(),
                name: "HTTP MCP".into(),
                transport: "http".into(),
                enabled: true,
                command: None,
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: Some("https://b.example.com/mcp".into()),
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("all".into()),
                target_profile_ids: vec![],
            },
        )
        .unwrap();
        assert!(moved_origin.headers.is_empty());
    }

    #[tokio::test]
    async fn mcp_sync_uses_put_hub_mcp_propagates_removed_keys_and_respects_per_profile_ownership() {
        use axum::{
            extract::{Path as AxumPath, State},
            http::StatusCode,
            routing::{delete, get},
            Json, Router,
        };
        use std::sync::{Arc, Mutex};

        let recorded: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let rec_put = recorded.clone();
        let rec_del = recorded.clone();

        let app = Router::new()
            .route(
                "/api/hub/mcp",
                get(|| async {
                    Json(json!({
                        "ok": true,
                        "servers": [
                            { "id": "shared-mcp", "envKeys": ["KEEP_ME", "OLD_SECRET"] },
                            { "id": "hub-only-same-id", "envKeys": [] }
                        ]
                    }))
                })
                .post(|| async { (StatusCode::CREATED, Json(json!({ "ok": true }))) })
                .put(move |State(log): State<Arc<Mutex<Vec<(String, String, Value)>>>>, Json(body): Json<Value>| async move {
                    log.lock().unwrap().push(("PUT".into(), "/api/hub/mcp".into(), body));
                    Json(json!({ "ok": true }))
                }),
            )
            .route(
                "/api/hub/mcp/{id}",
                delete(move |AxumPath(id): AxumPath<String>| {
                    let log = rec_del.clone();
                    async move {
                        log.lock().unwrap().push(("DELETE".into(), format!("/api/hub/mcp/{id}"), json!({})));
                        Json(json!({ "ok": true }))
                    }
                }),
            )
            .with_state(rec_put);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut env = BTreeMap::new();
        env.insert("KEEP_ME".into(), "val".into());
        let mut mcp_file = DesktopMcpConfigFile {
            schema_version: 1,
            managed: true,
            // Device B does NOT own `hub-only-same-id` (only Device A owned it).
            managed_by_profile: BTreeMap::from([
                ("prof-a".into(), vec!["hub-only-same-id".into()]),
                ("prof-b".into(), vec!["shared-mcp".into()]),
            ]),
            servers: vec![
                DesktopMcpServerConfig {
                    id: "shared-mcp".into(),
                    name: "Shared".into(),
                    transport: "stdio".into(),
                    enabled: true,
                    command: Some("npx".into()),
                    args: vec![],
                    cwd: None,
                    env,
                    url: None,
                    headers: BTreeMap::new(),
                    scope: "all".into(),
                    target_profile_ids: vec![],
                },
                DesktopMcpServerConfig {
                    id: "hub-only-same-id".into(),
                    name: "Only A".into(),
                    transport: "stdio".into(),
                    enabled: true,
                    command: Some("npx".into()),
                    args: vec![],
                    cwd: None,
                    env: BTreeMap::new(),
                    url: None,
                    headers: BTreeMap::new(),
                    scope: "selected".into(),
                    target_profile_ids: vec!["prof-a".into()],
                },
            ],
        };

        let client = reqwest::Client::new();
        let cfg = DesktopConfig::default();
        let owned = sync_app_settings_to_profile(
            &client,
            &format!("http://{addr}"),
            None,
            "prof-b",
            &cfg,
            &mcp_file,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(owned, vec!["shared-mcp".to_string()]);
        let log = recorded.lock().unwrap();
        // Must have updated via PUT /api/hub/mcp with removeEnvKeys=["OLD_SECRET"]
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].0, "PUT");
        assert_eq!(log[0].1, "/api/hub/mcp");
        assert_eq!(log[0].2["removeEnvKeys"], json!(["OLD_SECRET"]));
        // Empty/None cwd must be omitted (never serialized as `"cwd": null`, which older Hubs reject with HTTP 400).
        assert!(log[0].2.get("cwd").is_none());
        // Must NOT have deleted `hub-only-same-id` on prof-b because prof-b never owned it!
        assert!(!log.iter().any(|(m, _, _)| m == "DELETE"));

        // Now remove `shared-mcp` -> prof-b DOES own it, so DELETE MUST fire.
        mcp_file.servers.retain(|s| s.id != "shared-mcp");
        drop(log);
        let owned2 = sync_app_settings_to_profile(
            &client,
            &format!("http://{addr}"),
            None,
            "prof-b",
            &cfg,
            &mcp_file,
        )
        .await
        .unwrap()
        .unwrap();
        assert!(owned2.is_empty());
        let log2 = recorded.lock().unwrap();
        assert!(log2.iter().any(|(m, p, _)| m == "DELETE" && p == "/api/hub/mcp/shared-mcp"));
    }

    #[tokio::test]
    async fn mcp_sync_surfaces_hub_error_detail_on_http_400() {
        use axum::{http::StatusCode, routing::get, Json, Router};

        let app = Router::new().route(
            "/api/hub/mcp",
            get(|| async { Json(json!({ "ok": true, "servers": [] })) }).post(|| async {
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": { "code": "invalid_input", "message": "mcpServer.cwd 格式不合法" } })),
                )
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mcp_file = DesktopMcpConfigFile {
            schema_version: 1,
            managed: true,
            managed_by_profile: BTreeMap::new(),
            servers: vec![DesktopMcpServerConfig {
                id: "gitee-ent".into(),
                name: "Gitee MCP".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec!["-y".into(), "@gitee/mcp-gitee-ent@latest".into()],
                cwd: None,
                env: BTreeMap::new(),
                url: None,
                headers: BTreeMap::new(),
                scope: "all".into(),
                target_profile_ids: vec![],
            }],
        };

        let client = reqwest::Client::new();
        let cfg = DesktopConfig::default();
        let err = sync_app_settings_to_profile(
            &client,
            &format!("http://{addr}"),
            None,
            "prof-a",
            &cfg,
            &mcp_file,
        )
        .await
        .unwrap_err();
        assert!(err.contains("HTTP 400"), "unexpected error: {err}");
        assert!(
            err.contains("mcpServer.cwd 格式不合法"),
            "missing hub error detail: {err}"
        );
    }
}
