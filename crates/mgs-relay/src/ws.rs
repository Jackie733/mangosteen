use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::config::{constant_time_eq, normalize_mailbox_id};
use crate::protocol::{
    RelayErrorEnvelope, RelayToRuntimeMessage, generate_session_id, now_unix_ms,
    sanitize_close_code, sanitize_close_reason,
};
use crate::state::{
    CONNECTION_CHANNEL_CAPACITY, ConnHandle, RegisterClientOutcome, RelayState, WsCommand,
};

const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";

#[derive(Debug, Default)]
struct QueryParams {
    mailbox: Option<String>,
    token: Option<String>,
}

fn parse_query_params(uri: &Uri) -> QueryParams {
    let mut params = QueryParams::default();
    let Some(query) = uri.query() else {
        return params;
    };
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if key == "mailbox" && params.mailbox.is_none() {
            params.mailbox = Some(value.into_owned());
        } else if key == "token" && params.token.is_none() {
            params.token = Some(value.into_owned());
        }
    }
    params
}

fn verify_token(
    expected_token: Option<&str>,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> bool {
    let Some(expected) = expected_token else {
        return true;
    };

    let bearer = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| {
            if raw.len() >= 7 && raw[..7].eq_ignore_ascii_case("bearer ") {
                Some(raw[7..].trim())
            } else {
                None
            }
        })
        .unwrap_or("");

    let q_token = query_token.map(str::trim).unwrap_or("");

    constant_time_eq(bearer.as_bytes(), expected.as_bytes())
        || constant_time_eq(q_token.as_bytes(), expected.as_bytes())
}

fn validate_auth_and_mailbox(
    state: &RelayState,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<String, Response> {
    let params = parse_query_params(uri);
    if !verify_token(
        state.config().expected_token(),
        headers,
        params.token.as_deref(),
    ) {
        return Err((StatusCode::UNAUTHORIZED, "Unauthorized").into_response());
    }

    let Some(mailbox_id) = params.mailbox.as_deref().and_then(normalize_mailbox_id) else {
        return Err((StatusCode::BAD_REQUEST, "Invalid mailbox ID").into_response());
    };

    Ok(mailbox_id)
}

/// `GET /v1/runtime?mailbox=<hex>[&token=<RELAY_TOKEN>]`
pub(crate) async fn runtime_ws_handler(
    State(state): State<RelayState>,
    uri: Uri,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let mailbox_id = match validate_auth_and_mailbox(&state, &uri, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let Ok(upgrade) = ws else {
        return (StatusCode::BAD_REQUEST, "Upgrade failed").into_response();
    };

    let max_frame_bytes = state.config().max_frame_bytes;
    upgrade
        .max_message_size(max_frame_bytes)
        .max_frame_size(max_frame_bytes)
        .on_upgrade(move |socket| handle_runtime_socket(state, mailbox_id, socket))
}

/// `GET /v1/client?mailbox=<hex>[&token=<RELAY_TOKEN>]`
pub(crate) async fn client_ws_handler(
    State(state): State<RelayState>,
    uri: Uri,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let mailbox_id = match validate_auth_and_mailbox(&state, &uri, &headers) {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    if !state.is_mailbox_online(&mailbox_id) {
        let body = serde_json::to_string(&RelayErrorEnvelope::runtime_offline())
            .expect("serialize runtime_offline error");
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(CONTENT_TYPE, JSON_CONTENT_TYPE)],
            body,
        )
            .into_response();
    }

    if state.client_session_count(&mailbox_id) >= state.config().max_sessions_per_mailbox {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            "Too many sessions for mailbox",
        )
            .into_response();
    }

    let Ok(upgrade) = ws else {
        return (StatusCode::BAD_REQUEST, "Upgrade failed").into_response();
    };

    let session_id = generate_session_id();
    let max_frame_bytes = state.config().max_frame_bytes;
    upgrade
        .max_message_size(max_frame_bytes)
        .max_frame_size(max_frame_bytes)
        .on_upgrade(move |socket| handle_client_socket(state, mailbox_id, session_id, socket))
}

/// Spawn a dedicated outbound writer task for a WebSocket sink.
/// Returns `(writer_done_rx, join_handle)`.
fn spawn_writer_task(
    mut ws_tx: futures_util::stream::SplitSink<WebSocket, Message>,
    mut cmd_rx: mpsc::Receiver<WsCommand>,
    last_activity_ms: Arc<AtomicU64>,
) -> (watch::Receiver<bool>, tokio::task::JoinHandle<()>) {
    let (done_tx, done_rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        while let Some(cmd) = cmd_rx.recv().await {
            last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
            match cmd {
                WsCommand::Text(text) => {
                    if ws_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                WsCommand::Binary(bytes) => {
                    if ws_tx.send(Message::Binary(bytes.into())).await.is_err() {
                        break;
                    }
                }
                WsCommand::Close { code, reason } => {
                    let frame = CloseFrame {
                        code,
                        reason: reason.into(),
                    };
                    let _ = ws_tx.send(Message::Close(Some(frame))).await;
                    let _ = ws_tx.close().await;
                    break;
                }
            }
        }
        let _ = done_tx.send(true);
    });
    (done_rx, handle)
}

async fn finish_writer(
    handle: ConnHandle,
    close_frame: Option<(u16, &str)>,
    writer_task: tokio::task::JoinHandle<()>,
) {
    if let Some((code, reason)) = close_frame {
        handle.send_close(code, reason);
    }
    drop(handle);
    let _ = tokio::time::timeout(Duration::from_secs(2), writer_task).await;
}

async fn send_immediate_close(mut socket: WebSocket, code: u16, reason: &str) {
    let frame = CloseFrame {
        code: sanitize_close_code(Some(code)),
        reason: sanitize_close_reason(reason).into(),
    };
    let _ = socket.send(Message::Close(Some(frame))).await;
    let _ = socket.close().await;
}

async fn handle_runtime_socket(state: RelayState, mailbox_id: String, socket: WebSocket) {
    let conn_id = state.next_conn_id();
    let (cmd_tx, cmd_rx) = mpsc::channel(CONNECTION_CHANNEL_CAPACITY);
    let handle = ConnHandle::new(conn_id, cmd_tx);

    let prev = state.register_runtime(&mailbox_id, handle.clone());
    if let Some(prev_rt) = prev
        && prev_rt.conn_id != conn_id
    {
        info!(mailbox = %mailbox_id, old_conn_id = prev_rt.conn_id, new_conn_id = conn_id, "replacing existing runtime connection");
        prev_rt.send_close(4000, "replaced by newer runtime connection");
    } else {
        info!(mailbox = %mailbox_id, conn_id, "runtime connected");
    }

    let (ws_tx, mut ws_rx) = socket.split();
    let last_activity_ms = Arc::new(AtomicU64::new(now_unix_ms()));
    let (mut writer_done, writer_task) =
        spawn_writer_task(ws_tx, cmd_rx, Arc::clone(&last_activity_ms));
    let mut shutdown_rx = state.subscribe_shutdown();
    let idle_timeout = state.config().idle_timeout;
    let idle_sleep = tokio::time::sleep(idle_timeout);
    tokio::pin!(idle_sleep);

    let mut local_close: Option<(u16, &'static str)> = None;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    local_close = Some((1001, "server shutting down"));
                    break;
                }
            }
            _ = writer_done.changed() => {
                if *writer_done.borrow() {
                    break;
                }
            }
            () = &mut idle_sleep => {
                let elapsed_ms = now_unix_ms().saturating_sub(last_activity_ms.load(Ordering::Relaxed));
                let idle_ms = idle_timeout.as_millis() as u64;
                if elapsed_ms >= idle_ms {
                    info!(mailbox = %mailbox_id, conn_id, "closing idle runtime connection");
                    local_close = Some((1001, "idle timeout"));
                    break;
                }
                let remaining = Duration::from_millis(idle_ms.saturating_sub(elapsed_ms).max(1));
                idle_sleep.as_mut().reset(Instant::now() + remaining);
            }
            maybe_msg = ws_rx.next() => {
                let Some(msg_res) = maybe_msg else {
                    break;
                };
                match msg_res {
                    Ok(Message::Text(text)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                        handle_runtime_payload(&state, &mailbox_id, &handle, text.as_str()).await;
                    }
                    Ok(Message::Binary(bytes)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                        let text = String::from_utf8_lossy(&bytes);
                        handle_runtime_payload(&state, &mailbox_id, &handle, &text).await;
                    }
                    Ok(Message::Ping(_) | Message::Pong(_)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                    }
                    Ok(Message::Close(_)) => {
                        break;
                    }
                    Err(err) => {
                        debug!(mailbox = %mailbox_id, conn_id, error = %err, "runtime ws read error");
                        if is_payload_too_large_error(&err) {
                            local_close = Some((1009, "message too big"));
                        }
                        break;
                    }
                }
            }
        }
    }

    let orphaned_clients = state.unregister_runtime_if_current(&mailbox_id, conn_id);
    if !orphaned_clients.is_empty() {
        info!(
            mailbox = %mailbox_id,
            conn_id,
            disconnected_clients = orphaned_clients.len(),
            "runtime disconnected; closing active client sessions"
        );
        for client in orphaned_clients {
            client.send_close(1013, "runtime disconnected");
        }
    } else {
        info!(mailbox = %mailbox_id, conn_id, "runtime disconnected");
    }

    finish_writer(handle, local_close, writer_task).await;
}

async fn handle_runtime_payload(
    state: &RelayState,
    mailbox_id: &str,
    runtime_handle: &ConnHandle,
    raw: &str,
) {
    let Ok(serde_json::Value::Object(parsed)) = serde_json::from_str::<serde_json::Value>(raw)
    else {
        return;
    };

    let msg_type = parsed
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");

    if msg_type == "ping" {
        let pong = RelayToRuntimeMessage::Pong { ts: now_unix_ms() };
        if let Ok(json) = serde_json::to_string(&pong) {
            let _ = runtime_handle.send_text(json).await;
        }
        return;
    }

    let session_id = parsed
        .get("sessionId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    if session_id.is_empty() {
        return;
    }

    let Some(client) = state.get_client(mailbox_id, session_id) else {
        return;
    };

    if msg_type == "opaque_frame" {
        let Some(data_b64) = parsed.get("dataB64").and_then(serde_json::Value::as_str) else {
            return;
        };
        let bytes = match BASE64_STANDARD.decode(data_b64) {
            Ok(b) => b,
            Err(err) => {
                warn!(mailbox = %mailbox_id, session_id = %session_id, error = %err, "invalid base64 in opaque_frame");
                return;
            }
        };
        if !client.send_binary(bytes).await {
            state.remove_client(
                mailbox_id,
                session_id,
                true,
                Some(1011),
                Some("client send failed".to_string()),
            );
        }
        return;
    }

    if msg_type == "session_close" {
        state.remove_client(mailbox_id, session_id, false, None, None);
        let code = parsed
            .get("code")
            .and_then(serde_json::Value::as_u64)
            .and_then(|n| u16::try_from(n).ok());
        let reason = parsed
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        client.send_close(sanitize_close_code(code), reason);
    }
}

async fn handle_client_socket(
    state: RelayState,
    mailbox_id: String,
    session_id: String,
    socket: WebSocket,
) {
    let conn_id = state.next_conn_id();
    let (cmd_tx, cmd_rx) = mpsc::channel(CONNECTION_CHANNEL_CAPACITY);
    let handle = ConnHandle::new(conn_id, cmd_tx);

    let runtime = match state.register_client(&mailbox_id, &session_id, handle.clone()) {
        RegisterClientOutcome::Registered { runtime } => runtime,
        RegisterClientOutcome::RuntimeOffline => {
            send_immediate_close(socket, 1013, "runtime offline").await;
            return;
        }
        RegisterClientOutcome::TooManySessions => {
            send_immediate_close(socket, 1013, "too many sessions").await;
            return;
        }
    };

    let open_msg = RelayToRuntimeMessage::SessionOpen {
        session_id: &session_id,
    };
    let open_json = serde_json::to_string(&open_msg).expect("serialize session_open");
    if !runtime.send_text(open_json).await {
        state.remove_client(&mailbox_id, &session_id, false, None, None);
        send_immediate_close(socket, 1011, "runtime send failed").await;
        return;
    }

    info!(mailbox = %mailbox_id, session_id = %session_id, conn_id, "client session opened");

    let (ws_tx, mut ws_rx) = socket.split();
    let last_activity_ms = Arc::new(AtomicU64::new(now_unix_ms()));
    let (mut writer_done, writer_task) =
        spawn_writer_task(ws_tx, cmd_rx, Arc::clone(&last_activity_ms));
    let mut shutdown_rx = state.subscribe_shutdown();
    let idle_timeout = state.config().idle_timeout;
    let idle_sleep = tokio::time::sleep(idle_timeout);
    tokio::pin!(idle_sleep);

    let mut close_code: Option<u16> = None;
    let mut close_reason: Option<String> = None;
    let mut local_close: Option<(u16, &'static str)> = None;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    close_code = Some(1001);
                    close_reason = Some("server shutting down".to_string());
                    local_close = Some((1001, "server shutting down"));
                    break;
                }
            }
            _ = writer_done.changed() => {
                if *writer_done.borrow() {
                    break;
                }
            }
            () = &mut idle_sleep => {
                let elapsed_ms = now_unix_ms().saturating_sub(last_activity_ms.load(Ordering::Relaxed));
                let idle_ms = idle_timeout.as_millis() as u64;
                if elapsed_ms >= idle_ms {
                    info!(mailbox = %mailbox_id, session_id = %session_id, "closing idle client session");
                    close_code = Some(1001);
                    close_reason = Some("idle timeout".to_string());
                    local_close = Some((1001, "idle timeout"));
                    break;
                }
                let remaining = Duration::from_millis(idle_ms.saturating_sub(elapsed_ms).max(1));
                idle_sleep.as_mut().reset(Instant::now() + remaining);
            }
            maybe_msg = ws_rx.next() => {
                let Some(msg_res) = maybe_msg else {
                    if close_code.is_none() {
                        close_code = Some(1006);
                        close_reason = Some(String::new());
                    }
                    break;
                };
                match msg_res {
                    Ok(Message::Binary(bytes)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                        if !forward_client_payload(&state, &mailbox_id, &session_id, &bytes, &mut local_close).await {
                            close_code = local_close.map(|(c, _)| c);
                            close_reason = local_close.map(|(_, r)| r.to_string());
                            break;
                        }
                    }
                    Ok(Message::Text(text)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                        if !forward_client_payload(&state, &mailbox_id, &session_id, text.as_bytes(), &mut local_close).await {
                            close_code = local_close.map(|(c, _)| c);
                            close_reason = local_close.map(|(_, r)| r.to_string());
                            break;
                        }
                    }
                    Ok(Message::Ping(_) | Message::Pong(_)) => {
                        last_activity_ms.store(now_unix_ms(), Ordering::Relaxed);
                        idle_sleep.as_mut().reset(Instant::now() + idle_timeout);
                    }
                    Ok(Message::Close(frame)) => {
                        if let Some(cf) = frame {
                            close_code = Some(cf.code);
                            close_reason = Some(cf.reason.to_string());
                        } else {
                            close_code = Some(1005);
                            close_reason = Some(String::new());
                        }
                        break;
                    }
                    Err(err) => {
                        debug!(mailbox = %mailbox_id, session_id = %session_id, error = %err, "client ws read error");
                        if is_payload_too_large_error(&err) {
                            close_code = Some(1009);
                            close_reason = Some("message too big".to_string());
                            local_close = Some((1009, "message too big"));
                        } else {
                            close_code = Some(1006);
                            close_reason = Some(String::new());
                        }
                        break;
                    }
                }
            }
        }
    }

    state.remove_client(&mailbox_id, &session_id, true, close_code, close_reason);
    info!(mailbox = %mailbox_id, session_id = %session_id, conn_id, "client session closed");

    finish_writer(handle, local_close, writer_task).await;
}

fn is_payload_too_large_error(err: &axum::Error) -> bool {
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("message too long")
        || msg.contains("space limit exceeded")
        || msg.contains("frame too large")
}

async fn forward_client_payload(
    state: &RelayState,
    mailbox_id: &str,
    session_id: &str,
    payload: &[u8],
    local_close: &mut Option<(u16, &'static str)>,
) -> bool {
    let Some(rt) = state.get_runtime(mailbox_id) else {
        *local_close = Some((1013, "runtime offline"));
        return false;
    };

    let msg = RelayToRuntimeMessage::OpaqueFrame {
        session_id,
        data_b64: BASE64_STANDARD.encode(payload),
    };
    let json = serde_json::to_string(&msg).expect("serialize opaque_frame");
    if !rt.send_text(json).await {
        *local_close = Some((1011, "runtime forward failed"));
        return false;
    }

    true
}
