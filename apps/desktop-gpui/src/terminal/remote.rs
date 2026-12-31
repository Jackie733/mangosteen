//! Remote WebSocket PTY terminal client (`WsRemoteTerminalSink`) implementing
//! [`super::session::RemoteTerminalSink`] against Mangosteen Hub `/ws/terminal`.
//!
//! Wire contract (mirrors `crates/mgs-server/src/server.rs` and `src/web/components/mangosteen/TerminalTab.tsx`):
//! - Create/reuse session: `POST /api/tasks/:taskId/terminals?project=:projectId`
//! - Stream I/O: `WS /ws/terminal?termId=:termId[&node=:nodeId]`
//!   - Outgoing JSON: `{"type":"input","data":"..."}`, `{"type":"resize","cols":N,"rows":N}`
//!   - Incoming JSON: `replay`, `output`, `exit`, `error`
//! - Close session: `DELETE /api/tasks/:taskId/terminals/:termId?project=:projectId`

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Result, anyhow};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use url::Url;

use super::session::{RemoteTerminalSink, TerminalTabManager};

/// Resolved remote Hub connection parameters for `/ws/terminal`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTerminalEndpoint {
    pub profile_id: String,
    pub base_url: String,
    pub bearer_token: Option<String>,
}

/// Parsed incoming JSON frame from `/ws/terminal`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteTerminalFrame {
    Replay {
        data: String,
        exited: bool,
        exit_code: Option<i32>,
    },
    Output(String),
    Exit(Option<i32>),
    Error(String),
}

enum WsOutCommand {
    Input(String),
    Resize { cols: u16, rows: u16 },
    Close,
}

/// Computes the `Origin` header value matching `RemoteHttpWsTransport` (`scheme://host[:port]`).
#[must_use]
pub fn compute_terminal_origin(base_url: &str) -> Option<String> {
    let parsed = Url::parse(base_url).ok()?;
    let host = parsed.host_str()?;
    let mut origin = format!("{}://{host}", parsed.scheme());
    if let Some(port) = parsed.port() {
        origin.push_str(&format!(":{port}"));
    }
    Some(origin)
}

/// Builds the authenticated `/ws/terminal` WebSocket URL for a remote Hub session.
pub fn build_remote_terminal_ws_url(
    base_url: &str,
    term_id: &str,
    node_id: Option<&str>,
) -> Result<String> {
    let clean_term = term_id.trim();
    if clean_term.is_empty() {
        return Err(anyhow!("远端终端 ID 不能为空"));
    }
    let mut parsed = Url::parse(base_url.trim())
        .map_err(|err| anyhow!("远端设备地址无效 ({base_url}): {err}"))?;
    let ws_scheme = match parsed.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" => "ws",
        other => return Err(anyhow!("不支持的远端终端协议: {other}")),
    };
    parsed
        .set_scheme(ws_scheme)
        .map_err(|_| anyhow!("无法切换 WebSocket 协议"))?;
    parsed.set_path("/ws/terminal");
    {
        let mut pairs = parsed.query_pairs_mut();
        pairs.clear();
        pairs.append_pair("termId", clean_term);
        if let Some(node) = node_id
            .map(str::trim)
            .filter(|n| !n.is_empty() && *n != "local")
        {
            pairs.append_pair("node", node);
        }
    }
    Ok(parsed.to_string())
}

/// Parses an incoming text WebSocket frame from `/ws/terminal`.
#[must_use]
pub fn parse_remote_terminal_frame(raw: &str) -> Option<RemoteTerminalFrame> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let kind = value.get("type").and_then(Value::as_str)?;
    match kind {
        "replay" => {
            let data = value
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let exited = value.get("status").and_then(Value::as_str) == Some("exited");
            let exit_code = value
                .get("exitCode")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok());
            Some(RemoteTerminalFrame::Replay {
                data,
                exited,
                exit_code,
            })
        }
        "output" => {
            let data = value.get("data").and_then(Value::as_str)?.to_string();
            Some(RemoteTerminalFrame::Output(data))
        }
        "exit" => {
            let exit_code = value
                .get("exitCode")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok());
            Some(RemoteTerminalFrame::Exit(exit_code))
        }
        "error" => {
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("远端终端返回未知错误")
                .to_string();
            Some(RemoteTerminalFrame::Error(message))
        }
        _ => None,
    }
}

/// Formats a remote terminal connection or HTTP error into a concise, actionable user notice.
#[must_use]
pub fn format_remote_terminal_error(err: &str) -> String {
    let lower = err.to_ascii_lowercase();
    if lower.contains("403")
        || lower.contains("remote terminal disabled")
        || lower.contains("forbidden")
    {
        "远端设备未开启远程终端访问（请在该设备的安全配置中开启远程终端）".to_string()
    } else if lower.contains("401") || lower.contains("unauthorized") {
        "远端设备认证失败，请在「设备与连接」中更新访问密码".to_string()
    } else {
        format!("远端终端连接失败: {err}")
    }
}

/// WebSocket-backed [`RemoteTerminalSink`] streaming a remote Hub PTY session directly into a
/// [`TerminalTabManager`] tab.
pub struct WsRemoteTerminalSink {
    tx: mpsc::UnboundedSender<WsOutCommand>,
    closed: Arc<AtomicBool>,
    remote_term_id: String,
    on_close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl WsRemoteTerminalSink {
    /// Connects to `/ws/terminal` on `rt` and pipes incoming frames directly into `tab_id`.
    #[allow(clippy::too_many_arguments)]
    pub fn connect(
        rt: &tokio::runtime::Handle,
        endpoint: RemoteTerminalEndpoint,
        term_id: String,
        node_id: Option<String>,
        initial_cols: u16,
        initial_rows: u16,
        tabs: Arc<Mutex<TerminalTabManager>>,
        tab_id: String,
        on_close: Option<Box<dyn FnOnce() + Send>>,
    ) -> Result<Arc<Self>> {
        let ws_url =
            build_remote_terminal_ws_url(&endpoint.base_url, &term_id, node_id.as_deref())?;
        let origin = compute_terminal_origin(&endpoint.base_url);
        let bearer = endpoint.bearer_token.clone();

        let (tx, mut rx) = mpsc::unbounded_channel::<WsOutCommand>();
        let closed = Arc::new(AtomicBool::new(false));
        let closed_bg = Arc::clone(&closed);
        let tab_id_bg = tab_id.clone();

        rt.spawn(async move {
            let req_res = ws_url.as_str().into_client_request();
            let mut request = match req_res {
                Ok(req) => req,
                Err(err) => {
                    push_terminal_error(&tabs, &tab_id_bg, &format!("构造 WebSocket 请求失败: {err}"));
                    return;
                }
            };
            if let Some(orig) = origin
                && let Ok(val) = orig.parse()
            {
                request.headers_mut().insert("Origin", val);
            }
            if let Some(tok) = bearer.filter(|t| !t.trim().is_empty())
                && let Ok(val) = format!("Bearer {}", tok.trim()).parse()
            {
                request.headers_mut().insert("Authorization", val);
            }

            let (ws_stream, _) = match connect_async(request).await {
                Ok(pair) => pair,
                Err(err) => {
                    let friendly = format_remote_terminal_error(&err.to_string());
                    push_terminal_error(&tabs, &tab_id_bg, &friendly);
                    if let Ok(mgr) = tabs.lock() {
                        mgr.mark_exited(&tab_id_bg, None);
                    }
                    return;
                }
            };

            let (mut ws_write, mut ws_read) = ws_stream.split();
            // Send initial resize immediately after connect so PTY matches current viewport.
            let init_resize = json!({
                "type": "resize",
                "cols": initial_cols.max(20),
                "rows": initial_rows.max(8),
            });
            let _ = ws_write.send(Message::Text(init_resize.to_string().into())).await;

            loop {
                tokio::select! {
                    cmd = rx.recv() => {
                        match cmd {
                            Some(WsOutCommand::Input(data)) => {
                                let payload = json!({ "type": "input", "data": data });
                                if ws_write.send(Message::Text(payload.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            Some(WsOutCommand::Resize { cols, rows }) => {
                                let payload = json!({
                                    "type": "resize",
                                    "cols": cols.max(2),
                                    "rows": rows.max(1),
                                });
                                if ws_write.send(Message::Text(payload.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            Some(WsOutCommand::Close) | None => {
                                let _ = ws_write.send(Message::Close(None)).await;
                                break;
                            }
                        }
                    }
                    msg = ws_read.next() => {
                        match msg {
                            Some(Ok(Message::Text(text))) => {
                                if let Some(frame) = parse_remote_terminal_frame(&text) {
                                    apply_remote_frame(&tabs, &tab_id_bg, frame);
                                }
                            }
                            Some(Ok(Message::Binary(bin))) => {
                                if let Ok(mgr) = tabs.lock() {
                                    mgr.feed_bytes(&tab_id_bg, &bin);
                                }
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                let _ = ws_write.send(Message::Pong(payload)).await;
                            }
                            Some(Ok(Message::Close(_))) | None => {
                                if !closed_bg.load(Ordering::SeqCst)
                                    && let Ok(mgr) = tabs.lock()
                                {
                                    mgr.feed_bytes(
                                        &tab_id_bg,
                                        "\r\n\x1b[2m[远端终端连接已断开]\x1b[0m\r\n".as_bytes(),
                                    );
                                    mgr.mark_exited(&tab_id_bg, None);
                                }
                                break;
                            }
                            Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                            Some(Err(err)) => {
                                if !closed_bg.load(Ordering::SeqCst) {
                                    let friendly = format_remote_terminal_error(&err.to_string());
                                    push_terminal_error(&tabs, &tab_id_bg, &friendly);
                                    if let Ok(mgr) = tabs.lock() {
                                        mgr.mark_exited(&tab_id_bg, None);
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            }
        });

        Ok(Arc::new(Self {
            tx,
            closed,
            remote_term_id: term_id,
            on_close: Mutex::new(on_close),
        }))
    }

    #[must_use]
    pub fn remote_term_id(&self) -> &str {
        &self.remote_term_id
    }
}

fn push_terminal_error(tabs: &Arc<Mutex<TerminalTabManager>>, tab_id: &str, message: &str) {
    if let Ok(mgr) = tabs.lock() {
        mgr.feed_bytes(
            tab_id,
            format!("\r\n\x1b[1;31m[错误]\x1b[0m {message}\r\n").as_bytes(),
        );
    }
}

fn apply_remote_frame(
    tabs: &Arc<Mutex<TerminalTabManager>>,
    tab_id: &str,
    frame: RemoteTerminalFrame,
) {
    if let Ok(mgr) = tabs.lock() {
        match frame {
            RemoteTerminalFrame::Replay {
                data,
                exited,
                exit_code,
            } => {
                mgr.clear_tab(tab_id);
                if !data.is_empty() {
                    mgr.feed_bytes(tab_id, data.as_bytes());
                }
                if exited {
                    mgr.mark_exited(tab_id, exit_code);
                }
            }
            RemoteTerminalFrame::Output(data) => {
                if !data.is_empty() {
                    mgr.feed_bytes(tab_id, data.as_bytes());
                }
            }
            RemoteTerminalFrame::Exit(code) => {
                let note = match code {
                    Some(c) => format!("\r\n\x1b[2m[远端进程已退出，exit code = {c}]\x1b[0m\r\n"),
                    None => "\r\n\x1b[2m[远端进程已退出]\x1b[0m\r\n".to_string(),
                };
                mgr.feed_bytes(tab_id, note.as_bytes());
                mgr.mark_exited(tab_id, code);
            }
            RemoteTerminalFrame::Error(msg) => {
                let friendly = format_remote_terminal_error(&msg);
                mgr.feed_bytes(
                    tab_id,
                    format!("\r\n\x1b[1;31m[远端终端]\x1b[0m {friendly}\r\n").as_bytes(),
                );
            }
        }
    }
}

impl RemoteTerminalSink for WsRemoteTerminalSink {
    fn send_input(&self, data: &[u8]) -> Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(anyhow!("远端终端已关闭"));
        }
        let text = String::from_utf8_lossy(data).into_owned();
        self.tx
            .send(WsOutCommand::Input(text))
            .map_err(|_| anyhow!("远端终端写入通道已关闭"))
    }

    fn send_resize(&self, cols: u16, rows: u16) -> Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _ = self.tx.send(WsOutCommand::Resize { cols, rows });
        Ok(())
    }

    fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.tx.send(WsOutCommand::Close);
        if let Ok(mut cb) = self.on_close.lock()
            && let Some(f) = cb.take()
        {
            f();
        }
    }
}
