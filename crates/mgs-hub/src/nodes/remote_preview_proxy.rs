//! Dynamic HTTP + WebSocket reverse-proxy ports on the Primary Hub for remote
//! execution node sandbox previews.
//!
//! Mirrors `src/hub/nodes/remote_preview_proxy.ts` with 100% security, origin-isolation,
//! cookie/auth-stripping, and RFC 6455 WebSocket subprotocol/close-code parity.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{SocketAddr, TcpListener as StdTcpListener};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::AbortHandle;
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse as WsErrorResponse, Request as WsHandshakeRequest,
    Response as WsHandshakeResponse,
};
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use url::Url;

use crate::preview::{SandboxPreviewInfo, SandboxPreviewState};

use super::node_tunnel_server::{
    NodeTunnelServer, ProxyPreviewHttpOptions, TunnelStreamCallbacks, TunnelStreamHandle,
};
use super::types::{TunnelHttpBody, TunnelHttpRequest, TunnelHttpResponse};

pub const WS_OPEN_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
const MAX_HTTP_HEAD_BYTES: usize = 64 * 1024;
const MAX_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
const NULL_BODY_STATUSES: &[u16] = &[101, 204, 205, 304];

/// Normalizes a WebSocket close code so reserved wire codes (`1005`, `1006`, `1015`) or
/// out-of-range values never violate RFC 6455 when closing a browser WebSocket.
pub fn normalize_ws_close_code(code: Option<u16>) -> u16 {
    let Some(c) = code else {
        return 1000;
    };
    if c == 1000 {
        return 1000;
    }
    if (1001..=1014).contains(&c) && c != 1004 && c != 1005 && c != 1006 {
        return c;
    }
    if (3000..=4999).contains(&c) {
        return c;
    }
    1011
}

/// Resolves the externally visible host for a dynamically allocated preview proxy URL.
pub fn resolve_proxy_host(bind_host: &str, request_host_header: Option<&str>) -> String {
    if let Some(raw) = request_host_header.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(parsed) = Url::parse(&format!("http://{raw}"))
        && let Some(host) = parsed.host_str()
        && !host.is_empty()
    {
        return host.to_string();
    }
    if bind_host.is_empty() || bind_host == "0.0.0.0" || bind_host == "::" {
        return "127.0.0.1".to_string();
    }
    bind_host.to_string()
}

fn normalize_origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        None
    } else {
        Some(origin.to_ascii_lowercase())
    }
}

fn get_header_ci<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// Rejects cross-origin browser requests before authentication (exact parity with `src/server/auth.ts`).
pub fn is_cross_origin_request(
    method: &str,
    headers: &[(String, String)],
    fallback_host: &str,
    url_scheme: &str,
    allowed_origins: &[String],
) -> bool {
    if let Some(raw_origin) = get_header_ci(headers, "origin") {
        let Some(origin) = normalize_origin(raw_origin) else {
            return true;
        };
        let host = get_header_ci(headers, "host")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_host);
        let scheme = get_header_ci(headers, "x-forwarded-proto")
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase)
            .unwrap_or_else(|| url_scheme.to_ascii_lowercase());
        let requested = normalize_origin(&format!("{scheme}://{host}"));
        if requested.as_deref() == Some(origin.as_str()) {
            return false;
        }
        return !allowed_origins
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&origin));
    }

    let upper = method.to_ascii_uppercase();
    if matches!(upper.as_str(), "GET" | "HEAD" | "OPTIONS") {
        return false;
    }
    if let Some(site) = get_header_ci(headers, "sec-fetch-site") {
        let lower = site.trim().to_ascii_lowercase();
        return lower == "cross-site" || lower == "same-site";
    }
    false
}

/// Metadata passed to `authenticate_request` callbacks on preview proxy ports.
#[derive(Debug, Clone)]
pub struct RemotePreviewRequestMeta {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub remote_address: Option<String>,
}

pub type PreviewAuthCallback = Arc<dyn Fn(&RemotePreviewRequestMeta) -> bool + Send + Sync>;
pub type HubAuthHeaderMatcher = Arc<dyn Fn(Option<&str>) -> bool + Send + Sync>;

#[derive(Clone, Default)]
pub struct RemotePreviewProxyOptions {
    /// Returns `true` when a request on the preview proxy port is authorized.
    pub authenticate_request: Option<PreviewAuthCallback>,
    /// Identifies `Authorization` headers carrying Hub credentials (stripped before forwarding).
    pub is_hub_authorization_header: Option<HubAuthHeaderMatcher>,
    /// Optional explicit allowed origins (mirrors `MANGOSTEEN_ALLOW_ORIGINS`).
    pub allowed_origins: Vec<String>,
}

pub type BoxPreviewHttpFuture<'a> =
    Pin<Box<dyn Future<Output = MangosteenResult<TunnelHttpResponse>> + Send + 'a>>;

/// Tunnel backend abstraction so `RemotePreviewProxyManager` binds to `Arc<NodeTunnelServer>`
/// and remains trivially mockable in isolated unit tests.
pub trait PreviewTunnelBackend: Send + Sync {
    fn proxy_preview_http<'a>(
        &'a self,
        node_id: &'a str,
        port: u16,
        req: TunnelHttpRequest,
        target_path: &'a str,
        options: ProxyPreviewHttpOptions,
    ) -> BoxPreviewHttpFuture<'a>;

    fn open_preview_ws_stream(
        &self,
        node_id: &str,
        port: u16,
        target_path: &str,
        protocols: Option<Vec<String>>,
        callbacks: TunnelStreamCallbacks,
        task_id: Option<String>,
    ) -> MangosteenResult<TunnelStreamHandle>;
}

impl PreviewTunnelBackend for Arc<NodeTunnelServer> {
    fn proxy_preview_http<'a>(
        &'a self,
        node_id: &'a str,
        port: u16,
        req: TunnelHttpRequest,
        target_path: &'a str,
        options: ProxyPreviewHttpOptions,
    ) -> BoxPreviewHttpFuture<'a> {
        let srv = Arc::clone(self);
        Box::pin(async move {
            srv.proxy_preview_http(node_id, port, req, target_path, options)
                .await
        })
    }

    fn open_preview_ws_stream(
        &self,
        node_id: &str,
        port: u16,
        target_path: &str,
        protocols: Option<Vec<String>>,
        callbacks: TunnelStreamCallbacks,
        task_id: Option<String>,
    ) -> MangosteenResult<TunnelStreamHandle> {
        NodeTunnelServer::open_preview_ws_stream(
            self,
            node_id,
            port,
            target_path,
            protocols,
            callbacks,
            task_id,
        )
    }
}

#[derive(Debug, Clone)]
pub struct EnsurePreviewProxyInput {
    pub node_id: String,
    pub local_project_id: String,
    pub task_id: String,
    pub remote_port: u16,
    pub request_host_header: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewProxyBinding {
    pub port: u16,
    pub url: String,
}

struct RemotePreviewProxyEntry {
    node_id: String,
    task_id: String,
    remote_port: u16,
    local_port: u16,
    shutdown_tx: watch::Sender<bool>,
    accept_abort: AbortHandle,
}

impl RemotePreviewProxyEntry {
    fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        self.accept_abort.abort();
    }
}

/// Allocates dynamic HTTP + WebSocket reverse-proxy ports on the Primary Hub for
/// remote execution node sandbox previews, preserving origin isolation from the Hub
/// and supporting SPA root-relative paths & dev-server HMR WebSockets natively.
pub struct RemotePreviewProxyManager {
    tunnel: Arc<dyn PreviewTunnelBackend>,
    bind_host: String,
    options: RemotePreviewProxyOptions,
    entries: Mutex<HashMap<String, RemotePreviewProxyEntry>>,
}

impl RemotePreviewProxyManager {
    pub fn new(
        node_tunnel: Arc<NodeTunnelServer>,
        bind_host: impl Into<String>,
        options: RemotePreviewProxyOptions,
    ) -> Self {
        Self::with_backend(Arc::new(node_tunnel), bind_host, options)
    }

    pub fn with_backend(
        tunnel: Arc<dyn PreviewTunnelBackend>,
        bind_host: impl Into<String>,
        options: RemotePreviewProxyOptions,
    ) -> Self {
        Self {
            tunnel,
            bind_host: bind_host.into(),
            options,
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn make_key(node_id: &str, local_project_id: &str, task_id: &str) -> String {
        format!("{node_id}::{local_project_id}::{task_id}")
    }

    pub fn ensure_proxy(
        &self,
        input: EnsurePreviewProxyInput,
    ) -> MangosteenResult<PreviewProxyBinding> {
        let key = Self::make_key(&input.node_id, &input.local_project_id, &input.task_id);
        let url_host = resolve_proxy_host(&self.bind_host, input.request_host_header.as_deref());

        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = entries.get(&key)
            && existing.remote_port == input.remote_port
        {
            return Ok(PreviewProxyBinding {
                port: existing.local_port,
                url: format!("http://{url_host}:{}", existing.local_port),
            });
        }
        if let Some(old) = entries.remove(&key) {
            old.shutdown();
        }

        let bind_addr = format_bind_addr(&self.bind_host, 0);
        let std_listener = StdTcpListener::bind(&bind_addr).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("绑定远端预览代理端口失败 ({bind_addr}): {err}"),
            )
        })?;
        std_listener.set_nonblocking(true).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("设置预览代理非阻塞模式失败: {err}"),
            )
        })?;
        let local_port = std_listener
            .local_addr()
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("读取预览代理端口失败: {err}"),
                )
            })?
            .port();

        let tokio_listener = TcpListener::from_std(std_listener).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("初始化预览代理异步监听器失败: {err}"),
            )
        })?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let tunnel = Arc::clone(&self.tunnel);
        let options = self.options.clone();
        let node_id = input.node_id.clone();
        let task_id = input.task_id.clone();
        let remote_port = input.remote_port;
        let fallback_host = format!("{url_host}:{local_port}");

        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = tokio_listener.accept() => {
                        let Ok((stream, peer_addr)) = accepted else {
                            continue;
                        };
                        let conn_tunnel = Arc::clone(&tunnel);
                        let conn_opts = options.clone();
                        let conn_node_id = node_id.clone();
                        let conn_task_id = task_id.clone();
                        let conn_fallback_host = fallback_host.clone();
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_proxy_connection(
                                stream,
                                peer_addr,
                                conn_tunnel,
                                conn_opts,
                                conn_node_id,
                                conn_task_id,
                                remote_port,
                                conn_fallback_host,
                                conn_shutdown,
                            )
                            .await;
                        });
                    }
                }
            }
            drop(tokio_listener);
        });

        entries.insert(
            key,
            RemotePreviewProxyEntry {
                node_id: input.node_id,
                task_id: input.task_id,
                remote_port,
                local_port,
                shutdown_tx,
                accept_abort: accept_task.abort_handle(),
            },
        );

        Ok(PreviewProxyBinding {
            port: local_port,
            url: format!("http://{url_host}:{local_port}"),
        })
    }

    pub fn rewrite_preview_info(
        &self,
        node_id: &str,
        local_project_id: &str,
        task_id: &str,
        preview: Option<SandboxPreviewInfo>,
        request_host_header: Option<&str>,
    ) -> MangosteenResult<Option<SandboxPreviewInfo>> {
        let Some(mut info) = preview else {
            return Ok(None);
        };
        if info.state == SandboxPreviewState::Running
            && let Some(remote_port) = info.port
            && remote_port > 0
        {
            let proxy = self.ensure_proxy(EnsurePreviewProxyInput {
                node_id: node_id.to_string(),
                local_project_id: local_project_id.to_string(),
                task_id: task_id.to_string(),
                remote_port,
                request_host_header: request_host_header.map(ToString::to_string),
            })?;
            info.port = Some(proxy.port);
            info.url = Some(proxy.url);
            return Ok(Some(info));
        }
        self.close_for_task(node_id, local_project_id, task_id);
        Ok(Some(info))
    }

    pub fn close_for_task(&self, node_id: &str, local_project_id: &str, task_id: &str) {
        let key = Self::make_key(node_id, local_project_id, task_id);
        let entry = {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            entries.remove(&key)
        };
        if let Some(entry) = entry {
            entry.shutdown();
        }
    }

    pub fn close_for_node_task(&self, node_id: &str, task_id: &str) {
        let removed: Vec<RemotePreviewProxyEntry> = {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<String> = entries
                .iter()
                .filter(|(_, e)| e.node_id == node_id && e.task_id == task_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| entries.remove(&k))
                .collect()
        };
        for entry in removed {
            entry.shutdown();
        }
    }

    pub fn close_for_node(&self, node_id: &str) {
        let removed: Vec<RemotePreviewProxyEntry> = {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<String> = entries
                .iter()
                .filter(|(_, e)| e.node_id == node_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| entries.remove(&k))
                .collect()
        };
        for entry in removed {
            entry.shutdown();
        }
    }

    pub fn stop_all(&self) {
        let removed: Vec<RemotePreviewProxyEntry> = {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            entries.drain().map(|(_, e)| e).collect()
        };
        for entry in removed {
            entry.shutdown();
        }
    }
}

impl Drop for RemotePreviewProxyManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

fn format_bind_addr(bind_host: &str, port: u16) -> String {
    let host = if bind_host.is_empty() {
        "127.0.0.1"
    } else {
        bind_host
    };
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

struct ParsedHttpHead {
    method: String,
    target_path: String,
    headers: Vec<(String, String)>,
    raw_head_and_leftover: Vec<u8>,
    body_leftover: Vec<u8>,
}

async fn read_http_head(stream: &mut TcpStream) -> io::Result<Option<ParsedHttpHead>> {
    let mut buf = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_double_crlf(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HTTP_HEAD_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP header section too large",
            ));
        }
        let n = stream.read(&mut temp).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&temp[..n]);
    };

    let head_bytes = &buf[..header_end];
    let body_leftover = buf[header_end + 4..].to_vec();
    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid UTF-8 HTTP head"))?;

    let mut lines = head_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing HTTP method"))?
        .to_string();
    let raw_target = parts
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing HTTP target"))?;

    let target_path = if raw_target.starts_with("http://") || raw_target.starts_with("https://") {
        if let Ok(u) = Url::parse(raw_target) {
            match u.query() {
                Some(q) => format!("{}?{q}", u.path()),
                None => u.path().to_string(),
            }
        } else {
            "/".to_string()
        }
    } else if raw_target.starts_with('/') {
        raw_target.to_string()
    } else {
        format!("/{raw_target}")
    };

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    Ok(Some(ParsedHttpHead {
        method,
        target_path,
        headers,
        raw_head_and_leftover: buf,
        body_leftover,
    }))
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn read_http_body(
    stream: &mut TcpStream,
    headers: &[(String, String)],
    leftover: Vec<u8>,
) -> io::Result<Vec<u8>> {
    if get_header_ci(headers, "expect")
        .is_some_and(|v| v.to_ascii_lowercase().contains("100-continue"))
    {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
        stream.flush().await?;
    }

    if get_header_ci(headers, "transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        return read_chunked_body(stream, leftover).await;
    }

    let content_length = get_header_ci(headers, "content-length")
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    if content_length == 0 {
        return Ok(Vec::new());
    }
    if content_length > MAX_REQUEST_BODY_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "request body exceeds limit",
        ));
    }
    let mut body = Vec::with_capacity(content_length);
    let take = leftover.len().min(content_length);
    body.extend_from_slice(&leftover[..take]);
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let mut chunk = vec![0u8; remaining.min(64 * 1024)];
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Ok(body)
}

async fn read_chunked_body(stream: &mut TcpStream, mut buf: Vec<u8>) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 8192];
    loop {
        let crlf_pos = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            let n = stream.read(&mut tmp).await?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated chunked body",
                ));
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let size_line = std::str::from_utf8(&buf[..crlf_pos])
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk size"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk hex size"))?;
        buf.drain(..crlf_pos + 2);
        if chunk_size == 0 {
            break;
        }
        if out.len().saturating_add(chunk_size) > MAX_REQUEST_BODY_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "chunked body exceeds limit",
            ));
        }
        while buf.len() < chunk_size + 2 {
            let n = stream.read(&mut tmp).await?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated chunk data",
                ));
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&buf[..chunk_size]);
        buf.drain(..chunk_size + 2);
    }
    Ok(out)
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        101 => "Switching Protocols",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        205 => "Reset Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        426 => "Upgrade Required",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

async fn write_plain_response(stream: &mut TcpStream, status: u16, body: &str) {
    let bytes = body.as_bytes();
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reason_phrase(status),
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(bytes).await;
    let _ = stream.flush().await;
}

/// Stream wrapper replaying pre-read HTTP upgrade bytes before delegating to `TcpStream`.
struct PrefixedStream {
    prefix: Vec<u8>,
    pos: usize,
    inner: TcpStream,
}

impl PrefixedStream {
    fn new(prefix: Vec<u8>, inner: TcpStream) -> Self {
        Self {
            prefix,
            pos: 0,
            inner,
        }
    }
}

impl AsyncRead for PrefixedStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.pos < self.prefix.len() {
            let remaining = &self.prefix[self.pos..];
            let to_copy = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..to_copy]);
            self.pos += to_copy;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for PrefixedStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

enum WsBridgeEvent {
    Text(String),
    Binary(Vec<u8>),
    Close { code: u16, reason: String },
}

#[allow(clippy::too_many_arguments)]
async fn handle_proxy_connection(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    tunnel: Arc<dyn PreviewTunnelBackend>,
    options: RemotePreviewProxyOptions,
    node_id: String,
    task_id: String,
    remote_port: u16,
    fallback_host: String,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let parsed = match read_http_head(&mut stream).await {
        Ok(Some(head)) => head,
        Ok(None) => return,
        Err(_) => {
            write_plain_response(&mut stream, 400, "Bad Request").await;
            return;
        }
    };

    if is_cross_origin_request(
        &parsed.method,
        &parsed.headers,
        &fallback_host,
        "http",
        &options.allowed_origins,
    ) {
        write_plain_response(&mut stream, 403, "Forbidden: cross-origin request rejected").await;
        return;
    }

    if let Some(auth_fn) = &options.authenticate_request {
        let meta = RemotePreviewRequestMeta {
            method: parsed.method.clone(),
            path: parsed.target_path.clone(),
            headers: parsed.headers.clone(),
            remote_address: Some(peer_addr.ip().to_string()),
        };
        if !auth_fn(&meta) {
            write_plain_response(
                &mut stream,
                401,
                "Unauthorized: please sign in to Mangosteen Hub first",
            )
            .await;
            return;
        }
    }

    let is_ws_upgrade = get_header_ci(&parsed.headers, "upgrade")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"));

    if is_ws_upgrade {
        handle_ws_upgrade(
            stream,
            parsed,
            tunnel,
            node_id,
            task_id,
            remote_port,
            shutdown_rx,
        )
        .await;
        return;
    }

    let upper_method = parsed.method.to_ascii_uppercase();
    let req_body = if upper_method != "GET" && upper_method != "HEAD" {
        match read_http_body(&mut stream, &parsed.headers, parsed.body_leftover).await {
            Ok(bytes) => TunnelHttpBody::from_bytes(bytes),
            Err(_) => {
                write_plain_response(&mut stream, 413, "Request body too large or malformed").await;
                return;
            }
        }
    } else {
        TunnelHttpBody::Empty
    };

    // Strip Authorization by default (fail-closed) or whenever it carries Hub credentials;
    // preserve upstream app credentials (e.g. Basic / app Bearer JWT) when explicitly distinguished.
    let auth_header = get_header_ci(&parsed.headers, "authorization");
    let strip_authorization = match auth_header {
        None => true,
        Some(hdr) => match &options.is_hub_authorization_header {
            Some(matcher) => matcher(Some(hdr)),
            None => true,
        },
    };

    let tunnel_req = TunnelHttpRequest {
        method: upper_method.clone(),
        path: parsed.target_path.clone(),
        headers: parsed.headers,
        body: req_body,
    };

    let res = match tunnel
        .proxy_preview_http(
            &node_id,
            remote_port,
            tunnel_req,
            &parsed.target_path,
            ProxyPreviewHttpOptions {
                timeout_ms: None,
                task_id: Some(task_id),
                strip_authorization,
            },
        )
        .await
    {
        Ok(res) => res,
        Err(err) => {
            write_plain_response(
                &mut stream,
                502,
                &format!("远端沙箱预览不可用：{}", err.message),
            )
            .await;
            return;
        }
    };

    let mut head = format!("HTTP/1.1 {} {}\r\n", res.status, reason_phrase(res.status));
    for (k, v) in &res.headers {
        let lower = k.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection" | "transfer-encoding" | "content-length"
        ) {
            continue;
        }
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Connection: close\r\n");

    if NULL_BODY_STATUSES.contains(&res.status) || upper_method == "HEAD" {
        head.push_str("\r\n");
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.flush().await;
        return;
    }

    match res.body {
        TunnelHttpBody::Empty => {
            head.push_str("Content-Length: 0\r\n\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.flush().await;
        }
        TunnelHttpBody::Bytes(bytes) => {
            head.push_str(&format!("Content-Length: {}\r\n\r\n", bytes.len()));
            if stream.write_all(head.as_bytes()).await.is_ok() {
                let _ = stream.write_all(&bytes).await;
                let _ = stream.flush().await;
            }
        }
        TunnelHttpBody::Stream(mut rx) => {
            head.push_str("Transfer-Encoding: chunked\r\n\r\n");
            if stream.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let _ = stream.flush().await;
            let mut had_error = false;
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return;
                        }
                    }
                    chunk = rx.recv() => {
                        match chunk {
                            Some(Ok(bytes)) => {
                                if bytes.is_empty() {
                                    continue;
                                }
                                let prefix = format!("{:x}\r\n", bytes.len());
                                if stream.write_all(prefix.as_bytes()).await.is_err()
                                    || stream.write_all(&bytes).await.is_err()
                                    || stream.write_all(b"\r\n").await.is_err()
                                    || stream.flush().await.is_err()
                                {
                                    return;
                                }
                            }
                            Some(Err(_)) => {
                                had_error = true;
                                break;
                            }
                            None => break,
                        }
                    }
                }
            }
            if !had_error {
                let _ = stream.write_all(b"0\r\n\r\n").await;
                let _ = stream.flush().await;
            }
        }
    }
}

async fn handle_ws_upgrade(
    mut stream: TcpStream,
    parsed: ParsedHttpHead,
    tunnel: Arc<dyn PreviewTunnelBackend>,
    node_id: String,
    task_id: String,
    remote_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let protocols: Option<Vec<String>> = get_header_ci(&parsed.headers, "sec-websocket-protocol")
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let (open_tx, open_rx) = oneshot::channel::<Result<Option<String>, String>>();
    let open_tx_slot = Arc::new(Mutex::new(Some(open_tx)));
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<WsBridgeEvent>();

    let on_open = {
        let slot = Arc::clone(&open_tx_slot);
        Arc::new(move |proto: Option<String>| {
            if let Some(tx) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = tx.send(Ok(proto));
            }
        })
    };
    let on_message = {
        let slot = Arc::clone(&open_tx_slot);
        let tx = ev_tx.clone();
        Arc::new(move |text: String| {
            if let Some(otx) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = otx.send(Ok(None));
            }
            let _ = tx.send(WsBridgeEvent::Text(text));
        })
    };
    let on_binary = {
        let slot = Arc::clone(&open_tx_slot);
        let tx = ev_tx.clone();
        Arc::new(move |bytes: Vec<u8>| {
            if let Some(otx) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = otx.send(Ok(None));
            }
            let _ = tx.send(WsBridgeEvent::Binary(bytes));
        })
    };
    let on_close = {
        let slot = Arc::clone(&open_tx_slot);
        let tx = ev_tx.clone();
        Arc::new(move |code: Option<u16>, reason: Option<String>| {
            if let Some(otx) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let msg = reason
                    .filter(|r| !r.is_empty())
                    .unwrap_or_else(|| "远端预览 WebSocket 连接失败".to_string());
                let _ = otx.send(Err(msg));
                return;
            }
            let safe_code = normalize_ws_close_code(code);
            let safe_reason: String = reason.unwrap_or_default().chars().take(120).collect();
            let _ = tx.send(WsBridgeEvent::Close {
                code: safe_code,
                reason: safe_reason,
            });
        })
    };

    let tunnel_stream = match tunnel.open_preview_ws_stream(
        &node_id,
        remote_port,
        &parsed.target_path,
        protocols,
        TunnelStreamCallbacks {
            on_open: Some(on_open),
            on_message,
            on_binary: Some(on_binary),
            on_close,
        },
        Some(task_id),
    ) {
        Ok(handle) => handle,
        Err(err) => {
            write_plain_response(
                &mut stream,
                502,
                &format!("远端沙箱预览 WebSocket 不可用：{}", err.message),
            )
            .await;
            return;
        }
    };

    let negotiated_protocol =
        match tokio::time::timeout(Duration::from_millis(WS_OPEN_HANDSHAKE_TIMEOUT_MS), open_rx)
            .await
        {
            Ok(Ok(Ok(proto))) => proto,
            Ok(Ok(Err(reason))) => {
                write_plain_response(
                    &mut stream,
                    502,
                    &format!("远端沙箱预览 WebSocket 不可用：{reason}"),
                )
                .await;
                return;
            }
            Ok(Err(_)) => {
                tunnel_stream.close(Some(1011), Some("upstream open cancelled".to_string()));
                write_plain_response(
                    &mut stream,
                    502,
                    "远端沙箱预览 WebSocket 不可用：上游通道已关闭",
                )
                .await;
                return;
            }
            Err(_) => {
                tunnel_stream.close(Some(1011), Some("upstream open timeout".to_string()));
                write_plain_response(
                    &mut stream,
                    502,
                    "远端沙箱预览 WebSocket 不可用：远端预览 WebSocket 连接超时",
                )
                .await;
                return;
            }
        };

    let prefixed = PrefixedStream::new(parsed.raw_head_and_leftover, stream);
    let proto_for_hdr = negotiated_protocol.clone();
    let ws_stream = match accept_hdr_async(
        prefixed,
        move |_req: &WsHandshakeRequest,
              mut res: WsHandshakeResponse|
              -> Result<WsHandshakeResponse, WsErrorResponse> {
            if let Some(ref proto) = proto_for_hdr
                && let Ok(val) = HeaderValue::from_str(proto)
            {
                res.headers_mut()
                    .insert(HeaderName::from_static("sec-websocket-protocol"), val);
            }
            Ok(res)
        },
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => {
            tunnel_stream.close(Some(1001), Some("upgrade failed".to_string()));
            return;
        }
    };

    let (mut ws_sink, mut ws_rx) = ws_stream.split();

    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    tunnel_stream.close(Some(1001), Some("preview proxy stopped".to_string()));
                    let _ = ws_sink.send(Message::Close(Some(CloseFrame {
                        code: CloseCode::from(1001),
                        reason: "preview proxy stopped".into(),
                    }))).await;
                    let _ = ws_sink.close().await;
                    break;
                }
            }
            upstream = ev_rx.recv() => {
                match upstream {
                    Some(WsBridgeEvent::Text(text)) => {
                        if ws_sink.send(Message::Text(text.into())).await.is_err() {
                            tunnel_stream.close(Some(1001), Some("browser closed".to_string()));
                            break;
                        }
                    }
                    Some(WsBridgeEvent::Binary(bytes)) => {
                        if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                            tunnel_stream.close(Some(1001), Some("browser closed".to_string()));
                            break;
                        }
                    }
                    Some(WsBridgeEvent::Close { code, reason }) => {
                        let safe_code = normalize_ws_close_code(Some(code));
                        let _ = ws_sink.send(Message::Close(Some(CloseFrame {
                            code: CloseCode::from(safe_code),
                            reason: reason.into(),
                        }))).await;
                        let _ = ws_sink.close().await;
                        break;
                    }
                    None => {
                        let _ = ws_sink.close().await;
                        break;
                    }
                }
            }
            browser = ws_rx.next() => {
                match browser {
                    Some(Ok(Message::Text(text))) => {
                        tunnel_stream.send(text.to_string());
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        tunnel_stream.send_binary(bytes.to_vec());
                    }
                    Some(Ok(Message::Close(cf))) => {
                        let (code, reason) = match cf {
                            Some(frame) => (
                                normalize_ws_close_code(Some(frame.code.into())),
                                frame.reason.to_string(),
                            ),
                            None => (1000, String::new()),
                        };
                        tunnel_stream.close(Some(code), Some(reason));
                        break;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = ws_sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                    Some(Err(_)) | None => {
                        tunnel_stream.close(Some(1001), Some("browser disconnected".to_string()));
                        break;
                    }
                }
            }
        }
    }
}
