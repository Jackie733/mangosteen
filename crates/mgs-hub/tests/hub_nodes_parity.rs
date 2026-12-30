//! End-to-end async parity tests for `mgs_hub::nodes` covering:
//! - Node registry persistence (`0o600`), scrypt hashing, token rotation, scoped project IDs
//! - Real Axum + `tokio-tungstenite` outbound WebSocket tunnel server & client pairs
//! - Multiplexed HTTP (JSON, large multi-chunk binary, streaming SSE + early abort, 204/304, timeouts)
//! - Multiplexed terminal & preview WebSocket streams + subprotocol negotiation + close-code normalization
//! - Real-time event scoping & synchronous elicitation/run cache updates
//! - Concrete `RemotePromoteBridge` multipart upload & JSON RPC forwarding
//! - Reconnect replacement (4001), token rotation revocation, heartbeat timeout (4008), auto-reconnect
//! - Mixed-version handshakes (legacy omit, 4026 mismatch, duplicate `runtimeId` warnings)
//! - `RemotePreviewProxyManager` auth, CORS/origin isolation, cookie/Authorization sanitization
//! - `attach_node_transport`, `NodeExportController`, `LoopbackHttpDispatcher`, and outbound event filtering

use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{any, get};
use futures_util::{SinkExt, StreamExt};
use mgs_core::node_export::{NodeExportConfigInput, write_node_export_config};
use mgs_hub::nodes::{
    AttachNodeTransportOptions, AuthenticatedNodeUpgrade, EnsurePreviewProxyInput,
    FnHttpDispatcher, LOCAL_NODE_ID, LoopbackHttpDispatcher, NodeCacheUpdate, NodeClientStatus,
    NodeExportController, NodeHttpContext, NodeLiveRunSnapshot, NodeLiveRunStatus,
    NodeLocalHttpDispatcher, NodeProjectSnapshot, NodeRuntimeSnapshot, NodeSummary,
    NodeTerminalStreamHandle, NodeTunnelClient, NodeTunnelClientOptions, NodeTunnelServer,
    NodeTunnelServerOptions, PreviewTunnelBackend, ProxyHttpOptions, ProxyPreviewHttpOptions,
    RemotePreviewProxyManager, RemotePreviewProxyOptions, StartNodeExportOptions, StoredNodeMeta,
    TunnelHttpBody, TunnelHttpRequest, TunnelHttpResponse, TunnelOutgoingMessage,
    TunnelStreamCallbacks, TunnelStreamHandle, attach_node_transport, create_registered_node,
    format_scoped_project_id, list_registered_nodes, node_client_config_path, nodes_registry_path,
    normalize_node_id, normalize_ws_close_code, parse_scoped_project_id, read_node_client_config,
    remove_registered_node, rotate_registered_node_token, should_export_outbound_node_event,
    update_registered_node_cache, verify_registered_node_token, write_node_client_config,
};
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
use mgs_hub::promote::{RemotePromoteBridge, RemoteUploadFile};
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::{MangosteenErrorCode, MangosteenResult};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderName, HeaderValue};

/// Spins up a real local Axum HTTP/WebSocket server mounting `/ws/node` on an ephemeral port.
async fn spawn_axum_tunnel_hub(
    tunnel: Arc<NodeTunnelServer>,
) -> (String, tokio::task::JoinHandle<()>) {
    async fn ws_node_handler(
        State(tunnel): State<Arc<NodeTunnelServer>>,
        headers: HeaderMap,
        ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
    ) -> impl IntoResponse {
        let header_pairs: Vec<(String, String)> = headers
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|val| (k.as_str().to_string(), val.to_string()))
            })
            .collect();
        let tunnel_auth = Arc::clone(&tunnel);
        let auth = tokio::task::spawn_blocking(move || {
            let refs: Vec<(&str, &str)> = header_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            tunnel_auth.authenticate_upgrade(refs)
        })
        .await
        .ok()
        .flatten();
        let Some(auth) = auth else {
            return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
        };
        let Ok(ws) = ws else {
            return (StatusCode::UPGRADE_REQUIRED, "WebSocket upgrade required").into_response();
        };
        ws.on_upgrade(move |socket| drive_axum_ws(tunnel, socket, auth))
    }

    async fn drive_axum_ws(
        tunnel: Arc<NodeTunnelServer>,
        socket: WebSocket,
        auth: AuthenticatedNodeUpgrade,
    ) {
        let (conn_id, mut out_rx) =
            tunnel.handle_open(&auth.node_id, &auth.name, Some(&auth.token_hash));
        let (mut ws_tx, mut ws_rx) = socket.split();

        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    TunnelOutgoingMessage::Text(text) => {
                        if ws_tx.send(AxumWsMsg::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    TunnelOutgoingMessage::Close { code, reason } => {
                        let _ = ws_tx
                            .send(AxumWsMsg::Close(Some(axum::extract::ws::CloseFrame {
                                code,
                                reason: reason.into(),
                            })))
                            .await;
                        let _ = ws_tx.close().await;
                        break;
                    }
                }
            }
        });

        let mut close_code = None;
        let mut close_reason = None;
        while let Some(item) = ws_rx.next().await {
            match item {
                Ok(AxumWsMsg::Text(text)) => {
                    tunnel.handle_message(conn_id, &auth.node_id, text.as_str());
                }
                Ok(AxumWsMsg::Binary(bytes)) => {
                    tunnel.handle_message_bytes(conn_id, &auth.node_id, &bytes);
                }
                Ok(AxumWsMsg::Close(cf)) => {
                    if let Some(frame) = cf {
                        close_code = Some(frame.code);
                        close_reason = Some(frame.reason.to_string());
                    }
                    break;
                }
                Ok(AxumWsMsg::Ping(_) | AxumWsMsg::Pong(_)) => {}
                Err(_) => break,
            }
        }
        writer.abort();
        tunnel.handle_close(conn_id, &auth.node_id, close_code, close_reason.as_deref());
    }

    let app = Router::new()
        .route("/ws/node", get(ws_node_handler))
        .with_state(tunnel);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

fn sample_local_summary(runtime_id: Option<&str>) -> NodeSummary {
    NodeSummary {
        id: LOCAL_NODE_ID.to_string(),
        name: "本机".to_string(),
        is_local: true,
        online: true,
        runtime_id: runtime_id.map(ToString::to_string),
        protocol_version: Some(1),
        capabilities: Some(vec!["runtime-id".to_string()]),
        duplicate_runtime_warning: None,
        platform: Some("linux".to_string()),
        arch: Some("x64".to_string()),
        version: Some("7.5.0".to_string()),
        commit: None,
        hostname: Some("local-hub".to_string()),
        created_at: None,
        last_seen_at: None,
        connected_at: None,
        project_count: 0,
        harnesses: Vec::new(),
        active_cooldowns: Vec::new(),
        pool_cooldowns: BTreeMap::new(),
        model_visibility: None,
        terminal: None,
    }
}

fn sample_snapshot(project_id: &str) -> NodeRuntimeSnapshot {
    NodeRuntimeSnapshot {
        projects: vec![NodeProjectSnapshot {
            id: project_id.to_string(),
            name: "demo-app".to_string(),
            root: "/home/win/code/demo-app".to_string(),
            pinned: Some(true),
            initialized: true,
            is_git_repo: true,
            open_count: 1,
            attention_count: 1,
            running_count: 0,
            open_tasks: None,
        }],
        ..Default::default()
    }
}

#[test]
fn node_registry_and_scoped_project_ids_parity() {
    // 1. Scoped project IDs
    assert_eq!(
        format_scoped_project_id(LOCAL_NODE_ID, "workbench-1234abcd"),
        "workbench-1234abcd"
    );
    let parsed_local = parse_scoped_project_id("workbench-1234abcd");
    assert_eq!(parsed_local.node_id, LOCAL_NODE_ID);
    assert_eq!(parsed_local.local_project_id, "workbench-1234abcd");
    assert!(!parsed_local.is_remote);

    let parsed_general = parse_scoped_project_id("__general__");
    assert_eq!(parsed_general.node_id, LOCAL_NODE_ID);
    assert_eq!(parsed_general.local_project_id, "__general__");
    assert!(!parsed_general.is_remote);

    let scoped = format_scoped_project_id("wsl", "demo-app-99aa11bb");
    assert_eq!(scoped, "wsl::demo-app-99aa11bb");
    let parsed_remote = parse_scoped_project_id(&scoped);
    assert_eq!(parsed_remote.node_id, "wsl");
    assert_eq!(parsed_remote.local_project_id, "demo-app-99aa11bb");
    assert!(parsed_remote.is_remote);

    // Edge cases: empty nodeId, empty localProjectId, or local::foo stay non-remote
    assert!(!parse_scoped_project_id("::demo").is_remote);
    assert!(!parse_scoped_project_id("wsl::").is_remote);
    assert!(!parse_scoped_project_id("local::demo").is_remote);

    // 2. Node ID normalization & reserved rejection
    assert_eq!(normalize_node_id("WSL-Dev").unwrap(), "wsl-dev");
    assert_eq!(normalize_node_id("  My_Box.01  ").unwrap(), "my-box-01");
    assert!(normalize_node_id("local").is_err());
    assert!(normalize_node_id("!!!").is_err());

    // 3. Create, verify, cache, rotate, remove with 0600 permissions
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path();

    let created = create_registered_node("wsl", Some("Windows WSL"), Some(hub_dir)).unwrap();
    assert_eq!(created.node.id, "wsl");
    assert_eq!(created.node.name, "Windows WSL");
    assert!(created.token.starts_with("mgsn_"));
    assert!(created.node.token_hash.starts_with("scrypt$"));

    // Duplicate enrollment fails with Conflict
    let dup_err = create_registered_node("wsl", Some("Dup"), Some(hub_dir)).unwrap_err();
    assert_eq!(dup_err.code, MangosteenErrorCode::Conflict);

    let reg_path = nodes_registry_path(Some(hub_dir));
    #[cfg(unix)]
    {
        let mode = fs::metadata(&reg_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Plaintext token MUST NEVER appear on disk
    let raw_disk = fs::read_to_string(&reg_path).unwrap();
    assert!(!raw_disk.contains(&created.token));

    assert_eq!(
        verify_registered_node_token("wsl", &created.token, Some(hub_dir))
            .unwrap()
            .id,
        "wsl"
    );
    assert!(verify_registered_node_token("wsl", "wrong-token", Some(hub_dir)).is_none());
    assert!(verify_registered_node_token("unknown", &created.token, Some(hub_dir)).is_none());

    update_registered_node_cache(
        "wsl",
        &NodeCacheUpdate {
            last_seen_at: Some(1_700_000_000_000),
            meta: Some(StoredNodeMeta {
                platform: Some("linux".to_string()),
                arch: Some("x64".to_string()),
                hostname: Some("win-wsl".to_string()),
                version: Some("7.0.0".to_string()),
                commit: None,
                runtime_id: Some("11111111-2222-4333-8444-555555555555".to_string()),
                protocol_version: Some(1),
                capabilities: Some(vec![
                    "runtime-id".to_string(),
                    "attached-runtime".to_string(),
                    "scope-local".to_string(),
                ]),
            }),
            projects: Some(vec![NodeProjectSnapshot {
                id: "demo-11223344".to_string(),
                name: "demo".to_string(),
                root: "/home/dev/demo".to_string(),
                pinned: None,
                initialized: true,
                is_git_repo: true,
                open_count: 2,
                attention_count: 1,
                running_count: 0,
                open_tasks: None,
            }]),
        },
        Some(hub_dir),
    )
    .unwrap();

    let listed = list_registered_nodes(Some(hub_dir)).unwrap();
    assert_eq!(listed.len(), 1);
    let rec = &listed[0];
    assert_eq!(rec.cached_projects.as_ref().unwrap()[0].id, "demo-11223344");
    let meta = rec.last_meta.as_ref().unwrap();
    assert_eq!(meta.hostname.as_deref(), Some("win-wsl"));
    assert_eq!(
        meta.runtime_id.as_deref(),
        Some("11111111-2222-4333-8444-555555555555")
    );
    assert_eq!(meta.protocol_version, Some(1));
    assert_eq!(
        meta.capabilities.as_deref(),
        Some(
            [
                "runtime-id".to_string(),
                "attached-runtime".to_string(),
                "scope-local".to_string(),
            ]
            .as_slice()
        )
    );

    let rotated = rotate_registered_node_token("wsl", Some(hub_dir)).unwrap();
    assert_ne!(rotated.token, created.token);
    assert!(verify_registered_node_token("wsl", &created.token, Some(hub_dir)).is_none());
    assert_eq!(
        verify_registered_node_token("wsl", &rotated.token, Some(hub_dir))
            .unwrap()
            .id,
        "wsl"
    );

    remove_registered_node("wsl", Some(hub_dir)).unwrap();
    assert!(list_registered_nodes(Some(hub_dir)).unwrap().is_empty());

    // 4. Client config persistence with 0600 permissions
    let written = write_node_client_config(
        "http://192.168.1.10:4318/extra/path",
        "WSL",
        "mgsn_secret123",
        Some(hub_dir),
    )
    .unwrap();
    assert_eq!(written.hub_url, "http://192.168.1.10:4318");
    assert_eq!(written.node_id, "wsl");

    let cfg_path = node_client_config_path(Some(hub_dir));
    assert!(cfg_path.is_file());
    #[cfg(unix)]
    {
        let mode = fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    let loaded = read_node_client_config(Some(hub_dir)).unwrap().unwrap();
    assert_eq!(loaded.hub_url, "http://192.168.1.10:4318");
    assert_eq!(loaded.node_id, "wsl");
    assert_eq!(loaded.token, "mgsn_secret123");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn full_tunnel_multiplexing_streaming_events_terminal_promote_and_rotation() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().to_path_buf();

    let created = create_registered_node("wsl", Some("Windows WSL"), Some(&hub_dir)).unwrap();
    let events_seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let events_sink = Arc::clone(&events_seen);

    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    srv_opts.local_runtime_id = Some("local-hub-uuid-0001".to_string());
    srv_opts.capabilities = Some(vec![
        "runtime-id".to_string(),
        "attached-runtime".to_string(),
        "scope-local".to_string(),
    ]);
    srv_opts.on_node_event = Some(Arc::new(move |_node_id, ev| {
        events_sink.lock().unwrap().push(ev);
    }));

    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;

    // 1. Invalid token on /ws/node MUST return 401
    let http_client = reqwest::Client::builder().no_proxy().build().unwrap();
    let bad_res = http_client
        .get(format!("{hub_url}/ws/node"))
        .header("Authorization", "Bearer invalid-token")
        .header("X-Mangosteen-Node-Id", "wsl")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_res.status().as_u16(), 401);

    // 2. Connect real NodeTunnelClient with rich HTTP, streaming, multipart, and terminal handlers
    type StagedUploads = Arc<Mutex<Vec<(String, Vec<u8>)>>>;
    let staged_uploads: StagedUploads = Arc::new(Mutex::new(Vec::new()));
    let uploads_ref = Arc::clone(&staged_uploads);
    let stream_aborted_chunks = Arc::new(AtomicUsize::new(0));
    let stream_chunks_ref = Arc::clone(&stream_aborted_chunks);
    let terminal_inputs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let term_in_ref = Arc::clone(&terminal_inputs);

    let client = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "wsl".to_string(),
        token: created.token.clone(),
        version: "7.5.0".to_string(),
        commit: Some("abc1234".to_string()),
        runtime_id: Some("wsl-runtime-uuid-1111".to_string()),
        protocol_version: Some(1),
        capabilities: Some(vec!["runtime-id".to_string(), "scope-local".to_string()]),
        base_reconnect_ms: Some(80),
        max_reconnect_ms: Some(200),
        get_snapshot: Arc::new(|| sample_snapshot("demo-app-11223344")),
        handle_http: Arc::new(move |req: TunnelHttpRequest, ctx: NodeHttpContext| {
            let uploads = Arc::clone(&uploads_ref);
            let chunks_counter = Arc::clone(&stream_chunks_ref);
            Box::pin(async move {
                match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/echo-headers") => {
                        let headers_json: Vec<Value> =
                            req.headers.iter().map(|(k, v)| json!([k, v])).collect();
                        TunnelHttpResponse::from_json(
                            200,
                            &json!({
                                "isLocal": ctx.is_local,
                                "headers": headers_json,
                            }),
                        )
                    }
                    ("POST", "/api/binary-echo") => {
                        let body = req.body.collect_bytes().await.unwrap();
                        TunnelHttpResponse::from_bytes(
                            200,
                            vec![
                                (
                                    "content-type".to_string(),
                                    "application/octet-stream".to_string(),
                                ),
                                ("x-echo-len".to_string(), body.len().to_string()),
                                ("set-cookie".to_string(), "must_be_stripped=1".to_string()),
                            ],
                            body,
                        )
                    }
                    ("GET", "/api/sse-stream") => {
                        let (tx, rx) = mpsc::channel(8);
                        tokio::spawn(async move {
                            for i in 0..50 {
                                if tx
                                    .send(Ok(format!("data: chunk-{i}\n\n").into_bytes()))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                                chunks_counter.fetch_add(1, Ordering::SeqCst);
                                tokio::time::sleep(Duration::from_millis(15)).await;
                            }
                        });
                        TunnelHttpResponse::from_stream(
                            200,
                            vec![("content-type".to_string(), "text/event-stream".to_string())],
                            rx,
                        )
                    }
                    ("GET", "/api/slow") => {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        TunnelHttpResponse::from_text(200, "too-late")
                    }
                    ("GET", "/api/no-content") => TunnelHttpResponse::empty(204),
                    ("GET", "/api/not-modified") => TunnelHttpResponse::empty(304),
                    ("GET", "/api/missing") => TunnelHttpResponse::from_json(
                        404,
                        &json!({
                            "error": {
                                "code": "not_found",
                                "message": "remote item missing",
                                "details": { "item": "x1" }
                            }
                        }),
                    ),
                    ("POST", "/api/uploads") => {
                        let ct = req.get_header("content-type").unwrap_or("").to_string();
                        let body = req.body.collect_bytes().await.unwrap();
                        uploads.lock().unwrap().push((ct, body));
                        TunnelHttpResponse::from_json(
                            201,
                            &json!({
                                "attachments": [
                                    { "id": "ATT-wsl-001" },
                                    { "id": "ATT-wsl-002" }
                                ]
                            }),
                        )
                    }
                    ("POST", "/api/tasks/import-promoted") => {
                        let body: Value =
                            serde_json::from_slice(&req.body.collect_bytes().await.unwrap())
                                .unwrap();
                        TunnelHttpResponse::from_json(
                            201,
                            &json!({
                                "detail": { "state": { "id": "task-wslprom01", "title": body["title"] } },
                                "copiedPlan": true
                            }),
                        )
                    }
                    _ => TunnelHttpResponse::from_text(404, "not found"),
                }
            })
        }),
        handle_preview_http: None,
        open_terminal: Some(Arc::new(move |term_id, _cursor, callbacks| {
            if term_id != "term-wsl-1" {
                return None;
            }
            (callbacks.on_message)(
                json!({ "type": "replay", "data": "wsl-prompt$ ", "cursor": 12 }).to_string(),
            );
            let inputs = Arc::clone(&term_in_ref);
            let on_msg = Arc::clone(&callbacks.on_message);
            Some(NodeTerminalStreamHandle {
                write: Arc::new(move |msg: String| {
                    inputs.lock().unwrap().push(msg.clone());
                    on_msg(json!({ "type": "output", "data": format!("echo:{msg}") }).to_string());
                }),
                write_binary: None,
                close: Arc::new(|| {}),
            })
        })),
        open_preview_ws: None,
        on_status_change: None,
    });

    client.start();
    client
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    assert!(tunnel_server.is_node_online("wsl"));
    assert_eq!(
        tunnel_server.list_online_node_ids(),
        vec!["wsl".to_string()]
    );

    let summaries = tunnel_server
        .list_node_summaries(sample_local_summary(Some("local-hub-uuid-0001")))
        .unwrap();
    assert_eq!(summaries.len(), 2);
    assert_eq!(summaries[1].id, "wsl");
    assert!(summaries[1].online);
    assert_eq!(
        summaries[1].runtime_id.as_deref(),
        Some("wsl-runtime-uuid-1111")
    );

    let remote_projects = tunnel_server.list_remote_projects().unwrap();
    assert_eq!(remote_projects.len(), 1);
    assert_eq!(remote_projects[0].project.id, "wsl::demo-app-11223344");
    assert!(remote_projects[0].node_online);

    // 3. Verify header stripping & locality forwarding on API proxy
    let req = TunnelHttpRequest::new("GET", "/api/echo-headers")
        .with_header("Authorization", "Bearer secret-hub")
        .with_header("Cookie", "mgs_session=secret")
        .with_header("Origin", "http://127.0.0.1:4318")
        .with_header("X-Mangosteen-Node", "wsl")
        .with_header("X-Custom-Pass", "kept");
    let res = tunnel_server
        .proxy_http(
            "wsl",
            req,
            "/api/echo-headers",
            ProxyHttpOptions {
                is_local: false,
                strip_node_header: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(res.status, 200);
    let echo: Value = res.json().await.unwrap();
    assert_eq!(echo["isLocal"], false);
    let hdr_str = echo["headers"].to_string().to_ascii_lowercase();
    assert!(hdr_str.contains("x-custom-pass"));
    assert!(!hdr_str.contains("authorization"));
    assert!(!hdr_str.contains("cookie"));
    assert!(!hdr_str.contains("origin"));
    assert!(!hdr_str.contains("x-mangosteen-node"));

    // 4. Large multi-chunk binary request & response (> 200 KiB across multiple 64 KiB chunks)
    //    Also confirms Set-Cookie is stripped on API proxy responses.
    let big_payload: Vec<u8> = (0..(210 * 1024)).map(|i| (i % 251) as u8).collect();
    let bin_req = TunnelHttpRequest::new("POST", "/api/binary-echo")
        .with_header("content-type", "application/octet-stream")
        .with_bytes_body(big_payload.clone());
    let bin_res = tunnel_server
        .proxy_http(
            "wsl",
            bin_req,
            "/api/binary-echo",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(bin_res.status, 200);
    assert_eq!(
        bin_res.get_header("x-echo-len"),
        Some(big_payload.len().to_string().as_str())
    );
    assert!(bin_res.get_header("set-cookie").is_none());
    let echoed_bytes = bin_res.bytes().await.unwrap();
    assert_eq!(echoed_bytes, big_payload);

    // 5. Bodyless 204 and 304 responses
    let r204 = tunnel_server
        .proxy_http(
            "wsl",
            TunnelHttpRequest::new("GET", "/api/no-content"),
            "/api/no-content",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r204.status, 204);
    assert!(r204.bytes().await.unwrap().is_empty());

    let r304 = tunnel_server
        .proxy_http(
            "wsl",
            TunnelHttpRequest::new("GET", "/api/not-modified"),
            "/api/not-modified",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(r304.status, 304);
    assert!(r304.bytes().await.unwrap().is_empty());

    // 6. Streaming SSE + early consumer drop sends http_req_abort
    let sse_res = tunnel_server
        .proxy_http(
            "wsl",
            TunnelHttpRequest::new("GET", "/api/sse-stream"),
            "/api/sse-stream",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(sse_res.status, 200);
    if let TunnelHttpBody::Stream(mut rx) = sse_res.body {
        let first = rx.recv().await.unwrap().unwrap();
        assert_eq!(String::from_utf8_lossy(&first), "data: chunk-0\n\n");
        let second = rx.recv().await.unwrap().unwrap();
        assert_eq!(String::from_utf8_lossy(&second), "data: chunk-1\n\n");
        drop(rx); // Triggers http_req_abort cleanly
    } else {
        panic!("expected streaming body");
    }

    // 7. Request timeout -> NodeUnreachable
    let timeout_err = tunnel_server
        .proxy_http(
            "wsl",
            TunnelHttpRequest::new("GET", "/api/slow"),
            "/api/slow",
            ProxyHttpOptions {
                timeout_ms: Some(80),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(timeout_err.code, MangosteenErrorCode::NodeUnreachable);

    // 8. request_json maps structured remote error codes + details
    let not_found_err = tunnel_server
        .request_json::<Value>("wsl", "GET", "/api/missing", None, None)
        .await
        .unwrap_err();
    assert_eq!(not_found_err.code, MangosteenErrorCode::NotFound);
    assert_eq!(not_found_err.message, "remote item missing");
    assert_eq!(
        not_found_err.details.as_ref().unwrap().get("item"),
        Some(&json!("x1"))
    );

    // 9. Event scoping + synchronous elicitation/run cache updates
    client.send_event(json!({
        "type": "task.updated",
        "projectId": "demo-app-11223344",
        "taskId": "task-wsl001"
    }));
    client.send_event(json!({
        "type": "elicitation.pending",
        "projectId": "demo-app-11223344",
        "item": {
            "elicitationId": "el-wsl-instant-1",
            "runId": "run-wsl-9",
            "root": "/home/win/code/demo-app",
            "taskId": "task-wsl001",
            "action": "turn",
            "harness": "codex",
            "message": "是否继续部署？",
            "fields": [],
            "requestedAt": 1700000000000i64
        }
    }));
    client.send_event(json!({
        "type": "run.started",
        "projectId": "demo-app-11223344",
        "run": NodeLiveRunSnapshot {
            id: "run-wsl-9".to_string(),
            task_id: "task-wsl001".to_string(),
            root: "/home/win/code/demo-app".to_string(),
            project_id: Some("demo-app-11223344".to_string()),
            action: "turn".to_string(),
            harness: "codex".to_string(),
            model: "gpt-5.2-codex".to_string(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: None,
            status: NodeLiveRunStatus::Running,
            started_at: 1_700_000_000_000,
            ended_at: None,
            exit_code: None,
            duration_ms: 0,
            capabilities: None,
            waiting_elicitation_count: 1,
        }
    }));

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        tunnel_server
            .find_node_for_elicitation("el-wsl-instant-1")
            .as_deref(),
        Some("wsl")
    );
    assert_eq!(
        tunnel_server.find_node_for_run("run-wsl-9").as_deref(),
        Some("wsl")
    );
    let pending_elicits = tunnel_server.list_remote_pending_elicitations();
    assert_eq!(pending_elicits.len(), 1);
    assert_eq!(
        pending_elicits[0].item.project_id.as_deref(),
        Some("wsl::demo-app-11223344")
    );
    let active_runs = tunnel_server.list_remote_active_runs();
    assert_eq!(active_runs.len(), 1);
    assert_eq!(
        active_runs[0].run.project_id.as_deref(),
        Some("wsl::demo-app-11223344")
    );
    {
        let evs = events_seen.lock().unwrap();
        assert!(evs.iter().any(|e| {
            e.get("type") == Some(&json!("task.updated"))
                && e.get("projectId") == Some(&json!("wsl::demo-app-11223344"))
                && e.get("nodeId") == Some(&json!("wsl"))
        }));
    }

    // 10. Multiplexed terminal stream
    let (term_msg_tx, mut term_msg_rx) = mpsc::unbounded_channel::<String>();
    let term_handle = tunnel_server
        .open_terminal_stream(
            "wsl",
            "term-wsl-1",
            None,
            TunnelStreamCallbacks {
                on_open: None,
                on_message: Arc::new(move |text| {
                    let _ = term_msg_tx.send(text);
                }),
                on_binary: None,
                on_close: Arc::new(|_, _| {}),
            },
        )
        .unwrap();
    let replay = tokio::time::timeout(Duration::from_secs(2), term_msg_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(replay.contains("wsl-prompt$ "));
    term_handle.send(json!({ "type": "input", "data": "ls\n" }).to_string());
    let echo = tokio::time::timeout(Duration::from_secs(2), term_msg_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(echo.contains("echo:"));
    term_handle.close(Some(1000), Some("done".to_string()));
    assert!(!terminal_inputs.lock().unwrap().is_empty());

    // 11. Concrete RemotePromoteBridge adapter
    let bridge = tunnel_server.promote_bridge();
    assert!(bridge.is_node_online("wsl"));
    let bridge_projects = bridge.list_remote_projects();
    assert_eq!(bridge_projects.len(), 1);
    assert_eq!(bridge_projects[0].id, "wsl::demo-app-11223344");
    let uploaded = bridge
        .upload_attachments(
            "wsl",
            vec![
                RemoteUploadFile {
                    name: "diagram.txt".to_string(),
                    mime_type: "text/plain".to_string(),
                    bytes: b"arch-diagram-bytes".to_vec(),
                },
                RemoteUploadFile {
                    name: "spec.md".to_string(),
                    mime_type: "text/markdown".to_string(),
                    bytes: b"# Spec".to_vec(),
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(uploaded.len(), 2);
    assert_eq!(uploaded[0].id, "ATT-wsl-001");
    {
        let recorded = staged_uploads.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0].0.starts_with("multipart/form-data; boundary="));
        let body_str = String::from_utf8_lossy(&recorded[0].1);
        assert!(body_str.contains("filename=\"diagram.txt\""));
        assert!(body_str.contains("arch-diagram-bytes"));
        assert!(body_str.contains("filename=\"spec.md\""));
    }
    let promoted = bridge
        .request_json(
            "wsl",
            "POST",
            "/api/tasks/import-promoted",
            json!({ "title": "跨设备实施任务", "planMarkdown": "# 计划" }),
        )
        .await
        .unwrap();
    assert_eq!(promoted["detail"]["state"]["id"], "task-wslprom01");

    // 12. Rotating token out-of-band on disk revokes live session automatically!
    rotate_registered_node_token("wsl", Some(&hub_dir)).unwrap();
    let mut went_offline = false;
    for _ in 0..30 {
        if !tunnel_server.is_node_online("wsl") {
            went_offline = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        went_offline,
        "rotating token on disk must revoke active tunnel session"
    );

    // Cached project stays visible with node_online = false; proxying returns NodeOffline
    let offline_projects = tunnel_server.list_remote_projects().unwrap();
    assert_eq!(offline_projects.len(), 1);
    assert!(!offline_projects[0].node_online);

    let offline_err = tunnel_server
        .proxy_http(
            "wsl",
            TunnelHttpRequest::new("GET", "/api/tasks"),
            "/api/tasks",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(offline_err.code, MangosteenErrorCode::NodeOffline);

    client.stop();
    tunnel_server.stop();
    server_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnect_auto_reconnect_and_replacement_4001() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().to_path_buf();
    let reg = create_registered_node("box-1", Some("Box One"), Some(&hub_dir)).unwrap();

    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;

    // 1. Connect client A and verify it handles requests
    let client_a = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "box-1".to_string(),
        token: reg.token.clone(),
        version: "7.5.0".to_string(),
        commit: None,
        runtime_id: None,
        protocol_version: Some(1),
        capabilities: None,
        base_reconnect_ms: Some(40),
        max_reconnect_ms: Some(100),
        get_snapshot: Arc::new(|| sample_snapshot("proj-a")),
        handle_http: Arc::new(|_, _| {
            Box::pin(async { TunnelHttpResponse::from_text(200, "from-a") })
        }),
        handle_preview_http: None,
        open_terminal: None,
        open_preview_ws: None,
        on_status_change: None,
    });
    client_a.start();
    client_a
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    // 2. Server-side disconnect triggers automatic client reconnect!
    tunnel_server.disconnect_node("box-1", Some("maintenance"));
    assert!(!tunnel_server.is_node_online("box-1"));
    let mut reconnected = false;
    for _ in 0..150 {
        if tunnel_server.is_node_online("box-1") {
            reconnected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        reconnected,
        "client must automatically reconnect after disconnect"
    );

    // 3. Replacement: raw WebSocket B connecting with same nodeId closes old socket with 4001
    client_a.stop();
    tokio::time::sleep(Duration::from_millis(60)).await;

    let ws_url = format!("{}/ws/node", hub_url.replace("http://", "ws://"));
    let make_req = || {
        let mut r = ws_url.as_str().into_client_request().unwrap();
        r.headers_mut().insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", reg.token)).unwrap(),
        );
        r.headers_mut().insert(
            HeaderName::from_static("x-mangosteen-node-id"),
            HeaderValue::from_static("box-1"),
        );
        r
    };

    let (mut ws_first, _) = connect_async(make_req()).await.unwrap();
    ws_first
        .send(TungMsg::Text(
            json!({
                "type": "hello",
                "protocolVersion": 1,
                "nodeId": "box-1",
                "version": "7.5.0",
                "platform": "linux",
                "arch": "x64",
                "hostname": "h1",
                "snapshot": sample_snapshot("p1")
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    // Consume hello_ack
    let ack = ws_first.next().await.unwrap().unwrap();
    assert!(ack.to_text().unwrap().contains("hello_ack"));

    // Connect second socket for same nodeId -> first socket receives close code 4001!
    let (mut ws_second, _) = connect_async(make_req()).await.unwrap();
    let mut got_4001 = false;
    for _ in 0..10 {
        match tokio::time::timeout(Duration::from_secs(5), ws_first.next()).await {
            Ok(Some(Ok(TungMsg::Close(Some(cf))))) => {
                assert_eq!(u16::from(cf.code), 4001);
                got_4001 = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(got_4001, "replaced connection must receive close code 4001");

    let _ = ws_second.close(None).await;
    tunnel_server.stop();
    server_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn heartbeat_timeout_closes_idle_node_with_4008() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().to_path_buf();
    let reg = create_registered_node("idle-box", Some("Idle Box"), Some(&hub_dir)).unwrap();

    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    srv_opts.heartbeat_ms = Some(60);
    srv_opts.heartbeat_timeout_ms = Some(180);
    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;

    let ws_url = format!("{}/ws/node", hub_url.replace("http://", "ws://"));
    let mut req = ws_url.as_str().into_client_request().unwrap();
    req.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", reg.token)).unwrap(),
    );
    req.headers_mut().insert(
        HeaderName::from_static("x-mangosteen-node-id"),
        HeaderValue::from_static("idle-box"),
    );

    let (mut ws, _) = connect_async(req).await.unwrap();
    // Do NOT respond to pings -> heartbeat timeout must close with 4008!
    let mut got_4008 = false;
    for _ in 0..20 {
        match tokio::time::timeout(Duration::from_secs(3), ws.next()).await {
            Ok(Some(Ok(TungMsg::Close(Some(cf))))) => {
                assert_eq!(u16::from(cf.code), 4008);
                got_4008 = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(
        got_4008,
        "idle connection must receive heartbeat timeout close 4008"
    );

    tunnel_server.stop();
    server_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mixed_version_handshakes_and_duplicate_runtime_id_warnings() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().to_path_buf();

    let local_runtime_id = "00000000-1111-4222-8333-444444444444";
    let warnings: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let warn_sink = Arc::clone(&warnings);

    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    srv_opts.local_runtime_id = Some(local_runtime_id.to_string());
    srv_opts.capabilities = Some(vec![
        "runtime-id".to_string(),
        "attached-runtime".to_string(),
        "scope-local".to_string(),
    ]);
    srv_opts.on_warning = Some(Arc::new(move |msg| {
        warn_sink.lock().unwrap().push(msg);
    }));

    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;
    let ws_url = format!("{}/ws/node", hub_url.replace("http://", "ws://"));

    let legacy_reg = create_registered_node("legacy-node", Some("Legacy"), Some(&hub_dir)).unwrap();
    let dup_a = create_registered_node("wsl-a", Some("WSL A"), Some(&hub_dir)).unwrap();
    let dup_b = create_registered_node("wsl-b", Some("WSL B"), Some(&hub_dir)).unwrap();
    let self_dup = create_registered_node("self-clone", Some("Clone"), Some(&hub_dir)).unwrap();
    let bad_proto = create_registered_node("future-v99", Some("Future"), Some(&hub_dir)).unwrap();

    // 1. Legacy headless node omitting protocolVersion, runtimeId, capabilities connects cleanly
    let mut legacy_req = ws_url.as_str().into_client_request().unwrap();
    legacy_req.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", legacy_reg.token)).unwrap(),
    );
    legacy_req.headers_mut().insert(
        HeaderName::from_static("x-mangosteen-node-id"),
        HeaderValue::from_static("legacy-node"),
    );
    let (mut legacy_ws, _) = connect_async(legacy_req).await.unwrap();
    legacy_ws
        .send(TungMsg::Text(
            json!({
                "type": "hello",
                "nodeId": "legacy-node",
                "version": "6.9.0",
                "platform": "linux",
                "arch": "x64",
                "hostname": "legacy-host",
                "snapshot": sample_snapshot("legacy-proj")
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack_text = legacy_ws
        .next()
        .await
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    let ack_json: Value = serde_json::from_str(ack_text.as_str()).unwrap();
    assert_eq!(ack_json["type"], "hello_ack");
    assert_eq!(ack_json["protocolVersion"], 1);
    assert_eq!(ack_json["hubRuntimeId"], local_runtime_id);

    // 2. Incompatible protocolVersion (99) is closed with 4026
    let mut bad_req = ws_url.as_str().into_client_request().unwrap();
    bad_req.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", bad_proto.token)).unwrap(),
    );
    bad_req.headers_mut().insert(
        HeaderName::from_static("x-mangosteen-node-id"),
        HeaderValue::from_static("future-v99"),
    );
    let (mut bad_ws, _) = connect_async(bad_req).await.unwrap();
    bad_ws
        .send(TungMsg::Text(
            json!({
                "type": "hello",
                "protocolVersion": 99,
                "nodeId": "future-v99",
                "version": "99.0.0",
                "platform": "linux",
                "arch": "x64",
                "hostname": "future-host",
                "snapshot": NodeRuntimeSnapshot::default()
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let close_msg = bad_ws.next().await.unwrap().unwrap();
    match close_msg {
        TungMsg::Close(Some(cf)) => assert_eq!(u16::from(cf.code), 4026),
        other => panic!("expected 4026 close frame, got {other:?}"),
    }

    // 3. Two nodes sharing runtimeId + unknown future capability & one node matching local Hub runtimeId
    let shared_rid = "11111111-2222-4333-8444-555555555555";
    let client_a = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "wsl-a".to_string(),
        token: dup_a.token,
        version: "7.5.0".to_string(),
        commit: None,
        runtime_id: Some(shared_rid.to_string()),
        protocol_version: Some(1),
        capabilities: Some(vec![
            "runtime-id".to_string(),
            "future-unknown-cap-v9".to_string(),
        ]),
        base_reconnect_ms: Some(100),
        max_reconnect_ms: Some(200),
        get_snapshot: Arc::new(|| sample_snapshot("demo-1111")),
        handle_http: Arc::new(|_, _| Box::pin(async { TunnelHttpResponse::from_text(200, "ok") })),
        handle_preview_http: None,
        open_terminal: None,
        open_preview_ws: None,
        on_status_change: None,
    });
    client_a.start();
    client_a
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    let client_b = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "wsl-b".to_string(),
        token: dup_b.token,
        version: "7.5.0".to_string(),
        commit: None,
        runtime_id: Some(shared_rid.to_string()),
        protocol_version: Some(1),
        capabilities: Some(vec!["runtime-id".to_string()]),
        base_reconnect_ms: Some(100),
        max_reconnect_ms: Some(200),
        get_snapshot: Arc::new(|| sample_snapshot("demo-1111")),
        handle_http: Arc::new(|_, _| Box::pin(async { TunnelHttpResponse::from_text(200, "ok") })),
        handle_preview_http: None,
        open_terminal: None,
        open_preview_ws: None,
        on_status_change: None,
    });
    client_b.start();
    client_b
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    let client_self = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "self-clone".to_string(),
        token: self_dup.token,
        version: "7.5.0".to_string(),
        commit: None,
        runtime_id: Some(local_runtime_id.to_string()),
        protocol_version: Some(1),
        capabilities: Some(vec!["runtime-id".to_string()]),
        base_reconnect_ms: Some(100),
        max_reconnect_ms: Some(200),
        get_snapshot: Arc::new(NodeRuntimeSnapshot::default),
        handle_http: Arc::new(|_, _| Box::pin(async { TunnelHttpResponse::from_text(200, "ok") })),
        handle_preview_http: None,
        open_terminal: None,
        open_preview_ws: None,
        on_status_change: None,
    });
    client_self.start();
    client_self
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    {
        let warns = warnings.lock().unwrap();
        assert!(
            warns
                .iter()
                .any(|w| w.contains(shared_rid) && w.contains("wsl-b"))
        );
        assert!(
            warns
                .iter()
                .any(|w| w.contains(local_runtime_id) && w.contains("self-clone"))
        );
    }

    let summaries = tunnel_server
        .list_node_summaries(sample_local_summary(Some(local_runtime_id)))
        .unwrap();
    let find_summary = |id: &str| summaries.iter().find(|n| n.id == id).unwrap().clone();
    assert_eq!(find_summary("local").duplicate_runtime_warning, Some(true));
    assert_eq!(
        find_summary("self-clone").duplicate_runtime_warning,
        Some(true)
    );
    assert_eq!(find_summary("wsl-a").duplicate_runtime_warning, Some(true));
    assert_eq!(find_summary("wsl-b").duplicate_runtime_warning, Some(true));
    assert!(
        find_summary("wsl-a")
            .capabilities
            .as_ref()
            .unwrap()
            .contains(&"future-unknown-cap-v9".to_string())
    );
    assert_eq!(find_summary("legacy-node").runtime_id, None);
    assert_eq!(find_summary("legacy-node").duplicate_runtime_warning, None);

    // Projects MUST NEVER be deduplicated across duplicate runtimeId nodes
    let projects = tunnel_server.list_remote_projects().unwrap();
    assert!(projects.iter().any(|p| {
        p.project.id == "wsl-a::demo-1111" && p.runtime_id.as_deref() == Some(shared_rid)
    }));
    assert!(projects.iter().any(|p| {
        p.project.id == "wsl-b::demo-1111" && p.runtime_id.as_deref() == Some(shared_rid)
    }));
    assert!(
        projects
            .iter()
            .any(|p| { p.project.id == "legacy-node::legacy-proj" && p.runtime_id.is_none() })
    );

    // After wsl-a disconnects, cached project retains runtimeId and duplicate warning persists
    client_a.stop();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let after = tunnel_server
        .list_node_summaries(sample_local_summary(Some(local_runtime_id)))
        .unwrap();
    let a_after = after.iter().find(|n| n.id == "wsl-a").unwrap();
    assert!(!a_after.online);
    assert_eq!(a_after.runtime_id.as_deref(), Some(shared_rid));
    assert_eq!(a_after.duplicate_runtime_warning, Some(true));

    client_b.stop();
    client_self.stop();
    let _ = legacy_ws.close(None).await;
    tunnel_server.stop();
    server_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_preview_proxy_http_cookies_auth_cors_and_ws_hmr_parity() {
    assert_eq!(normalize_ws_close_code(None), 1000);
    assert_eq!(normalize_ws_close_code(Some(1000)), 1000);
    assert_eq!(normalize_ws_close_code(Some(1001)), 1001);
    assert_eq!(normalize_ws_close_code(Some(1005)), 1011);
    assert_eq!(normalize_ws_close_code(Some(1006)), 1011);
    assert_eq!(normalize_ws_close_code(Some(1015)), 1011);
    assert_eq!(normalize_ws_close_code(Some(4003)), 4003);

    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().to_path_buf();
    let reg = create_registered_node("wsl", Some("WSL"), Some(&hub_dir)).unwrap();

    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;

    let client = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: hub_url.clone(),
        node_id: "wsl".to_string(),
        token: reg.token.clone(),
        version: "7.5.0".to_string(),
        commit: None,
        runtime_id: None,
        protocol_version: Some(1),
        capabilities: None,
        base_reconnect_ms: Some(100),
        max_reconnect_ms: Some(200),
        get_snapshot: Arc::new(|| sample_snapshot("demo-1")),
        handle_http: Arc::new(|_, _| Box::pin(async { TunnelHttpResponse::from_text(200, "ok") })),
        handle_preview_http: Some(Arc::new(|port, req, req_path, _task_id| {
            Box::pin(async move {
                if port != 5173 {
                    return TunnelHttpResponse::from_text(502, "Not Running");
                }
                if req_path == "/no-content" {
                    return TunnelHttpResponse::empty(204);
                }
                if req_path == "/not-modified" {
                    return TunnelHttpResponse::empty(304);
                }
                let cookie = req.get_header("cookie").unwrap_or("").to_string();
                let auth = req.get_header("authorization").unwrap_or("").to_string();
                let body = format!(
                    "preview-ok:{}:{}:cookie={}:auth={}",
                    req.method, req_path, cookie, auth
                );
                TunnelHttpResponse::from_bytes(
                    200,
                    vec![
                        (
                            "content-type".to_string(),
                            "text/plain; charset=utf-8".to_string(),
                        ),
                        (
                            "set-cookie".to_string(),
                            "sid=preview123; Path=/".to_string(),
                        ),
                        (
                            "set-cookie".to_string(),
                            "mgs_session=spoofed; Path=/".to_string(),
                        ),
                    ],
                    body.into_bytes(),
                )
            })
        })),
        open_terminal: None,
        open_preview_ws: Some(Arc::new(
            |port, req_path, protocols, callbacks, _task_id| {
                if port != 5173 {
                    return None;
                }
                let chosen = protocols
                    .as_ref()
                    .and_then(|p| p.iter().find(|s| s.as_str() == "vite-hmr").cloned());
                (callbacks.on_open)(chosen);
                (callbacks.on_message)(format!("hmr-connected:{req_path}"));

                let on_msg = Arc::clone(&callbacks.on_message);
                let on_bin = Arc::clone(&callbacks.on_binary);
                let on_close = Arc::clone(&callbacks.on_close);
                Some(NodeTerminalStreamHandle {
                    write: Arc::new(move |msg: String| {
                        if msg == "close-1006" {
                            on_close(Some(1006), Some("abnormal".to_string()));
                            return;
                        }
                        if msg.is_empty() {
                            on_msg(String::new());
                        } else {
                            on_msg(format!("hmr-echo:{msg}"));
                        }
                    }),
                    write_binary: Some(Arc::new(move |bytes: Vec<u8>| {
                        let mut out = b"bin:".to_vec();
                        out.extend_from_slice(&bytes);
                        on_bin(out);
                    })),
                    close: Arc::new(|| {}),
                })
            },
        )),
        on_status_change: None,
    });
    client.start();
    client
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();

    let allow_auth = Arc::new(AtomicBool::new(false));
    let allow_ref = Arc::clone(&allow_auth);
    let proxy_mgr = RemotePreviewProxyManager::new(
        Arc::clone(&tunnel_server),
        "127.0.0.1",
        RemotePreviewProxyOptions {
            authenticate_request: Some(Arc::new(move |_| allow_ref.load(Ordering::SeqCst))),
            is_hub_authorization_header: Some(Arc::new(|hdr| {
                hdr.is_some_and(|h| h.contains("hub-secret"))
            })),
            allowed_origins: Vec::new(),
        },
    );

    let binding = proxy_mgr
        .ensure_proxy(EnsurePreviewProxyInput {
            node_id: "wsl".to_string(),
            local_project_id: "demo-1".to_string(),
            task_id: "task-wsl001".to_string(),
            remote_port: 5173,
            request_host_header: None,
        })
        .unwrap();
    assert_ne!(binding.port, 5173);

    let http = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. Cross-origin rejected BEFORE auth (403)
    let cors_res = http
        .get(format!("{}/hello", binding.url))
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(cors_res.status().as_u16(), 403);

    let sec_fetch_res = http
        .post(format!("{}/hello", binding.url))
        .header("Sec-Fetch-Site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(sec_fetch_res.status().as_u16(), 403);

    // 2. Unauthenticated rejected (401)
    let unauth_res = http
        .get(format!("{}/hello", binding.url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_res.status().as_u16(), 401);

    // 3. Authenticated HTTP: strips Hub mgs_session cookie in request & response, strips Hub auth, preserves app auth!
    allow_auth.store(true, Ordering::SeqCst);
    let ok_res = http
        .get(format!("{}/hello?v=1", binding.url))
        .header("Cookie", "mgs_session=secret-hub-token; theme=dark")
        .header("Authorization", "Bearer hub-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_res.status().as_u16(), 200);
    let set_cookies: Vec<String> = ok_res
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok().map(ToString::to_string))
        .collect();
    assert!(set_cookies.iter().any(|c| c.contains("sid=preview123")));
    assert!(!set_cookies.iter().any(|c| c.contains("mgs_session")));
    assert_eq!(
        ok_res.text().await.unwrap(),
        "preview-ok:GET:/hello?v=1:cookie=theme=dark:auth="
    );

    // Upstream app Authorization (non-Hub) passes through
    let app_auth_res = http
        .get(format!("{}/app", binding.url))
        .header("Authorization", "Basic dXNlcjpwYXNz")
        .send()
        .await
        .unwrap();
    assert_eq!(
        app_auth_res.text().await.unwrap(),
        "preview-ok:GET:/app:cookie=:auth=Basic dXNlcjpwYXNz"
    );

    // 4. 204 & 304 bodyless responses
    assert_eq!(
        http.get(format!("{}/no-content", binding.url))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        204
    );
    assert_eq!(
        http.get(format!("{}/not-modified", binding.url))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        304
    );

    // 5. WebSocket HMR subprotocol negotiation, empty text frame, binary frame, and 1006 -> 1011 close code!
    let ws_url = format!("{}/__vite_hmr", binding.url.replace("http://", "ws://"));
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        HeaderName::from_static("sec-websocket-protocol"),
        HeaderValue::from_static("vite-hmr"),
    );
    let (mut preview_ws, ws_resp) = connect_async(ws_req).await.unwrap();
    assert_eq!(
        ws_resp
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok()),
        Some("vite-hmr")
    );

    let greeting = preview_ws
        .next()
        .await
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    assert_eq!(greeting.as_str(), "hmr-connected:/__vite_hmr");

    // Empty text frame
    preview_ws.send(TungMsg::Text("".into())).await.unwrap();
    let empty_echo = preview_ws
        .next()
        .await
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    assert_eq!(empty_echo.as_str(), "");

    // Normal text echo
    preview_ws.send(TungMsg::Text("ping".into())).await.unwrap();
    let ping_echo = preview_ws
        .next()
        .await
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    assert_eq!(ping_echo.as_str(), "hmr-echo:ping");

    // Binary frame
    preview_ws
        .send(TungMsg::Binary(vec![1u8, 2, 3].into()))
        .await
        .unwrap();
    let bin_echo = preview_ws.next().await.unwrap().unwrap().into_data();
    assert_eq!(bin_echo.as_ref(), b"bin:\x01\x02\x03");

    // Abnormal close 1006 normalized to 1011
    preview_ws
        .send(TungMsg::Text("close-1006".into()))
        .await
        .unwrap();
    let close_frame = preview_ws.next().await.unwrap().unwrap();
    match close_frame {
        TungMsg::Close(Some(cf)) => assert_eq!(u16::from(cf.code), 1011),
        other => panic!("expected 1011 normalized close frame, got {other:?}"),
    }

    // 6. Tearing down proxy stops listening immediately
    proxy_mgr.close_for_node_task("wsl", "task-wsl001");
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        http.get(format!("{}/hello", binding.url))
            .send()
            .await
            .is_err()
    );

    proxy_mgr.stop_all();
    client.stop();
    tunnel_server.stop();
    server_handle.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_runtime_attached_security_loopback_dispatcher_and_node_export_lifecycle() {
    // 1. Outbound event filter parity
    let is_gen = |root: &str| root == "/tmp/hub/general";
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "projectId": "p1" }),
        true,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "nodeId": "wsl", "projectId": "p1" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "projectId": "wsl::p1" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "projectId": "__general__" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "root": "/tmp/hub/general", "projectId": "p1" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "web.reloaded" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "channel.updated" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "hub.updated", "reason": "node_export.updated" }),
        false,
        is_gen
    ));
    assert!(!should_export_outbound_node_event(
        &json!({ "type": "task.updated", "root": "/unregistered" }),
        false,
        is_gen
    ));
    assert!(should_export_outbound_node_event(
        &json!({ "type": "task.updated", "root": "/repo", "projectId": "p1" }),
        false,
        is_gen
    ));
    assert!(should_export_outbound_node_event(
        &json!({ "type": "hub.updated", "reason": "projects.changed" }),
        false,
        is_gen
    ));

    // 2. LoopbackHttpDispatcher rejects non-loopback targets (SSRF guard) and forwards to loopback
    let ssrf_err = LoopbackHttpDispatcher::new("http://192.168.1.50:4318")
        .err()
        .unwrap();
    assert_eq!(ssrf_err.code, MangosteenErrorCode::Forbidden);

    let local_app = Router::new().route(
        "/api/ping",
        any(|headers: HeaderMap| async move {
            let remote = headers
                .get("x-mangosteen-tunnel-remote")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("0");
            format!("pong:remote={remote}")
        }),
    );
    let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_port = local_listener.local_addr().unwrap().port();
    let local_server = tokio::spawn(async move {
        let _ = axum::serve(local_listener, local_app).await;
    });
    let loopback_dispatcher =
        LoopbackHttpDispatcher::new(format!("http://127.0.0.1:{local_port}")).unwrap();
    let loop_res = loopback_dispatcher
        .dispatch(
            TunnelHttpRequest::new("GET", "/api/ping"),
            NodeHttpContext { is_local: false },
        )
        .await
        .unwrap();
    assert_eq!(loop_res.status, 200);
    assert_eq!(loop_res.text().await.unwrap(), "pong:remote=1");

    // 3. Full attach_node_transport + NodeExportController with attached_mode security guards
    let hub_tmp = TempDir::new().unwrap();
    let node_tmp = TempDir::new().unwrap();
    let hub_dir = hub_tmp.path().to_path_buf();
    let node_dir = node_tmp.path().to_path_buf();

    let reg = create_registered_node("agent-node", Some("Agent Node"), Some(&hub_dir)).unwrap();
    let mut srv_opts = NodeTunnelServerOptions::new("7.5.0");
    srv_opts.hub_dir = Some(hub_dir.clone());
    let tunnel_server = NodeTunnelServer::new(srv_opts);
    let (hub_url, server_handle) = spawn_axum_tunnel_hub(Arc::clone(&tunnel_server)).await;

    // Write matching node_client.json + node_export.json on the node side
    write_node_client_config(&hub_url, "agent-node", &reg.token, Some(&node_dir)).unwrap();
    write_node_export_config(
        &NodeExportConfigInput {
            hub_url: hub_url.clone(),
            node_id: "agent-node".to_string(),
        },
        Some(&node_dir),
    )
    .await
    .unwrap();

    let preview_mgr = Arc::new(PreviewManager::new(PreviewManagerOptions::default()));
    let term_mgr = Arc::new(TerminalManager::new());

    let seen_is_local = Arc::new(AtomicBool::new(true));
    let seen_local_ref = Arc::clone(&seen_is_local);
    let dispatcher = FnHttpDispatcher::new(move |req: TunnelHttpRequest, ctx: NodeHttpContext| {
        seen_local_ref.store(ctx.is_local, Ordering::SeqCst);
        Box::pin(async move {
            Ok(TunnelHttpResponse::from_json(
                200,
                &json!({ "path": req.path, "isLocal": ctx.is_local }),
            ))
        })
    });

    let controller = NodeExportController::start_if_enabled(StartNodeExportOptions {
        hub_dir: Some(node_dir.clone()),
        runtime_id: "agent-runtime-uuid".to_string(),
        attached_mode: true,
        preview_manager: Arc::clone(&preview_mgr),
        terminal_manager: Arc::clone(&term_mgr),
        http_dispatcher: dispatcher,
        get_snapshot: Arc::new(|| sample_snapshot("agent-proj-1")),
        subscribe_events: None,
        version: "7.5.0".to_string(),
        commit: None,
        protocol_version: Some(1),
        capabilities: None,
        base_reconnect_ms: Some(80),
        max_reconnect_ms: Some(200),
        on_status_change: None,
    });

    controller
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();
    let status = controller.status();
    assert!(status.enabled);
    assert!(status.connected);
    assert_eq!(status.node_id.as_deref(), Some("agent-node"));

    // Attached mode MUST force is_local = false even if Hub sends is_local = true!
    let api_res = tunnel_server
        .proxy_http(
            "agent-node",
            TunnelHttpRequest::new("GET", "/api/tasks"),
            "/api/tasks",
            ProxyHttpOptions {
                is_local: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let body: Value = api_res.json().await.unwrap();
    assert_eq!(body["isLocal"], false);
    assert!(!seen_is_local.load(Ordering::SeqCst));

    // Attached mode MUST block remote terminal HTTP when terminal.allowRemote !== true (403)
    let term_http_res = tunnel_server
        .proxy_http(
            "agent-node",
            TunnelHttpRequest::new("POST", "/api/tasks/t1/terminals"),
            "/api/tasks/t1/terminals",
            ProxyHttpOptions {
                is_local: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(term_http_res.status, 403);
    let err_json: Value = term_http_res.json().await.unwrap();
    assert_eq!(err_json["error"]["code"], "forbidden");

    // Attached mode MUST block remote terminal WS with 4003 when allowRemote !== true
    let (close_tx, mut close_rx) = mpsc::unbounded_channel::<(Option<u16>, Option<String>)>();
    let _term_stream = tunnel_server
        .open_terminal_stream(
            "agent-node",
            "term-any",
            None,
            TunnelStreamCallbacks {
                on_open: None,
                on_message: Arc::new(|_| {}),
                on_binary: None,
                on_close: Arc::new(move |code, reason| {
                    let _ = close_tx.send((code, reason));
                }),
            },
        )
        .unwrap();
    let (code, reason) = tokio::time::timeout(Duration::from_secs(2), close_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(code, Some(4003));
    assert_eq!(reason.as_deref(), Some("remote terminal disabled"));

    // Preview HTTP anti-SSRF: port not owned by PreviewManager MUST return 502!
    let ssrf_preview = tunnel_server
        .proxy_preview_http(
            "agent-node",
            local_port,
            TunnelHttpRequest::new("GET", "/api/ping"),
            "/api/ping",
            ProxyPreviewHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(ssrf_preview.status, 502);

    // Direct attach_node_transport clean stop
    controller.stop();
    let handle = attach_node_transport(AttachNodeTransportOptions {
        hub_url: hub_url.clone(),
        node_id: "agent-node".to_string(),
        token: reg.token,
        runtime_id: "agent-runtime-uuid".to_string(),
        hub_dir: Some(node_dir),
        attached_mode: true,
        preview_manager: preview_mgr,
        terminal_manager: term_mgr,
        http_dispatcher: loopback_dispatcher,
        get_snapshot: Arc::new(|| sample_snapshot("agent-proj-1")),
        subscribe_events: None,
        version: "7.5.0".to_string(),
        commit: None,
        protocol_version: Some(1),
        capabilities: None,
        base_reconnect_ms: Some(80),
        max_reconnect_ms: Some(200),
        on_status_change: None,
    });
    handle
        .wait_until_connected(Duration::from_secs(15))
        .await
        .unwrap();
    assert_eq!(handle.get_status(), NodeClientStatus::Connected);
    let forwarded = tunnel_server
        .proxy_http(
            "agent-node",
            TunnelHttpRequest::new("GET", "/api/ping"),
            "/api/ping",
            ProxyHttpOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(forwarded.text().await.unwrap(), "pong:remote=1");

    handle.stop();
    assert_eq!(handle.get_status(), NodeClientStatus::Stopped);
    tunnel_server.stop();
    server_handle.abort();
    local_server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preview_proxy_mock_backend_isolated_auth_gate() {
    struct MockTunnel;
    impl PreviewTunnelBackend for MockTunnel {
        fn proxy_preview_http<'a>(
            &'a self,
            _node_id: &'a str,
            _port: u16,
            _req: TunnelHttpRequest,
            _target_path: &'a str,
            _options: ProxyPreviewHttpOptions,
        ) -> mgs_hub::nodes::remote_preview_proxy::BoxPreviewHttpFuture<'a> {
            Box::pin(async { Ok(TunnelHttpResponse::from_text(200, "secret")) })
        }

        fn open_preview_ws_stream(
            &self,
            _node_id: &str,
            _port: u16,
            _target_path: &str,
            _protocols: Option<Vec<String>>,
            _callbacks: TunnelStreamCallbacks,
            _task_id: Option<String>,
        ) -> MangosteenResult<TunnelStreamHandle> {
            Ok(TunnelStreamHandle::new(
                Arc::new(|_| {}),
                None,
                Arc::new(|_, _| {}),
            ))
        }
    }

    let allow = Arc::new(AtomicBool::new(false));
    let allow_ref = Arc::clone(&allow);
    let mgr = RemotePreviewProxyManager::with_backend(
        Arc::new(MockTunnel),
        "127.0.0.1",
        RemotePreviewProxyOptions {
            authenticate_request: Some(Arc::new(move |_| allow_ref.load(Ordering::SeqCst))),
            ..Default::default()
        },
    );

    let binding = mgr
        .ensure_proxy(EnsurePreviewProxyInput {
            node_id: "wsl".to_string(),
            local_project_id: "p1".to_string(),
            task_id: "task-auth01".to_string(),
            remote_port: 5173,
            request_host_header: None,
        })
        .unwrap();

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let r1 = client
        .get(format!("{}/", binding.url))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 401);

    allow.store(true, Ordering::SeqCst);
    let r2 = client
        .get(format!("{}/", binding.url))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 200);
    assert_eq!(r2.text().await.unwrap(), "secret");

    mgr.stop_all();
}
