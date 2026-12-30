//! Native Rust Feishu Long-Connection (WebSocket + `pbbp2` Protobuf) and OpenAPI HTTP client,
//! event parsers, secret storage (`0o600`), and `ChannelTransport` adapter.
//!
//! Replaces `@larksuiteoapi/node-sdk` completely using `tokio-tungstenite` + `prost` + `reqwest`.
//! Mirrors `src/hub/channels/feishu.ts`.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file, create_dir_all_with_mode};
use mgs_protocol::{MAX_ATTACHMENT_BYTES, MangosteenError, MangosteenErrorCode, MangosteenResult};
use rand::Rng;
use regex::Regex;
use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::channels::cards::ChannelOutboundMessage;
use crate::channels::channel_store::ChannelStore;
use crate::channels::controller::{
    ChannelAttentionEvent, ChannelCardActionContext, ChannelController, ChannelControllerDeps,
    ChannelTransport, DefaultWorkspaceResolver, FocusChangeCallback, InboundMessage,
    InboundResource, InboundResourceType, ModelsResolver, ProjectsResolver, TaskUpdatedCallback,
    TaskUrlBuilder,
};
use crate::channels::feishu_cards::{build_card_action_http_response, render_feishu_card};
use crate::channels::feishu_proto::{
    FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, FragmentCache, HEADER_MESSAGE_ID, HEADER_SEQ,
    HEADER_SUM, HEADER_TYPE, MSG_TYPE_CARD, MSG_TYPE_EVENT, MSG_TYPE_PING, MSG_TYPE_PONG, PbFrame,
    WS_ERR_INTERNAL_ERROR, WS_ERR_OK, WsClientConfig, WsEndpointRequest, WsEndpointResponse,
};
use crate::channels::workspace_backend::{BoxFuture, ChannelWorkspace, ChannelWorkspaceBackend};
use crate::registry::resolve_hub_dir;

pub const DEFAULT_FEISHU_OPENAPI_BASE_URL: &str = "https://open.feishu.cn";
pub const FEISHU_WS_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
/// Seconds without a pong or any inbound frame after sending a ping before terminating and reconnecting.
pub const FEISHU_WS_PING_TIMEOUT_SEC: u64 = 15;
const FEISHU_SCOPE_MISSING_CODE: i64 = 99_991_672;
const FEISHU_TOKEN_INVALID_CODES: &[i64] = &[99_991_661, 99_991_663, 99_991_668];

static MENU_COMMAND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[A-Za-z0-9_-]{1,32}$").expect("valid menu command regex"));

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sanitize_feishu_msg(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(240).collect()
}

/// Error returned when a Feishu OpenAPI request fails or returns a non-zero business code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeishuSendError {
    pub code: Option<i64>,
    pub status: Option<u16>,
    pub feishu_msg: Option<String>,
}

impl FeishuSendError {
    pub fn new(code: Option<i64>, feishu_msg: Option<String>) -> Self {
        Self {
            code,
            status: None,
            feishu_msg,
        }
    }

    pub fn with_status(status: Option<u16>, code: Option<i64>, feishu_msg: Option<String>) -> Self {
        Self {
            code,
            status,
            feishu_msg,
        }
    }
}

impl fmt::Display for FeishuSendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.code {
            Some(c) => write!(f, "Feishu message rejected ({c})"),
            None => write!(f, "Feishu message rejected (unknown)"),
        }
    }
}

impl std::error::Error for FeishuSendError {}

pub fn format_feishu_api_error(error: &FeishuSendError) -> String {
    let mut parts = Vec::new();
    if let Some(status) = error.status {
        parts.push(format!("HTTP {status}"));
    }
    if let Some(code) = error.code {
        parts.push(format!("错误码 {code}"));
    }
    if let Some(msg) = error.feishu_msg.as_deref() {
        let cleaned = sanitize_feishu_msg(msg);
        if !cleaned.is_empty() {
            parts.push(cleaned);
        }
    }
    parts.join(" / ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeishuConfig {
    pub app_id: String,
    pub app_secret: String,
    pub open_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeishuEnvConfig {
    None,
    Invalid { error: String },
    Ok(FeishuConfig),
}

/// Reads `MANGOSTEEN_FEISHU_*` variables. Any variable being set means the environment
/// owns the bot; an incomplete or unreadable setup is reported as `Invalid` instead of
/// falling back to saved settings.
pub fn read_feishu_env_config() -> FeishuEnvConfig {
    let app_id = std::env::var("MANGOSTEEN_FEISHU_APP_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let secret_file = std::env::var("MANGOSTEEN_FEISHU_APP_SECRET_FILE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let open_id = std::env::var("MANGOSTEEN_FEISHU_OPEN_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if app_id.is_none() && secret_file.is_none() && open_id.is_none() {
        return FeishuEnvConfig::None;
    }
    let (Some(app_id), Some(secret_file), Some(open_id)) = (app_id, secret_file, open_id) else {
        return FeishuEnvConfig::Invalid {
            error: "环境变量需要同时设置 APP_ID、APP_SECRET_FILE 和以 ou_ 开头的 OPEN_ID"
                .to_string(),
        };
    };
    if !open_id.starts_with("ou_") {
        return FeishuEnvConfig::Invalid {
            error: "环境变量需要同时设置 APP_ID、APP_SECRET_FILE 和以 ou_ 开头的 OPEN_ID"
                .to_string(),
        };
    }
    // Pass a file path in the environment so agent and check subprocesses never inherit the secret value.
    if let Ok(raw) = std::fs::read_to_string(&secret_file) {
        let app_secret = raw.trim().to_string();
        if !app_secret.is_empty() {
            return FeishuEnvConfig::Ok(FeishuConfig {
                app_id,
                app_secret,
                open_id,
            });
        }
    }
    // Keep filesystem paths and error details out of logs and responses.
    FeishuEnvConfig::Invalid {
        error: "环境变量指定的 App Secret 文件为空或无法读取".to_string(),
    }
}

pub fn feishu_channel_state_path_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("channels").join("feishu.json")
}

pub fn feishu_channel_state_path() -> PathBuf {
    feishu_channel_state_path_in_hub(&resolve_hub_dir())
}

/// App Secret saved from the settings UI. Kept out of `hub.json`, API responses, and agent environments.
pub fn feishu_secret_path_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("secrets").join("feishu_app_secret")
}

pub fn feishu_secret_path() -> PathBuf {
    feishu_secret_path_in_hub(&resolve_hub_dir())
}

pub fn read_feishu_secret_in_hub(hub_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(feishu_secret_path_in_hub(hub_dir)).ok()?;
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub fn read_feishu_secret() -> Option<String> {
    read_feishu_secret_in_hub(&resolve_hub_dir())
}

pub fn write_feishu_secret_in_hub(hub_dir: &Path, secret: &str) -> MangosteenResult<()> {
    let file_path = feishu_secret_path_in_hub(hub_dir);
    if let Some(parent) = file_path.parent() {
        create_dir_all_with_mode(parent, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建飞书密钥目录失败：{err}"),
            )
        })?;
    }
    atomic_write_file(
        &file_path,
        &format!("{secret}\n"),
        AtomicWriteOptions {
            mode: Some(0o600),
            durable: true,
        },
    )
}

pub fn write_feishu_secret(secret: &str) -> MangosteenResult<()> {
    write_feishu_secret_in_hub(&resolve_hub_dir(), secret)
}

pub fn clear_feishu_secret_in_hub(hub_dir: &Path) {
    let _ = std::fs::remove_file(feishu_secret_path_in_hub(hub_dir));
}

pub fn clear_feishu_secret() {
    clear_feishu_secret_in_hub(&resolve_hub_dir());
}

fn unwrap_event_body(raw: &Value) -> &Value {
    raw.get("event").filter(|v| v.is_object()).unwrap_or(raw)
}

fn parse_post_content(raw: &Value) -> (String, Vec<InboundResource>) {
    let Some(obj) = raw.as_object() else {
        return (String::new(), Vec::new());
    };
    // Post content can be either `{ title, content }` or `{ zh_cn: { title, content } }`.
    let localized = if obj.get("content").is_some_and(Value::is_array) {
        Some(obj)
    } else {
        obj.get("zh_cn")
            .and_then(Value::as_object)
            .filter(|o| o.get("content").is_some_and(Value::is_array))
            .or_else(|| {
                obj.get("en_us")
                    .and_then(Value::as_object)
                    .filter(|o| o.get("content").is_some_and(Value::is_array))
            })
            .or_else(|| {
                obj.values().find_map(|v| {
                    v.as_object()
                        .filter(|o| o.get("content").is_some_and(Value::is_array))
                })
            })
    };
    let Some(localized) = localized else {
        return (String::new(), Vec::new());
    };
    let Some(rows) = localized.get("content").and_then(Value::as_array) else {
        return (String::new(), Vec::new());
    };

    let mut lines = Vec::new();
    if let Some(title) = localized
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(title.to_string());
    }
    let mut resources = Vec::new();
    for row in rows {
        let Some(nodes) = row.as_array() else {
            continue;
        };
        let mut parts = Vec::new();
        for node in nodes {
            let Some(el) = node.as_object() else {
                continue;
            };
            match el.get("tag").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = el.get("text").and_then(Value::as_str) {
                        parts.push(t.to_string());
                    }
                }
                Some("a") => {
                    if let Some(t) = el.get("text").and_then(Value::as_str) {
                        if let Some(href) = el.get("href").and_then(Value::as_str) {
                            parts.push(format!("{t} ({href})"));
                        } else {
                            parts.push(t.to_string());
                        }
                    }
                }
                Some("img") => {
                    if let Some(key) = el
                        .get("image_key")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        resources.push(InboundResource {
                            resource_type: InboundResourceType::Image,
                            key: key.to_string(),
                            name: None,
                        });
                    }
                }
                _ => {}
            }
        }
        let line = parts.join("").trim().to_string();
        if !line.is_empty() {
            lines.push(line);
        }
    }
    (lines.join("\n").trim().to_string(), resources)
}

/// Keeps only the owner's private messages (`text`, `image`, `file`, rich-text `post`)
/// and converts them to channel input.
pub fn to_inbound_message(raw_event: &Value, owner_open_id: &str) -> Option<InboundMessage> {
    let event = unwrap_event_body(raw_event);
    let sender = event.get("sender")?.as_object()?;
    if sender.get("sender_type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    if sender
        .get("sender_id")
        .and_then(|s| s.get("open_id"))
        .and_then(Value::as_str)
        != Some(owner_open_id)
    {
        return None;
    }
    let message = event.get("message")?.as_object()?;
    if message.get("chat_type").and_then(Value::as_str) != Some("p2p") {
        return None;
    }
    let message_id = message
        .get("message_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let content_str = message.get("content").and_then(Value::as_str)?;
    let parsed = serde_json::from_str::<Value>(content_str).ok()?;
    let parsed_obj = parsed.as_object()?;

    let mut text = String::new();
    let mut resources: Vec<InboundResource> = Vec::new();
    match message.get("message_type").and_then(Value::as_str)? {
        "text" => {
            let t = parsed_obj.get("text").and_then(Value::as_str)?.trim();
            if t.is_empty() {
                return None;
            }
            text = t.to_string();
        }
        "image" => {
            let key = parsed_obj.get("image_key").and_then(Value::as_str)?.trim();
            if key.is_empty() {
                return None;
            }
            resources.push(InboundResource {
                resource_type: InboundResourceType::Image,
                key: key.to_string(),
                name: None,
            });
        }
        "file" => {
            let key = parsed_obj.get("file_key").and_then(Value::as_str)?.trim();
            if key.is_empty() {
                return None;
            }
            let name = parsed_obj
                .get("file_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            resources.push(InboundResource {
                resource_type: InboundResourceType::File,
                key: key.to_string(),
                name,
            });
        }
        "post" => {
            let (post_text, post_resources) = parse_post_content(&parsed);
            if post_text.is_empty() && post_resources.is_empty() {
                return None;
            }
            text = post_text;
            resources = post_resources;
        }
        _ => return None,
    }

    let parent_id = message
        .get("parent_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let root_id = message
        .get("root_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Some(InboundMessage {
        message_id: message_id.to_string(),
        text,
        resources: (!resources.is_empty()).then_some(resources),
        parent_id,
        root_id,
    })
}

/// Converts a bot custom-menu click event (`application.bot.menu_v6`) into a slash command.
pub fn to_menu_inbound_message(raw_event: &Value, owner_open_id: &str) -> Option<InboundMessage> {
    let event = unwrap_event_body(raw_event);
    let op_open_id = event
        .get("operator")
        .and_then(|o| o.get("operator_id"))
        .and_then(|id| id.get("open_id"))
        .and_then(Value::as_str)?;
    if op_open_id != owner_open_id {
        return None;
    }
    let raw_key = event.get("event_key").and_then(Value::as_str)?.trim();
    if raw_key.is_empty() {
        return None;
    }
    let command = if raw_key.starts_with('/') {
        raw_key.to_string()
    } else {
        format!("/{raw_key}")
    };
    if !MENU_COMMAND_RE.is_match(&command) {
        return None;
    }
    let id = event
        .get("event_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            raw_event
                .get("header")
                .and_then(|h| h.get("event_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| {
            let ts = event
                .get("timestamp")
                .and_then(|v| {
                    v.as_str()
                        .map(ToString::to_string)
                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                })
                .unwrap_or_else(|| now_millis().to_string());
            format!("{ts}:{command}")
        });
    Some(InboundMessage {
        message_id: format!("menu:{id}"),
        text: command,
        resources: None,
        parent_id: None,
        root_id: None,
    })
}

/// Validates a `card.action.trigger` event against the owner `open_id` and extracts its callback value.
pub fn extract_card_action_value(
    raw_event: &Value,
    owner_open_id: &str,
) -> Option<Map<String, Value>> {
    let event = unwrap_event_body(raw_event);
    let op_open_id = event
        .get("operator")
        .and_then(|o| o.get("open_id"))
        .and_then(Value::as_str)?;
    if op_open_id != owner_open_id {
        return None;
    }
    event
        .get("action")
        .and_then(|a| a.get("value"))
        .and_then(Value::as_object)
        .cloned()
}

/// Extracts `form_value` and `open_message_id` from a `card.action.trigger` event.
pub fn extract_card_action_context(raw_event: &Value) -> ChannelCardActionContext {
    let event = unwrap_event_body(raw_event);
    let form_value = event
        .get("action")
        .and_then(|a| a.get("form_value"))
        .and_then(Value::as_object)
        .cloned();
    let message_id = event
        .get("context")
        .and_then(|c| c.get("open_message_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            event
                .get("open_message_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(ToString::to_string);
    ChannelCardActionContext {
        form_value,
        message_id,
    }
}

/// Options configuring the native Rust Feishu OpenAPI & WebSocket client.
#[derive(Debug, Clone)]
pub struct FeishuClientOptions {
    /// Base OpenAPI URL (defaults to `https://open.feishu.cn`). Override for local mock servers.
    pub base_url: String,
    pub handshake_timeout: Duration,
    pub ping_timeout: Duration,
    pub http_timeout: Duration,
    /// Optional cap on reconnect sleep in tests so reconnect paths verify quickly.
    pub max_reconnect_delay: Option<Duration>,
    /// Optional override for initial reconnect jitter (set `false` in deterministic tests).
    pub enable_reconnect_jitter: bool,
}

impl Default for FeishuClientOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_FEISHU_OPENAPI_BASE_URL.to_string(),
            handshake_timeout: Duration::from_millis(FEISHU_WS_HANDSHAKE_TIMEOUT_MS),
            ping_timeout: Duration::from_secs(FEISHU_WS_PING_TIMEOUT_SEC),
            http_timeout: Duration::from_secs(30),
            max_reconnect_delay: None,
            enable_reconnect_jitter: true,
        }
    }
}

struct CachedTenantToken {
    token: String,
    expires_at: Instant,
}

#[derive(Debug, Deserialize)]
struct TenantTokenResponse {
    code: i64,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    tenant_access_token: String,
    #[serde(default)]
    expire: u64,
}

fn none_default<T>() -> Option<T> {
    None
}

#[derive(Debug, Deserialize)]
struct FeishuApiEnvelope<T> {
    code: i64,
    #[serde(default)]
    msg: String,
    #[serde(default = "none_default")]
    data: Option<T>,
}

#[derive(Debug, Deserialize)]
struct MessageIdData {
    #[serde(default)]
    message_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReactionIdData {
    #[serde(default)]
    reaction_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ImageKeyData {
    #[serde(default)]
    image_key: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FileKeyData {
    #[serde(default)]
    file_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NegotiatedWsEndpoint {
    pub url: String,
    pub device_id: String,
    pub service_id: i32,
    pub client_config: WsClientConfig,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeishuWsNegotiateError {
    pub code: Option<i64>,
    pub retryable: bool,
    pub message: String,
}

impl fmt::Display for FeishuWsNegotiateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for FeishuWsNegotiateError {}

/// Pure native Rust Feishu OpenAPI HTTP client using `reqwest`.
#[derive(Clone)]
pub struct FeishuOpenApiClient {
    config: FeishuConfig,
    base_url: String,
    http: reqwest::Client,
    token_cache: Arc<AsyncMutex<Option<CachedTenantToken>>>,
}

impl FeishuOpenApiClient {
    pub fn new(config: FeishuConfig, options: &FeishuClientOptions) -> MangosteenResult<Self> {
        let http = reqwest::Client::builder()
            .timeout(options.http_timeout)
            .build()
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("初始化飞书 HTTP 客户端失败：{err}"),
                )
            })?;
        Ok(Self {
            config,
            base_url: options.base_url.trim_end_matches('/').to_string(),
            http,
            token_cache: Arc::new(AsyncMutex::new(None)),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Invalidates the cached `tenant_access_token` so the next call fetches a fresh token.
    pub async fn invalidate_tenant_token(&self) {
        let mut guard = self.token_cache.lock().await;
        *guard = None;
    }

    /// Fetches or returns the cached `tenant_access_token` (`POST /open-apis/auth/v3/tenant_access_token/internal`).
    pub async fn get_tenant_access_token(&self) -> Result<String, FeishuSendError> {
        let mut guard = self.token_cache.lock().await;
        if let Some(cached) = guard.as_ref()
            && Instant::now() < cached.expires_at
        {
            return Ok(cached.token.clone());
        }

        let url = format!(
            "{}/open-apis/auth/v3/tenant_access_token/internal",
            self.base_url
        );
        let resp = self
            .http
            .post(&url)
            .json(&json!({
                "app_id": self.config.app_id,
                "app_secret": self.config.app_secret,
            }))
            .send()
            .await
            .map_err(|err| {
                FeishuSendError::with_status(None, None, Some(format!("request error: {err}")))
            })?;
        let status = resp.status();
        let body: TenantTokenResponse = resp.json().await.map_err(|err| {
            FeishuSendError::with_status(
                Some(status.as_u16()),
                None,
                Some(format!("invalid json: {err}")),
            )
        })?;
        if body.code != 0 || body.tenant_access_token.trim().is_empty() {
            return Err(FeishuSendError::with_status(
                Some(status.as_u16()),
                Some(body.code),
                (!body.msg.is_empty()).then_some(body.msg),
            ));
        }
        let ttl_secs = body.expire.saturating_sub(120).max(30);
        let token = body.tenant_access_token.trim().to_string();
        *guard = Some(CachedTenantToken {
            token: token.clone(),
            expires_at: Instant::now() + Duration::from_secs(ttl_secs),
        });
        Ok(token)
    }

    /// Negotiates a long-connection WebSocket endpoint (`POST /callback/ws/endpoint`).
    pub async fn negotiate_ws_endpoint(
        &self,
    ) -> Result<NegotiatedWsEndpoint, FeishuWsNegotiateError> {
        let url = format!("{}/callback/ws/endpoint", self.base_url);
        let req_body = WsEndpointRequest {
            app_id: self.config.app_id.clone(),
            app_secret: self.config.app_secret.clone(),
        };
        let resp = self
            .http
            .post(&url)
            .header("locale", "zh")
            .json(&req_body)
            .send()
            .await
            .map_err(|_| FeishuWsNegotiateError {
                code: None,
                retryable: true,
                message: "飞书长连接节点协商请求失败".to_string(),
            })?;
        let status = resp.status();
        if !status.is_success() {
            return Err(FeishuWsNegotiateError {
                code: Some(status.as_u16() as i64),
                retryable: status.is_server_error() || status.as_u16() == 429,
                message: format!("飞书长连接节点协商 HTTP {}", status.as_u16()),
            });
        }
        let body: WsEndpointResponse = resp.json().await.map_err(|_| FeishuWsNegotiateError {
            code: None,
            retryable: true,
            message: "飞书长连接节点协商响应解析失败".to_string(),
        })?;
        if body.code != WS_ERR_OK {
            let retryable = body.code == WS_ERR_INTERNAL_ERROR;
            return Err(FeishuWsNegotiateError {
                code: Some(body.code),
                retryable,
                message: format!("飞书长连接节点协商失败（错误码 {}）", body.code),
            });
        }
        let data = body.data.ok_or_else(|| FeishuWsNegotiateError {
            code: None,
            retryable: true,
            message: "飞书长连接节点协商缺少连接地址".to_string(),
        })?;
        let parsed_url = Url::parse(&data.url).map_err(|_| FeishuWsNegotiateError {
            code: None,
            retryable: true,
            message: "飞书长连接地址格式无效".to_string(),
        })?;
        let mut device_id = String::new();
        let mut service_id: i32 = 0;
        for (k, v) in parsed_url.query_pairs() {
            if k == "device_id" {
                device_id = v.into_owned();
            } else if k == "service_id" {
                service_id = v.parse::<i32>().unwrap_or(0);
            }
        }
        Ok(NegotiatedWsEndpoint {
            url: data.url,
            device_id,
            service_id,
            client_config: data.client_config,
        })
    }

    async fn parse_api_response<T: for<'de> Deserialize<'de>>(
        resp: reqwest::Response,
    ) -> Result<Option<T>, FeishuSendError> {
        let status = resp.status();
        let raw_bytes = resp.bytes().await.map_err(|err| {
            FeishuSendError::with_status(
                Some(status.as_u16()),
                None,
                Some(format!("read response failed: {err}")),
            )
        })?;
        let parsed = serde_json::from_slice::<FeishuApiEnvelope<T>>(&raw_bytes);
        match parsed {
            Ok(env) => {
                if env.code != 0 {
                    return Err(FeishuSendError::with_status(
                        Some(status.as_u16()),
                        Some(env.code),
                        (!env.msg.is_empty()).then_some(sanitize_feishu_msg(&env.msg)),
                    ));
                }
                if !status.is_success() {
                    return Err(FeishuSendError::with_status(
                        Some(status.as_u16()),
                        None,
                        None,
                    ));
                }
                Ok(env.data)
            }
            Err(_) => {
                let snippet = String::from_utf8_lossy(&raw_bytes);
                Err(FeishuSendError::with_status(
                    Some(status.as_u16()),
                    None,
                    Some(sanitize_feishu_msg(&snippet)),
                ))
            }
        }
    }

    fn is_invalid_token_error(err: &FeishuSendError) -> bool {
        err.code
            .is_some_and(|c| FEISHU_TOKEN_INVALID_CODES.contains(&c))
    }

    /// `POST /open-apis/im/v1/messages?receive_id_type={receive_id_type}`
    pub async fn create_message(
        &self,
        receive_id: &str,
        receive_id_type: &str,
        msg_type: &str,
        content: &str,
        uuid: Option<&str>,
    ) -> Result<Option<String>, FeishuSendError> {
        let mut body = json!({
            "receive_id": receive_id,
            "msg_type": msg_type,
            "content": content,
        });
        if let Some(u) = uuid.filter(|s| !s.is_empty())
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("uuid".to_string(), Value::String(u.to_string()));
        }
        let url = format!(
            "{}/open-apis/im/v1/messages?receive_id_type={receive_id_type}",
            self.base_url
        );
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<MessageIdData>(resp).await {
                Ok(data) => return Ok(data.and_then(|d| d.message_id)),
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    /// `POST /open-apis/im/v1/messages/{message_id}/reply`
    pub async fn reply_message(
        &self,
        message_id: &str,
        msg_type: &str,
        content: &str,
        uuid: Option<&str>,
    ) -> Result<Option<String>, FeishuSendError> {
        let mut body = json!({
            "msg_type": msg_type,
            "content": content,
        });
        if let Some(u) = uuid.filter(|s| !s.is_empty())
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("uuid".to_string(), Value::String(u.to_string()));
        }
        let url = format!(
            "{}/open-apis/im/v1/messages/{message_id}/reply",
            self.base_url
        );
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<MessageIdData>(resp).await {
                Ok(data) => return Ok(data.and_then(|d| d.message_id)),
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    /// `PATCH /open-apis/im/v1/messages/{message_id}`
    pub async fn patch_message(
        &self,
        message_id: &str,
        content: &str,
    ) -> Result<(), FeishuSendError> {
        let body = json!({ "content": content });
        let url = format!("{}/open-apis/im/v1/messages/{message_id}", self.base_url);
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let resp = self
                .http
                .patch(&url)
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<Value>(resp).await {
                Ok(_) => return Ok(()),
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    /// `POST /open-apis/im/v1/messages/{message_id}/reactions`
    pub async fn create_reaction(
        &self,
        message_id: &str,
        emoji_type: &str,
    ) -> Result<Option<String>, FeishuSendError> {
        let body = json!({
            "reaction_type": { "emoji_type": emoji_type }
        });
        let url = format!(
            "{}/open-apis/im/v1/messages/{message_id}/reactions",
            self.base_url
        );
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<ReactionIdData>(resp).await {
                Ok(data) => return Ok(data.and_then(|d| d.reaction_id)),
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    /// `GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type={resource_type}`
    ///
    /// Streams response chunks with a strict `max_bytes` ceiling (`PayloadTooLarge` on overflow).
    pub async fn download_message_resource(
        &self,
        message_id: &str,
        file_key: &str,
        resource_type: &str,
        max_bytes: usize,
    ) -> MangosteenResult<Vec<u8>> {
        let url = format!(
            "{}/open-apis/im/v1/messages/{message_id}/resources/{file_key}?type={resource_type}",
            self.base_url
        );
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await.map_err(|err| {
                let detail = format_feishu_api_error(&err);
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "飞书附件下载失败{}，请确认应用已开通 im:message:readonly（或 im:message）权限并发布版本",
                        if detail.is_empty() {
                            String::new()
                        } else {
                            format!("（{detail}）")
                        }
                    ),
                )
            })?;
            let resp = self
                .http
                .get(&url)
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|_| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "飞书附件下载失败，请确认应用已开通 im:message:readonly（或 im:message）权限并发布版本",
                    )
                })?;
            let status = resp.status();
            if !status.is_success() {
                let raw = resp.bytes().await.unwrap_or_default();
                let code = serde_json::from_slice::<Value>(&raw)
                    .ok()
                    .and_then(|v| v.get("code").and_then(Value::as_i64));
                if attempt == 0 && code.is_some_and(|c| FEISHU_TOKEN_INVALID_CODES.contains(&c)) {
                    self.invalidate_tenant_token().await;
                    continue;
                }
                let mut detail_parts = vec![format!("HTTP {}", status.as_u16())];
                if let Some(c) = code {
                    detail_parts.push(format!("错误码 {c}"));
                }
                let detail = detail_parts.join(" / ");
                tracing::warn!("飞书附件下载失败（{detail}）");
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "飞书附件下载失败（{detail}），请确认应用已开通 im:message:readonly（或 im:message）权限并发布版本"
                    ),
                ));
            }

            let mut out = Vec::new();
            let mut stream = resp.bytes_stream();
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|_| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "飞书附件下载中断，请稍后重试",
                    )
                })?;
                if out.len().saturating_add(chunk.len()) > max_bytes {
                    let mb = (max_bytes as f64 / (1024.0 * 1024.0)).round() as usize;
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::PayloadTooLarge,
                        format!("附件超过单文件 {mb}MB 上限"),
                    ));
                }
                out.extend_from_slice(&chunk);
            }
            return Ok(out);
        }
        unreachable!("loop returns on second attempt")
    }

    /// `POST /open-apis/im/v1/images` (multipart `image_type=message`).
    pub async fn upload_image(
        &self,
        bytes: Vec<u8>,
        filename: &str,
    ) -> Result<Option<String>, FeishuSendError> {
        let url = format!("{}/open-apis/im/v1/images", self.base_url);
        let safe_name = if filename.trim().is_empty() {
            "image.png".to_string()
        } else {
            filename.to_string()
        };
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let part = Part::bytes(bytes.clone()).file_name(safe_name.clone());
            let form = Form::new()
                .text("image_type", "message")
                .part("image", part);
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .multipart(form)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<ImageKeyData>(resp).await {
                Ok(data) => {
                    let key = data
                        .and_then(|d| d.image_key)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    return Ok(key);
                }
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }

    /// `POST /open-apis/im/v1/files` (multipart `file_type`, `file_name`, `file`).
    pub async fn upload_file(
        &self,
        bytes: Vec<u8>,
        file_type: &str,
        file_name: &str,
    ) -> Result<Option<String>, FeishuSendError> {
        let url = format!("{}/open-apis/im/v1/files", self.base_url);
        let safe_name = if file_name.trim().is_empty() {
            "attachment.bin".to_string()
        } else {
            file_name.to_string()
        };
        for attempt in 0..2 {
            let token = self.get_tenant_access_token().await?;
            let part = Part::bytes(bytes.clone()).file_name(safe_name.clone());
            let form = Form::new()
                .text("file_type", file_type.to_string())
                .text("file_name", safe_name.clone())
                .part("file", part);
            let resp = self
                .http
                .post(&url)
                .bearer_auth(&token)
                .multipart(form)
                .send()
                .await
                .map_err(|err| {
                    FeishuSendError::with_status(None, None, Some(format!("network error: {err}")))
                })?;
            match Self::parse_api_response::<FileKeyData>(resp).await {
                Ok(data) => {
                    let key = data
                        .and_then(|d| d.file_key)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    return Ok(key);
                }
                Err(err) if attempt == 0 && Self::is_invalid_token_error(&err) => {
                    self.invalidate_tenant_token().await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("loop returns on second attempt")
    }
}

/// Lifecycle callbacks for the Feishu WebSocket long-connection client.
#[derive(Default)]
pub struct FeishuConnectionCallbacks {
    pub on_ready: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_reconnecting: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_error: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// Callback interface handling decoded `event` and `card` payloads from the WebSocket client.
pub trait FeishuWsEventHandler: Send + Sync {
    /// Handles a decoded JSON event/card payload.
    ///
    /// - `frame_type`: `"event"` or `"card"` from `pbbp2.Frame` header `type`.
    /// - `event_type`: `header.event_type` (e.g. `im.message.receive_v1`, `card.action.trigger`).
    /// - Returns `Ok(Some(json))` to include base64-encoded JSON `data` in the `code: 200` ACK frame
    ///   (used by `card.action.trigger`), or `Ok(None)` for a plain `{ "code": 200 }` ACK.
    fn on_data<'a>(
        &'a self,
        frame_type: &'a str,
        event_type: Option<&'a str>,
        payload: Value,
    ) -> BoxFuture<'a, Result<Option<Value>, String>>;
}

fn extract_event_type(frame_type: &str, payload: &Value) -> Option<String> {
    if let Some(et) = payload
        .get("header")
        .and_then(|h| h.get("event_type"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(et.to_string());
    }
    if let Some(et) = payload
        .get("type")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Some(et.to_string());
    }
    if frame_type == MSG_TYPE_CARD {
        return Some("card.action.trigger".to_string());
    }
    None
}

/// Native Rust Feishu Long-Connection WebSocket client (`pbbp2` over `tokio-tungstenite`).
pub struct FeishuWsClient {
    cancel: CancellationToken,
}

impl FeishuWsClient {
    /// Spawns the long-connection task with endpoint negotiation, `ping`/`pong` keepalive,
    /// fragment reassembly, immediate protobuf ACK frames, and exponential backoff reconnect.
    pub fn spawn(
        api: FeishuOpenApiClient,
        options: FeishuClientOptions,
        handler: Arc<dyn FeishuWsEventHandler>,
        callbacks: FeishuConnectionCallbacks,
    ) -> Self {
        let cancel = CancellationToken::new();
        let cancel_bg = cancel.clone();
        tokio::spawn(async move {
            Self::run_loop(api, options, handler, callbacks, cancel_bg).await;
        });
        Self { cancel }
    }

    pub fn stop(&self) {
        self.cancel.cancel();
    }

    fn compute_backoff_delay(
        attempt: u32,
        cfg: &WsClientConfig,
        options: &FeishuClientOptions,
    ) -> Duration {
        let base_secs = cfg.reconnect_interval.max(1);
        let mult = 1u64.checked_shl(attempt.min(5)).unwrap_or(32);
        let mut secs = base_secs.saturating_mul(mult).min(300);
        if options.enable_reconnect_jitter && cfg.reconnect_nonce > 0 {
            let jitter = rand::thread_rng().gen_range(0..=cfg.reconnect_nonce);
            secs = secs.saturating_add(jitter);
        }
        let delay = Duration::from_secs(secs);
        match options.max_reconnect_delay {
            Some(cap) => delay.min(cap),
            None => delay,
        }
    }

    async fn run_loop(
        api: FeishuOpenApiClient,
        options: FeishuClientOptions,
        handler: Arc<dyn FeishuWsEventHandler>,
        callbacks: FeishuConnectionCallbacks,
        cancel: CancellationToken,
    ) {
        let mut client_config = WsClientConfig::default();
        let mut attempt: u32 = 0;
        let mut had_connected = false;

        loop {
            if cancel.is_cancelled() {
                break;
            }

            let negotiated = tokio::select! {
                _ = cancel.cancelled() => break,
                res = api.negotiate_ws_endpoint() => res,
            };

            let endpoint = match negotiated {
                Ok(ep) => {
                    client_config = ep.client_config.clone();
                    ep
                }
                Err(err) => {
                    tracing::warn!("{}", err.message);
                    if !err.retryable {
                        if let Some(cb) = callbacks.on_error.as_ref() {
                            cb();
                        }
                        break;
                    }
                    if client_config.reconnect_count >= 0
                        && (attempt as i32) >= client_config.reconnect_count
                    {
                        if let Some(cb) = callbacks.on_error.as_ref() {
                            cb();
                        }
                        break;
                    }
                    if had_connected {
                        if let Some(cb) = callbacks.on_reconnecting.as_ref() {
                            cb();
                        }
                    } else if let Some(cb) = callbacks.on_error.as_ref() {
                        cb();
                    }
                    let delay = Self::compute_backoff_delay(attempt, &client_config, &options);
                    attempt = attempt.saturating_add(1);
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
            };

            let connect_res = tokio::select! {
                _ = cancel.cancelled() => break,
                res = tokio::time::timeout(
                    options.handshake_timeout,
                    tokio_tungstenite::connect_async(&endpoint.url),
                ) => res,
            };

            let ws_stream = match connect_res {
                Ok(Ok((stream, _))) => stream,
                Ok(Err(_)) => {
                    tracing::warn!("飞书长连接握手失败，正在重试");
                    if had_connected {
                        if let Some(cb) = callbacks.on_reconnecting.as_ref() {
                            cb();
                        }
                    } else if let Some(cb) = callbacks.on_error.as_ref() {
                        cb();
                    }
                    let delay = Self::compute_backoff_delay(attempt, &client_config, &options);
                    attempt = attempt.saturating_add(1);
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
                Err(_) => {
                    tracing::warn!("飞书长连接握手超时，正在重试");
                    if had_connected {
                        if let Some(cb) = callbacks.on_reconnecting.as_ref() {
                            cb();
                        }
                    } else if let Some(cb) = callbacks.on_error.as_ref() {
                        cb();
                    }
                    let delay = Self::compute_backoff_delay(attempt, &client_config, &options);
                    attempt = attempt.saturating_add(1);
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
            };

            attempt = 0;
            if had_connected {
                tracing::info!("飞书机器人已重新连接");
            } else {
                tracing::info!("飞书机器人已连接");
            }
            had_connected = true;
            if let Some(cb) = callbacks.on_ready.as_ref() {
                cb();
            }

            Self::run_session(
                ws_stream,
                endpoint.service_id,
                &mut client_config,
                &options,
                &handler,
                &cancel,
            )
            .await;

            if cancel.is_cancelled() {
                break;
            }
            tracing::warn!("飞书长连接已断开，正在重连…");
            if let Some(cb) = callbacks.on_reconnecting.as_ref() {
                cb();
            }
            if client_config.reconnect_count >= 0
                && (attempt as i32) >= client_config.reconnect_count
            {
                if let Some(cb) = callbacks.on_error.as_ref() {
                    cb();
                }
                break;
            }
            let delay = Self::compute_backoff_delay(attempt, &client_config, &options);
            attempt = attempt.saturating_add(1);
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }

    async fn run_session<S>(
        ws_stream: tokio_tungstenite::WebSocketStream<S>,
        service_id: i32,
        client_config: &mut WsClientConfig,
        options: &FeishuClientOptions,
        handler: &Arc<dyn FeishuWsEventHandler>,
        cancel: &CancellationToken,
    ) where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let (mut ws_sink, mut ws_reader) = ws_stream.split();
        let (out_tx, mut out_rx) = mpsc::channel::<WsMessage>(128);
        let mut fragments = FragmentCache::new();

        // Dedicated writer task so ACK frames from concurrent data handlers serialize cleanly.
        let writer_cancel = cancel.clone();
        let writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = writer_cancel.cancelled() => {
                        let _ = ws_sink.send(WsMessage::Close(None)).await;
                        break;
                    }
                    msg = out_rx.recv() => {
                        let Some(msg) = msg else { break };
                        if ws_sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let mut ping_interval = Duration::from_secs(client_config.ping_interval.max(1));
        let mut next_ping_at = tokio::time::Instant::now() + ping_interval;
        let mut ping_deadline: Option<tokio::time::Instant> = None;

        loop {
            let ping_sleep = tokio::time::sleep_until(next_ping_at);
            tokio::pin!(ping_sleep);

            let current_deadline = ping_deadline;
            let deadline_sleep = async move {
                match current_deadline {
                    Some(dl) => tokio::time::sleep_until(dl).await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::pin!(deadline_sleep);

            tokio::select! {
                _ = cancel.cancelled() => {
                    break;
                }
                _ = &mut deadline_sleep => {
                    tracing::warn!("飞书长连接心跳超时，正在主动断开重连");
                    break;
                }
                _ = &mut ping_sleep => {
                    let ping_frame = PbFrame::build_ping(service_id);
                    if out_tx.send(WsMessage::Binary(ping_frame.encode_bytes().into())).await.is_err() {
                        break;
                    }
                    next_ping_at = tokio::time::Instant::now() + ping_interval;
                    if ping_deadline.is_none() {
                        ping_deadline = Some(tokio::time::Instant::now() + options.ping_timeout);
                    }
                }
                inbound = ws_reader.next() => {
                    // Any inbound frame proves socket liveness.
                    ping_deadline = None;
                    let Some(msg_res) = inbound else {
                        break;
                    };
                    let msg = match msg_res {
                        Ok(m) => m,
                        Err(_) => break,
                    };
                    match msg {
                        WsMessage::Binary(bytes) => {
                            let frame = match PbFrame::decode_bytes(&bytes) {
                                Ok(f) => f,
                                Err(_) => {
                                    tracing::warn!("飞书长连接消息帧解析失败");
                                    continue;
                                }
                            };
                            match frame.method {
                                FRAME_METHOD_CONTROL => {
                                    let kind = frame.header(HEADER_TYPE).unwrap_or("");
                                    if kind == MSG_TYPE_PONG {
                                        if let Some(payload) = frame.payload.as_deref()
                                            && !payload.is_empty()
                                        {
                                            match serde_json::from_slice::<WsClientConfig>(payload) {
                                                Ok(updated) => {
                                                    *client_config = updated;
                                                    ping_interval = Duration::from_secs(
                                                        client_config.ping_interval.max(1),
                                                    );
                                                }
                                                Err(_) => {
                                                    tracing::warn!("飞书长连接心跳响应解析失败");
                                                }
                                            }
                                        }
                                    } else if kind == MSG_TYPE_PING {
                                        let pong = PbFrame::build_pong(service_id, client_config);
                                        let _ = out_tx
                                            .send(WsMessage::Binary(pong.encode_bytes().into()))
                                            .await;
                                    }
                                }
                                FRAME_METHOD_DATA => {
                                    let frame_type = frame.header(HEADER_TYPE).unwrap_or("");
                                    if frame_type != MSG_TYPE_EVENT && frame_type != MSG_TYPE_CARD {
                                        continue;
                                    }
                                    let message_id = frame
                                        .header(HEADER_MESSAGE_ID)
                                        .unwrap_or("")
                                        .to_string();
                                    let sum = frame
                                        .header(HEADER_SUM)
                                        .and_then(|s| s.parse::<usize>().ok())
                                        .unwrap_or(1);
                                    let seq = frame
                                        .header(HEADER_SEQ)
                                        .and_then(|s| s.parse::<usize>().ok())
                                        .unwrap_or(0);
                                    let payload_bytes = frame.payload.as_deref().unwrap_or(&[]);
                                    let merged = match fragments.merge(
                                        &message_id,
                                        sum,
                                        seq,
                                        payload_bytes,
                                    ) {
                                        Ok(Some(json_val)) => json_val,
                                        Ok(None) => continue,
                                        Err(_) => {
                                            tracing::warn!("飞书长连接消息帧解析失败");
                                            continue;
                                        }
                                    };
                                    let event_type = extract_event_type(frame_type, &merged);
                                    let handler_bg = Arc::clone(handler);
                                    let out_tx_bg = out_tx.clone();
                                    let frame_type_owned = frame_type.to_string();
                                    tokio::spawn(async move {
                                        let start = Instant::now();
                                        let res = handler_bg
                                            .on_data(
                                                &frame_type_owned,
                                                event_type.as_deref(),
                                                merged,
                                            )
                                            .await;
                                        let biz_rt = start.elapsed().as_millis() as i64;
                                        let ack = match res {
                                            Ok(resp_data) => {
                                                frame.build_ack(200, resp_data.as_ref(), biz_rt)
                                            }
                                            Err(_) => {
                                                tracing::warn!("飞书事件回调处理异常");
                                                frame.build_ack(500, None, biz_rt)
                                            }
                                        };
                                        let _ = out_tx_bg
                                            .send(WsMessage::Binary(ack.encode_bytes().into()))
                                            .await;
                                    });
                                }
                                _ => {}
                            }
                        }
                        WsMessage::Ping(payload) => {
                            let _ = out_tx.send(WsMessage::Pong(payload)).await;
                        }
                        WsMessage::Close(_) => {
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        drop(out_tx);
        let _ = writer_task.await;
    }
}

/// `ChannelTransport` implementation backed by `FeishuOpenApiClient`.
struct FeishuTransport {
    api: FeishuOpenApiClient,
    open_id: String,
    patch_disabled: AtomicBool,
    image_upload_disabled: AtomicBool,
}

impl FeishuTransport {
    fn new(api: FeishuOpenApiClient, open_id: String) -> Self {
        Self {
            api,
            open_id,
            patch_disabled: AtomicBool::new(false),
            image_upload_disabled: AtomicBool::new(false),
        }
    }

    async fn send_raw(
        &self,
        msg_type: &str,
        content: &str,
        uuid: Option<&str>,
    ) -> Result<Option<String>, FeishuSendError> {
        // Address the owner by open_id so pushes work before the owner has messaged since a restart.
        match self
            .api
            .create_message(&self.open_id, "open_id", msg_type, content, uuid)
            .await
        {
            Ok(id) => Ok(id),
            Err(err) => {
                let msg_detail = err
                    .feishu_msg
                    .as_deref()
                    .map(sanitize_feishu_msg)
                    .filter(|s| !s.is_empty());
                tracing::warn!(
                    msg_type,
                    code = ?err.code,
                    detail = ?msg_detail,
                    "飞书发送消息失败"
                );
                Err(err)
            }
        }
    }
}

impl ChannelTransport for FeishuTransport {
    fn send<'a>(
        &'a self,
        message: ChannelOutboundMessage,
        uuid: String,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        Box::pin(async move {
            let uuid_opt = (!uuid.is_empty()).then_some(uuid.as_str());
            if let Some(card) = message.card.as_ref() {
                let card_json = render_feishu_card(card);
                let serialized = serde_json::to_string(&card_json).unwrap_or_default();
                match self.send_raw("interactive", &serialized, uuid_opt).await {
                    Ok(id) => return Ok(id),
                    Err(err) => {
                        let detail = format_feishu_api_error(&err);
                        tracing::warn!(
                            detail = %detail,
                            "飞书发送交互卡片失败，已降级为纯文本"
                        );
                        let fallback_uuid = uuid_opt.map(|u| {
                            let prefix: String = u.chars().take(32).collect();
                            format!("{prefix}-txt")
                        });
                        let text_content = serde_json::to_string(&json!({ "text": message.text }))
                            .unwrap_or_default();
                        return self
                            .send_raw("text", &text_content, fallback_uuid.as_deref())
                            .await
                            .map_err(|e| {
                                MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format_feishu_api_error(&e),
                                )
                            });
                    }
                }
            }
            let text_content =
                serde_json::to_string(&json!({ "text": message.text })).unwrap_or_default();
            self.send_raw("text", &text_content, uuid_opt)
                .await
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format_feishu_api_error(&e),
                    )
                })
        })
    }

    fn supports_update_message(&self) -> bool {
        true
    }

    fn update_message<'a>(
        &'a self,
        message_id: &'a str,
        message: ChannelOutboundMessage,
    ) -> BoxFuture<'a, MangosteenResult<bool>> {
        Box::pin(async move {
            if self.patch_disabled.load(Ordering::Acquire) {
                return Ok(false);
            }
            let Some(card) = message.card.as_ref() else {
                return Ok(false);
            };
            let card_json = render_feishu_card(card);
            let serialized = serde_json::to_string(&card_json).unwrap_or_default();
            match self.api.patch_message(message_id, &serialized).await {
                Ok(()) => Ok(true),
                Err(err) => {
                    if err.code == Some(FEISHU_SCOPE_MISSING_CODE) {
                        self.patch_disabled.store(true, Ordering::Release);
                        tracing::warn!(
                            "飞书未开通 im:message:update 权限，已自动关闭原位进度卡片更新"
                        );
                    } else {
                        let detail = format_feishu_api_error(&err);
                        tracing::warn!(detail = %detail, "飞书更新交互卡片失败");
                    }
                    Ok(false)
                }
            }
        })
    }

    fn supports_upload_image(&self) -> bool {
        true
    }

    fn upload_image<'a>(
        &'a self,
        bytes: Vec<u8>,
        name: &'a str,
    ) -> BoxFuture<'a, MangosteenResult<Option<String>>> {
        Box::pin(async move {
            if self.image_upload_disabled.load(Ordering::Acquire) || bytes.is_empty() {
                return Ok(None);
            }
            match self.api.upload_image(bytes, name).await {
                Ok(key) => Ok(key),
                Err(err) => {
                    if err.code == Some(FEISHU_SCOPE_MISSING_CODE) {
                        self.image_upload_disabled.store(true, Ordering::Release);
                        tracing::warn!("飞书未开通 im:resource 权限，无法回传 AI 生成的图片附件");
                    } else {
                        tracing::warn!("飞书图片上传失败");
                    }
                    Ok(None)
                }
            }
        })
    }

    fn supports_download_resource(&self) -> bool {
        true
    }

    fn download_resource<'a>(
        &'a self,
        message_id: &'a str,
        resource: &'a InboundResource,
    ) -> BoxFuture<'a, MangosteenResult<Vec<u8>>> {
        Box::pin(async move {
            let resource_type = match resource.resource_type {
                InboundResourceType::Image => "image",
                InboundResourceType::File => "file",
            };
            self.api
                .download_message_resource(
                    message_id,
                    &resource.key,
                    resource_type,
                    MAX_ATTACHMENT_BYTES,
                )
                .await
        })
    }
}

struct FeishuControllerEventHandler {
    owner_open_id: String,
    controller: ChannelController,
}

impl FeishuWsEventHandler for FeishuControllerEventHandler {
    fn on_data<'a>(
        &'a self,
        frame_type: &'a str,
        event_type: Option<&'a str>,
        payload: Value,
    ) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async move {
            match event_type {
                Some("im.message.receive_v1") => {
                    if let Some(inbound) = to_inbound_message(&payload, &self.owner_open_id) {
                        // Acknowledge the Feishu event without waiting on MGS or outbound requests.
                        let ctrl = self.controller.clone();
                        tokio::spawn(async move {
                            ctrl.accept(inbound).await;
                        });
                    }
                    Ok(None)
                }
                Some("application.bot.menu_v6") => {
                    if let Some(inbound) = to_menu_inbound_message(&payload, &self.owner_open_id) {
                        let ctrl = self.controller.clone();
                        tokio::spawn(async move {
                            ctrl.accept(inbound).await;
                        });
                    }
                    Ok(None)
                }
                Some("card.action.trigger") => {
                    let Some(value) = extract_card_action_value(&payload, &self.owner_open_id)
                    else {
                        return Ok(Some(json!({
                            "toast": { "type": "error", "content": "无权执行该操作" }
                        })));
                    };
                    let ctx = extract_card_action_context(&payload);
                    let result = self.controller.handle_card_action(&value, ctx).await;
                    Ok(Some(build_card_action_http_response(&result)))
                }
                _ if frame_type == MSG_TYPE_CARD => {
                    let Some(value) = extract_card_action_value(&payload, &self.owner_open_id)
                    else {
                        return Ok(Some(json!({
                            "toast": { "type": "error", "content": "无权执行该操作" }
                        })));
                    };
                    let ctx = extract_card_action_context(&payload);
                    let result = self.controller.handle_card_action(&value, ctx).await;
                    Ok(Some(build_card_action_http_response(&result)))
                }
                _ => Ok(None),
            }
        })
    }
}

/// Dependencies needed to start a Feishu channel instance (transport is supplied natively).
pub struct StartFeishuChannelDeps {
    pub general: ChannelWorkspace,
    pub projects: ProjectsResolver,
    pub default_workspace: Option<DefaultWorkspaceResolver>,
    pub list_models: Option<ModelsResolver>,
    pub backend: Arc<dyn ChannelWorkspaceBackend>,
    pub store: Option<ChannelStore>,
    pub build_task_url: Option<TaskUrlBuilder>,
    pub progress_throttle_ms: Option<u64>,
    pub on_task_updated: TaskUpdatedCallback,
    pub on_focus_change: Option<FocusChangeCallback>,
}

/// Running handle for a native Rust Feishu bot channel.
pub struct FeishuChannelHandle {
    api: FeishuOpenApiClient,
    open_id: String,
    controller: ChannelController,
    ws: FeishuWsClient,
}

impl FeishuChannelHandle {
    /// Sends a plain text message to the owner outside of any task.
    pub async fn send_text(&self, text: &str) -> Result<(), FeishuSendError> {
        let content = serde_json::to_string(&json!({ "text": text })).unwrap_or_default();
        self.api
            .create_message(&self.open_id, "open_id", "text", &content, None)
            .await
            .map(|_| ())
    }

    /// Pushes an attention alert that does not come from executor events (e.g. PR watcher).
    pub fn notify_attention(&self, event: ChannelAttentionEvent) {
        self.controller.notify_attention(event);
    }

    /// Returns the underlying `ChannelController`.
    pub fn controller(&self) -> &ChannelController {
        &self.controller
    }

    /// Returns the underlying `FeishuOpenApiClient`.
    pub fn api_client(&self) -> &FeishuOpenApiClient {
        &self.api
    }

    pub fn stop(&self) {
        self.controller.stop();
        self.ws.stop();
    }
}

/// Starts the native Rust Feishu long-connection bot with default Feishu OpenAPI options.
pub async fn start_feishu_channel(
    config: FeishuConfig,
    deps: StartFeishuChannelDeps,
    callbacks: FeishuConnectionCallbacks,
) -> MangosteenResult<FeishuChannelHandle> {
    start_feishu_channel_with_options(config, deps, callbacks, FeishuClientOptions::default()).await
}

/// Starts the native Rust Feishu long-connection bot with custom client options
/// (useful for pointing at a local mock Feishu server in integration tests).
pub async fn start_feishu_channel_with_options(
    config: FeishuConfig,
    deps: StartFeishuChannelDeps,
    callbacks: FeishuConnectionCallbacks,
    options: FeishuClientOptions,
) -> MangosteenResult<FeishuChannelHandle> {
    let api = FeishuOpenApiClient::new(config.clone(), &options)?;
    let transport = Arc::new(FeishuTransport::new(api.clone(), config.open_id.clone()));
    let store = deps
        .store
        .unwrap_or_else(|| ChannelStore::from_path(feishu_channel_state_path()));

    let controller = ChannelController::new(ChannelControllerDeps {
        general: deps.general,
        projects: deps.projects,
        default_workspace: deps.default_workspace,
        list_models: deps.list_models,
        backend: deps.backend,
        store,
        transport,
        build_task_url: deps.build_task_url,
        progress_throttle_ms: deps.progress_throttle_ms,
        on_task_updated: deps.on_task_updated,
        on_focus_change: deps.on_focus_change,
    });

    let event_handler = Arc::new(FeishuControllerEventHandler {
        owner_open_id: config.open_id.clone(),
        controller: controller.clone(),
    });
    let ws = FeishuWsClient::spawn(api.clone(), options, event_handler, callbacks);

    Ok(FeishuChannelHandle {
        api,
        open_id: config.open_id,
        controller,
        ws,
    })
}
