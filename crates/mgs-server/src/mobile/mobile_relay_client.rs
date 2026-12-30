//! Outbound Blind Relay transport client maintained by each Mangosteen Runtime.
//!
//! Connects to `mgs-relay` (`GET /v1/runtime?mailbox=<hex>[&token=<token>]`), multiplexes
//! incoming mobile client sessions over the single outbound WS connection, and feeds opaque
//! Noise frames directly into `MobileChannelManager`.
//!
//! Mirrors `src/server/mobile/mobile_relay_client.ts`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use mgs_crypto::mobile_auth::compute_relay_mailbox_id;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::mobile::mobile_channel::{MobileChannelManager, MobileConnectionSink};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobileRelayClientStatus {
    Disabled,
    Connecting,
    Connected,
    Reconnecting,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRelayStatusSnapshot {
    pub status: MobileRelayClientStatus,
    pub mailbox_id: String,
    pub relay_url: String,
    pub error: Option<String>,
}

pub type RelayStatusCallback = Arc<dyn Fn(MobileRelayClientStatus, Option<String>) + Send + Sync>;

pub struct MobileRelayClientOptions {
    pub relay_url: String,
    pub relay_token: Option<String>,
    pub runtime_id: String,
    pub runtime_public_key_b64: String,
    pub channel_manager: MobileChannelManager,
    pub base_reconnect_ms: u64,
    pub max_reconnect_ms: u64,
    pub on_status_change: Option<RelayStatusCallback>,
}

struct RelayVirtualSink {
    remote_sid: String,
    out_tx: mpsc::UnboundedSender<Message>,
    virtual_to_local: Arc<Mutex<HashMap<String, String>>>,
}

impl MobileConnectionSink for RelayVirtualSink {
    fn send_binary(&self, data: Vec<u8>) {
        let frame = json!({
            "type": "opaque_frame",
            "sessionId": self.remote_sid,
            "dataB64": BASE64_STANDARD.encode(&data),
        });
        let _ = self.out_tx.send(Message::Text(frame.to_string().into()));
    }

    fn close(&self, code: Option<u16>, reason: Option<&str>) {
        self.virtual_to_local
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.remote_sid);
        let mut frame = json!({
            "type": "session_close",
            "sessionId": self.remote_sid,
        });
        if let Some(c) = code
            && let Some(obj) = frame.as_object_mut()
        {
            obj.insert("code".into(), json!(c));
        }
        if let Some(r) = reason
            && let Some(obj) = frame.as_object_mut()
        {
            obj.insert("reason".into(), json!(r));
        }
        let _ = self.out_tx.send(Message::Text(frame.to_string().into()));
    }
}

struct RelayState {
    status: MobileRelayClientStatus,
    last_error: Option<String>,
    task_abort: Option<AbortHandle>,
}

pub struct MobileRelayClient {
    relay_url: String,
    relay_token: Option<String>,
    mailbox_id: String,
    channel_manager: MobileChannelManager,
    base_reconnect_ms: u64,
    max_reconnect_ms: u64,
    on_status_change: Option<RelayStatusCallback>,
    stopped: Arc<AtomicBool>,
    state: Arc<Mutex<RelayState>>,
    virtual_to_local: Arc<Mutex<HashMap<String, String>>>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl MobileRelayClient {
    pub fn new(opts: MobileRelayClientOptions) -> Arc<Self> {
        let mailbox_id = compute_relay_mailbox_id(&opts.runtime_id, &opts.runtime_public_key_b64);
        Arc::new(Self {
            relay_url: opts.relay_url,
            relay_token: opts.relay_token,
            mailbox_id,
            channel_manager: opts.channel_manager,
            base_reconnect_ms: opts.base_reconnect_ms,
            max_reconnect_ms: opts.max_reconnect_ms,
            on_status_change: opts.on_status_change,
            stopped: Arc::new(AtomicBool::new(false)),
            state: Arc::new(Mutex::new(RelayState {
                status: MobileRelayClientStatus::Connecting,
                last_error: None,
                task_abort: None,
            })),
            virtual_to_local: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn mailbox_id(&self) -> &str {
        &self.mailbox_id
    }

    pub fn get_status(&self) -> MobileRelayStatusSnapshot {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        MobileRelayStatusSnapshot {
            status: st.status,
            mailbox_id: self.mailbox_id.clone(),
            relay_url: self.relay_url.clone(),
            error: st.last_error.clone(),
        }
    }

    fn set_status(&self, next: MobileRelayClientStatus, detail: Option<String>) {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.status = next;
            st.last_error = detail.clone();
        }
        if let Some(cb) = &self.on_status_change {
            cb(next, detail);
        }
    }

    fn close_all_virtual_sessions(&self) {
        let drained: Vec<String> = self
            .virtual_to_local
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, v)| v)
            .collect();
        for local_id in drained {
            self.channel_manager.close_session(&local_id);
        }
    }

    fn build_ws_url(&self) -> Result<String, String> {
        let trimmed = self.relay_url.trim();
        let replaced = if let Some(rest) = trimmed.strip_prefix("http://") {
            format!("ws://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("HTTP://") {
            format!("ws://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("HTTPS://") {
            format!("wss://{rest}")
        } else {
            trimmed.to_string()
        };
        let mut url = Url::parse(&replaced).map_err(|e| e.to_string())?;
        if !url.path().ends_with("/runtime") {
            let trimmed_path = url.path().trim_end_matches('/');
            url.set_path(&format!("{trimmed_path}/runtime"));
        }
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("mailbox", &self.mailbox_id);
            if let Some(token) = self.relay_token.as_deref().filter(|t| !t.is_empty()) {
                pairs.append_pair("token", token);
            }
        }
        Ok(url.to_string())
    }

    pub fn start(self: &Arc<Self>) {
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let client = Arc::clone(self);
        let handle = tokio::spawn(async move {
            client.run_loop().await;
        });
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .task_abort = Some(handle.abort_handle());
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(abort) = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .task_abort
            .take()
        {
            abort.abort();
        }
        self.close_all_virtual_sessions();
        self.set_status(MobileRelayClientStatus::Disabled, None);
    }

    async fn run_loop(self: Arc<Self>) {
        let mut attempt: u32 = 0;
        while !self.stopped.load(Ordering::SeqCst) {
            let prev_err = self
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .last_error
                .clone();
            self.set_status(
                if attempt == 0 {
                    MobileRelayClientStatus::Connecting
                } else {
                    MobileRelayClientStatus::Reconnecting
                },
                prev_err,
            );

            let ws_url = match self.build_ws_url() {
                Ok(u) => u,
                Err(err) => {
                    attempt = attempt.saturating_add(1);
                    self.set_status(MobileRelayClientStatus::Reconnecting, Some(err));
                    let delay = self.backoff_delay(attempt);
                    tokio::time::sleep(delay).await;
                    continue;
                }
            };

            let connect_res = connect_async(&ws_url).await;
            let (ws_stream, _) = match connect_res {
                Ok(pair) => pair,
                Err(err) => {
                    if self.stopped.load(Ordering::SeqCst) {
                        break;
                    }
                    attempt = attempt.saturating_add(1);
                    self.set_status(MobileRelayClientStatus::Reconnecting, Some(err.to_string()));
                    let delay = self.backoff_delay(attempt);
                    tokio::time::sleep(delay).await;
                    continue;
                }
            };

            attempt = 0;
            self.set_status(MobileRelayClientStatus::Connected, None);

            let (mut ws_sink, mut ws_rx) = ws_stream.split();
            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();

            let writer_task = tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    if ws_sink.send(msg).await.is_err() {
                        break;
                    }
                }
            });

            let hb_tx = out_tx.clone();
            let stopped_hb = Arc::clone(&self.stopped);
            let heartbeat_task = tokio::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_secs(25));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    if stopped_hb.load(Ordering::SeqCst) {
                        break;
                    }
                    let ping = json!({ "type": "ping", "ts": now_ms() }).to_string();
                    if hb_tx.send(Message::Text(ping.into())).is_err() {
                        break;
                    }
                }
            });

            let mut close_reason = "closed".to_string();
            while let Some(msg_res) = ws_rx.next().await {
                if self.stopped.load(Ordering::SeqCst) {
                    break;
                }
                match msg_res {
                    Ok(Message::Text(text)) => {
                        self.handle_relay_frame(text.as_str(), &out_tx);
                    }
                    Ok(Message::Binary(bin)) => {
                        if let Ok(text) = std::str::from_utf8(&bin) {
                            self.handle_relay_frame(text, &out_tx);
                        }
                    }
                    Ok(Message::Ping(data)) => {
                        let _ = out_tx.send(Message::Pong(data));
                    }
                    Ok(Message::Close(frame)) => {
                        if let Some(cf) = frame {
                            close_reason = if cf.reason.is_empty() {
                                format!("closed ({})", u16::from(cf.code))
                            } else {
                                cf.reason.to_string()
                            };
                        }
                        break;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        close_reason = err.to_string();
                        break;
                    }
                }
            }

            heartbeat_task.abort();
            drop(out_tx);
            writer_task.abort();
            self.close_all_virtual_sessions();

            if self.stopped.load(Ordering::SeqCst) {
                break;
            }
            attempt = attempt.saturating_add(1);
            self.set_status(MobileRelayClientStatus::Reconnecting, Some(close_reason));
            let delay = self.backoff_delay(attempt);
            tokio::time::sleep(delay).await;
        }
    }

    fn backoff_delay(&self, attempt: u32) -> Duration {
        let shift = attempt.saturating_sub(1).min(5);
        let mult = 1u64 << shift;
        let ms = self
            .base_reconnect_ms
            .saturating_mul(mult)
            .min(self.max_reconnect_ms);
        Duration::from_millis(ms)
    }

    fn handle_relay_frame(&self, text: &str, out_tx: &mpsc::UnboundedSender<Message>) {
        let Ok(frame) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
        match frame_type {
            "session_open" => {
                if let Some(remote_sid) = frame.get("sessionId").and_then(Value::as_str) {
                    let sink = Arc::new(RelayVirtualSink {
                        remote_sid: remote_sid.to_string(),
                        out_tx: out_tx.clone(),
                        virtual_to_local: Arc::clone(&self.virtual_to_local),
                    });
                    let local_id = self.channel_manager.open_session(sink);
                    self.virtual_to_local
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(remote_sid.to_string(), local_id);
                }
            }
            "opaque_frame" => {
                if let (Some(remote_sid), Some(data_b64)) = (
                    frame.get("sessionId").and_then(Value::as_str),
                    frame.get("dataB64").and_then(Value::as_str),
                ) {
                    let local_id = self
                        .virtual_to_local
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(remote_sid)
                        .cloned();
                    if let Some(local_id) = local_id
                        && let Ok(bin) = BASE64_STANDARD.decode(data_b64)
                    {
                        let mgr = self.channel_manager.clone();
                        tokio::spawn(async move {
                            mgr.handle_binary_message(&local_id, &bin).await;
                        });
                    }
                }
            }
            "session_close" => {
                if let Some(remote_sid) = frame.get("sessionId").and_then(Value::as_str) {
                    let local_id = self
                        .virtual_to_local
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(remote_sid);
                    if let Some(local_id) = local_id {
                        self.channel_manager.close_session(&local_id);
                    }
                }
            }
            _ => {}
        }
    }
}
