//! Mobile subsystem facade: identity, invites, paired devices, admin API (`/api/hub/mobile/*`),
//! Noise channel manager, Blind Relay client, Bonjour mDNS publisher, and Bark push dispatcher.
//!
//! Mirrors `src/server/mobile/index.ts`.

pub mod mobile_bark;
pub mod mobile_bonjour;
pub mod mobile_channel;
pub mod mobile_relay_client;
pub mod mobile_router;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{Method, StatusCode};
use axum::response::Response;
use mgs_core::idempotency::{
    IdempotencyStore, IdempotencyStoreOptions, MOBILE_IDEMPOTENCY_FILENAME,
};
use mgs_crypto::mobile_auth::{
    ApprovePairingOptions, CreatePairingInviteInput, MobileBarkCategoriesPatch,
    MobileBarkConfigInput, MobileClientPolicyPatch, MobileClientUpdatePatch, MobileConfigPatch,
    MobileIdentity, PairingInviteStore, PatchField, compute_relay_mailbox_id,
    ensure_mobile_identity, list_paired_mobile_clients, read_mobile_config,
    revoke_paired_mobile_client, update_paired_mobile_client_policy, write_mobile_config,
};
use mgs_hub::executor::HubExecutor;
use mgs_hub::registry::read_hub_config_in_hub;
use mgs_protocol::{GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use crate::event_bus::RuntimeEventBus;
use crate::hub_api::HubApiHandler;
use crate::project_api::shared::{BroadcastUiFn, json_response, parse_json_body};

pub use mobile_bark::{
    BarkFetchFn, BarkHttpResponse, MobileBarkDispatcher, MobileBarkNotifyResult,
    MobilePushCategory, MobilePushTrigger, build_mobile_deep_link, encrypt_bark_payload_aes_gcm,
};
pub use mobile_bonjour::{MobileBonjourHandle, start_mobile_bonjour_publisher};
pub use mobile_channel::{
    MobileChannelManager, MobileChannelManagerDeps, MobileConnectionSink, WIRE_CONTROL_ERR,
    WIRE_PAIR_HS, WIRE_SESSION_HS, WIRE_TRANSPORT,
};
pub use mobile_relay_client::{
    MobileRelayClient, MobileRelayClientOptions, MobileRelayClientStatus, MobileRelayStatusSnapshot,
};
pub use mobile_router::{
    MobileRouterDeps, MobileRpcRequest, MobileRpcResponse, MobileV1Router,
    crypto_error_to_mangosteen, is_forbidden_mobile_path,
};

static INVITE_ROUTE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/mobile/invites/(inv-[a-f0-9]{16})(?:/(approve|reject))?$")
        .expect("valid invite route regex")
});
static CLIENT_ROUTE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/mobile/clients/(mob-[a-f0-9]{8,24})$").expect("valid client route regex")
});

pub type GetLanAddressHintFn = Arc<dyn Fn() -> Option<String> + Send + Sync>;

pub struct MobileSubsystemDeps {
    pub runtime_id: String,
    pub instance_nonce: String,
    pub hub_dir: PathBuf,
    pub hub_mode: bool,
    pub default_root: PathBuf,
    pub executor: HubExecutor,
    pub event_bus: RuntimeEventBus,
    pub hub_api: HubApiHandler,
    pub get_lan_address_hint: GetLanAddressHintFn,
    pub broadcast_ui: BroadcastUiFn,
    pub bark_fetch_impl: Option<BarkFetchFn>,
}

pub struct MobileAttentionEvent {
    pub category: MobilePushCategory,
    pub project_id: Option<String>,
    pub task_id: String,
    pub elicitation_id: Option<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn system_hostname() -> String {
    #[cfg(unix)]
    {
        if let Ok(h) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = h.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Mangosteen".to_string())
}

#[derive(Clone)]
pub struct MobileSubsystem {
    inner: Arc<MobileSubsystemInner>,
}

struct MobileSubsystemInner {
    runtime_id: String,
    hub_dir: PathBuf,
    identity: MobileIdentity,
    invite_store: Arc<PairingInviteStore>,
    idempotency_store: Arc<Mutex<IdempotencyStore>>,
    bark: MobileBarkDispatcher,
    channels: MobileChannelManager,
    get_lan_address_hint: GetLanAddressHintFn,
    broadcast_ui: BroadcastUiFn,
    relay_client: Mutex<Option<Arc<MobileRelayClient>>>,
    bonjour_handle: Mutex<Option<MobileBonjourHandle>>,
    bound_lan_port: AtomicU16,
    stopped: AtomicBool,
}

impl MobileSubsystem {
    pub fn new(deps: MobileSubsystemDeps) -> MangosteenResult<Self> {
        let identity = ensure_mobile_identity(&deps.hub_dir).map_err(crypto_error_to_mangosteen)?;
        let invite_store = Arc::new(PairingInviteStore::new());
        let idempotency_store =
            Arc::new(Mutex::new(IdempotencyStore::new(IdempotencyStoreOptions {
                persist_path: Some(deps.hub_dir.join(MOBILE_IDEMPOTENCY_FILENAME)),
                ..Default::default()
            })));
        let bark = MobileBarkDispatcher::new(deps.bark_fetch_impl);

        let hub_dir_for_root = deps.hub_dir.clone();
        let hub_mode = deps.hub_mode;
        let default_root = deps.default_root.clone();
        let resolve_local_project_root = Arc::new(move |project_id: &str| -> Option<PathBuf> {
            if !hub_mode {
                return Some(default_root.clone());
            }
            if project_id == GENERAL_WORKSPACE_ID {
                return None;
            }
            read_hub_config_in_hub(&hub_dir_for_root)
                .projects
                .into_iter()
                .find(|p| p.id == project_id)
                .map(|p| PathBuf::from(p.root))
        });

        let router = MobileV1Router::new(MobileRouterDeps {
            runtime_id: deps.runtime_id.clone(),
            instance_nonce: deps.instance_nonce.clone(),
            hub_dir: deps.hub_dir.clone(),
            executor: deps.executor,
            event_bus: deps.event_bus.clone(),
            idempotency_store: Arc::clone(&idempotency_store),
            hub_api: deps.hub_api,
            resolve_local_project_root,
        });

        let broadcast_pairing = Arc::clone(&deps.broadcast_ui);
        let channels = MobileChannelManager::new(MobileChannelManagerDeps {
            runtime_id: deps.runtime_id.clone(),
            instance_nonce: deps.instance_nonce,
            hub_dir: deps.hub_dir.clone(),
            identity: identity.clone(),
            invite_store: Arc::clone(&invite_store),
            router,
            event_bus: deps.event_bus,
            on_pairing_update: Some(Arc::new(move || {
                broadcast_pairing(json!({
                    "type": "hub.updated",
                    "reason": "mobile.pairing_updated",
                    "at": now_ms(),
                }));
            })),
        });

        let subsystem = Self {
            inner: Arc::new(MobileSubsystemInner {
                runtime_id: deps.runtime_id,
                hub_dir: deps.hub_dir,
                identity,
                invite_store,
                idempotency_store,
                bark,
                channels,
                get_lan_address_hint: deps.get_lan_address_hint,
                broadcast_ui: deps.broadcast_ui,
                relay_client: Mutex::new(None),
                bonjour_handle: Mutex::new(None),
                bound_lan_port: AtomicU16::new(0),
                stopped: AtomicBool::new(false),
            }),
        };
        subsystem.reload_relay();
        Ok(subsystem)
    }

    pub fn channels(&self) -> &MobileChannelManager {
        &self.inner.channels
    }

    pub fn invite_store(&self) -> &Arc<PairingInviteStore> {
        &self.inner.invite_store
    }

    pub fn bark(&self) -> &MobileBarkDispatcher {
        &self.inner.bark
    }

    fn stop_relay(&self) {
        if let Some(client) = self
            .inner
            .relay_client
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            client.stop();
        }
    }

    fn stop_bonjour(&self) {
        if let Some(mut handle) = self
            .inner
            .bonjour_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            handle.stop();
        }
    }

    pub fn start_bonjour(&self, port: u16) {
        self.inner.bound_lan_port.store(port, Ordering::SeqCst);
        self.stop_bonjour();
        if self.inner.stopped.load(Ordering::SeqCst)
            || std::env::var("MANGOSTEEN_DISABLE_BONJOUR").as_deref() == Ok("1")
            || std::env::var("NODE_ENV").as_deref() == Ok("test")
        {
            return;
        }
        let cfg = read_mobile_config(&self.inner.hub_dir).unwrap_or_default();
        let handle = start_mobile_bonjour_publisher(&self.inner.runtime_id, port, cfg.lan_enabled);
        *self
            .inner
            .bonjour_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle);
    }

    pub fn reload_relay(&self) {
        self.stop_relay();
        if self.inner.stopped.load(Ordering::SeqCst) {
            return;
        }
        let Ok(cfg) = read_mobile_config(&self.inner.hub_dir) else {
            return;
        };
        let Some(relay_url) = cfg.relay_url.filter(|u| !u.trim().is_empty()) else {
            return;
        };
        let broadcast = Arc::clone(&self.inner.broadcast_ui);
        let client = MobileRelayClient::new(MobileRelayClientOptions {
            relay_url,
            relay_token: cfg.relay_token,
            runtime_id: self.inner.runtime_id.clone(),
            runtime_public_key_b64: self.inner.identity.public_key_b64.clone(),
            channel_manager: self.inner.channels.clone(),
            base_reconnect_ms: 1_000,
            max_reconnect_ms: 30_000,
            on_status_change: Some(Arc::new(move |_status, _detail| {
                broadcast(json!({
                    "type": "hub.updated",
                    "reason": "mobile.relay_updated",
                    "at": now_ms(),
                }));
            })),
        });
        client.start();
        *self
            .inner
            .relay_client
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(client);
    }

    pub fn get_status(&self) -> Value {
        let cfg = read_mobile_config(&self.inner.hub_dir).unwrap_or_default();
        let clients = list_paired_mobile_clients(&self.inner.hub_dir).unwrap_or_default();
        let mailbox_id =
            compute_relay_mailbox_id(&self.inner.runtime_id, &self.inner.identity.public_key_b64);
        let relay_snap = self
            .inner
            .relay_client
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|c| c.get_status());
        let (relay_status, relay_err) = match relay_snap {
            Some(s) => (json!(s.status), s.error),
            None => (json!("disabled"), None),
        };
        let bark_view = match &cfg.bark {
            Some(b) => json!({
                "enabled": b.enabled,
                "serverUrl": b.server_url,
                "hasDeviceKey": !b.device_key.is_empty(),
                "encrypted": b.encryption_key_b64.as_deref().is_some_and(|k| !k.is_empty()),
                "categories": b.categories.clone().unwrap_or_default(),
            }),
            None => json!({
                "enabled": false,
                "serverUrl": Value::Null,
                "hasDeviceKey": false,
                "encrypted": false,
            }),
        };
        let client_views: Vec<Value> = clients
            .into_iter()
            .map(|c| {
                let active = self
                    .inner
                    .channels
                    .get_active_client_session_count(Some(&c.id));
                let mut v = serde_json::to_value(&c).unwrap_or_else(|_| json!({}));
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("activeSessions".into(), json!(active));
                }
                v
            })
            .collect();

        json!({
            "runtimeId": self.inner.runtime_id,
            "hostName": system_hostname(),
            "publicKeyB64": self.inner.identity.public_key_b64,
            "fingerprint": self.inner.identity.fingerprint,
            "mailboxId": mailbox_id,
            "lanEnabled": cfg.lan_enabled,
            "lanAddress": (self.inner.get_lan_address_hint)(),
            "relay": {
                "configured": cfg.relay_url.as_deref().is_some_and(|u| !u.is_empty()),
                "url": cfg.relay_url,
                "hasToken": cfg.relay_token.as_deref().is_some_and(|t| !t.is_empty()),
                "status": relay_status,
                "error": relay_err,
            },
            "bark": bark_view,
            "activeSessions": self.inner.channels.get_active_client_session_count(None),
            "clients": client_views,
            "pendingInvites": self.inner.invite_store.list_invites(),
        })
    }

    pub async fn handle_admin_api(
        &self,
        method: &Method,
        url: &Url,
        raw_body: &[u8],
        is_local: bool,
    ) -> MangosteenResult<Option<Response>> {
        let pathname = url.path();
        if pathname != "/api/hub/mobile" && !pathname.starts_with("/api/hub/mobile/") {
            return Ok(None);
        }
        if !is_local {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                "仅允许在本机管理移动设备配对与授权",
            ));
        }

        if *method == Method::GET
            && (pathname == "/api/hub/mobile" || pathname == "/api/hub/mobile/status")
        {
            return Ok(Some(json_response(self.get_status(), StatusCode::OK)));
        }

        if *method == Method::PUT && pathname == "/api/hub/mobile/config" {
            let body = parse_json_body(raw_body)?;
            let mut patch = MobileConfigPatch::default();
            if let Some(obj) = body.as_object() {
                if let Some(v) = obj.get("relayUrl") {
                    patch.relay_url = if v.is_null() {
                        PatchField::Clear
                    } else if let Some(s) = v.as_str() {
                        PatchField::Set(s.to_string())
                    } else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "relayUrl 必须为字符串或 null",
                        ));
                    };
                }
                if let Some(v) = obj.get("relayToken") {
                    patch.relay_token = if v.is_null() {
                        PatchField::Clear
                    } else if let Some(s) = v.as_str() {
                        PatchField::Set(s.to_string())
                    } else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "relayToken 必须为字符串或 null",
                        ));
                    };
                }
                if let Some(v) = obj.get("lanEnabled").and_then(Value::as_bool) {
                    patch.lan_enabled = Some(v);
                }
                if let Some(v) = obj.get("bark") {
                    patch.bark = if v.is_null() {
                        PatchField::Clear
                    } else if let Some(b_obj) = v.as_object() {
                        let categories =
                            b_obj.get("categories").and_then(Value::as_object).map(|c| {
                                MobileBarkCategoriesPatch {
                                    approval: c.get("approval").and_then(Value::as_bool),
                                    failure: c.get("failure").and_then(Value::as_bool),
                                    finished: c.get("finished").and_then(Value::as_bool),
                                }
                            });
                        PatchField::Set(MobileBarkConfigInput {
                            enabled: b_obj.get("enabled").and_then(Value::as_bool),
                            server_url: b_obj
                                .get("serverUrl")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            device_key: b_obj
                                .get("deviceKey")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            encryption_key_b64: b_obj
                                .get("encryptionKeyB64")
                                .and_then(Value::as_str)
                                .map(ToString::to_string),
                            categories,
                        })
                    } else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "bark 必须为对象或 null",
                        ));
                    };
                }
            }
            write_mobile_config(patch, &self.inner.hub_dir).map_err(crypto_error_to_mangosteen)?;
            self.reload_relay();
            let port = self.inner.bound_lan_port.load(Ordering::SeqCst);
            if port > 0 {
                self.start_bonjour(port);
            }
            (self.inner.broadcast_ui)(json!({
                "type": "hub.updated",
                "reason": "mobile.config_updated",
                "at": now_ms(),
            }));
            return Ok(Some(json_response(self.get_status(), StatusCode::OK)));
        }

        if *method == Method::POST && pathname == "/api/hub/mobile/bark/test" {
            let cfg =
                read_mobile_config(&self.inner.hub_dir).map_err(crypto_error_to_mangosteen)?;
            let res = self
                .inner
                .bark
                .notify(
                    cfg.bark.as_ref(),
                    &MobilePushTrigger {
                        category: MobilePushCategory::Approval,
                        runtime_id: self.inner.runtime_id.clone(),
                        project_id: None,
                        task_id: "test-notification".to_string(),
                        elicitation_id: None,
                    },
                    true,
                )
                .await;
            let status = if res.sent {
                StatusCode::OK
            } else {
                StatusCode::BAD_GATEWAY
            };
            return Ok(Some(json_response(res, status)));
        }

        if *method == Method::POST && pathname == "/api/hub/mobile/invites" {
            let body = parse_json_body(raw_body)?;
            let cfg =
                read_mobile_config(&self.inner.hub_dir).map_err(crypto_error_to_mangosteen)?;
            let default_policy: Option<MobileClientPolicyPatch> = body
                .get("policy")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let lan_address = body
                .get("lanAddress")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| (self.inner.get_lan_address_hint)());
            let ttl_ms = body.get("ttlMs").and_then(Value::as_u64);
            let invite = self
                .inner
                .invite_store
                .create_invite(CreatePairingInviteInput {
                    runtime_id: self.inner.runtime_id.clone(),
                    runtime_public_key_b64: self.inner.identity.public_key_b64.clone(),
                    relay_url: cfg.relay_url,
                    lan_address,
                    default_policy,
                    ttl_ms,
                })
                .map_err(crypto_error_to_mangosteen)?;
            (self.inner.broadcast_ui)(json!({
                "type": "hub.updated",
                "reason": "mobile.invite_created",
                "at": now_ms(),
            }));
            return Ok(Some(json_response(
                json!({ "invite": invite }),
                StatusCode::CREATED,
            )));
        }

        if let Some(caps) = INVITE_ROUTE_RE.captures(pathname) {
            let invite_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let action = caps.get(2).map(|m| m.as_str());
            if *method == Method::GET && action.is_none() {
                let invite = self
                    .inner
                    .invite_store
                    .get_invite(invite_id)
                    .ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到配对邀请: {invite_id}"),
                        )
                    })?;
                return Ok(Some(json_response(
                    json!({ "invite": invite }),
                    StatusCode::OK,
                )));
            }
            if *method == Method::POST && action == Some("approve") {
                let body = parse_json_body(raw_body)?;
                let name = body
                    .get("name")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let policy: Option<MobileClientPolicyPatch> = body
                    .get("policy")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                let client = self
                    .inner
                    .invite_store
                    .approve(
                        invite_id,
                        ApprovePairingOptions { name, policy },
                        &self.inner.hub_dir,
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                (self.inner.broadcast_ui)(json!({
                    "type": "hub.updated",
                    "reason": "mobile.client_paired",
                    "clientId": client.id,
                    "at": now_ms(),
                }));
                let invite = self.inner.invite_store.get_invite(invite_id);
                return Ok(Some(json_response(
                    json!({ "client": client, "invite": invite }),
                    StatusCode::OK,
                )));
            }
            if *method == Method::POST && action == Some("reject") {
                let body = parse_json_body(raw_body)?;
                let reason = body.get("reason").and_then(Value::as_str);
                let rejected = self.inner.invite_store.reject(invite_id, reason);
                (self.inner.broadcast_ui)(json!({
                    "type": "hub.updated",
                    "reason": "mobile.invite_rejected",
                    "at": now_ms(),
                }));
                let invite = self.inner.invite_store.get_invite(invite_id);
                return Ok(Some(json_response(
                    json!({ "rejected": rejected, "invite": invite }),
                    StatusCode::OK,
                )));
            }
        }

        if *method == Method::GET && pathname == "/api/hub/mobile/clients" {
            let clients = list_paired_mobile_clients(&self.inner.hub_dir)
                .map_err(crypto_error_to_mangosteen)?;
            let views: Vec<Value> = clients
                .into_iter()
                .map(|c| {
                    let active = self
                        .inner
                        .channels
                        .get_active_client_session_count(Some(&c.id));
                    let mut v = serde_json::to_value(&c).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = v.as_object_mut() {
                        obj.insert("activeSessions".into(), json!(active));
                    }
                    v
                })
                .collect();
            return Ok(Some(json_response(
                json!({ "clients": views }),
                StatusCode::OK,
            )));
        }

        if let Some(caps) = CLIENT_ROUTE_RE.captures(pathname) {
            let client_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if *method == Method::PATCH {
                let body = parse_json_body(raw_body)?;
                let name = body
                    .get("name")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let policy: Option<MobileClientPolicyPatch> = body
                    .get("policy")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                let client = update_paired_mobile_client_policy(
                    client_id,
                    MobileClientUpdatePatch { name, policy },
                    &self.inner.hub_dir,
                )
                .map_err(crypto_error_to_mangosteen)?;
                (self.inner.broadcast_ui)(json!({
                    "type": "hub.updated",
                    "reason": "mobile.client_updated",
                    "clientId": client_id,
                    "at": now_ms(),
                }));
                return Ok(Some(json_response(
                    json!({ "client": client }),
                    StatusCode::OK,
                )));
            }
            if *method == Method::DELETE {
                let result = revoke_paired_mobile_client(client_id, &self.inner.hub_dir)
                    .map_err(crypto_error_to_mangosteen)?;
                let disconnected_sessions = self
                    .inner
                    .channels
                    .revoke_active_client(client_id, "revoked_by_host")
                    .await;
                {
                    let mut store = self
                        .inner
                        .idempotency_store
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    store.clear_client(client_id);
                }
                (self.inner.broadcast_ui)(json!({
                    "type": "hub.updated",
                    "reason": "mobile.client_revoked",
                    "clientId": client_id,
                    "at": now_ms(),
                }));
                return Ok(Some(json_response(
                    json!({
                        "revoked": result.revoked,
                        "client": result.client,
                        "disconnectedSessions": disconnected_sessions,
                    }),
                    StatusCode::OK,
                )));
            }
        }

        Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未知移动端管理接口: {} {}", method.as_str(), pathname),
        ))
    }

    pub fn notify_attention(&self, event: MobileAttentionEvent) {
        if self.inner.stopped.load(Ordering::SeqCst) {
            return;
        }
        let Ok(cfg) = read_mobile_config(&self.inner.hub_dir) else {
            return;
        };
        let Some(bark_cfg) = cfg.bark.filter(|b| b.enabled) else {
            return;
        };
        if list_paired_mobile_clients(&self.inner.hub_dir)
            .map(|c| c.is_empty())
            .unwrap_or(true)
        {
            return;
        }
        let bark = self.inner.bark.clone();
        let runtime_id = self.inner.runtime_id.clone();
        tokio::spawn(async move {
            let _ = bark
                .notify(
                    Some(&bark_cfg),
                    &MobilePushTrigger {
                        category: event.category,
                        runtime_id,
                        project_id: event.project_id,
                        task_id: event.task_id,
                        elicitation_id: event.elicitation_id,
                    },
                    false,
                )
                .await;
        });
    }

    pub fn stop(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        self.stop_bonjour();
        self.stop_relay();
        self.inner.channels.close_all();
    }
}
