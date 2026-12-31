//! Noise E2EE mobile session manager shared by direct LAN `/ws/mobile` and virtual sessions
//! multiplexed over the outbound Blind Relay tunnel.
//!
//! Mirrors `src/server/mobile/mobile_channel.ts` with 100% wire-tag (`0x10`/`0x11`/`0x20`/`0x7F`),
//! Noise_XX pairing + SAS approval, Noise_IK 1-RTT session, chunked RPC, `stream_resume` seq
//! replay, and instant revocation parity.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use mgs_crypto::mobile_auth::{
    ClaimPairingHandshake, MOBILE_WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS, MOBILE_WIRE_SESSION_HS,
    MOBILE_WIRE_TRANSPORT, MobileClientRecord, MobileIdentity, PairingDecision,
    PairingInviteStatus, PairingInviteStore, find_paired_mobile_client_by_public_key,
    find_paired_mobile_client_by_public_key_b64, is_project_allowed_for_mobile_client,
    touch_mobile_client_last_seen,
};
use mgs_crypto::noise::{
    MANGOSTEEN_NOISE_PROLOGUE, NoiseHandshake, NoiseHandshakeOptions, NoisePattern, NoiseRole,
    NoiseTransport,
};
use mgs_protocol::{GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;

use crate::event_bus::{
    RuntimeEventBus, RuntimeEventFilter, RuntimeEventReplayResult, RuntimeEventScope,
    RuntimeEventSubscription,
};
use crate::mobile::mobile_router::{MobileRpcRequest, MobileV1Router, crypto_error_to_mangosteen};

pub use mgs_crypto::mobile_auth::{
    MOBILE_WIRE_CONTROL_ERR as WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS as WIRE_PAIR_HS,
    MOBILE_WIRE_SESSION_HS as WIRE_SESSION_HS, MOBILE_WIRE_TRANSPORT as WIRE_TRANSPORT,
};

const MAX_ENCRYPTED_JSON_BYTES: usize = 48 * 1024;
const MAX_CHUNKED_REQ_BYTES: usize = 16 * 1024 * 1024;

pub trait MobileConnectionSink: Send + Sync {
    fn send_binary(&self, data: Vec<u8>);
    fn close(&self, code: Option<u16>, reason: Option<&str>);
}

pub struct MobileChannelManagerDeps {
    pub runtime_id: String,
    pub instance_nonce: String,
    pub hub_dir: PathBuf,
    pub identity: MobileIdentity,
    pub invite_store: Arc<PairingInviteStore>,
    pub router: MobileV1Router,
    pub event_bus: RuntimeEventBus,
    pub on_pairing_update: Option<Arc<dyn Fn() + Send + Sync>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionMode {
    Unknown,
    Pair,
    Session,
}

struct ChunkAccumulator {
    total: usize,
    parts: HashMap<usize, Vec<u8>>,
    total_bytes: usize,
}

struct ActiveMobileSession {
    id: String,
    sink: Arc<dyn MobileConnectionSink>,
    mode: SessionMode,
    handshake: Option<NoiseHandshake>,
    transport: Option<NoiseTransport>,
    client: Option<MobileClientRecord>,
    invite_id: Option<String>,
    event_sub: Option<RuntimeEventSubscription>,
    req_chunks: HashMap<String, ChunkAccumulator>,
    closed: bool,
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

fn frame_binary(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + payload.len());
    out.push(tag);
    out.extend_from_slice(payload);
    out
}

fn encode_control_error(
    code: &str,
    message: &str,
    details: Option<&serde_json::Map<String, Value>>,
) -> Vec<u8> {
    let mut obj = serde_json::Map::new();
    obj.insert("code".into(), json!(code));
    obj.insert("message".into(), json!(message));
    if let Some(d) = details {
        obj.insert("details".into(), Value::Object(d.clone()));
    }
    let json_bytes = serde_json::to_vec(&Value::Object(obj)).unwrap_or_default();
    frame_binary(MOBILE_WIRE_CONTROL_ERR, &json_bytes)
}

fn send_encrypted_json_locked(sess: &mut ActiveMobileSession, obj: &Value) {
    if sess.closed {
        return;
    }
    let Some(transport) = sess.transport.as_mut() else {
        return;
    };
    let raw = serde_json::to_vec(obj).unwrap_or_default();
    if raw.len() <= MAX_ENCRYPTED_JSON_BYTES {
        if let Ok(ct) = transport.encrypt(&raw) {
            sess.sink
                .send_binary(frame_binary(MOBILE_WIRE_TRANSPORT, &ct));
        }
        return;
    }
    let req_id = obj
        .get("reqId")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("chunk-{}", now_ms()));
    let chunk_size = 36 * 1024;
    let total = raw.len().div_ceil(chunk_size);
    for index in 0..total {
        let start = index * chunk_size;
        let end = (start + chunk_size).min(raw.len());
        let slice = &raw[start..end];
        let envelope = json!({
            "type": "rpc_res_chunk",
            "reqId": req_id,
            "index": index,
            "total": total,
            "dataB64": BASE64_STANDARD.encode(slice),
        });
        let env_bytes = serde_json::to_vec(&envelope).unwrap_or_default();
        if let Ok(ct) = transport.encrypt(&env_bytes) {
            sess.sink
                .send_binary(frame_binary(MOBILE_WIRE_TRANSPORT, &ct));
        }
    }
}

#[derive(Clone)]
pub struct MobileChannelManager {
    deps: Arc<MobileChannelManagerDeps>,
    sessions: Arc<Mutex<HashMap<String, Arc<AsyncMutex<ActiveMobileSession>>>>>,
    next_session_seq: Arc<AtomicU64>,
}

impl MobileChannelManager {
    pub fn new(deps: MobileChannelManagerDeps) -> Self {
        Self {
            deps: Arc::new(deps),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            next_session_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn open_session(&self, sink: Arc<dyn MobileConnectionSink>) -> String {
        let seq = self.next_session_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("msess-{seq}");
        let sess = Arc::new(AsyncMutex::new(ActiveMobileSession {
            id: id.clone(),
            sink,
            mode: SessionMode::Unknown,
            handshake: None,
            transport: None,
            client: None,
            invite_id: None,
            event_sub: None,
            req_chunks: HashMap::new(),
            closed: false,
        }));
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), sess);
        id
    }

    pub fn close_session(&self, session_id: &str) {
        let removed = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        if let Some(sess_arc) = removed {
            if let Ok(mut guard) = sess_arc.try_lock() {
                guard.closed = true;
                if let Some(sub) = guard.event_sub.take() {
                    sub.unsubscribe();
                }
                guard.req_chunks.clear();
            } else if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let mut guard = sess_arc.lock().await;
                    guard.closed = true;
                    if let Some(sub) = guard.event_sub.take() {
                        sub.unsubscribe();
                    }
                    guard.req_chunks.clear();
                });
            }
        }
    }

    pub fn get_active_client_session_count(&self, client_id: Option<&str>) -> usize {
        let arcs: Vec<Arc<AsyncMutex<ActiveMobileSession>>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        let mut count = 0;
        for arc in arcs {
            if let Ok(guard) = arc.try_lock()
                && !guard.closed
                && let Some(ref c) = guard.client
                && (client_id.is_none() || client_id == Some(c.id.as_str()))
            {
                count += 1;
            }
        }
        count
    }

    /// Sends encrypted `auth_revoked` notice and closes every active socket owned by `client_id`.
    pub async fn revoke_active_client(&self, client_id: &str, reason: &str) -> usize {
        let entries: Vec<(String, Arc<AsyncMutex<ActiveMobileSession>>)> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(k, v)| (k.clone(), Arc::clone(v)))
            .collect();

        let mut disconnected = 0;
        for (sid, arc) in entries {
            let mut guard = arc.lock().await;
            if guard.client.as_ref().map(|c| c.id.as_str()) != Some(client_id) {
                continue;
            }
            disconnected += 1;
            if guard.transport.is_some() {
                send_encrypted_json_locked(
                    &mut guard,
                    &json!({ "type": "auth_revoked", "reason": reason }),
                );
            }
            guard.closed = true;
            if let Some(sub) = guard.event_sub.take() {
                sub.unsubscribe();
            }
            guard.req_chunks.clear();
            let sink = Arc::clone(&guard.sink);
            drop(guard);
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&sid);
            sink.close(Some(4001), Some("client revoked"));
        }
        disconnected
    }

    pub fn close_all(&self) {
        let entries: Vec<Arc<AsyncMutex<ActiveMobileSession>>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, v)| v)
            .collect();
        for arc in entries {
            if let Ok(mut guard) = arc.try_lock() {
                guard.closed = true;
                if let Some(sub) = guard.event_sub.take() {
                    sub.unsubscribe();
                }
                guard.req_chunks.clear();
                guard.sink.close(Some(1001), Some("server shutting down"));
            } else if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let mut guard = arc.lock().await;
                    guard.closed = true;
                    if let Some(sub) = guard.event_sub.take() {
                        sub.unsubscribe();
                    }
                    guard.req_chunks.clear();
                    guard.sink.close(Some(1001), Some("server shutting down"));
                });
            }
        }
    }

    fn fail_and_close_locked(
        &self,
        sess: &mut ActiveMobileSession,
        code: &str,
        message: &str,
        ws_code: u16,
        details: Option<&serde_json::Map<String, Value>>,
    ) {
        sess.sink
            .send_binary(encode_control_error(code, message, details));
        sess.closed = true;
        if let Some(sub) = sess.event_sub.take() {
            sub.unsubscribe();
        }
        sess.req_chunks.clear();
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&sess.id);
        sess.sink.close(Some(ws_code), Some(code));
    }

    pub async fn handle_binary_message(&self, session_id: &str, raw_data: &[u8]) {
        let sess_arc = {
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(session_id)
                .cloned()
        };
        let Some(sess_arc) = sess_arc else {
            return;
        };

        if raw_data.is_empty() {
            let mut guard = sess_arc.lock().await;
            if !guard.closed {
                self.fail_and_close_locked(&mut guard, "invalid_frame", "空二进制帧", 1002, None);
            }
            return;
        }

        let tag = raw_data[0];
        let body = &raw_data[1..];

        let res = match tag {
            MOBILE_WIRE_PAIR_HS => self.handle_pairing_handshake(&sess_arc, body).await,
            MOBILE_WIRE_SESSION_HS => self.handle_session_handshake(&sess_arc, body).await,
            MOBILE_WIRE_TRANSPORT => self.handle_transport_message(&sess_arc, body).await,
            _ => {
                let mut guard = sess_arc.lock().await;
                if !guard.closed {
                    self.fail_and_close_locked(
                        &mut guard,
                        "invalid_frame",
                        &format!("未知帧类型: 0x{tag:x}"),
                        1002,
                        None,
                    );
                }
                return;
            }
        };

        if let Err(err) = res {
            let mut guard = sess_arc.lock().await;
            if !guard.closed {
                self.fail_and_close_locked(
                    &mut guard,
                    err.code.as_str(),
                    &err.message,
                    4003,
                    err.details.as_ref(),
                );
            }
        }
    }

    async fn handle_pairing_handshake(
        &self,
        sess_arc: &Arc<AsyncMutex<ActiveMobileSession>>,
        body: &[u8],
    ) -> MangosteenResult<()> {
        let decision_handle = {
            let mut sess = sess_arc.lock().await;
            if sess.closed {
                return Ok(());
            }
            if sess.mode == SessionMode::Session {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "会话通道不允许切换为配对握手",
                ));
            }
            if sess.mode == SessionMode::Unknown {
                sess.mode = SessionMode::Pair;
                let mut hs = NoiseHandshake::new(NoiseHandshakeOptions {
                    pattern: NoisePattern::XX,
                    role: NoiseRole::Responder,
                    local_static: self.deps.identity.key_pair.clone(),
                    remote_static_public_key: None,
                    prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
                    generate_ephemeral: None,
                })
                .map_err(crypto_error_to_mangosteen)?;

                // Step 1: read -> e
                let step1 = hs.read_message(body).map_err(crypto_error_to_mangosteen)?;
                let meta: Value = serde_json::from_slice(&step1.payload).map_err(|_| {
                    MangosteenError::new(MangosteenErrorCode::InvalidInput, "配对握手首包格式无效")
                })?;
                let invite_id = meta
                    .get("inviteId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                let invite = if invite_id.is_empty() {
                    None
                } else {
                    self.deps.invite_store.get_invite(&invite_id)
                };
                let Some(invite) = invite else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::NotFound,
                        "配对邀请不存在或已清理",
                    )
                    .with_detail("reason", json!("invite_not_found")));
                };
                if invite.status == PairingInviteStatus::Expired {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        "配对邀请已过期，请在电脑端重新生成二维码",
                    )
                    .with_detail("reason", json!("invite_expired")));
                }
                if invite.status != PairingInviteStatus::WaitingScan {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        "该配对邀请已被使用或取消，无法重复使用",
                    )
                    .with_detail("reason", json!("invite_used")));
                }
                sess.invite_id = Some(invite_id);

                // Step 2: write <- e, ee, s, es
                let resp_payload = serde_json::to_vec(&json!({
                    "runtimeId": self.deps.runtime_id,
                    "hostName": system_hostname(),
                }))
                .unwrap_or_default();
                let step2 = hs
                    .write_message(&resp_payload)
                    .map_err(crypto_error_to_mangosteen)?;
                sess.handshake = Some(hs);
                sess.sink
                    .send_binary(frame_binary(MOBILE_WIRE_PAIR_HS, &step2.message));
                return Ok(());
            }

            // Step 3: read -> s, se -> finalize Noise_XX and derive 6-digit SAS code
            if sess.handshake.is_none() || sess.transport.is_some() || sess.invite_id.is_none() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "配对握手状态异常",
                ));
            }
            let invite_id = sess.invite_id.clone().expect("checked");
            let step3 = sess
                .handshake
                .as_mut()
                .expect("checked")
                .read_message(body)
                .map_err(crypto_error_to_mangosteen)?;
            let transport = step3.transport.ok_or_else(|| {
                MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "配对握手未完成")
            })?;
            let client_pub = *transport.remote_static_public_key();
            let sas_code = transport.sas_code();
            sess.transport = Some(transport);

            let client_info: Value =
                serde_json::from_slice(&step3.payload).unwrap_or_else(|_| json!({}));
            let client_name = client_info
                .get("clientName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("iPhone")
                .to_string();

            let decision_handle = self
                .deps
                .invite_store
                .claim_for_approval(
                    &invite_id,
                    ClaimPairingHandshake {
                        client_public_key: client_pub.to_vec(),
                        client_name,
                        sas_code: sas_code.clone(),
                    },
                )
                .map_err(crypto_error_to_mangosteen)?;

            if let Some(cb) = &self.deps.on_pairing_update {
                cb();
            }

            let invite = self.deps.invite_store.get_invite(&invite_id);
            send_encrypted_json_locked(
                &mut sess,
                &json!({
                    "type": "pair_waiting",
                    "inviteId": invite_id,
                    "sasCode": sas_code,
                    "defaultPolicy": invite.map(|i| i.default_policy),
                }),
            );
            decision_handle
        };

        // Await host approval/rejection WITHOUT holding the session mutex so close/disconnect can proceed.
        let mgr = self.clone();
        let sess_arc_clone = Arc::clone(sess_arc);
        tokio::spawn(async move {
            let decision = decision_handle.await;
            let mut sess = sess_arc_clone.lock().await;
            if sess.closed {
                return;
            }
            match decision {
                PairingDecision::Approved(client) => {
                    send_encrypted_json_locked(
                        &mut sess,
                        &json!({
                            "type": "pair_approved",
                            "clientId": client.id,
                            "runtimeId": mgr.deps.runtime_id,
                            "hostName": system_hostname(),
                            "policy": client.policy,
                        }),
                    );
                    sess.closed = true;
                    let sid = sess.id.clone();
                    let sink = Arc::clone(&sess.sink);
                    drop(sess);
                    mgr.close_session(&sid);
                    sink.close(Some(1000), Some("paired"));
                }
                PairingDecision::Rejected { reason } => {
                    send_encrypted_json_locked(
                        &mut sess,
                        &json!({
                            "type": "pair_rejected",
                            "reason": reason,
                        }),
                    );
                    sess.closed = true;
                    let sid = sess.id.clone();
                    let sink = Arc::clone(&sess.sink);
                    drop(sess);
                    mgr.close_session(&sid);
                    sink.close(Some(4002), Some(&reason));
                }
            }
        });

        Ok(())
    }

    async fn handle_session_handshake(
        &self,
        sess_arc: &Arc<AsyncMutex<ActiveMobileSession>>,
        body: &[u8],
    ) -> MangosteenResult<()> {
        let mut sess = sess_arc.lock().await;
        if sess.closed {
            return Ok(());
        }
        if sess.mode != SessionMode::Unknown {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "会话握手不能重复发起",
            ));
        }
        sess.mode = SessionMode::Session;
        let mut hs = NoiseHandshake::new(NoiseHandshakeOptions {
            pattern: NoisePattern::IK,
            role: NoiseRole::Responder,
            local_static: self.deps.identity.key_pair.clone(),
            remote_static_public_key: None,
            prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
            generate_ephemeral: None,
        })
        .map_err(crypto_error_to_mangosteen)?;

        // Noise_IK msg 1: -> e, es, s, ss
        hs.read_message(body).map_err(crypto_error_to_mangosteen)?;
        let Some(client_pub) = hs.remote_static_public_key().copied() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::Forbidden,
                "缺少客户端身份公钥",
            ));
        };

        let client = find_paired_mobile_client_by_public_key(&client_pub, &self.deps.hub_dir)
            .map_err(crypto_error_to_mangosteen)?;
        let Some(client) = client else {
            self.fail_and_close_locked(
                &mut sess,
                "client_revoked",
                "此设备未配对或已被电脑撤销访问权限",
                4001,
                None,
            );
            return Ok(());
        };

        let ack_payload = serde_json::to_vec(&json!({
            "runtimeId": self.deps.runtime_id,
            "instanceNonce": self.deps.instance_nonce,
            "hostName": system_hostname(),
            "clientId": client.id,
            "policy": client.policy,
            "currentSeq": self.deps.event_bus.current_seq(),
        }))
        .unwrap_or_default();
        let step2 = hs
            .write_message(&ack_payload)
            .map_err(crypto_error_to_mangosteen)?;
        let transport = step2.transport.ok_or_else(|| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "Noise_IK 会话建立失败",
            )
        })?;

        let client_id = client.id.clone();
        sess.handshake = Some(hs);
        sess.transport = Some(transport);
        sess.client = Some(client);
        sess.sink
            .send_binary(frame_binary(MOBILE_WIRE_SESSION_HS, &step2.message));

        let hub_dir = self.deps.hub_dir.clone();
        tokio::task::spawn_blocking(move || {
            let _ = touch_mobile_client_last_seen(&client_id, &hub_dir);
        });
        Ok(())
    }

    async fn handle_transport_message(
        &self,
        sess_arc: &Arc<AsyncMutex<ActiveMobileSession>>,
        body: &[u8],
    ) -> MangosteenResult<()> {
        // Step 1: decrypt & check revocation under lock, then drop lock before async RPC dispatch.
        enum NextAction {
            None,
            DispatchRpc {
                client: Box<MobileClientRecord>,
                rpc_req: Box<MobileRpcRequest>,
            },
        }

        let next_action = {
            let mut sess = sess_arc.lock().await;
            if sess.closed {
                return Ok(());
            }
            if sess.mode != SessionMode::Session
                || sess.transport.is_none()
                || sess.client.is_none()
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Forbidden,
                    "尚未完成 Noise 认证握手",
                ));
            }

            let cur_pub = sess
                .client
                .as_ref()
                .expect("checked")
                .public_key_b64
                .clone();
            let cur_id = sess.client.as_ref().expect("checked").id.clone();
            let latest_client =
                find_paired_mobile_client_by_public_key_b64(&cur_pub, &self.deps.hub_dir)
                    .map_err(crypto_error_to_mangosteen)?;
            let Some(latest_client) = latest_client else {
                drop(sess);
                self.revoke_active_client(&cur_id, "revoked_by_host").await;
                return Ok(());
            };
            sess.client = Some(latest_client.clone());

            let plaintext = sess
                .transport
                .as_mut()
                .expect("checked")
                .decrypt(body)
                .map_err(crypto_error_to_mangosteen)?;
            let msg: Value = serde_json::from_slice(&plaintext).map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "解密后的消息不是合法 JSON",
                )
            })?;

            let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
            match msg_type {
                "ping" => {
                    let mut pong = json!({ "type": "pong", "ts": now_ms() });
                    if let Some(ts) = msg.get("ts")
                        && let Some(obj) = pong.as_object_mut()
                    {
                        obj.insert("echoTs".into(), ts.clone());
                    }
                    send_encrypted_json_locked(&mut sess, &pong);
                    NextAction::None
                }
                "stream_resume" => {
                    let requested_nonce = msg
                        .get("instanceNonce")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let since_seq = msg.get("sinceSeq").and_then(Value::as_u64);
                    self.attach_event_stream_locked(
                        &mut sess,
                        Arc::clone(sess_arc),
                        latest_client,
                        requested_nonce.as_deref(),
                        since_seq,
                    );
                    NextAction::None
                }
                "rpc_req_chunk" => {
                    let req_id = msg
                        .get("reqId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let index = msg.get("index").and_then(Value::as_u64).map(|v| v as usize);
                    let total = msg.get("total").and_then(Value::as_u64).map(|v| v as usize);
                    let data_b64 = msg.get("dataB64").and_then(Value::as_str).unwrap_or("");
                    let (Some(idx), Some(tot)) = (index, total) else {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "无效的分块请求帧",
                        ));
                    };
                    if req_id.is_empty() || tot == 0 || tot > 512 || idx >= tot {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            "无效的分块请求帧",
                        ));
                    }
                    let chunk_bytes = BASE64_STANDARD.decode(data_b64).unwrap_or_default();
                    let entry =
                        sess.req_chunks
                            .entry(req_id.clone())
                            .or_insert_with(|| ChunkAccumulator {
                                total: tot,
                                parts: HashMap::new(),
                                total_bytes: 0,
                            });
                    if !entry.parts.contains_key(&idx) {
                        entry.total_bytes += chunk_bytes.len();
                        if entry.total_bytes > MAX_CHUNKED_REQ_BYTES {
                            sess.req_chunks.remove(&req_id);
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::PayloadTooLarge,
                                "分块请求总大小超过上限",
                            ));
                        }
                        entry.parts.insert(idx, chunk_bytes);
                    }
                    if entry.parts.len() == entry.total {
                        let completed = sess.req_chunks.remove(&req_id).expect("present");
                        let mut assembled_bytes = Vec::with_capacity(completed.total_bytes);
                        for i in 0..completed.total {
                            let Some(part) = completed.parts.get(&i) else {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::InvalidInput,
                                    "分块请求缺少片段",
                                ));
                            };
                            assembled_bytes.extend_from_slice(part);
                        }
                        let assembled: Value =
                            serde_json::from_slice(&assembled_bytes).map_err(|_| {
                                MangosteenError::new(
                                    MangosteenErrorCode::InvalidInput,
                                    "分块请求不是合法 JSON",
                                )
                            })?;
                        if assembled.get("type").and_then(Value::as_str) == Some("rpc_req") {
                            let rpc_req = MobileRpcRequest {
                                req_id: assembled
                                    .get("reqId")
                                    .and_then(Value::as_str)
                                    .unwrap_or(&req_id)
                                    .to_string(),
                                method: assembled
                                    .get("method")
                                    .and_then(Value::as_str)
                                    .unwrap_or("GET")
                                    .to_string(),
                                path: assembled
                                    .get("path")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                                idempotency_key: assembled
                                    .get("idempotencyKey")
                                    .and_then(Value::as_str)
                                    .map(ToString::to_string),
                                body: assembled.get("body").cloned(),
                            };
                            NextAction::DispatchRpc {
                                client: Box::new(latest_client),
                                rpc_req: Box::new(rpc_req),
                            }
                        } else {
                            NextAction::None
                        }
                    } else {
                        NextAction::None
                    }
                }
                "rpc_req" => {
                    let rpc_req = MobileRpcRequest {
                        req_id: msg
                            .get("reqId")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("req-{}", now_ms())),
                        method: msg
                            .get("method")
                            .and_then(Value::as_str)
                            .unwrap_or("GET")
                            .to_string(),
                        path: msg
                            .get("path")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        idempotency_key: msg
                            .get("idempotencyKey")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        body: msg.get("body").cloned(),
                    };
                    NextAction::DispatchRpc {
                        client: Box::new(latest_client),
                        rpc_req: Box::new(rpc_req),
                    }
                }
                _ => NextAction::None,
            }
        };

        match next_action {
            NextAction::None => {}
            NextAction::DispatchRpc { client, rpc_req } => {
                let res = self.deps.router.dispatch(&client, *rpc_req).await;
                let mut sess = sess_arc.lock().await;
                if !sess.closed {
                    let mut out = json!({
                        "type": "rpc_res",
                        "reqId": res.req_id,
                        "status": res.status,
                        "body": res.body,
                    });
                    if res.replayed == Some(true)
                        && let Some(obj) = out.as_object_mut()
                    {
                        obj.insert("replayed".into(), json!(true));
                    }
                    send_encrypted_json_locked(&mut sess, &out);
                }
            }
        }
        Ok(())
    }

    fn attach_event_stream_locked(
        &self,
        sess: &mut ActiveMobileSession,
        sess_arc: Arc<AsyncMutex<ActiveMobileSession>>,
        client: MobileClientRecord,
        requested_nonce: Option<&str>,
        since_seq: Option<u64>,
    ) {
        if let Some(old) = sess.event_sub.take() {
            old.unsubscribe();
        }

        let client_for_filter = client.clone();
        let filter = RuntimeEventFilter {
            scope: Some(RuntimeEventScope::Local),
            predicate: Some(Arc::new(move |event, _source| {
                let ev_type = event.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(
                    ev_type,
                    "web.reload" | "mangosteen.reload_ui" | "channel.updated"
                ) {
                    return false;
                }
                let pid = event
                    .get("projectId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                if let Some(pid) = pid
                    && !is_project_allowed_for_mobile_client(&client_for_filter, pid)
                {
                    return false;
                }
                !(pid.is_none()
                    && event.get("root").and_then(Value::as_str).is_some()
                    && !is_project_allowed_for_mobile_client(
                        &client_for_filter,
                        GENERAL_WORKSPACE_ID,
                    ))
            })),
            ..Default::default()
        };

        if let Some(req_nonce) = requested_nonce
            && req_nonce != self.deps.instance_nonce
        {
            send_encrypted_json_locked(
                sess,
                &json!({
                    "type": "stream_resync",
                    "reason": "runtime_restarted",
                    "instanceNonce": self.deps.instance_nonce,
                    "currentSeq": self.deps.event_bus.current_seq(),
                }),
            );
        } else if let Some(since) = since_seq {
            match self.deps.event_bus.replay_since(since, Some(&filter)) {
                RuntimeEventReplayResult::WindowExceeded { current_seq, .. } => {
                    send_encrypted_json_locked(
                        sess,
                        &json!({
                            "type": "stream_resync",
                            "reason": "window_exceeded",
                            "instanceNonce": self.deps.instance_nonce,
                            "currentSeq": current_seq,
                        }),
                    );
                }
                RuntimeEventReplayResult::Ok {
                    current_seq,
                    events,
                } => {
                    for item in events {
                        send_encrypted_json_locked(
                            sess,
                            &json!({
                                "type": "stream_event",
                                "seq": item.seq,
                                "instanceNonce": self.deps.instance_nonce,
                                "event": item.event,
                            }),
                        );
                    }
                    send_encrypted_json_locked(
                        sess,
                        &json!({
                            "type": "stream_caught_up",
                            "instanceNonce": self.deps.instance_nonce,
                            "currentSeq": current_seq,
                        }),
                    );
                }
            }
        }

        let instance_nonce = self.deps.instance_nonce.clone();
        let handle = tokio::runtime::Handle::try_current().ok();
        let sub = self.deps.event_bus.subscribe(
            Some(filter),
            Arc::new(move |event, _source| {
                let mut payload = json!({
                    "type": "stream_event",
                    "instanceNonce": instance_nonce,
                    "event": event,
                });
                if let Some(seq) = event.get("seq").and_then(Value::as_u64)
                    && let Some(obj) = payload.as_object_mut()
                {
                    obj.insert("seq".into(), json!(seq));
                }
                let arc = Arc::clone(&sess_arc);
                if let Ok(mut guard) = arc.try_lock() {
                    if !guard.closed {
                        send_encrypted_json_locked(&mut guard, &payload);
                    }
                } else if let Some(rt) = &handle {
                    rt.spawn(async move {
                        let mut guard = arc.lock().await;
                        if !guard.closed {
                            send_encrypted_json_locked(&mut guard, &payload);
                        }
                    });
                }
            }),
        );
        sess.event_sub = Some(sub);
    }
}
