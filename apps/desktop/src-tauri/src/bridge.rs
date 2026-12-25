use axum::{
    body::{Body, BodyDataStream},
    extract::{
        ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade},
        OriginalUri, State,
    },
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, RwLock};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as TungWsMsg},
};
use url::Url;

const MAX_PROXY_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_REJECTED_BODY_DRAIN_BYTES: usize = 1024 * 1024;
const REJECTED_BODY_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, Clone)]
pub struct BridgeTarget {
    pub profile_id: String,
    pub profile_name: String,
    pub base_url: String,
    pub bearer_token: Option<String>,
}

#[derive(Clone)]
pub struct BridgeState {
    pub target: Arc<RwLock<Option<BridgeTarget>>>,
    pub client: reqwest::Client,
    pub direct_client: reqwest::Client,
    pub bridge_port: u16,
}

pub fn is_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    match parsed.host_str().map(str::to_ascii_lowercase).as_deref() {
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]") => true,
        Some(host) if host.starts_with("127.") => true,
        _ => false,
    }
}

impl BridgeState {
    pub async fn set_target(&self, next: Option<BridgeTarget>) {
        let mut guard = self.target.write().await;
        *guard = next;
    }

    pub async fn get_target(&self) -> Option<BridgeTarget> {
        self.target.read().await.clone()
    }

    pub fn client_for(&self, url: &str) -> &reqwest::Client {
        if is_loopback_url(url) {
            &self.direct_client
        } else {
            &self.client
        }
    }
}

pub struct StartedBridge {
    pub port: u16,
    pub url: String,
    pub state: BridgeState,
}

fn is_allowed_bridge_origin(origin: &str, bridge_port: u16) -> bool {
    let trimmed = origin.trim().trim_end_matches('/');
    trimmed == format!("http://127.0.0.1:{bridge_port}")
        || trimmed == format!("http://localhost:{bridge_port}")
        || trimmed == "tauri://localhost"
        || trimmed == "http://tauri.localhost"
        || trimmed == "https://tauri.localhost"
}

fn is_allowed_bridge_host(host: &str, bridge_port: u16) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == format!("127.0.0.1:{bridge_port}") || lower == format!("localhost:{bridge_port}")
}

fn check_bridge_request(headers: &HeaderMap, bridge_port: u16) -> Result<(), StatusCode> {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_allowed_bridge_host(host, bridge_port) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if !is_allowed_bridge_origin(origin, bridge_port) {
            return Err(StatusCode::FORBIDDEN);
        }
        return Ok(());
    }
    if let Some(fetch_site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if fetch_site.eq_ignore_ascii_case("cross-site") || fetch_site.eq_ignore_ascii_case("same-site") {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    Ok(())
}

fn is_hop_by_hop_request_header(name: &str) -> bool {
    matches!(
        name,
        "host"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
            | "accept-encoding"
            | "origin"
            | "referer"
            | "sec-fetch-site"
            | "sec-fetch-mode"
            | "sec-fetch-dest"
    )
}

fn is_hop_by_hop_response_header(name: &str) -> bool {
    matches!(
        name,
        "connection" | "keep-alive" | "transfer-encoding" | "content-length" | "content-encoding"
    )
}

fn upstream_origin_from_base(base_url: &str) -> Option<String> {
    let parsed = Url::parse(base_url).ok()?;
    let host = parsed.host_str()?;
    let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{}", parsed.scheme(), host, port_part))
}

fn upstream_ws_url(base_url: &str, path_and_query: &str) -> Result<String, String> {
    let mut parsed = Url::parse(base_url).map_err(|e| format!("无效的 Hub 地址: {e}"))?;
    let ws_scheme = if parsed.scheme() == "https" { "wss" } else { "ws" };
    parsed
        .set_scheme(ws_scheme)
        .map_err(|_| "无法构造 WebSocket 协议地址".to_string())?;
    let base_str = parsed.as_str().trim_end_matches('/');
    let suffix = if path_and_query.starts_with('/') {
        path_and_query.to_string()
    } else {
        format!("/{path_and_query}")
    };
    Ok(format!("{base_str}{suffix}"))
}

fn offline_recovery_html(profile_name: &str, hub_url: &str, detail: &str) -> Html<String> {
    let safe_name = html_escape(profile_name);
    let safe_url = html_escape(hub_url);
    let safe_detail = html_escape(detail);
    Html(format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Mangosteen · 连接中断</title>
  <style>
    :root {{ color-scheme: light dark; }}
    body {{
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0f1115; color: #e6e8ec; display: flex; align-items: center; justify-content: center;
      min-height: 100vh; padding: 24px; box-sizing: border-box;
    }}
    .card {{
      width: 100%; max-width: 440px; border: 1px solid #262a33; background: #161922;
      border-radius: 14px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,.35);
    }}
    h1 {{ margin: 0 0 8px; font-size: 18px; font-weight: 600; }}
    p {{ margin: 6px 0; font-size: 13px; color: #9aa3b2; line-height: 1.5; }}
    code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #cbd5e1; }}
    .actions {{ display: flex; gap: 10px; margin-top: 18px; }}
    .drag-strip {{ position: fixed; top: 0; left: 0; right: 0; height: 48px; }}
    button {{
      flex: 1; height: 34px; border-radius: 8px; border: 1px solid #2e3440; background: #1f2430;
      color: #f1f5f9; font-size: 13px; cursor: pointer;
    }}
    button.primary {{ background: #6d28d9; border-color: #7c3aed; }}
    button:hover {{ filter: brightness(1.08); }}
  </style>
</head>
<body>
  <div class="drag-strip" data-tauri-drag-region></div>
  <div class="card">
    <h1>无法连接到 {safe_name}</h1>
    <p>目标地址：<code>{safe_url}</code></p>
    <p>{safe_detail}</p>
    <div class="actions">
      <button class="primary" onclick="location.reload()">重试连接</button>
      <button onclick="window.__TAURI__?.core?.invoke('desktop_open_launcher')">管理主控服务器（Hub）</button>
    </div>
  </div>
  <script>
    window.__TAURI__?.event?.listen('desktop:menu-action', (ev) => {{
      const action = ev && ev.payload && ev.payload.action;
      if (action === 'close-or-hide') {{
        window.__TAURI__?.window?.getCurrentWindow?.().close();
      }}
    }});
  </script>
</body>
</html>"#
    ))
}

fn html_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn ws_proxy_handler(
    ws: WebSocketUpgrade,
    State(state): State<BridgeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    if let Err(code) = check_bridge_request(&headers, state.bridge_port) {
        return code.into_response();
    }
    let Some(target) = state.get_target().await else {
        return (StatusCode::SERVICE_UNAVAILABLE, "No active Hub configured").into_response();
    };
    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/ws")
        .to_string();
    ws.on_upgrade(move |socket| proxy_websocket(socket, target, path_and_query))
}

async fn proxy_websocket(client_ws: WebSocket, target: BridgeTarget, path_and_query: String) {
    let Ok(ws_url) = upstream_ws_url(&target.base_url, &path_and_query) else {
        return;
    };
    let Ok(mut req) = ws_url.into_client_request() else {
        return;
    };
    if let Some(origin) = upstream_origin_from_base(&target.base_url) {
        if let Ok(val) = HeaderValue::from_str(&origin) {
            req.headers_mut().insert("Origin", val);
        }
    }
    if let Some(token) = target.bearer_token.as_deref().filter(|t| !t.is_empty()) {
        if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
            req.headers_mut().insert("Authorization", val);
        }
    }

    let Ok((upstream_ws, _)) = connect_async(req).await else {
        return;
    };

    let (mut client_tx, mut client_rx) = client_ws.split();
    let (mut upstream_tx, mut upstream_rx) = upstream_ws.split();

    let c2u = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let mapped = match msg {
                AxumWsMsg::Text(t) => TungWsMsg::Text(t.as_str().to_string().into()),
                AxumWsMsg::Binary(b) => TungWsMsg::Binary(b),
                AxumWsMsg::Ping(p) => TungWsMsg::Ping(p),
                AxumWsMsg::Pong(p) => TungWsMsg::Pong(p),
                AxumWsMsg::Close(_) => {
                    let _ = upstream_tx.send(TungWsMsg::Close(None)).await;
                    break;
                }
            };
            if upstream_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    let u2c = async {
        while let Some(Ok(msg)) = upstream_rx.next().await {
            let mapped = match msg {
                TungWsMsg::Text(t) => AxumWsMsg::Text(t.as_str().to_string().into()),
                TungWsMsg::Binary(b) => AxumWsMsg::Binary(b),
                TungWsMsg::Ping(p) => AxumWsMsg::Ping(p),
                TungWsMsg::Pong(p) => AxumWsMsg::Pong(p),
                TungWsMsg::Close(_) => {
                    let _ = client_tx.send(AxumWsMsg::Close(None)).await;
                    break;
                }
                TungWsMsg::Frame(_) => continue,
            };
            if client_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        _ = c2u => {},
        _ = u2c => {},
    }
}

async fn reject_oversized_body(mut body: BodyDataStream) -> Response {
    // Finish reading small remainders before replying so the client's final
    // writes (including chunked framing) don't race the connection closing.
    let drained = tokio::time::timeout(REJECTED_BODY_DRAIN_TIMEOUT, async {
        let mut remaining = MAX_REJECTED_BODY_DRAIN_BYTES;
        while let Some(chunk) = body.next().await {
            match chunk
                .ok()
                .and_then(|bytes| remaining.checked_sub(bytes.len()))
            {
                Some(left) => remaining = left,
                None => return false,
            }
        }
        true
    })
    .await;

    let mut response = StatusCode::PAYLOAD_TOO_LARGE.into_response();
    if !matches!(drained, Ok(true)) {
        response
            .headers_mut()
            .insert(http::header::CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

async fn http_proxy_handler(
    State(state): State<BridgeState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(code) = check_bridge_request(&headers, state.bridge_port) {
        return code.into_response();
    }
    let Some(target) = state.get_target().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            offline_recovery_html("未配置 Hub", "", "请前往连接管理添加或选择一个 Mangosteen Hub。"),
        )
            .into_response();
    };

    let path_and_query = uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/");
    let upstream_url = format!("{}{}", target.base_url.trim_end_matches('/'), path_and_query);
    let Ok(req_method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };

    let has_request_body = method != Method::GET && method != Method::HEAD;
    let has_transfer_encoding = headers.contains_key("transfer-encoding");
    let validated_content_length: Option<usize> = match headers.get("content-length") {
        Some(raw) => {
            let Ok(text) = raw.to_str() else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let Ok(len) = text.trim().parse::<usize>() else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            if len > MAX_PROXY_REQUEST_BODY_BYTES {
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            }
            Some(len)
        }
        None => None,
    };

    let mut req_builder = state.client_for(&upstream_url).request(req_method, &upstream_url);
    for (name, value) in headers.iter() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_request_header(&lower) {
            continue;
        }
        // Only overwrite Authorization if the desktop Keychain has a configured Hub token.
        if lower == "authorization" && target.bearer_token.is_some() {
            continue;
        }
        req_builder = req_builder.header(name.as_str(), value.as_bytes());
    }
    if has_request_body && !has_transfer_encoding {
        if let Some(len) = validated_content_length {
            req_builder = req_builder.header("Content-Length", len.to_string());
        }
    }
    if let Some(origin) = upstream_origin_from_base(&target.base_url) {
        req_builder = req_builder.header("Origin", origin);
    }
    if let Some(token) = target.bearer_token.as_deref().filter(|t| !t.is_empty()) {
        req_builder = req_builder.header("Authorization", format!("Bearer {token}"));
    }

    let rejected_body = if has_request_body {
        let (reject, rejected) = oneshot::channel();
        let max_bytes = validated_content_length.unwrap_or(MAX_PROXY_REQUEST_BODY_BYTES);
        // On overflow, hand the inbound stream back to the handler before
        // failing the outbound upload. The rejected bytes never reach the Hub.
        let limited_stream = futures_util::stream::try_unfold(
            (body.into_data_stream(), max_bytes, reject),
            |(mut body, remaining, reject)| async move {
                let Some(chunk) = body.next().await else {
                    return Ok(None);
                };
                let bytes = chunk.map_err(|err| std::io::Error::new(std::io::ErrorKind::Other, err))?;
                let Some(remaining) = remaining.checked_sub(bytes.len()) else {
                    let _ = reject.send(body);
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "request body exceeds limit",
                    ));
                };
                Ok(Some((bytes, (body, remaining, reject))))
            },
        );
        req_builder = req_builder.body(reqwest::Body::wrap_stream(limited_stream));
        Some(rejected)
    } else {
        None
    };

    let upstream_res = req_builder.send().await;
    if let Some(body) = rejected_body.and_then(|mut rejected| rejected.try_recv().ok()) {
        return reject_oversized_body(body).await;
    }

    let upstream_res = match upstream_res {
        Ok(res) => res,
        Err(err) => {
            let wants_html = method == Method::GET && !uri.path().starts_with("/api/");
            if wants_html {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    offline_recovery_html(
                        &target.profile_name,
                        &target.base_url,
                        &format!("连接失败：{err}。请确认目标 Hub 已启动且网络可达。"),
                    ),
                )
                    .into_response();
            }
            return (
                StatusCode::BAD_GATEWAY,
                axum::Json(serde_json::json!({
                    "error": {
                        "code": "hub_unreachable",
                        "message": format!("无法连接目标 Hub: {err}")
                    }
                })),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(upstream_res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out_headers = HeaderMap::new();
    for (name, value) in upstream_res.headers().iter() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_response_header(&lower) {
            continue;
        }
        if let (Ok(hname), Ok(hval)) = (
            HeaderName::from_bytes(name.as_str().as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out_headers.append(hname, hval);
        }
    }

    let is_null_body = matches!(
        status,
        StatusCode::SWITCHING_PROTOCOLS | StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
    );
    let resp_body = if is_null_body || method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(upstream_res.bytes_stream())
    };

    let mut response = Response::new(resp_body);
    *response.status_mut() = status;
    *response.headers_mut() = out_headers;
    response
}

pub async fn start_local_bridge(initial_target: Option<BridgeTarget>) -> Result<StartedBridge, String> {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|e| format!("绑定本地回环桥接端口失败: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("获取本地桥接端口失败: {e}"))?
        .port();

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let direct_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|e| format!("初始化直连 HTTP 客户端失败: {e}"))?;

    let state = BridgeState {
        target: Arc::new(RwLock::new(initial_target)),
        client,
        direct_client,
        bridge_port: port,
    };

    let app = Router::new()
        .route("/ws", get(ws_proxy_handler))
        .route("/ws/terminal", get(ws_proxy_handler))
        .fallback(http_proxy_handler)
        .with_state(state.clone());

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(StartedBridge {
        port,
        url: format!("http://127.0.0.1:{port}"),
        state,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_strict_origin_and_host_whitelist_for_bridge() {
        assert!(is_allowed_bridge_host("127.0.0.1:54321", 54321));
        assert!(is_allowed_bridge_host("localhost:54321", 54321));
        assert!(is_allowed_bridge_host("LOCALHOST:54321", 54321));
        assert!(!is_allowed_bridge_host("evil.example:54321", 54321));
        assert!(!is_allowed_bridge_host("127.0.0.1:4318", 54321));
        assert!(!is_allowed_bridge_host("", 54321));

        assert!(is_allowed_bridge_origin("http://127.0.0.1:54321", 54321));
        assert!(is_allowed_bridge_origin("http://localhost:54321/", 54321));
        assert!(is_allowed_bridge_origin("tauri://localhost", 54321));
        assert!(is_allowed_bridge_origin("http://tauri.localhost", 54321));
        assert!(!is_allowed_bridge_origin("http://127.0.0.1:4318", 54321));
        assert!(!is_allowed_bridge_origin("https://evil.example", 54321));
    }

    #[tokio::test]
    async fn forwards_http_with_injected_bearer_and_handles_204() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();

        let upstream = Router::new()
            .route(
                "/api/ping",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let origin = headers
                        .get("origin")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    format!("auth={auth}|origin={origin}")
                }),
            )
            .route("/api/empty", get(|| async { StatusCode::NO_CONTENT }));

        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let started = start_local_bridge(Some(BridgeTarget {
            profile_id: "p1".into(),
            profile_name: "Test Hub".into(),
            base_url: format!("http://127.0.0.1:{upstream_port}"),
            bearer_token: Some("secret-pass".into()),
        }))
        .await
        .unwrap();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ok = client
            .get(format!("{}/api/ping", started.url))
            .header("Origin", &started.url)
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let body = ok.text().await.unwrap();
        assert_eq!(
            body,
            format!("auth=Bearer secret-pass|origin=http://127.0.0.1:{upstream_port}")
        );

        let empty = client
            .get(format!("{}/api/empty", started.url))
            .header("Origin", &started.url)
            .send()
            .await
            .unwrap();
        assert_eq!(empty.status(), StatusCode::NO_CONTENT);

        let forbidden = client
            .get(format!("{}/api/ping", started.url))
            .header("Origin", "https://attacker.invalid")
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        let rebind_host = client
            .get(format!("{}/api/ping", started.url))
            .header("Host", format!("rebind.attacker.invalid:{}", started.port))
            .send()
            .await
            .unwrap();
        assert_eq!(rebind_host.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn preserves_validated_content_length_and_enforces_64mib_limit() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();

        let (report_upload, mut uploads) = tokio::sync::mpsc::unbounded_channel();
        let upstream = Router::new().route(
            "/api/upload",
            axum::routing::post(move |headers: HeaderMap, body: Body| {
                let report_upload = report_upload.clone();
                async move {
                    let content_length = headers.get("content-length").and_then(|v| v.to_str().ok());
                    let mut body = body.into_data_stream();
                    let mut len = 0;
                    while let Some(chunk) = body.next().await {
                        match chunk {
                            Ok(bytes) => len += bytes.len(),
                            Err(_) => {
                                let _ = report_upload.send((len, false));
                                return StatusCode::BAD_REQUEST.into_response();
                            }
                        }
                    }
                    let _ = report_upload.send((len, true));
                    format!("cl={}|len={len}", content_length.unwrap_or("missing")).into_response()
                }
            }),
        );

        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let started = start_local_bridge(Some(BridgeTarget {
            profile_id: "p1".into(),
            profile_name: "Test Hub".into(),
            base_url: format!("http://127.0.0.1:{upstream_port}"),
            bearer_token: None,
        }))
        .await
        .unwrap();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let ok = client
            .post(format!("{}/api/upload", started.url))
            .header("Origin", &started.url)
            .body("hello-upload")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.text().await.unwrap(), "cl=12|len=12");
        assert_eq!(uploads.recv().await, Some((12, true)));

        // Oversized Content-Length (> 64 MiB) is rejected early with 413 without streaming to upstream.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        let req_head = format!(
            "POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            started.port,
            started.url,
            MAX_PROXY_REQUEST_BODY_BYTES + 1
        );
        raw.write_all(req_head.as_bytes()).await.unwrap();
        let mut resp_buf = Vec::new();
        raw.read_to_end(&mut resp_buf).await.unwrap();
        let resp_text = String::from_utf8_lossy(&resp_buf);
        assert!(
            resp_text.starts_with("HTTP/1.1 413 "),
            "expected 413 Payload Too Large, got: {resp_text}"
        );

        assert!(matches!(
            uploads.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));

        // A complete chunked upload can receive 413 even when it is still
        // writing its final chunk when the bridge stops forwarding.
        let one_mib = axum::body::Bytes::from(vec![b'a'; 1024 * 1024]);
        let chunks = (0..65).map(move |_| Ok::<_, std::io::Error>(one_mib.clone()));
        let chunked_res = client
            .post(format!("{}/api/upload", started.url))
            .header("Origin", &started.url)
            .body(reqwest::Body::wrap_stream(futures_util::stream::iter(chunks)))
            .send()
            .await
            .unwrap();
        assert_eq!(chunked_res.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let (forwarded, completed) = tokio::time::timeout(Duration::from_secs(5), uploads.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(forwarded <= MAX_PROXY_REQUEST_BODY_BYTES);
        assert!(
            !completed,
            "the Hub must not see a completed oversized upload"
        );

        // A stalled client never sends the terminating chunk. The bridge must
        // stop waiting for it, send 413 and close even without Connection: close
        // in the request.
        let mut stalled = tokio::net::TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        let oversized = MAX_PROXY_REQUEST_BODY_BYTES + 1;
        let req_head = format!(
            "POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: {}\r\nTransfer-Encoding: chunked\r\n\r\n{oversized:x}\r\n",
            started.port, started.url,
        );
        stalled.write_all(req_head.as_bytes()).await.unwrap();
        let mut bytes = tokio::io::repeat(b'a').take(oversized as u64);
        tokio::io::copy(&mut bytes, &mut stalled).await.unwrap();
        stalled.write_all(b"\r\n").await.unwrap();
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), stalled.read_to_end(&mut response))
            .await
            .expect("bridge kept waiting for the stalled upload")
            .unwrap();
        let response = String::from_utf8_lossy(&response);
        assert!(response.starts_with("HTTP/1.1 413 "), "{response}");
    }
}
