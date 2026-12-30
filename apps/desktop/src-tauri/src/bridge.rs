use crate::profiles::{profile_aggregated_bridge_host, profile_local_bridge_host};
use axum::{
    body::{Body, BodyDataStream},
    extract::{
        ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade},
        FromRequestParts, Request, State,
    },
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{Html, IntoResponse, Response},
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, RwLock},
    time::Duration,
};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as TungWsMsg},
};
use url::Url;

const MAX_PROXY_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_REJECTED_BODY_DRAIN_BYTES: usize = 1024 * 1024;
const REJECTED_BODY_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum BridgeRouteMode {
    /// Local-only detail view (`p-<hash>.localhost`): forces `scope=local` on `/api/hub/state`, `/api/hub/attention`, `/ws`.
    Local,
    /// Explicit legacy/aggregated view (`agg-<hash>.localhost`): preserves original aggregated endpoints without `scope=local`.
    Aggregated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeRoutingStrategy {
    /// Single fixed loopback port routing each profile by `p-<hash>.localhost` / `agg-<hash>.localhost`.
    SubdomainSinglePort,
    /// Platform fallback for WebViews without `*.localhost` loopback resolution:
    /// each profile binds a persisted loopback port (`127.0.0.1:<port>`).
    PerProfilePortFallback,
}

#[derive(Debug, Clone)]
pub struct BridgeRouteRegistration {
    pub profile_id: String,
    pub profile_name: String,
    pub runtime_id: Option<String>,
    pub generation: u64,
    pub mode: BridgeRouteMode,
    pub base_url: String,
    pub bearer_token: Option<String>,
    /// Optional persisted fallback port for `PerProfilePortFallback`.
    pub fallback_port: Option<u16>,
}

#[derive(Debug, Clone)]
pub struct BridgeRouteSnapshot {
    pub host: String,
    pub port: u16,
    pub profile_id: String,
    pub profile_name: String,
    pub runtime_id: Option<String>,
    pub generation: u64,
    pub mode: BridgeRouteMode,
    pub base_url: String,
    pub bearer_token: Option<String>,
}

impl BridgeRouteSnapshot {
    pub fn origin_url(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }

    pub fn host_with_port(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }
}

#[derive(Clone)]
struct BridgeRouteEntry {
    snapshot: BridgeRouteSnapshot,
    cancel_tx: watch::Sender<bool>,
}

struct FallbackListenerHandle {
    port: u16,
    shutdown_tx: watch::Sender<bool>,
}

#[derive(Default)]
struct BridgeRouteTable {
    /// Lowercase hostname (`p-<hash>.localhost` / `agg-<hash>.localhost`) -> active route entry.
    by_host: HashMap<String, BridgeRouteEntry>,
    /// Fallback per-profile listener port -> lowercase hostname in `by_host`.
    by_fallback_port: HashMap<u16, String>,
    /// `(profile_id, mode)` -> active fallback listener handle (only used in `PerProfilePortFallback`).
    fallback_listeners: HashMap<(String, BridgeRouteMode), FallbackListenerHandle>,
    /// Minimum accepted generation per profile to block stale late registrations.
    min_generation: HashMap<String, u64>,
}

#[derive(Clone)]
pub struct BridgeState {
    routes: Arc<RwLock<BridgeRouteTable>>,
    pub client: reqwest::Client,
    pub direct_client: reqwest::Client,
    pub bridge_port: u16,
    pub strategy: BridgeRoutingStrategy,
    internal_token: Arc<String>,
    feishu_context: Arc<RwLock<serde_json::Value>>,
}

#[derive(Clone)]
struct ListenerContext {
    state: BridgeState,
    listener_port: u16,
    is_fallback_listener: bool,
}

pub struct StartedBridge {
    pub port: u16,
    pub strategy: BridgeRoutingStrategy,
    pub state: BridgeState,
}

pub fn is_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(host)) => {
            let lower = host.to_ascii_lowercase();
            lower == "localhost"
                || (lower.ends_with(".localhost")
                    && !lower.starts_with('.')
                    && !lower.contains(".."))
        }
        None => false,
    }
}

/// Detects the appropriate bridge routing strategy for the current host/WebView.
/// Windows (Chromium WebView2) always supports `*.localhost` single-port routing natively.
/// Linux/macOS can override via `MANGOSTEEN_BRIDGE_MODE=subdomain|port`; otherwise probes
/// `*.localhost` loopback resolution and falls back cleanly to persisted per-profile ports if needed.
pub fn detect_bridge_routing_strategy() -> BridgeRoutingStrategy {
    if let Ok(raw) = std::env::var("MANGOSTEEN_BRIDGE_MODE") {
        match raw.trim().to_ascii_lowercase().as_str() {
            "subdomain" | "localhost" => return BridgeRoutingStrategy::SubdomainSinglePort,
            "port" | "fallback" => return BridgeRoutingStrategy::PerProfilePortFallback,
            _ => {}
        }
    }
    #[cfg(target_os = "windows")]
    {
        BridgeRoutingStrategy::SubdomainSinglePort
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::net::ToSocketAddrs;
        let resolves_loopback = ("p-probe.localhost", 80u16)
            .to_socket_addrs()
            .map(|mut addrs| addrs.any(|addr| addr.ip().is_loopback()))
            .unwrap_or(false);
        if resolves_loopback {
            BridgeRoutingStrategy::SubdomainSinglePort
        } else {
            BridgeRoutingStrategy::PerProfilePortFallback
        }
    }
}

pub fn bridge_host_for(profile_id: &str, mode: BridgeRouteMode) -> String {
    match mode {
        BridgeRouteMode::Local => profile_local_bridge_host(profile_id),
        BridgeRouteMode::Aggregated => profile_aggregated_bridge_host(profile_id),
    }
}

/// Rewrites `/api/hub/state`, `/api/hub/attention`, and `/ws` to enforce `scope=local`
/// on `BridgeRouteMode::Local` routes, overriding any client-supplied `scope` parameter.
/// Leaves `BridgeRouteMode::Aggregated` and all other endpoints untouched.
pub fn rewrite_path_for_route_mode(path_and_query: &str, mode: BridgeRouteMode) -> String {
    if mode != BridgeRouteMode::Local {
        return path_and_query.to_string();
    }
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let should_scope_local = matches!(path, "/api/hub/state" | "/api/hub/attention" | "/ws");
    if !should_scope_local {
        return path_and_query.to_string();
    }

    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    if let Some(q) = query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if k == "scope" {
                continue;
            }
            ser.append_pair(&k, &v);
        }
    }
    ser.append_pair("scope", "local");
    format!("{path}?{}", ser.finish())
}

fn parse_host_header(raw: &str) -> Option<(String, u16)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (host, port_str) = trimmed.rsplit_once(':')?;
    if host.is_empty() {
        return None;
    }
    let port = port_str.parse::<u16>().ok()?;
    Some((host.to_ascii_lowercase(), port))
}

fn matched_bundled_origin(origin: &str) -> Option<&'static str> {
    match origin.trim() {
        "tauri://localhost" => Some("tauri://localhost"),
        "http://tauri.localhost" => Some("http://tauri.localhost"),
        "https://tauri.localhost" => Some("https://tauri.localhost"),
        _ => None,
    }
}

fn is_bundled_origin_str(origin: &str) -> bool {
    matched_bundled_origin(origin.trim().trim_end_matches('/')).is_some()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPathRoute {
    pub profile_id: String,
    pub mode: BridgeRouteMode,
    /// Upstream path (always starts with `/`, e.g. `/api/hub/state`, `/ws`, `/preview/...`, or `/`).
    pub stripped_path: String,
    /// Upstream path + query without the `/p/<profileId>` or `/agg/<profileId>` prefix.
    pub stripped_path_and_query: String,
}

fn decode_path_segment(raw: &str) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    if decoded.is_empty()
        || decoded == "."
        || decoded == ".."
        || decoded.contains('/')
        || decoded.contains('\\')
        || decoded.contains('\0')
        || decoded.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(decoded)
}

/// Parses `/p/<profileId>/...` (`Local`) or `/agg/<profileId>/...` (`Aggregated`).
/// Returns `None` for non-path-prefixed URIs (which fall through to legacy host-based routing).
pub fn parse_path_routed_uri(path_and_query: &str) -> Option<ParsedPathRoute> {
    let (raw_path, raw_query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let (mode, rest) = if let Some(r) = raw_path.strip_prefix("/p/") {
        (BridgeRouteMode::Local, r)
    } else if let Some(r) = raw_path.strip_prefix("/agg/") {
        (BridgeRouteMode::Aggregated, r)
    } else {
        return None;
    };

    let (raw_profile_id, tail) = match rest.split_once('/') {
        Some((pid, sub)) => (pid, Some(sub)),
        None => (rest, None),
    };
    let profile_id = decode_path_segment(raw_profile_id)?;
    let stripped_path = match tail {
        Some(sub) if !sub.is_empty() => format!("/{sub}"),
        _ => "/".to_string(),
    };
    let stripped_path_and_query = match raw_query {
        Some(q) if !q.is_empty() => format!("{stripped_path}?{q}"),
        _ => stripped_path.clone(),
    };
    Some(ParsedPathRoute {
        profile_id,
        mode,
        stripped_path,
        stripped_path_and_query,
    })
}

fn apply_bundled_cors_headers(resp: &mut Response, cors_origin: Option<&'static str>) {
    let Some(origin) = cors_origin else {
        return;
    };
    let headers = resp.headers_mut();
    headers.insert(
        http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static(origin),
    );
    let vary_value = match headers
        .get(http::header::VARY)
        .and_then(|v| v.to_str().ok())
    {
        Some(existing)
            if existing
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("origin")) =>
        {
            None
        }
        Some(existing) if !existing.trim().is_empty() => {
            HeaderValue::from_str(&format!("{}, Origin", existing.trim())).ok()
        }
        _ => Some(HeaderValue::from_static("Origin")),
    };
    if let Some(v) = vary_value {
        headers.insert(http::header::VARY, v);
    }
}

fn build_cors_preflight_response(origin: &'static str) -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    let h = resp.headers_mut();
    h.insert(
        http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static(origin),
    );
    h.insert(
        http::header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    h.insert(
        http::header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "Content-Type, X-Mangosteen-Project, X-Mangosteen-Node, X-Mangosteen-Generation, Accept, Cache-Control",
        ),
    );
    h.insert(
        http::header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    h.insert(http::header::VARY, HeaderValue::from_static("Origin"));
    resp
}

fn is_websocket_upgrade_request(method: &Method, headers: &HeaderMap) -> bool {
    if *method != Method::GET {
        return false;
    }
    let has_upgrade_ws = headers
        .get(http::header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    if !has_upgrade_ws {
        return false;
    }
    headers
        .get(http::header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
        })
}

fn is_allowed_route_origin(
    origin: &str,
    expected_host: &str,
    listener_port: u16,
    is_fallback_listener: bool,
) -> bool {
    let trimmed = origin.trim().trim_end_matches('/');
    if is_bundled_origin_str(trimmed) {
        return true;
    }
    let expected = format!("http://{expected_host}:{listener_port}");
    if trimmed.eq_ignore_ascii_case(&expected) {
        return true;
    }
    if is_fallback_listener {
        return trimmed.eq_ignore_ascii_case(&format!("http://127.0.0.1:{listener_port}"))
            || trimmed.eq_ignore_ascii_case(&format!("http://localhost:{listener_port}"));
    }
    false
}

impl BridgeState {
    /// Registers or atomically replaces a route for `(profile_id, mode)`.
    /// Cancels any previous generation's active streams/WS on replacement and rejects stale registrations.
    /// In `PerProfilePortFallback` mode, binds/reuses a persisted loopback port for this `(profile_id, mode)`
    /// and returns the effective `BridgeRouteSnapshot` (including the allocated fallback port).
    pub async fn register_route(
        &self,
        reg: BridgeRouteRegistration,
    ) -> Result<BridgeRouteSnapshot, String> {
        let host = bridge_host_for(&reg.profile_id, reg.mode);

        // Check monotonic generation guard before doing any work.
        {
            let table = self.routes.read().unwrap();
            if let Some(&min_gen) = table.min_generation.get(&reg.profile_id) {
                if reg.generation < min_gen {
                    return Err(format!(
                        "拒绝注册过期代次路由（generation {} < {}）",
                        reg.generation, min_gen
                    ));
                }
            }
        }

        let (effective_host, effective_port) = if self.strategy == BridgeRoutingStrategy::PerProfilePortFallback {
            let existing_port = {
                let table = self.routes.read().unwrap();
                table
                    .fallback_listeners
                    .get(&(reg.profile_id.clone(), reg.mode))
                    .map(|h| h.port)
            };
            let port = if let Some(p) = existing_port {
                p
            } else {
                let (listener, bound_port) = bind_persisted_or_ephemeral_port(reg.fallback_port).await?;
                let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
                let ctx = ListenerContext {
                    state: self.clone(),
                    listener_port: bound_port,
                    is_fallback_listener: true,
                };
                let app = build_bridge_router(ctx);
                tokio::spawn(async move {
                    let _ = axum::serve(listener, app)
                        .with_graceful_shutdown(async move {
                            while !*shutdown_rx.borrow() {
                                if shutdown_rx.changed().await.is_err() {
                                    break;
                                }
                            }
                        })
                        .await;
                });
                let mut table = self.routes.write().unwrap();
                table.fallback_listeners.insert(
                    (reg.profile_id.clone(), reg.mode),
                    FallbackListenerHandle {
                        port: bound_port,
                        shutdown_tx,
                    },
                );
                table.by_fallback_port.insert(bound_port, host.clone());
                bound_port
            };
            ("127.0.0.1".to_string(), port)
        } else {
            (host.clone(), self.bridge_port)
        };

        let snapshot = BridgeRouteSnapshot {
            host: effective_host,
            port: effective_port,
            profile_id: reg.profile_id.clone(),
            profile_name: reg.profile_name,
            runtime_id: reg.runtime_id,
            generation: reg.generation,
            mode: reg.mode,
            base_url: reg.base_url,
            bearer_token: reg.bearer_token,
        };

        let mut table = self.routes.write().unwrap();
        if let Some(&min_gen) = table.min_generation.get(&reg.profile_id) {
            if reg.generation < min_gen {
                return Err(format!(
                    "拒绝注册过期代次路由（generation {} < {}）",
                    reg.generation, min_gen
                ));
            }
        }
        table
            .min_generation
            .insert(reg.profile_id.clone(), reg.generation);

        let unchanged_prev = table.by_host.get(&host).is_some_and(|prev| {
            prev.snapshot.generation == reg.generation
                && prev.snapshot.base_url == snapshot.base_url
                && prev.snapshot.bearer_token == snapshot.bearer_token
                && prev.snapshot.runtime_id == snapshot.runtime_id
                && !*prev.cancel_tx.borrow()
        });
        if unchanged_prev {
            if let Some(existing) = table.by_host.get_mut(&host) {
                existing.snapshot = snapshot.clone();
            }
        } else {
            let (cancel_tx, _) = watch::channel(false);
            if let Some(prev) = table.by_host.insert(
                host,
                BridgeRouteEntry {
                    snapshot: snapshot.clone(),
                    cancel_tx,
                },
            ) {
                let _ = prev.cancel_tx.send(true);
            }
        }
        Ok(snapshot)
    }

    /// Revokes all routes (`Local` and `Aggregated`) for `profile_id`, cancels all active
    /// streams/WebSockets immediately, and raises `min_generation` to block late stale routes.
    pub fn revoke_profile(&self, profile_id: &str, min_next_generation: u64) {
        let mut table = self.routes.write().unwrap();
        let entry_min = table
            .min_generation
            .entry(profile_id.to_string())
            .or_insert(0);
        if min_next_generation > *entry_min {
            *entry_min = min_next_generation;
        }
        for mode in [BridgeRouteMode::Local, BridgeRouteMode::Aggregated] {
            let host = bridge_host_for(profile_id, mode);
            if let Some(removed) = table.by_host.remove(&host) {
                let _ = removed.cancel_tx.send(true);
            }
            if let Some(handle) = table.fallback_listeners.remove(&(profile_id.to_string(), mode)) {
                table.by_fallback_port.remove(&handle.port);
                let _ = handle.shutdown_tx.send(true);
            }
        }
    }

    /// Revokes only a single route mode (e.g. revoking `Local` while leaving `Aggregated` for legacy servers).
    pub fn revoke_mode(&self, profile_id: &str, mode: BridgeRouteMode) {
        let mut table = self.routes.write().unwrap();
        let host = bridge_host_for(profile_id, mode);
        if let Some(removed) = table.by_host.remove(&host) {
            let _ = removed.cancel_tx.send(true);
        }
        if let Some(handle) = table.fallback_listeners.remove(&(profile_id.to_string(), mode)) {
            table.by_fallback_port.remove(&handle.port);
            let _ = handle.shutdown_tx.send(true);
        }
    }

    /// Returns the base URL of the single local loopback bridge (`http://127.0.0.1:<port>`).
    pub fn bridge_base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.bridge_port)
    }

    /// Returns the path-routed API base URL for `(profile_id, mode)` on the single loopback bridge:
    /// - `Local` -> `http://127.0.0.1:<port>/p/<profileId>`
    /// - `Aggregated` -> `http://127.0.0.1:<port>/agg/<profileId>`
    pub fn api_base_url_for(&self, profile_id: &str, mode: BridgeRouteMode) -> String {
        let encoded: String =
            url::form_urlencoded::byte_serialize(profile_id.as_bytes()).collect();
        match mode {
            BridgeRouteMode::Local => format!("http://127.0.0.1:{}/p/{encoded}", self.bridge_port),
            BridgeRouteMode::Aggregated => {
                format!("http://127.0.0.1:{}/agg/{encoded}", self.bridge_port)
            }
        }
    }

    /// Returns the registered route snapshot for `(profile_id, mode)` if active.
    pub fn route_for(&self, profile_id: &str, mode: BridgeRouteMode) -> Option<BridgeRouteSnapshot> {
        let host = bridge_host_for(profile_id, mode);
        let table = self.routes.read().unwrap();
        table.by_host.get(&host).map(|e| e.snapshot.clone())
    }

    /// Deterministic display host:port for a profile (even before it connects).
    pub fn planned_host_with_port(
        &self,
        profile_id: &str,
        mode: BridgeRouteMode,
        fallback_port: Option<u16>,
    ) -> String {
        if let Some(active) = self.route_for(profile_id, mode) {
            return active.host_with_port();
        }
        if self.strategy == BridgeRoutingStrategy::PerProfilePortFallback {
            if let Some(fp) = fallback_port {
                return format!("127.0.0.1:{fp}");
            }
        }
        format!("{}:{}", bridge_host_for(profile_id, mode), self.bridge_port)
    }

    /// Resolves a Tauri `WebviewWindow::url()` to its exact bound route (for strict IPC origin validation).
    pub fn resolve_window_route(&self, url: &Url) -> Option<BridgeRouteSnapshot> {
        if !url.scheme().eq_ignore_ascii_case("http") {
            return None;
        }
        let host = url.host_str()?.to_ascii_lowercase();
        let port = url.port_or_known_default()?;
        let table = self.routes.read().unwrap();
        if port == self.bridge_port {
            return table.by_host.get(&host).map(|e| e.snapshot.clone());
        }
        if host == "127.0.0.1" || host == "localhost" {
            let mapped_host = table.by_fallback_port.get(&port)?;
            return table.by_host.get(mapped_host).map(|e| e.snapshot.clone());
        }
        None
    }

    pub fn is_bridge_url(&self, url: &Url) -> bool {
        self.resolve_window_route(url).is_some()
    }

    pub fn client_for(&self, url: &str) -> &reqwest::Client {
        if is_loopback_url(url) {
            &self.direct_client
        } else {
            &self.client
        }
    }

    fn lookup_request_route(
        &self,
        headers: &HeaderMap,
        listener_port: u16,
        is_fallback_listener: bool,
    ) -> Result<(BridgeRouteSnapshot, watch::Receiver<bool>), StatusCode> {
        let raw_host = headers
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let Some((req_host, req_port)) = parse_host_header(raw_host) else {
            return Err(StatusCode::FORBIDDEN);
        };
        if req_port != listener_port {
            return Err(StatusCode::FORBIDDEN);
        }

        let entry = {
            let table = self.routes.read().unwrap();
            let lookup_key = if is_fallback_listener {
                if req_host != "127.0.0.1" && req_host != "localhost" {
                    return Err(StatusCode::FORBIDDEN);
                }
                table.by_fallback_port.get(&listener_port).cloned()
            } else {
                // Main single-port listener: strictly reject unknown/bare hosts!
                if !req_host.ends_with(".localhost") {
                    return Err(StatusCode::FORBIDDEN);
                }
                Some(req_host.clone())
            };
            let Some(key) = lookup_key else {
                return Err(StatusCode::FORBIDDEN);
            };
            table.by_host.get(&key).cloned()
        };

        let Some(entry) = entry else {
            return Err(StatusCode::FORBIDDEN);
        };

        if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
            if !is_allowed_route_origin(
                origin,
                &req_host,
                listener_port,
                is_fallback_listener,
            ) {
                return Err(StatusCode::FORBIDDEN);
            }
        } else if let Some(fetch_site) = headers
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
        {
            if fetch_site.eq_ignore_ascii_case("cross-site")
                || fetch_site.eq_ignore_ascii_case("same-site")
            {
                return Err(StatusCode::FORBIDDEN);
            }
        }

        // Reject explicit stale generation requests (e.g. if caller tags expected generation).
        if let Some(gen_hdr) = headers
            .get("x-mangosteen-generation")
            .and_then(|v| v.to_str().ok())
        {
            match gen_hdr.trim().parse::<u64>() {
                Ok(expected) if expected == entry.snapshot.generation => {}
                _ => return Err(StatusCode::CONFLICT),
            }
        }

        let rx = entry.cancel_tx.subscribe();
        if *rx.borrow() {
            return Err(StatusCode::GONE);
        }
        Ok((entry.snapshot, rx))
    }

    pub fn internal_token(&self) -> &str {
        self.internal_token.as_str()
    }

    pub fn set_feishu_context(&self, val: serde_json::Value) {
        *self.feishu_context.write().unwrap() = val;
    }

    pub fn get_feishu_context(&self) -> serde_json::Value {
        self.feishu_context.read().unwrap().clone()
    }

    pub fn is_internal_authorized(&self, headers: &HeaderMap) -> bool {
        headers
            .get("x-mangosteen-internal-token")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|tok| !tok.is_empty() && tok.trim() == self.internal_token.as_str())
    }

    /// Validates `Host` + bundled `Origin` for path-routed `/p/<profileId>/...` and `/agg/<profileId>/...`.
    /// Returns `Ok(Some(matched_origin))` for trusted bundled origins, `Ok(None)` for allowed no-Origin GET/HEAD,
    /// or `Err(StatusCode::FORBIDDEN)` for any untrusted `Host`, non-bundled `Origin`, or mutating request without `Origin`.
    fn validate_path_request_origin(
        &self,
        method: &Method,
        headers: &HeaderMap,
        listener_port: u16,
    ) -> Result<Option<&'static str>, StatusCode> {
        let raw_host = headers
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let Some((req_host, req_port)) = parse_host_header(raw_host) else {
            return Err(StatusCode::FORBIDDEN);
        };
        if req_port != listener_port || (req_host != "127.0.0.1" && req_host != "localhost") {
            return Err(StatusCode::FORBIDDEN);
        }

        if self.is_internal_authorized(headers) {
            return Ok(None);
        }

        match headers.get("origin") {
            Some(raw_val) => {
                let Ok(origin_str) = raw_val.to_str() else {
                    return Err(StatusCode::FORBIDDEN);
                };
                match matched_bundled_origin(origin_str) {
                    Some(matched) => Ok(Some(matched)),
                    None => Err(StatusCode::FORBIDDEN),
                }
            }
            None => {
                // Allow requests with NO Origin header ONLY for non-browser/test/image-tag GETs (and HEAD)
                // on loopback Host (`127.0.0.1:<port>` or `localhost:<port>`).
                if *method != Method::GET && *method != Method::HEAD {
                    return Err(StatusCode::FORBIDDEN);
                }
                if let Some(referer) = headers.get("referer").and_then(|v| v.to_str().ok()) {
                    let Ok(ref_url) = Url::parse(referer) else {
                        return Err(StatusCode::FORBIDDEN);
                    };
                    let ref_origin = format!(
                        "{}://{}{}",
                        ref_url.scheme(),
                        ref_url.host_str().unwrap_or(""),
                        ref_url.port().map(|p| format!(":{p}")).unwrap_or_default()
                    );
                    let allowed_ref = matched_bundled_origin(&ref_origin).is_some()
                        || ref_origin
                            .eq_ignore_ascii_case(&format!("http://127.0.0.1:{listener_port}"))
                        || ref_origin
                            .eq_ignore_ascii_case(&format!("http://localhost:{listener_port}"));
                    if !allowed_ref {
                        return Err(StatusCode::FORBIDDEN);
                    }
                }
                Ok(None)
            }
        }
    }

    fn lookup_path_route(
        &self,
        parsed: &ParsedPathRoute,
        headers: &HeaderMap,
    ) -> Result<(BridgeRouteSnapshot, watch::Receiver<bool>), StatusCode> {
        let key = bridge_host_for(&parsed.profile_id, parsed.mode);
        let (entry, min_gen) = {
            let table = self.routes.read().unwrap();
            let entry = table
                .by_host
                .get(&key)
                .filter(|e| {
                    e.snapshot.profile_id == parsed.profile_id && e.snapshot.mode == parsed.mode
                })
                .cloned();
            let min_gen = table.min_generation.get(&parsed.profile_id).copied();
            (entry, min_gen)
        };

        let gen_header = headers
            .get("x-mangosteen-generation")
            .and_then(|v| v.to_str().ok());

        let Some(entry) = entry else {
            if let Some(raw_gen) = gen_header {
                match raw_gen.trim().parse::<u64>() {
                    Ok(expected) if min_gen.is_some_and(|m| expected < m) => {
                        return Err(StatusCode::CONFLICT);
                    }
                    Err(_) => return Err(StatusCode::CONFLICT),
                    _ => {}
                }
            }
            return Err(StatusCode::NOT_FOUND);
        };

        if let Some(raw_gen) = gen_header {
            match raw_gen.trim().parse::<u64>() {
                Ok(expected) if expected == entry.snapshot.generation => {}
                _ => return Err(StatusCode::CONFLICT),
            }
        }

        let rx = entry.cancel_tx.subscribe();
        if *rx.borrow() {
            return Err(StatusCode::GONE);
        }
        Ok((entry.snapshot, rx))
    }
}

fn is_stripped_request_header(name: &str) -> bool {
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
            // M3 §3: Never forward browser Cookie or browser-supplied Authorization upstream.
            | "cookie"
            | "authorization"
            | "x-mangosteen-generation"
            | "x-mangosteen-internal-token"
    )
}

fn is_stripped_response_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "transfer-encoding"
            | "content-length"
            | "content-encoding"
            // M3 §3: Never forward upstream Set-Cookie into WebView storage.
            | "set-cookie"
            // Never forward upstream CORS headers; the local bridge enforces strict bundled-origin CORS.
            | "access-control-allow-origin"
            | "access-control-allow-credentials"
            | "access-control-allow-methods"
            | "access-control-allow-headers"
            | "access-control-max-age"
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
      width: 100%; max-width: 460px; border: 1px solid #262a33; background: #161922;
      border-radius: 14px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,.35);
    }}
    h1 {{ margin: 0 0 8px; font-size: 18px; font-weight: 600; }}
    p {{ margin: 6px 0; font-size: 13px; color: #9aa3b2; line-height: 1.5; }}
    code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #cbd5e1; }}
    .actions {{ display: flex; gap: 10px; margin-top: 18px; flex-wrap: wrap; }}
    .drag-strip {{ position: fixed; top: 0; left: 0; right: 0; height: 48px; }}
    button {{
      flex: 1; min-width: 110px; height: 34px; border-radius: 8px; border: 1px solid #2e3440; background: #1f2430;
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
      <button onclick="window.__TAURI__?.core?.invoke('desktop_open_overview')">返回工作空间</button>
      <button onclick="window.__TAURI__?.core?.invoke('desktop_open_launcher')">管理连接</button>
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

async fn proxy_websocket(
    client_ws: WebSocket,
    target: BridgeRouteSnapshot,
    path_and_query: String,
    ws_protocol_header: Option<String>,
    mut cancel_rx: watch::Receiver<bool>,
) {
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
    if let Some(proto) = ws_protocol_header.as_deref().filter(|p| !p.trim().is_empty()) {
        if let Ok(val) = HeaderValue::from_str(proto) {
            req.headers_mut().insert("Sec-WebSocket-Protocol", val);
        }
    }

    let connect_fut = connect_async(req);
    let upstream_ws = tokio::select! {
        res = connect_fut => match res {
            Ok((ws, _)) => ws,
            Err(_) => return,
        },
        _ = wait_cancelled(&mut cancel_rx) => return,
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
        _ = wait_cancelled(&mut cancel_rx) => {
            let _ = client_tx.send(AxumWsMsg::Close(None)).await;
            let _ = upstream_tx.send(TungWsMsg::Close(None)).await;
        }
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow() {
        if rx.changed().await.is_err() {
            return;
        }
    }
}

async fn reject_oversized_body(mut body: BodyDataStream) -> Response {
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

async fn upgrade_and_proxy_ws(
    mut parts: http::request::Parts,
    ctx: &ListenerContext,
    target: BridgeRouteSnapshot,
    stripped_path_and_query: &str,
    cancel_rx: watch::Receiver<bool>,
    cors_origin: Option<&'static str>,
) -> Response {
    let ws_protocol_header = parts
        .headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, ctx).await {
        Ok(ws) => ws,
        Err(rejection) => {
            let mut resp = rejection.into_response();
            apply_bundled_cors_headers(&mut resp, cors_origin);
            return resp;
        }
    };
    let ws = if let Some(ref proto_hdr) = ws_protocol_header {
        let protos: Vec<String> = proto_hdr
            .split(',')
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        if protos.is_empty() {
            ws
        } else {
            ws.protocols(protos)
        }
    } else {
        ws
    };
    let rewritten = rewrite_path_for_route_mode(stripped_path_and_query, target.mode);
    let mut resp = ws.on_upgrade(move |socket| {
        proxy_websocket(socket, target, rewritten, ws_protocol_header, cancel_rx)
    });
    apply_bundled_cors_headers(&mut resp, cors_origin);
    resp
}

#[allow(clippy::too_many_arguments)]
async fn forward_http_request(
    ctx: &ListenerContext,
    method: Method,
    headers: HeaderMap,
    body: Body,
    target: BridgeRouteSnapshot,
    mut cancel_rx: watch::Receiver<bool>,
    stripped_path: &str,
    stripped_path_and_query: &str,
    is_path_routed: bool,
) -> Response {
    let rewritten_pq = rewrite_path_for_route_mode(stripped_path_and_query, target.mode);
    let upstream_url = format!("{}{}", target.base_url.trim_end_matches('/'), rewritten_pq);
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

    let mut req_builder = ctx
        .state
        .client_for(&upstream_url)
        .request(req_method, &upstream_url);
    for (name, value) in headers.iter() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_stripped_request_header(&lower) {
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
        let limited_stream = futures_util::stream::try_unfold(
            (body.into_data_stream(), max_bytes, reject),
            |(mut body, remaining, reject)| async move {
                let Some(chunk) = body.next().await else {
                    return Ok(None);
                };
                let bytes = chunk.map_err(|err| std::io::Error::other(err))?;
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

    let upstream_res = tokio::select! {
        res = req_builder.send() => res,
        _ = wait_cancelled(&mut cancel_rx) => {
            return StatusCode::GONE.into_response();
        }
    };

    if let Some(body) = rejected_body.and_then(|mut rejected| rejected.try_recv().ok()) {
        return reject_oversized_body(body).await;
    }

    let upstream_res = match upstream_res {
        Ok(res) => res,
        Err(err) => {
            let wants_html = if is_path_routed {
                method == Method::GET && stripped_path.starts_with("/preview/")
            } else {
                method == Method::GET && !stripped_path.starts_with("/api/")
            };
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

    if *cancel_rx.borrow() {
        return StatusCode::GONE.into_response();
    }

    let status =
        StatusCode::from_u16(upstream_res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out_headers = HeaderMap::new();
    for (name, value) in upstream_res.headers().iter() {
        let lower = name.as_str().to_ascii_lowercase();
        if is_stripped_response_header(&lower) {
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
        StatusCode::SWITCHING_PROTOCOLS
            | StatusCode::NO_CONTENT
            | StatusCode::RESET_CONTENT
            | StatusCode::NOT_MODIFIED
    );
    let resp_body = if is_null_body || method == Method::HEAD {
        Body::empty()
    } else {
        let cancellable_stream = futures_util::stream::try_unfold(
            (upstream_res.bytes_stream(), cancel_rx),
            |(mut stream, mut rx)| async move {
                tokio::select! {
                    _ = wait_cancelled(&mut rx) => {
                        Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "bridge route revoked"))
                    }
                    next = stream.next() => match next {
                        Some(Ok(bytes)) => Ok(Some((bytes, (stream, rx)))),
                        Some(Err(err)) => Err(std::io::Error::other(err)),
                        None => Ok(None),
                    }
                }
            },
        );
        Body::from_stream(cancellable_stream)
    };

    let mut response = Response::new(resp_body);
    *response.status_mut() = status;
    *response.headers_mut() = out_headers;
    response
}

async fn bridge_dispatch_handler(State(ctx): State<ListenerContext>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let raw_pq = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/")
        .to_string();

    if !ctx.is_fallback_listener {
        if parts.uri.path() == "/__desktop/feishu-context" && parts.method == Method::GET {
            if !ctx.state.is_internal_authorized(&parts.headers) {
                return StatusCode::FORBIDDEN.into_response();
            }
            return axum::Json(ctx.state.get_feishu_context()).into_response();
        }
        if let Some(parsed) = parse_path_routed_uri(&raw_pq) {
            let cors_origin = match ctx.state.validate_path_request_origin(
                &parts.method,
                &parts.headers,
                ctx.listener_port,
            ) {
                Ok(origin) => origin,
                Err(code) => return code.into_response(),
            };

            if parts.method == Method::OPTIONS {
                return match cors_origin {
                    Some(origin) => build_cors_preflight_response(origin),
                    None => StatusCode::FORBIDDEN.into_response(),
                };
            }

            let (target, cancel_rx) = match ctx.state.lookup_path_route(&parsed, &parts.headers) {
                Ok(res) => res,
                Err(code) => {
                    let mut resp = code.into_response();
                    apply_bundled_cors_headers(&mut resp, cors_origin);
                    return resp;
                }
            };

            if is_websocket_upgrade_request(&parts.method, &parts.headers) {
                return upgrade_and_proxy_ws(
                    parts,
                    &ctx,
                    target,
                    &parsed.stripped_path_and_query,
                    cancel_rx,
                    cors_origin,
                )
                .await;
            }

            let mut resp = forward_http_request(
                &ctx,
                parts.method,
                parts.headers,
                body,
                target,
                cancel_rx,
                &parsed.stripped_path,
                &parsed.stripped_path_and_query,
                true,
            )
            .await;
            apply_bundled_cors_headers(&mut resp, cors_origin);
            return resp;
        }
    }

    // Legacy subdomain / per-profile port host-based routing.
    let (target, cancel_rx) = match ctx.state.lookup_request_route(
        &parts.headers,
        ctx.listener_port,
        ctx.is_fallback_listener,
    ) {
        Ok(res) => res,
        Err(code) => return code.into_response(),
    };

    if is_websocket_upgrade_request(&parts.method, &parts.headers) {
        return upgrade_and_proxy_ws(parts, &ctx, target, &raw_pq, cancel_rx, None).await;
    }

    let raw_path = parts.uri.path().to_string();
    forward_http_request(
        &ctx,
        parts.method,
        parts.headers,
        body,
        target,
        cancel_rx,
        &raw_path,
        &raw_pq,
        false,
    )
    .await
}

fn build_bridge_router(ctx: ListenerContext) -> Router {
    Router::new()
        .fallback(bridge_dispatch_handler)
        .with_state(ctx)
}

async fn bind_persisted_or_ephemeral_port(
    preferred_port: Option<u16>,
) -> Result<(TcpListener, u16), String> {
    if let Some(p) = preferred_port.filter(|&p| p > 0) {
        if let Ok(listener) = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], p))).await {
            return Ok((listener, p));
        }
    }
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .map_err(|e| format!("绑定本地回环桥接端口失败: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("获取本地桥接端口失败: {e}"))?
        .port();
    Ok((listener, port))
}

pub async fn start_local_bridge(
    preferred_port: Option<u16>,
    strategy: BridgeRoutingStrategy,
) -> Result<StartedBridge, String> {
    let (listener, port) = bind_persisted_or_ephemeral_port(preferred_port).await?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(8)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let direct_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(8)
        .build()
        .map_err(|e| format!("初始化直连 HTTP 客户端失败: {e}"))?;

    let state = BridgeState {
        routes: Arc::new(RwLock::new(BridgeRouteTable::default())),
        client,
        direct_client,
        bridge_port: port,
        strategy,
        internal_token: Arc::new(uuid::Uuid::new_v4().to_string()),
        feishu_context: Arc::new(RwLock::new(serde_json::json!({ "devices": [] }))),
    };

    let ctx = ListenerContext {
        state: state.clone(),
        listener_port: port,
        is_fallback_listener: false,
    };
    let app = build_bridge_router(ctx);

    // Best-effort IPv6 loopback listener on the exact same port so macOS/Linux WebViews resolving
    // `p-*.localhost` to `::1` before `127.0.0.1` connect immediately without ECONNREFUSED fallback.
    #[cfg(not(target_os = "windows"))]
    if let Ok(v6_listener) = TcpListener::bind(SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))).await {
        let v6_app = app.clone();
        tokio::spawn(async move {
            let _ = axum::serve(v6_listener, v6_app).await;
        });
    }

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(StartedBridge {
        port,
        strategy,
        state,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::OriginalUri;
    use axum::routing::get;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_echo_upstream(label: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new()
            .route(
                "/api/ping",
                get(move |headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let cookie = headers
                        .get("cookie")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let mut resp = Response::new(Body::from(format!(
                        "target={label}|auth={auth}|cookie={cookie}"
                    )));
                    resp.headers_mut().insert(
                        http::header::SET_COOKIE,
                        HeaderValue::from_static("mgs_session=leaked; HttpOnly"),
                    );
                    resp
                }),
            )
            .route(
                "/api/hub/state",
                get(move |OriginalUri(uri): OriginalUri| async move {
                    format!(
                        "target={label}|pq={}",
                        uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("")
                    )
                }),
            )
            .route(
                "/api/hub/attention",
                get(move |OriginalUri(uri): OriginalUri| async move {
                    format!(
                        "target={label}|pq={}",
                        uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("")
                    )
                }),
            )
            .route("/api/empty", get(|| async { StatusCode::NO_CONTENT }));

        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        port
    }

    fn decode_chunked_if_needed(head: &str, raw_body: &str) -> String {
        let is_chunked = head.lines().any(|l| {
            let lower = l.to_ascii_lowercase();
            lower.starts_with("transfer-encoding:") && lower.contains("chunked")
        });
        if !is_chunked {
            return raw_body.to_string();
        }
        let mut out = String::new();
        let mut rest = raw_body;
        while let Some((size_line, after_size)) = rest.split_once("\r\n") {
            let Ok(len) = usize::from_str_radix(size_line.trim(), 16) else {
                break;
            };
            if len == 0 {
                break;
            }
            if after_size.len() < len {
                break;
            }
            out.push_str(&after_size[..len]);
            rest = after_size[len..].strip_prefix("\r\n").unwrap_or("");
        }
        out
    }

    async fn raw_http_request(
        port: u16,
        method: &str,
        path: &str,
        host_header: &str,
        extra_headers: &[(&str, &str)],
    ) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n");
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let decoded = decode_chunked_if_needed(head, body);
        (status, head.to_string(), decoded)
    }

    #[test]
    fn forces_scope_local_only_on_local_routes_and_overrides_client_scope() {
        assert_eq!(
            rewrite_path_for_route_mode("/api/hub/state", BridgeRouteMode::Local),
            "/api/hub/state?scope=local"
        );
        assert_eq!(
            rewrite_path_for_route_mode("/api/hub/state?stats=1&scope=all", BridgeRouteMode::Local),
            "/api/hub/state?stats=1&scope=local"
        );
        assert_eq!(
            rewrite_path_for_route_mode("/api/hub/attention", BridgeRouteMode::Local),
            "/api/hub/attention?scope=local"
        );
        assert_eq!(
            rewrite_path_for_route_mode("/ws", BridgeRouteMode::Local),
            "/ws?scope=local"
        );
        assert_eq!(
            rewrite_path_for_route_mode("/api/tasks?project=demo", BridgeRouteMode::Local),
            "/api/tasks?project=demo"
        );
        // Aggregated route never forces scope=local.
        assert_eq!(
            rewrite_path_for_route_mode("/api/hub/state", BridgeRouteMode::Aggregated),
            "/api/hub/state"
        );
        assert_eq!(
            rewrite_path_for_route_mode("/ws", BridgeRouteMode::Aggregated),
            "/ws"
        );
    }

    #[tokio::test]
    async fn routes_dual_subdomains_isolates_credentials_strips_cookies_and_rejects_unknown_hosts() {
        let port_wsl = spawn_echo_upstream("wsl").await;
        let port_ubuntu = spawn_echo_upstream("ubuntu").await;

        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let p = started.port;

        let r_wsl = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-wsl".into(),
                profile_name: "WSL".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{port_wsl}"),
                bearer_token: Some("wsl-secret".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let r_ubuntu = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ubuntu".into(),
                profile_name: "Ubuntu".into(),
                runtime_id: Some("22222222-2222-4222-8222-222222222222".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{port_ubuntu}"),
                bearer_token: Some("ubuntu-secret".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let r_ubuntu_agg = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ubuntu".into(),
                profile_name: "Ubuntu".into(),
                runtime_id: Some("22222222-2222-4222-8222-222222222222".into()),
                generation: 1,
                mode: BridgeRouteMode::Aggregated,
                base_url: format!("http://127.0.0.1:{port_ubuntu}"),
                bearer_token: Some("ubuntu-secret".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        // Distinct subdomain origins isolate localStorage & cookies on Chromium WebView2.
        assert_ne!(r_wsl.host, r_ubuntu.host);
        assert_ne!(r_ubuntu.host, r_ubuntu_agg.host);
        assert_eq!(r_wsl.port, p);
        assert_eq!(r_ubuntu.port, p);

        // Request to WSL subdomain injects ONLY WSL bearer, strips browser Cookie & upstream Set-Cookie.
        let (st, head, body) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_wsl.host_with_port(),
            &[
                ("Origin", &r_wsl.origin_url()),
                ("Cookie", "stolen=1"),
                ("Authorization", "Bearer attacker-spoof"),
            ],
        )
        .await;
        assert_eq!(st, 200);
        assert_eq!(body, "target=wsl|auth=Bearer wsl-secret|cookie=");
        assert!(!head.to_ascii_lowercase().contains("set-cookie"));

        // Request to Ubuntu subdomain gets ONLY Ubuntu bearer (zero credential cross-talk!).
        let (st2, _, body2) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_ubuntu.host_with_port(),
            &[("Origin", &r_ubuntu.origin_url())],
        )
        .await;
        assert_eq!(st2, 200);
        assert_eq!(body2, "target=ubuntu|auth=Bearer ubuntu-secret|cookie=");

        // Local detail route forces scope=local even when caller attempts ?scope=all.
        let (st_loc, _, body_loc) = raw_http_request(
            p,
            "GET",
            "/api/hub/state?scope=all&stats=1",
            &r_ubuntu.host_with_port(),
            &[("Origin", &r_ubuntu.origin_url())],
        )
        .await;
        assert_eq!(st_loc, 200);
        assert_eq!(body_loc, "target=ubuntu|pq=/api/hub/state?stats=1&scope=local");

        // Aggregated route (`agg-*.localhost`) does NOT force scope=local.
        let (st_agg, _, body_agg) = raw_http_request(
            p,
            "GET",
            "/api/hub/state",
            &r_ubuntu_agg.host_with_port(),
            &[("Origin", &r_ubuntu_agg.origin_url())],
        )
        .await;
        assert_eq!(st_agg, 200);
        assert_eq!(body_agg, "target=ubuntu|pq=/api/hub/state");

        // Unknown Host (bare 127.0.0.1, unknown subdomain, DNS rebind host) is strictly rejected with 403.
        let (st_bare, _, _) = raw_http_request(p, "GET", "/api/ping", &format!("127.0.0.1:{p}"), &[]).await;
        assert_eq!(st_bare, 403);
        let (st_unknown, _, _) =
            raw_http_request(p, "GET", "/api/ping", &format!("p-deadbeef0000.localhost:{p}"), &[]).await;
        assert_eq!(st_unknown, 403);
        let (st_rebind, _, _) =
            raw_http_request(p, "GET", "/api/ping", &format!("evil.example:{p}"), &[]).await;
        assert_eq!(st_rebind, 403);

        // Cross-profile Origin (WSL page trying to call Ubuntu route) is strictly rejected with 403!
        let (st_xorigin, _, _) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_ubuntu.host_with_port(),
            &[("Origin", &r_wsl.origin_url())],
        )
        .await;
        assert_eq!(st_xorigin, 403);

        // Stale generation header is rejected with 409 Conflict.
        let (st_stale, _, _) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_ubuntu.host_with_port(),
            &[
                ("Origin", &r_ubuntu.origin_url()),
                ("X-Mangosteen-Generation", "99"),
            ],
        )
        .await;
        assert_eq!(st_stale, 409);

        // Revoking WSL profile immediately rejects late requests to WSL host while Ubuntu stays online!
        started.state.revoke_profile("hub-wsl", 2);
        let (st_revoked, _, _) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_wsl.host_with_port(),
            &[("Origin", &r_wsl.origin_url())],
        )
        .await;
        assert_eq!(st_revoked, 403);

        // Stale generation registration is also rejected after revocation.
        assert!(started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-wsl".into(),
                profile_name: "WSL".into(),
                runtime_id: None,
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{port_wsl}"),
                bearer_token: None,
                fallback_port: None,
            })
            .await
            .is_err());

        // Ubuntu route still serves undisturbed.
        let (st_still_ok, _, _) = raw_http_request(
            p,
            "GET",
            "/api/ping",
            &r_ubuntu.host_with_port(),
            &[("Origin", &r_ubuntu.origin_url())],
        )
        .await;
        assert_eq!(st_still_ok, 200);
    }

    #[tokio::test]
    async fn cancels_inflight_response_immediately_when_route_is_revoked() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let (started_tx, started_rx) = oneshot::channel();
        let started_tx = Arc::new(std::sync::Mutex::new(Some(started_tx)));

        let upstream = Router::new().route(
            "/api/slow",
            get(move || {
                let tx = started_tx.clone();
                async move {
                    if let Some(ch) = tx.lock().unwrap().take() {
                        let _ = ch.send(());
                    }
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    "too-late"
                }
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let bridge = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let route = bridge
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-slow".into(),
                profile_name: "Slow".into(),
                runtime_id: None,
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: None,
                fallback_port: None,
            })
            .await
            .unwrap();

        let p = bridge.port;
        let host = route.host_with_port();
        let origin = route.origin_url();
        let req_task = tokio::spawn(async move {
            raw_http_request(p, "GET", "/api/slow", &host, &[("Origin", &origin)]).await
        });

        // Wait until upstream actually received the request, then revoke the route.
        tokio::time::timeout(Duration::from_secs(2), started_rx)
            .await
            .unwrap()
            .unwrap();
        bridge.state.revoke_profile("hub-slow", 2);

        let (status, _, _) = tokio::time::timeout(Duration::from_secs(2), req_task)
            .await
            .expect("revoked in-flight request did not cancel promptly")
            .unwrap();
        assert_eq!(status, 410);
    }

    #[tokio::test]
    async fn reuses_persisted_bridge_port_and_reallocates_if_occupied() {
        let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let free_port = probe_listener.local_addr().unwrap().port();
        drop(probe_listener);

        let first = start_local_bridge(Some(free_port), BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        assert_eq!(first.port, free_port);

        // Starting a second bridge requesting the now-occupied port must gracefully allocate another free port.
        let second = start_local_bridge(Some(free_port), BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        assert_ne!(second.port, free_port);
    }

    #[tokio::test]
    async fn supports_per_profile_port_fallback_strategy_with_strict_isolation() {
        let port_a = spawn_echo_upstream("fallback-a").await;
        let port_b = spawn_echo_upstream("fallback-b").await;

        let started = start_local_bridge(None, BridgeRoutingStrategy::PerProfilePortFallback)
            .await
            .unwrap();
        let ra = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "prof-a".into(),
                profile_name: "A".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{port_a}"),
                bearer_token: Some("tok-a".into()),
                fallback_port: None,
            })
            .await
            .unwrap();
        let rb = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "prof-b".into(),
                profile_name: "B".into(),
                runtime_id: Some("22222222-2222-4222-8222-222222222222".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{port_b}"),
                bearer_token: Some("tok-b".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        assert_ne!(ra.port, rb.port);
        assert_eq!(ra.host, "127.0.0.1");
        assert_eq!(rb.host, "127.0.0.1");

        let (st_a, _, body_a) = raw_http_request(
            ra.port,
            "GET",
            "/api/ping",
            &ra.host_with_port(),
            &[("Origin", &ra.origin_url())],
        )
        .await;
        assert_eq!(st_a, 200);
        assert_eq!(body_a, "target=fallback-a|auth=Bearer tok-a|cookie=");

        // Window URL resolves back to the exact bound profile.
        let resolved = started
            .state
            .resolve_window_route(&Url::parse(&format!("{}/?project=demo", rb.origin_url())).unwrap())
            .unwrap();
        assert_eq!(resolved.profile_id, "prof-b");
        assert_eq!(resolved.mode, BridgeRouteMode::Local);

        // Cross-port Origin rejected.
        let (st_cross, _, _) = raw_http_request(
            rb.port,
            "GET",
            "/api/ping",
            &rb.host_with_port(),
            &[("Origin", &ra.origin_url())],
        )
        .await;
        assert_eq!(st_cross, 403);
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

        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let route = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "p1".into(),
                profile_name: "Test Hub".into(),
                runtime_id: None,
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: None,
                fallback_port: None,
            })
            .await
            .unwrap();

        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve(
                &route.host,
                SocketAddr::from(([127, 0, 0, 1], started.port)),
            )
            .build()
            .unwrap();
        let ok = client
            .post(format!("{}/api/upload", route.origin_url()))
            .header("Origin", route.origin_url())
            .body("hello-upload")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.text().await.unwrap(), "cl=12|len=12");
        assert_eq!(uploads.recv().await, Some((12, true)));

        // Oversized Content-Length (> 64 MiB) is rejected early with 413 without streaming to upstream.
        let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        let req_head = format!(
            "POST /api/upload HTTP/1.1\r\nHost: {}\r\nOrigin: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            route.host_with_port(),
            route.origin_url(),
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

        // Chunked upload > 64 MiB receives 413 cleanly.
        let one_mib = axum::body::Bytes::from(vec![b'a'; 1024 * 1024]);
        let chunks = (0..65).map(move |_| Ok::<_, std::io::Error>(one_mib.clone()));
        let chunked_res = client
            .post(format!("{}/api/upload", route.origin_url()))
            .header("Origin", route.origin_url())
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
        assert!(!completed, "the Hub must not see a completed oversized upload");

        // Stalled client sending oversized chunked transfer receives 413 and disconnects.
        let mut stalled = tokio::net::TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        let oversized = MAX_PROXY_REQUEST_BODY_BYTES + 1;
        let req_head = format!(
            "POST /api/upload HTTP/1.1\r\nHost: {}\r\nOrigin: {}\r\nTransfer-Encoding: chunked\r\n\r\n{oversized:x}\r\n",
            route.host_with_port(),
            route.origin_url(),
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

    #[tokio::test]
    async fn proxies_ws_with_scope_local_bearer_injection_and_cancels_on_revoke() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream = Router::new().route(
            "/ws",
            get(|ws: WebSocketUpgrade, OriginalUri(uri): OriginalUri, headers: HeaderMap| async move {
                let pq = uri
                    .path_and_query()
                    .map(|q| q.as_str().to_string())
                    .unwrap_or_default();
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                ws.on_upgrade(move |mut sock| async move {
                    let _ = sock
                        .send(AxumWsMsg::Text(format!("pq={pq}|auth={auth}").into()))
                        .await;
                    while let Some(Ok(_)) = sock.next().await {}
                })
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let route = started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ws".into(),
                profile_name: "WS Hub".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("ws-tok".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", started.port))
            .await
            .unwrap();
        let mut req = format!("ws://{}/ws?scope=all", route.host_with_port())
            .into_client_request()
            .unwrap();
        req.headers_mut()
            .insert("Origin", HeaderValue::from_str(&route.origin_url()).unwrap());
        let (mut ws_stream, _) = tokio_tungstenite::client_async(req, tcp).await.unwrap();

        let first = tokio::time::timeout(Duration::from_secs(2), ws_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            first.to_text().unwrap(),
            "pq=/ws?scope=local|auth=Bearer ws-tok"
        );

        // Revoking the route immediately terminates the active WebSocket!
        started.state.revoke_profile("hub-ws", 2);
        let closed = tokio::time::timeout(Duration::from_secs(2), ws_stream.next())
            .await
            .expect("revoked WS was not closed promptly");
        assert!(
            matches!(closed, None | Some(Ok(TungWsMsg::Close(_))) | Some(Err(_))),
            "expected WS close after revoke, got {closed:?}"
        );
    }

    #[test]
    fn parses_path_routed_uris_and_rejects_traversal_or_empty_profile_ids() {
        let local = parse_path_routed_uri("/p/hub-wsl/api/hub/state?scope=all&stats=1").unwrap();
        assert_eq!(local.profile_id, "hub-wsl");
        assert_eq!(local.mode, BridgeRouteMode::Local);
        assert_eq!(local.stripped_path, "/api/hub/state");
        assert_eq!(local.stripped_path_and_query, "/api/hub/state?scope=all&stats=1");

        let agg = parse_path_routed_uri("/agg/hub-legacy/api/hub/state").unwrap();
        assert_eq!(agg.profile_id, "hub-legacy");
        assert_eq!(agg.mode, BridgeRouteMode::Aggregated);
        assert_eq!(agg.stripped_path, "/api/hub/state");
        assert_eq!(agg.stripped_path_and_query, "/api/hub/state");

        let root_no_slash = parse_path_routed_uri("/p/hub-wsl").unwrap();
        assert_eq!(root_no_slash.stripped_path, "/");
        assert_eq!(root_no_slash.stripped_path_and_query, "/");

        let preview = parse_path_routed_uri("/p/hub-wsl/preview/3000/assets/app.js?v=1").unwrap();
        assert_eq!(preview.stripped_path, "/preview/3000/assets/app.js");
        assert_eq!(preview.stripped_path_and_query, "/preview/3000/assets/app.js?v=1");

        // Rejects non-prefixed paths, empty segments, and path traversal attempts.
        assert!(parse_path_routed_uri("/api/hub/state").is_none());
        assert!(parse_path_routed_uri("/p/").is_none());
        assert!(parse_path_routed_uri("/p//api/hub/state").is_none());
        assert!(parse_path_routed_uri("/p/../api/hub/state").is_none());
        assert!(parse_path_routed_uri("/p/a%2Fb/api/hub/state").is_none());
        assert!(parse_path_routed_uri("/agg/").is_none());
    }

    fn header_value_ci(head: &str, name: &str) -> Option<String> {
        let target = format!("{}:", name.to_ascii_lowercase());
        head.lines().find_map(|line| {
            let lower = line.to_ascii_lowercase();
            if lower.starts_with(&target) {
                Some(line[target.len()..].trim().to_string())
            } else {
                None
            }
        })
    }

    #[tokio::test]
    async fn path_routing_enforces_scope_local_cors_preflight_credentials_and_generation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        let upstream = Router::new()
            .route(
                "/api/hub/state",
                get(|OriginalUri(uri): OriginalUri, headers: HeaderMap| async move {
                    let pq = uri.path_and_query().map(|q| q.as_str()).unwrap_or("");
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let cookie = headers
                        .get("cookie")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let gen_leaked = headers.contains_key("x-mangosteen-generation");
                    let mut resp = Response::new(Body::from(format!(
                        "pq={pq}|auth={auth}|cookie={cookie}|gen_leaked={gen_leaked}"
                    )));
                    resp.headers_mut().insert(
                        http::header::SET_COOKIE,
                        HeaderValue::from_static("mgs_session=secret; HttpOnly"),
                    );
                    // Malicious/wildcard upstream CORS header must be stripped by bridge.
                    resp.headers_mut().insert(
                        http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
                        HeaderValue::from_static("*"),
                    );
                    resp
                }),
            )
            .route(
                "/api/hub/attention",
                get(|OriginalUri(uri): OriginalUri| async move {
                    format!(
                        "pq={}",
                        uri.path_and_query().map(|q| q.as_str()).unwrap_or("")
                    )
                }),
            )
            .route(
                "/api/echo",
                axum::routing::any(|method: Method, headers: HeaderMap, body: axum::body::Bytes| async move {
                    let proj = headers
                        .get("x-mangosteen-project")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let body_str = String::from_utf8_lossy(&body);
                    format!("method={}|proj={proj}|body={body_str}", method.as_str())
                }),
            )
            .route(
                "/preview/3000/index.html",
                get(|| async { "<html>preview-ok</html>" }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, upstream).await;
        });

        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let p = started.port;

        assert_eq!(started.state.bridge_base_url(), format!("http://127.0.0.1:{p}"));
        assert_eq!(
            started.state.api_base_url_for("hub-wsl", BridgeRouteMode::Local),
            format!("http://127.0.0.1:{p}/p/hub-wsl")
        );
        assert_eq!(
            started.state.api_base_url_for("hub-wsl", BridgeRouteMode::Aggregated),
            format!("http://127.0.0.1:{p}/agg/hub-wsl")
        );

        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-wsl".into(),
                profile_name: "WSL".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 3,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("wsl-keychain-tok".into()),
                fallback_port: None,
            })
            .await
            .unwrap();
        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-wsl".into(),
                profile_name: "WSL".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 3,
                mode: BridgeRouteMode::Aggregated,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("wsl-keychain-tok".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let host = format!("127.0.0.1:{p}");

        // 1. `/p/<id>/api/hub/state` strips prefix, forces scope=local, injects Bearer, strips Cookie/Set-Cookie & wildcard ACAO, sets exact bundled Origin CORS.
        let (st, head, body) = raw_http_request(
            p,
            "GET",
            "/p/hub-wsl/api/hub/state?scope=all&stats=1",
            &host,
            &[
                ("Origin", "tauri://localhost"),
                ("Cookie", "stolen=1"),
                ("Authorization", "Bearer attacker"),
                ("X-Mangosteen-Generation", "3"),
            ],
        )
        .await;
        assert_eq!(st, 200);
        assert_eq!(
            body,
            "pq=/api/hub/state?stats=1&scope=local|auth=Bearer wsl-keychain-tok|cookie=|gen_leaked=false"
        );
        assert!(!head.to_ascii_lowercase().contains("set-cookie"));
        assert_eq!(
            header_value_ci(&head, "access-control-allow-origin").as_deref(),
            Some("tauri://localhost")
        );
        assert_eq!(header_value_ci(&head, "vary").as_deref(), Some("Origin"));

        // 2. `/p/<id>/api/hub/attention` forces scope=local with http://tauri.localhost bundled origin.
        let (st_att, head_att, body_att) = raw_http_request(
            p,
            "GET",
            "/p/hub-wsl/api/hub/attention",
            &host,
            &[("Origin", "http://tauri.localhost")],
        )
        .await;
        assert_eq!(st_att, 200);
        assert_eq!(body_att, "pq=/api/hub/attention?scope=local");
        assert_eq!(
            header_value_ci(&head_att, "access-control-allow-origin").as_deref(),
            Some("http://tauri.localhost")
        );

        // 3. `/agg/<id>/api/hub/state` strips prefix WITHOUT forcing scope=local.
        let (st_agg, head_agg, body_agg) = raw_http_request(
            p,
            "GET",
            "/agg/hub-wsl/api/hub/state?stats=1",
            &host,
            &[("Origin", "https://tauri.localhost")],
        )
        .await;
        assert_eq!(st_agg, 200);
        assert_eq!(
            body_agg,
            "pq=/api/hub/state?stats=1|auth=Bearer wsl-keychain-tok|cookie=|gen_leaked=false"
        );
        assert_eq!(
            header_value_ci(&head_agg, "access-control-allow-origin").as_deref(),
            Some("https://tauri.localhost")
        );

        // 4. OPTIONS preflight returns 204 No Content with exact strict CORS headers for bundled origins.
        for origin in ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"] {
            let (st_opt, head_opt, _) = raw_http_request(
                p,
                "OPTIONS",
                "/p/hub-wsl/api/echo",
                &host,
                &[("Origin", origin)],
            )
            .await;
            assert_eq!(st_opt, 204);
            assert_eq!(
                header_value_ci(&head_opt, "access-control-allow-origin").as_deref(),
                Some(origin)
            );
            assert_eq!(
                header_value_ci(&head_opt, "access-control-allow-methods").as_deref(),
                Some("GET, POST, PUT, PATCH, DELETE, OPTIONS")
            );
            assert_eq!(
                header_value_ci(&head_opt, "access-control-allow-headers").as_deref(),
                Some("Content-Type, X-Mangosteen-Project, X-Mangosteen-Node, X-Mangosteen-Generation, Accept, Cache-Control")
            );
            assert_eq!(
                header_value_ci(&head_opt, "access-control-max-age").as_deref(),
                Some("600")
            );
            assert_eq!(header_value_ci(&head_opt, "vary").as_deref(), Some("Origin"));
        }

        // 5. Non-bundled cross-origin (`https://evil.example`, `http://127.0.0.1:<port>`) is rejected with 403 and NO ACAO.
        for bad_origin in ["https://evil.example", &format!("http://127.0.0.1:{p}"), "null"] {
            let (st_bad_get, head_bad_get, _) = raw_http_request(
                p,
                "GET",
                "/p/hub-wsl/api/hub/state",
                &host,
                &[("Origin", bad_origin)],
            )
            .await;
            assert_eq!(st_bad_get, 403);
            assert!(header_value_ci(&head_bad_get, "access-control-allow-origin").is_none());

            let (st_bad_opt, head_bad_opt, _) = raw_http_request(
                p,
                "OPTIONS",
                "/agg/hub-wsl/api/hub/state",
                &host,
                &[("Origin", bad_origin)],
            )
            .await;
            assert_eq!(st_bad_opt, 403);
            assert!(header_value_ci(&head_bad_opt, "access-control-allow-origin").is_none());
        }

        // 6. No-Origin GET is allowed ONLY on loopback Host (for non-browser/test/image-tag GETs); no-Origin POST/OPTIONS is rejected with 403.
        let (st_no_orig_get, _, body_no_orig) =
            raw_http_request(p, "GET", "/p/hub-wsl/preview/3000/index.html", &host, &[]).await;
        assert_eq!(st_no_orig_get, 200);
        assert_eq!(body_no_orig, "<html>preview-ok</html>");

        let (st_no_orig_lh, _, _) = raw_http_request(
            p,
            "GET",
            "/p/hub-wsl/api/hub/attention",
            &format!("localhost:{p}"),
            &[],
        )
        .await;
        assert_eq!(st_no_orig_lh, 200);

        let (st_no_orig_post, _, _) =
            raw_http_request(p, "POST", "/p/hub-wsl/api/echo", &host, &[]).await;
        assert_eq!(st_no_orig_post, 403);

        let (st_no_orig_opt, _, _) =
            raw_http_request(p, "OPTIONS", "/p/hub-wsl/api/echo", &host, &[]).await;
        assert_eq!(st_no_orig_opt, 403);

        // Non-loopback Host (DNS rebind) is rejected with 403 even on `/p/...`.
        let (st_rebind, _, _) = raw_http_request(
            p,
            "GET",
            "/p/hub-wsl/api/hub/state",
            &format!("evil.example:{p}"),
            &[("Origin", "tauri://localhost")],
        )
        .await;
        assert_eq!(st_rebind, 403);

        // 7. All HTTP mutating methods work with bundled Origin + streaming body + custom Mangosteen headers.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for method in [
            reqwest::Method::POST,
            reqwest::Method::PUT,
            reqwest::Method::PATCH,
            reqwest::Method::DELETE,
        ] {
            let res = client
                .request(method.clone(), format!("http://127.0.0.1:{p}/p/hub-wsl/api/echo"))
                .header("Origin", "http://tauri.localhost")
                .header("X-Mangosteen-Project", "demo")
                .header("X-Mangosteen-Generation", "3")
                .body("payload-ok")
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()
                    .get("access-control-allow-origin")
                    .and_then(|v| v.to_str().ok()),
                Some("http://tauri.localhost")
            );
            assert_eq!(
                res.text().await.unwrap(),
                format!("method={}|proj=demo|body=payload-ok", method.as_str())
            );
        }

        // 8. Stale `X-Mangosteen-Generation` returns 409 Conflict WITH bundled-origin CORS headers!
        let (st_stale, head_stale, _) = raw_http_request(
            p,
            "GET",
            "/p/hub-wsl/api/hub/state",
            &host,
            &[
                ("Origin", "tauri://localhost"),
                ("X-Mangosteen-Generation", "2"),
            ],
        )
        .await;
        assert_eq!(st_stale, 409);
        assert_eq!(
            header_value_ci(&head_stale, "access-control-allow-origin").as_deref(),
            Some("tauri://localhost")
        );
        assert_eq!(header_value_ci(&head_stale, "vary").as_deref(), Some("Origin"));

        // 9. Unknown profile route returns 404 WITH bundled-origin CORS headers.
        let (st_404, head_404, _) = raw_http_request(
            p,
            "GET",
            "/p/missing-profile/api/hub/state",
            &host,
            &[("Origin", "tauri://localhost")],
        )
        .await;
        assert_eq!(st_404, 404);
        assert_eq!(
            header_value_ci(&head_404, "access-control-allow-origin").as_deref(),
            Some("tauri://localhost")
        );
    }

    #[tokio::test]
    async fn path_routed_ws_terminal_and_preview_enforce_origin_and_cancel_on_rebind_or_revoke() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let ws_handler = |ws: WebSocketUpgrade, OriginalUri(uri): OriginalUri, headers: HeaderMap| async move {
            let pq = uri
                .path_and_query()
                .map(|q| q.as_str().to_string())
                .unwrap_or_default();
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let cookie = headers
                .get("cookie")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            ws.on_upgrade(move |mut sock| async move {
                let _ = sock
                    .send(AxumWsMsg::Text(
                        format!("pq={pq}|auth={auth}|cookie={cookie}").into(),
                    ))
                    .await;
                while let Some(Ok(_)) = sock.next().await {}
            })
        };
        let upstream = Router::new()
            .route("/ws", get(ws_handler))
            .route("/ws/terminal", get(ws_handler))
            .route("/preview/3000/ws", get(ws_handler));
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();
        let p = started.port;

        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ws-path".into(),
                profile_name: "WS Path Hub".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("ws-path-tok".into()),
                fallback_port: None,
            })
            .await
            .unwrap();
        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ws-path".into(),
                profile_name: "WS Path Hub".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Aggregated,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("ws-path-tok".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        // 1. `/p/<id>/ws?scope=all` forces scope=local, strips Cookie/Authorization, injects Bearer.
        let mut req_local = format!("ws://127.0.0.1:{p}/p/hub-ws-path/ws?scope=all")
            .into_client_request()
            .unwrap();
        req_local
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("tauri://localhost"));
        req_local
            .headers_mut()
            .insert("Cookie", HeaderValue::from_static("evil=1"));
        req_local
            .headers_mut()
            .insert("Authorization", HeaderValue::from_static("Bearer spoof"));
        let (mut ws_local, _) = connect_async(req_local).await.unwrap();
        let msg_local = tokio::time::timeout(Duration::from_secs(2), ws_local.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            msg_local.to_text().unwrap(),
            "pq=/ws?scope=local|auth=Bearer ws-path-tok|cookie="
        );

        // 2. `/p/<id>/ws/terminal?sessionId=s1` forwards terminal WS with Bearer.
        let mut req_term =
            format!("ws://127.0.0.1:{p}/p/hub-ws-path/ws/terminal?sessionId=s1")
                .into_client_request()
                .unwrap();
        req_term
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("http://tauri.localhost"));
        let (mut ws_term, _) = connect_async(req_term).await.unwrap();
        let msg_term = tokio::time::timeout(Duration::from_secs(2), ws_term.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            msg_term.to_text().unwrap(),
            "pq=/ws/terminal?sessionId=s1|auth=Bearer ws-path-tok|cookie="
        );

        // 3. `/agg/<id>/ws` does NOT add scope=local.
        let mut req_agg = format!("ws://127.0.0.1:{p}/agg/hub-ws-path/ws")
            .into_client_request()
            .unwrap();
        req_agg
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("tauri://localhost"));
        let (mut ws_agg, _) = connect_async(req_agg).await.unwrap();
        let msg_agg = tokio::time::timeout(Duration::from_secs(2), ws_agg.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            msg_agg.to_text().unwrap(),
            "pq=/ws|auth=Bearer ws-path-tok|cookie="
        );

        // 4. `/p/<id>/preview/3000/ws` forwards preview WS.
        let mut req_prev = format!("ws://127.0.0.1:{p}/p/hub-ws-path/preview/3000/ws")
            .into_client_request()
            .unwrap();
        req_prev
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("tauri://localhost"));
        let (mut ws_prev, _) = connect_async(req_prev).await.unwrap();
        let msg_prev = tokio::time::timeout(Duration::from_secs(2), ws_prev.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            msg_prev.to_text().unwrap(),
            "pq=/preview/3000/ws|auth=Bearer ws-path-tok|cookie="
        );

        // 5. Cross-origin WS upgrade is rejected with 403 Forbidden.
        let mut req_bad_origin = format!("ws://127.0.0.1:{p}/p/hub-ws-path/ws")
            .into_client_request()
            .unwrap();
        req_bad_origin
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("https://evil.example"));
        let err_origin = connect_async(req_bad_origin).await.unwrap_err();
        assert!(
            err_origin.to_string().contains("403"),
            "expected 403 for untrusted WS Origin, got: {err_origin}"
        );

        // 6. Stale X-Mangosteen-Generation on WS upgrade is rejected with 409 Conflict.
        let mut req_stale_gen = format!("ws://127.0.0.1:{p}/p/hub-ws-path/ws")
            .into_client_request()
            .unwrap();
        req_stale_gen
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("tauri://localhost"));
        req_stale_gen
            .headers_mut()
            .insert("X-Mangosteen-Generation", HeaderValue::from_static("99"));
        let err_gen = connect_async(req_stale_gen).await.unwrap_err();
        assert!(
            err_gen.to_string().contains("409"),
            "expected 409 for stale WS generation, got: {err_gen}"
        );

        // 7. Rebinding to generation 2 immediately drops active generation-1 WS & terminal WS!
        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-ws-path".into(),
                profile_name: "WS Path Hub".into(),
                runtime_id: Some("22222222-2222-4222-8222-222222222222".into()),
                generation: 2,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("ws-path-tok-2".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let closed_local = tokio::time::timeout(Duration::from_secs(2), ws_local.next())
            .await
            .expect("rebound local WS was not closed promptly");
        assert!(matches!(
            closed_local,
            None | Some(Ok(TungWsMsg::Close(_))) | Some(Err(_))
        ));
        let closed_term = tokio::time::timeout(Duration::from_secs(2), ws_term.next())
            .await
            .expect("rebound terminal WS was not closed promptly");
        assert!(matches!(
            closed_term,
            None | Some(Ok(TungWsMsg::Close(_))) | Some(Err(_))
        ));

        // 8. Revoking profile also drops active Aggregated WS immediately.
        started.state.revoke_profile("hub-ws-path", 3);
        let closed_agg = tokio::time::timeout(Duration::from_secs(2), ws_agg.next())
            .await
            .expect("revoked agg WS was not closed promptly");
        assert!(matches!(
            closed_agg,
            None | Some(Ok(TungWsMsg::Close(_))) | Some(Err(_))
        ));
    }

    #[tokio::test]
    async fn tuned_bridge_clients_handle_concurrent_loopback_requests_without_stalling() {
        let upstream_port = spawn_echo_upstream("tuned").await;
        let started = start_local_bridge(None, BridgeRoutingStrategy::SubdomainSinglePort)
            .await
            .unwrap();

        started
            .state
            .register_route(BridgeRouteRegistration {
                profile_id: "hub-tuned".into(),
                profile_name: "Tuned Hub".into(),
                runtime_id: Some("11111111-1111-4111-8111-111111111111".into()),
                generation: 1,
                mode: BridgeRouteMode::Local,
                base_url: format!("http://127.0.0.1:{upstream_port}"),
                bearer_token: Some("tok-tuned".into()),
                fallback_port: None,
            })
            .await
            .unwrap();

        let api_base = started
            .state
            .api_base_url_for("hub-tuned", BridgeRouteMode::Local);

        // Fire 12 concurrent requests through the bridge (exceeding pool_max_idle_per_host = 8)
        // and verify all complete promptly without pool/TCP_NODELAY stalls.
        let mut handles = Vec::new();
        for _ in 0..12 {
            let client = started.state.direct_client.clone();
            let url = format!("{api_base}/api/ping");
            handles.push(tokio::spawn(async move {
                let res = client
                    .get(&url)
                    .header("Origin", "http://tauri.localhost")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(res.status(), StatusCode::OK);
                res.text().await.unwrap()
            }));
        }

        for h in handles {
            let body = tokio::time::timeout(Duration::from_secs(3), h)
                .await
                .expect("concurrent bridged request timed out")
                .unwrap();
            assert_eq!(body, "target=tuned|auth=Bearer tok-tuned|cookie=");
        }
    }
}
