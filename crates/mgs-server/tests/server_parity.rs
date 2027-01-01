//! Comprehensive integration & parity tests for `mgs-server`.
//!
//! Spins up real TCP Axum servers and a live `mgs-relay` server to verify:
//! 1. Auth credentials, session cookies, Bearer tokens, lockout, and cross-origin guards
//! 2. `RuntimeEventBus` 32ms coalescing, causal ordering, `scope=local` & export filtering, seq replay
//! 3. Project, task, branch, delivery, rewind, MCP, uploads, and general workspace APIs
//! 4. `scope=local` vs aggregated `/api/hub/state`, `/api/hub/attention`, `/ws`, `/ws/node` tunnel
//! 5. Automation APIs (`/api/hub/automations/*`) and loopback-only `automation.updated` stream
//! 6. Full end-to-end Mobile Noise E2EE (`Noise_XX` pairing + `Noise_IK` 1-RTT) over live `mgs-relay`
//!    AND direct LAN `/ws/mobile`, including allowlist, idempotency, chunked uploads, Bark AES-GCM,
//!    seq replay, and instant revocation.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::{HeaderMap, HeaderValue, Method, Uri};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt};
use mgs_core::engine::{
    AppendTaskMessageInput, CaptureTaskWorktreeCheckpointOptions, CreateTaskInput,
    CreateTaskWorktreeInput, CreateTaskWorktreeOptions, InitProjectInput, ListTasksOptions,
    ListTasksScope, append_task_message, capture_task_message_checkpoint,
    commit_task_wip_checkpoint, create_task, create_task_worktree, init_project, list_tasks,
    record_task_checks,
};
use mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub;
use mgs_crypto::mobile_auth::{
    MOBILE_WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS, MOBILE_WIRE_SESSION_HS, MOBILE_WIRE_TRANSPORT,
    compute_relay_mailbox_id, parse_pairing_uri,
};
use mgs_crypto::noise::{
    MANGOSTEEN_NOISE_PROLOGUE, NoiseHandshake, NoiseHandshakeOptions, NoisePattern, NoiseRole,
    NoiseTransport, X25519KeyPair, from_base64_url, generate_x25519_key_pair,
};
use mgs_hub::drivers::registry::RunDriverRegistry;
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::nodes::{
    NodeRuntimeSnapshot, NodeTunnelClient, NodeTunnelClientOptions, TunnelHttpResponse,
    create_registered_node,
};
use mgs_hub::registry::{RegisterHubProjectOptions, register_hub_project_in_hub};
use mgs_protocol::{
    GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, TaskChecksSnapshot, TaskMessageRole,
};
use mgs_relay::{RelayConfig, spawn_server};
use mgs_server::auth::{
    ensure_auth_credentials, is_cross_origin_request, is_local_request, is_loopback_bind,
    issue_session_token, parse_allowed_origins, reset_auth_password, verify_login_password,
};
use mgs_server::event_bus::{
    RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventReplayResult, RuntimeEventScope,
    RuntimeEventSource, STREAM_BATCH_MS, create_node_export_event_filter, create_ui_scope_filter,
};
use mgs_server::{BarkFetchFn, BarkHttpResponse, HubServerConfig, HubServerDeps, start_hub_server};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .output()
        .expect("git command should run");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_git_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-b", "main"]);
    fs::write(dir.join("index.ts"), "export const v = 1;\n").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", "init"]);
}

fn empty_executor() -> HubExecutor {
    HubExecutor::new(HubExecutorOptions {
        initial_harnesses: Some(Vec::new()),
        harness_probe: Some(Arc::new(|| Box::pin(async { Vec::new() }))),
        driver_registry: Some(RunDriverRegistry::new(Vec::new())),
        ..Default::default()
    })
}

fn tag_frame(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + body.len());
    out.push(tag);
    out.extend_from_slice(body);
    out
}

async fn wait_for<F, Fut>(timeout_ms: u64, mut pred: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while tokio::time::Instant::now() < deadline {
        if pred().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out after {timeout_ms}ms waiting for condition");
}

// ===========================================================================
// 1. Auth & Cross-Origin Guard Parity
// ===========================================================================

#[tokio::test]
async fn auth_and_cross_origin_guard_parity() {
    // Pure unit checks for is_cross_origin_request
    let url: Uri = "http://127.0.0.1:4318/api/tasks".parse().unwrap();

    // Non-browser client without Origin or Sec-Fetch-Site passes
    assert!(!is_cross_origin_request(
        &Method::POST,
        &url,
        &HeaderMap::new(),
        &[]
    ));

    // Matching origin passes
    let mut same = HeaderMap::new();
    same.insert("origin", HeaderValue::from_static("http://127.0.0.1:4318"));
    same.insert("host", HeaderValue::from_static("127.0.0.1:4318"));
    assert!(!is_cross_origin_request(&Method::POST, &url, &same, &[]));

    // Honors X-Forwarded-Proto & default-port normalization
    let mut proxy = HeaderMap::new();
    proxy.insert(
        "origin",
        HeaderValue::from_static("https://mgs.example.com"),
    );
    proxy.insert("host", HeaderValue::from_static("mgs.example.com:443"));
    proxy.insert("x-forwarded-proto", HeaderValue::from_static("https"));
    assert!(!is_cross_origin_request(&Method::POST, &url, &proxy, &[]));

    // Rejects cross-origin, other port on same host, opaque origins
    for bad in [
        "http://evil.example",
        "http://127.0.0.1:5173",
        "null",
        "file://",
    ] {
        let mut h = HeaderMap::new();
        h.insert("origin", HeaderValue::from_str(bad).unwrap());
        h.insert("host", HeaderValue::from_static("127.0.0.1:4318"));
        assert!(
            is_cross_origin_request(&Method::POST, &url, &h, &[]),
            "{bad} POST"
        );
        assert!(
            is_cross_origin_request(&Method::GET, &url, &h, &[]),
            "{bad} GET"
        );
    }

    // Sec-Fetch-Site checks on unsafe methods
    for site in ["cross-site", "same-site"] {
        let mut h = HeaderMap::new();
        h.insert("sec-fetch-site", HeaderValue::from_static(site));
        assert!(is_cross_origin_request(&Method::POST, &url, &h, &[]));
    }
    let mut safe_cross = HeaderMap::new();
    safe_cross.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    assert!(!is_cross_origin_request(
        &Method::GET,
        &url,
        &safe_cross,
        &[]
    ));

    // Allowed origins parsing
    let allowed =
        parse_allowed_origins(Some(" https://MGS.example.com/ , not a url,http://x.test "));
    assert_eq!(allowed, vec!["https://mgs.example.com", "http://x.test"]);
    assert!(is_loopback_bind("127.0.0.1"));
    assert!(is_loopback_bind("localhost"));
    assert!(!is_loopback_bind("0.0.0.0"));
    assert!(is_local_request(
        Some("127.0.0.1"),
        Some("127.0.0.1:4318"),
        "127.0.0.1"
    ));
    assert!(!is_local_request(
        Some("127.0.0.1"),
        Some("evil.example:4318"),
        "127.0.0.1"
    ));

    // Credentials lifecycle
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let proj_dir = tmp.path().join("project");
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(&proj_dir).unwrap();

    let created = ensure_auth_credentials(Some(&hub_dir)).unwrap();
    assert!(created.created);
    let pw = created.password.unwrap();
    assert_eq!(pw.len(), 6);
    assert!(verify_login_password(&pw, Some(&hub_dir)).unwrap());
    assert!(!verify_login_password("000000", Some(&hub_dir)).unwrap());

    let token = issue_session_token(Some(&hub_dir)).unwrap();
    assert!(token.starts_with("v1."));
    let new_pw = reset_auth_password(Some(&hub_dir)).unwrap();
    assert!(verify_login_password(&new_pw, Some(&hub_dir)).unwrap());

    // Live TCP server cross-origin & login/logout checks
    let mut cfg = HubServerConfig::new(&proj_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.allowed_origins = Some(vec!["https://proxy.example".to_string()]);
    let handle = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::new();

    // Cross-site text/plain POST -> 403 forbidden
    let res = client
        .post(format!("{}/api/auth/logout", handle.url))
        .header("origin", "http://evil.example")
        .header("content-type", "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let body: Value = res.json().await.unwrap();
    assert_eq!(body["error"]["code"], "forbidden");

    // Same-host other port -> 403
    let res = client
        .get(format!("{}/api/hub/state", handle.url))
        .header("origin", "http://127.0.0.1:5173")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 403);

    // Same-origin & configured proxy & CLI pass
    let same_res = client
        .post(format!("{}/api/auth/logout", handle.url))
        .header("origin", &handle.url)
        .send()
        .await
        .unwrap();
    assert_eq!(same_res.status().as_u16(), 200);

    let proxy_res = client
        .post(format!("{}/api/auth/logout", handle.url))
        .header("origin", "https://proxy.example")
        .send()
        .await
        .unwrap();
    assert_eq!(proxy_res.status().as_u16(), 200);

    let health_res = client
        .get(format!("{}/api/health", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(health_res.status().as_u16(), 200);

    // Login wrong password -> 401; correct password -> 200 + Set-Cookie
    let bad_login = client
        .post(format!("{}/api/auth/login", handle.url))
        .json(&json!({ "password": "wrong" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_login.status().as_u16(), 401);

    let ok_login = client
        .post(format!("{}/api/auth/login", handle.url))
        .json(&json!({ "password": new_pw }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_login.status().as_u16(), 200);
    let set_cookie = ok_login
        .headers()
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(set_cookie.contains("mgs_session=v1."));
    assert!(set_cookie.contains("HttpOnly"));

    // Cross-origin /ws rejected before upgrade; same-origin /ws succeeds
    let bad_ws = client
        .get(format!("{}/ws", handle.url))
        .header("origin", "http://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ws.status().as_u16(), 403);

    let mut ws_req = format!("{}/ws", handle.url.replace("http://", "ws://"))
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert("origin", HeaderValue::from_str(&handle.url).unwrap());
    let (mut ws_stream, _) = connect_async(ws_req).await.unwrap();
    ws_stream
        .send(WsMsg::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .unwrap();
    let pong_msg = ws_stream.next().await.unwrap().unwrap();
    let pong: Value = serde_json::from_str(pong_msg.to_text().unwrap()).unwrap();
    assert_eq!(pong["type"], "pong");
    let _ = ws_stream.close(None).await;

    handle.stop();
    handle.wait_for_shutdown().await;
}

// ===========================================================================
// 2. RuntimeEventBus Parity
// ===========================================================================

#[tokio::test]
async fn event_bus_coalescing_ordering_filtering_and_replay_parity() {
    assert_eq!(STREAM_BATCH_MS, 32);

    let bus = RuntimeEventBus::new(RuntimeEventBusOptions {
        resolve_project_id_by_root: Some(Arc::new(|root| {
            if root == "/repo/demo" {
                Some("demo-1234".to_string())
            } else if root == "/hub/general" {
                Some(GENERAL_WORKSPACE_ID.to_string())
            } else {
                None
            }
        })),
        is_general_workspace_root: Some(Arc::new(|root| root == "/hub/general")),
        stream_batch_ms: 20,
        max_replay_events: 3,
        on_subscriber_error: None,
    });

    // Zero UI sockets — only outbound node export subscriber receives batched deltas/logs!
    let outbound = Arc::new(Mutex::new(Vec::<(Value, RuntimeEventSource)>::new()));
    let out_clone = Arc::clone(&outbound);
    let sub = bus.subscribe(
        Some(create_node_export_event_filter(None)),
        Arc::new(move |ev, src| {
            out_clone.lock().unwrap().push((ev.clone(), src));
        }),
    );
    assert_eq!(bus.subscriber_count(), 1);

    bus.publish(
        json!({ "type": "run.delta", "runId": "run-1", "root": "/repo/demo", "text": "Hello " }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "run.delta", "runId": "run-1", "root": "/repo/demo", "text": "world!" }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "run.log", "runId": "run-1", "kind": "stderr", "root": "/repo/demo", "chunk": "L1\n" }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "run.log", "runId": "run-1", "kind": "stderr", "root": "/repo/demo", "chunk": "L2\n" }),
        RuntimeEventSource::Local,
    );
    assert_eq!(outbound.lock().unwrap().len(), 0);

    tokio::time::sleep(Duration::from_millis(50)).await;
    {
        let items = outbound.lock().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].0["type"], "run.delta");
        assert_eq!(items[0].0["projectId"], "demo-1234");
        assert_eq!(items[0].0["text"], "Hello world!");
        assert_eq!(items[1].0["type"], "run.log");
        assert_eq!(items[1].0["chunk"], "L1\nL2\n");
    }

    // Causal ordering: discrete event flushes pending stream before itself
    outbound.lock().unwrap().clear();
    bus.publish(
        json!({ "type": "run.delta", "runId": "run-2", "root": "/repo/demo", "text": "A" }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "run.delta", "runId": "run-2", "root": "/repo/demo", "text": "B" }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "run.ended", "runId": "run-2", "root": "/repo/demo", "status": "succeeded" }),
        RuntimeEventSource::Local,
    );
    {
        let items = outbound.lock().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].0["type"], "run.delta");
        assert_eq!(items[0].0["text"], "AB");
        assert_eq!(items[1].0["type"], "run.ended");
    }

    // Scope=local vs node-export filtering + general workspace exclusion
    let local_ui = Arc::new(Mutex::new(Vec::<Value>::new()));
    let ui_clone = Arc::clone(&local_ui);
    let sub_ui = bus.subscribe(
        Some(create_ui_scope_filter(RuntimeEventScope::Local)),
        Arc::new(move |ev, _| ui_clone.lock().unwrap().push(ev.clone())),
    );
    outbound.lock().unwrap().clear();

    bus.publish(
        json!({
            "type": "task.updated",
            "reason": "preview.updated",
            "root": "/repo/demo",
            "taskId": "task-1",
            "previewState": "running",
            "previewPort": 5173
        }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "task.updated", "root": "/hub/general", "taskId": "task-gen" }),
        RuntimeEventSource::Local,
    );
    bus.publish(
        json!({ "type": "task.updated", "projectId": "wsl::demo", "nodeId": "wsl", "taskId": "task-r1" }),
        RuntimeEventSource::Node,
    );

    assert_eq!(local_ui.lock().unwrap().len(), 2);
    assert_eq!(outbound.lock().unwrap().len(), 1);
    assert_eq!(outbound.lock().unwrap()[0].0["previewPort"], 5173);

    // Replay ring buffer eviction (max_replay_events = 3; 4 discrete events published so seq 1 evicted)
    assert!(matches!(
        bus.replay_since(0, None),
        RuntimeEventReplayResult::WindowExceeded { .. }
    ));
    let ok_replay = bus.replay_since(2, Some(&create_ui_scope_filter(RuntimeEventScope::Local)));
    match ok_replay {
        RuntimeEventReplayResult::Ok { events, .. } => {
            assert_eq!(events.len(), 1); // task-gen (seq 3); task-r1 (seq 4) filtered out by scope=local
            assert_eq!(events[0].event["taskId"], "task-gen");
        }
        other => panic!("expected Ok replay, got {other:?}"),
    }

    sub.unsubscribe();
    sub_ui.unsubscribe();
    bus.dispose();
}

// ===========================================================================
// 3A. Project, Branches, Attach & Branch Commit Delivery Parity
// ===========================================================================

#[tokio::test]
async fn project_branches_and_attach_commit_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    let remote_dir = tmp.path().join("remote.git");
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(&remote_dir).unwrap();

    git(&remote_dir, &["init", "--bare"]);
    init_git_repo(&repo_dir);
    git(
        &repo_dir,
        &["remote", "add", "origin", remote_dir.to_str().unwrap()],
    );
    git(&repo_dir, &["push", "-u", "origin", "main"]);
    git(&repo_dir, &["checkout", "-b", "feat/cart", "main"]);
    fs::write(repo_dir.join("cart.ts"), "export const cart = 1;\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-m", "cart init"]);
    git(&repo_dir, &["push", "-u", "origin", "feat/cart"]);
    git(&repo_dir, &["checkout", "main"]);

    init_project(
        &repo_dir,
        InitProjectInput {
            name: Some("SrvTest".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mut cfg = HubServerConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = false;
    let handle = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    // 1. Health & Project
    let health: Value = client
        .get(format!("{}/api/health", handle.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    assert_eq!(health["schemaVersion"], 7);

    let proj: Value = client
        .get(format!("{}/api/project", handle.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(proj["currentBranch"], "main");
    assert_eq!(proj["defaultBranch"], "main");
    assert_eq!(proj["workspaceKind"], "project");

    // 2. Branches list / create / checkout dirty guard
    let branches: Value = client
        .get(format!("{}/api/project/branches", handle.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(branches["isGitRepo"], true);

    let created_br = client
        .post(format!("{}/api/project/branches/create", handle.url))
        .json(&json!({ "newBranch": "release/2.1", "fromBranch": "main", "fromSource": "local" }))
        .send()
        .await
        .unwrap();
    assert_eq!(created_br.status().as_u16(), 201);

    fs::write(repo_dir.join("index.ts"), "dirty\n").unwrap();
    let dirty_co = client
        .post(format!("{}/api/project/branches/checkout", handle.url))
        .json(&json!({ "branch": "release/2.1", "source": "local" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dirty_co.status().as_u16(), 409);
    git(&repo_dir, &["checkout", "--", "index.ts"]);

    // 3. Attach feat/cart + duplicate attach 409 rollback
    let attach_res = client
        .post(format!("{}/api/tasks", handle.url))
        .json(&json!({
            "title": "Continue cart",
            "branchMode": "attach",
            "branch": "feat/cart",
            "branchSource": "local"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(attach_res.status().as_u16(), 201);
    let attach_body: Value = attach_res.json().await.unwrap();
    let attach_task_id = attach_body["detail"]["state"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let attach_wt = PathBuf::from(
        attach_body["detail"]["state"]["worktree"]["path"]
            .as_str()
            .unwrap(),
    );

    let before_count = list_tasks(
        &repo_dir,
        &ListTasksOptions {
            scope: ListTasksScope::All,
            query: None,
            runtime_by_task_id: None,
        },
    )
    .unwrap()
    .len();
    let dup_res = client
        .post(format!("{}/api/tasks", handle.url))
        .json(&json!({
            "title": "Dup cart",
            "branchMode": "attach",
            "branch": "feat/cart",
            "branchSource": "local"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_res.status().as_u16(), 409);
    assert_eq!(
        list_tasks(
            &repo_dir,
            &ListTasksOptions {
                scope: ListTasksScope::All,
                query: None,
                runtime_by_task_id: None,
            },
        )
        .unwrap()
        .len(),
        before_count
    );

    // Commit attached branch
    fs::write(attach_wt.join("cart.ts"), "export const cart = 2;\n").unwrap();
    let commit_res = client
        .post(format!(
            "{}/api/tasks/{attach_task_id}/deliver/commit",
            handle.url
        ))
        .json(&json!({
            "commitMessage": "feat(cart): v2",
            "push": true,
            "releaseLocalWorktree": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(commit_res.status().as_u16(), 200);
    let commit_body: Value = commit_res.json().await.unwrap();
    assert_eq!(commit_body["delivery"]["mode"], "branch_commit");
    assert_eq!(commit_body["delivery"]["pushedToRemote"], true);

    handle.stop();
    handle.wait_for_shutdown().await;
}

// ===========================================================================
// 3B. Task Spawn, Plan, Files, Diff, Deliver/Suggest, Merge & Rewind Parity
// ===========================================================================

#[tokio::test]
async fn task_spawn_plan_diff_suggest_merge_and_rewind_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&hub_dir).unwrap();
    init_git_repo(&repo_dir);
    init_project(
        &repo_dir,
        InitProjectInput {
            name: Some("MergeRewind".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mut cfg = HubServerConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = false;
    let handle = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    // Spawn task, plan CRUD, files, diff, deliver/suggest, merge
    let spawn_res = client
        .post(format!("{}/api/tasks", handle.url))
        .json(&json!({ "title": "Bump v to 7", "branchMode": "spawn" }))
        .send()
        .await
        .unwrap();
    assert_eq!(spawn_res.status().as_u16(), 201);
    let spawn_body: Value = spawn_res.json().await.unwrap();
    let task_id = spawn_body["detail"]["state"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let wt_path = PathBuf::from(
        spawn_body["detail"]["state"]["worktree"]["path"]
            .as_str()
            .unwrap(),
    );

    fs::write(wt_path.join("index.ts"), "export const v = 7;\n").unwrap();

    // Plan CRUD
    let put_plan: Value = client
        .put(format!("{}/api/tasks/{task_id}/plan", handle.url))
        .json(&json!({ "markdown": "# Plan\nUpdate v" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        put_plan["planMarkdown"]
            .as_str()
            .unwrap()
            .contains("Update v")
    );

    // Files & Diff
    let files: Value = client
        .get(format!("{}/api/tasks/{task_id}/files?q=index", handle.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        files["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "index.ts")
    );
    let diff: Value = client
        .get(format!("{}/api/tasks/{task_id}/diff", handle.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(diff["diffStats"]["filesChanged"], 1);

    // deliver/suggest fallback + invalid target -> 422
    let suggest: Value = client
        .post(format!(
            "{}/api/tasks/{task_id}/deliver/suggest",
            handle.url
        ))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(suggest["source"], "fallback");
    let bad_suggest = client
        .post(format!(
            "{}/api/tasks/{task_id}/deliver/suggest",
            handle.url
        ))
        .json(&json!({ "target": { "harness": "nope", "model": "x" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_suggest.status().as_u16(), 422);

    // Merge directly to main
    let merge_res: Value = client
        .post(format!("{}/api/tasks/{task_id}/deliver/merge", handle.url))
        .json(&json!({ "commitMessage": "feat(index): bump v\n\n- set v = 7" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(merge_res["detail"]["state"]["status"], "closed");
    assert!(
        fs::read_to_string(repo_dir.join("index.ts"))
            .unwrap()
            .contains("v = 7")
    );

    // Rewind preview + execute + undo
    let rw_task = create_task(
        &repo_dir,
        CreateTaskInput {
            title: Some("Rewind test".into()),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rw_wt = create_task_worktree(
        &repo_dir,
        &rw_task.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(hub_dir.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rw_wt_path = PathBuf::from(rw_wt.path.unwrap());
    let cp1 = capture_task_message_checkpoint(
        &repo_dir,
        &rw_task.id,
        "msg-r1",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    append_task_message(
        &repo_dir,
        &rw_task.id,
        AppendTaskMessageInput {
            id: Some("msg-r1".into()),
            at: None,
            role: TaskMessageRole::User,
            text: "edit".into(),
            mode: None,
            run_id: None,
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            paste_block_hints: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: Some(cp1),
            review_report: None,
            review_observation: None,
            consultation: None,
            checks_snapshot: None,
            questions: None,
            auto_title: None,
            preserve_updated_at: false,
        },
        None,
    )
    .await
    .unwrap();
    fs::write(rw_wt_path.join("index.ts"), "export const v = 99;\n").unwrap();
    commit_task_wip_checkpoint(&repo_dir, &rw_task.id, "turn1", Default::default())
        .await
        .unwrap();

    let rw_preview: Value = client
        .get(format!(
            "{}/api/tasks/{}/rewind/preview?messageId=msg-r1",
            handle.url, rw_task.id
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rw_preview["preview"]["canRestoreCode"], true);

    let rw_exec: Value = client
        .post(format!("{}/api/tasks/{}/rewind", handle.url, rw_task.id))
        .json(&json!({ "messageId": "msg-r1", "mode": "conversation_and_code" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rw_exec["result"]["restoredCode"], true);
    assert!(
        fs::read_to_string(rw_wt_path.join("index.ts"))
            .unwrap()
            .contains("v = 7")
    );
    let backup_id = rw_exec["result"]["backupId"].as_str().unwrap();

    let rw_undo: Value = client
        .post(format!(
            "{}/api/tasks/{}/rewind/undo",
            handle.url, rw_task.id
        ))
        .json(&json!({ "backupId": backup_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rw_undo["restoredCode"], true);
    assert!(
        fs::read_to_string(rw_wt_path.join("index.ts"))
            .unwrap()
            .contains("v = 99")
    );

    handle.stop();
    handle.wait_for_shutdown().await;
}

// ===========================================================================
// 3C. Uploads, Project/Global MCP, General Workspace & Static Web UI Dist Dir
// ===========================================================================

#[tokio::test]
async fn uploads_mcp_general_workspace_and_web_dist_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    let dist_dir = tmp.path().join("web-dist");
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(dist_dir.join("brand")).unwrap();
    fs::write(
        dist_dir.join("index.html"),
        "<html><body>MGS UI</body></html>",
    )
    .unwrap();
    fs::write(dist_dir.join("app.js"), "console.log('mgs');").unwrap();
    fs::write(dist_dir.join("brand").join("favicon.svg"), "<svg></svg>").unwrap();
    init_git_repo(&repo_dir);
    init_project(
        &repo_dir,
        InitProjectInput {
            name: Some("UploadsMcp".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mut cfg = HubServerConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = false;
    cfg.web_dist_dir = Some(dist_dir.clone());
    let handle = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    // Static web-dist + ETag 304 + brand SVG
    let html = client
        .get(format!("{}/", handle.url))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(html.contains("MGS UI"));

    let js_res = client
        .get(format!("{}/app.js", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(js_res.status().as_u16(), 200);
    let etag = js_res
        .headers()
        .get("etag")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let js_304 = client
        .get(format!("{}/app.js", handle.url))
        .header("if-none-match", etag)
        .send()
        .await
        .unwrap();
    assert_eq!(js_304.status().as_u16(), 304);

    let fav = client
        .get(format!("{}/favicon.svg", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(fav.status().as_u16(), 200);
    assert_eq!(
        fav.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/svg+xml"
    );

    // Multipart upload & serve
    let png_bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let boundary = "----MgsTestBoundary987";
    let mut mp_body = Vec::new();
    mp_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"preview.png\"\r\nContent-Type: image/png\r\n\r\n"
        )
        .as_bytes(),
    );
    mp_body.extend_from_slice(&png_bytes);
    mp_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let up_res = client
        .post(format!("{}/api/uploads", handle.url))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(mp_body)
        .send()
        .await
        .unwrap();
    assert_eq!(up_res.status().as_u16(), 201);
    let up_json: Value = up_res.json().await.unwrap();
    let att_id = up_json["attachments"][0]["id"].as_str().unwrap();

    let served = client
        .get(format!("{}/api/uploads/{att_id}", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(served.status().as_u16(), 200);
    assert_eq!(
        served
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/png"
    );
    assert_eq!(
        served
            .headers()
            .get("x-content-type-options")
            .unwrap()
            .to_str()
            .unwrap(),
        "nosniff"
    );
    assert_eq!(served.bytes().await.unwrap().as_ref(), png_bytes.as_slice());

    let missing_att = client
        .get(format!("{}/api/uploads/ATT-not-exist", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_att.status().as_u16(), 404);

    // Project & Global MCP CRUD
    let mcp_create = client
        .post(format!("{}/api/project/mcp", handle.url))
        .json(&json!({
            "id": "demo-mcp",
            "name": "Demo MCP",
            "transport": "stdio",
            "command": "echo",
            "args": ["ok"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_create.status().as_u16(), 201);
    let mcp_del = client
        .delete(format!("{}/api/project/mcp/demo-mcp", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_del.status().as_u16(), 200);

    handle.stop();
    handle.wait_for_shutdown().await;

    // General workspace in hub_mode with 0 registered projects
    let tmp_gen = TempDir::new().unwrap();
    let gen_hub_dir = tmp_gen.path().join("hub");
    let plain_dir = tmp_gen.path().join("plain");
    fs::create_dir_all(&gen_hub_dir).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();

    let mut gen_cfg = HubServerConfig::new(&plain_dir);
    gen_cfg.hub_dir = Some(gen_hub_dir.clone());
    gen_cfg.hub_mode = true;
    let gen_srv = start_hub_server(
        gen_cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let hub_state: Value = client
        .get(format!("{}/api/hub/state", gen_srv.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hub_state["hubMode"], true);
    assert_eq!(hub_state["activeProjectId"], GENERAL_WORKSPACE_ID);
    assert_eq!(
        hub_state["generalWorkspace"]["name"],
        GENERAL_WORKSPACE_NAME
    );

    let del_gen = client
        .delete(format!(
            "{}/api/hub/projects/{GENERAL_WORKSPACE_ID}",
            gen_srv.url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(del_gen.status().as_u16(), 400);

    gen_srv.stop();
    gen_srv.wait_for_shutdown().await;
}

// ===========================================================================
// 4. scope=local vs Aggregated State/Attention, /ws, /ws/node Tunnel & Automations
// ===========================================================================

#[tokio::test]
async fn local_scope_node_tunnel_ws_and_automations_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let local_repo = tmp.path().join("local-app");
    fs::create_dir_all(&hub_dir).unwrap();
    init_git_repo(&local_repo);
    init_project(
        &local_repo,
        InitProjectInput {
            name: Some("local-app".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let local_proj = register_hub_project_in_hub(
        &hub_dir,
        &local_repo,
        RegisterHubProjectOptions {
            name: Some("local-app".into()),
            activate: Some(true),
        },
    )
    .unwrap()
    .project;

    // Create failing check task in local project and in __general__
    let local_task = create_task(
        &local_repo,
        CreateTaskInput {
            title: Some("Local Failing Task".into()),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let check_snap: TaskChecksSnapshot = serde_json::from_value(json!({
        "id": "chk-snap-1",
        "codeTreeHash": null,
        "allPassed": false,
        "ranAt": 1_700_000_000_000i64,
        "results": [{
            "id": "chk-1",
            "checkId": "unit",
            "name": "unit",
            "command": "echo fail",
            "passed": false,
            "exitCode": 1,
            "timedOut": false,
            "durationMs": 10,
            "outputPreview": "fail",
            "logPath": "checks/chk-1.log",
            "ranAt": 1_700_000_000_000i64
        }]
    }))
    .unwrap();
    record_task_checks(&local_repo, &local_task.id, check_snap.clone(), None)
        .await
        .unwrap();

    let gen_root = ensure_general_workspace_initialized_sync_in_hub(&hub_dir)
        .unwrap()
        .root;
    let gen_task = create_task(
        &gen_root,
        CreateTaskInput {
            title: Some("General Attention Task".into()),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    record_task_checks(&gen_root, &gen_task.id, check_snap, None)
        .await
        .unwrap();

    let mut cfg = HubServerConfig::new(&local_repo);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = true;
    let server = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    // Register remote node via Hub API + verify /ws/node rejects invalid token with 401
    let bad_node_ws = client
        .get(format!("{}/ws/node", server.url))
        .header("x-mangosteen-node-id", "wsl")
        .header("authorization", "Bearer wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_node_ws.status().as_u16(), 401);

    let created_node = create_registered_node("wsl", Some("Windows WSL"), Some(&hub_dir)).unwrap();
    let remote_runtime_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string();
    let remote_snapshot: NodeRuntimeSnapshot = serde_json::from_value(json!({
        "runtimeId": remote_runtime_id,
        "protocolVersion": 1,
        "capabilities": ["runtime-id", "attached-runtime", "scope-local"],
        "projects": [{
            "id": "wsl-demo-1234",
            "name": "wsl-demo",
            "root": "/home/wsl/demo",
            "initialized": true,
            "isGitRepo": true,
            "openCount": 1,
            "attentionCount": 1,
            "runningCount": 1,
            "openTasks": [{
                "id": "task-wsl001",
                "title": "WSL Attention Task",
                "status": "open",
                "tier": "standard",
                "branch": null,
                "worktreePath": null,
                "hasPlan": false,
                "messageCount": 1,
                "queuedCount": 0,
                "checksAllPassed": false,
                "reviewVerdict": null,
                "hasDelivery": false,
                "attentionReason": "checks_failed",
                "derivedStatus": "checks_failed",
                "isRunning": true,
                "waitingElicitationCount": 1,
                "updatedAt": 1_700_000_001_000i64,
                "createdAt": 1_700_000_000_000i64,
                "diffStats": { "filesChanged": 0, "additions": 0, "deletions": 0 }
            }]
        }],
        "harnesses": [],
        "activeRuns": [{
            "id": "run-wsl-live-1",
            "taskId": "task-wsl001",
            "root": "/home/wsl/demo",
            "projectId": "wsl-demo-1234",
            "action": "turn",
            "harness": "codex",
            "model": "gpt-5.2-codex",
            "status": "running",
            "startedAt": 1_700_000_000_000i64,
            "endedAt": null,
            "exitCode": null,
            "durationMs": 0,
            "waitingElicitationCount": 1
        }],
        "pendingElicitations": [{
            "elicitationId": "el-wsl-live-1",
            "runId": "run-wsl-live-1",
            "root": "/home/wsl/demo",
            "projectId": "wsl-demo-1234",
            "taskId": "task-wsl001",
            "action": "turn",
            "harness": "codex",
            "message": "WSL needs input",
            "fields": [],
            "requestedAt": 1_700_000_000_000i64
        }],
        "activeCooldowns": [],
        "poolCooldowns": {}
    }))
    .unwrap();

    let remote_att_calls = Arc::new(AtomicUsize::new(0));
    let att_counter = Arc::clone(&remote_att_calls);
    let snap_for_client = remote_snapshot.clone();
    let remote_client = NodeTunnelClient::new(NodeTunnelClientOptions {
        hub_url: server.url.clone(),
        node_id: "wsl".into(),
        token: created_node.token,
        version: "7.5.0".into(),
        commit: None,
        runtime_id: Some(remote_runtime_id.clone()),
        protocol_version: Some(1),
        capabilities: Some(vec![
            "runtime-id".into(),
            "attached-runtime".into(),
            "scope-local".into(),
        ]),
        base_reconnect_ms: None,
        max_reconnect_ms: None,
        get_snapshot: Arc::new(move || snap_for_client.clone()),
        handle_http: Arc::new(move |req, _ctx| {
            let counter = Arc::clone(&att_counter);
            Box::pin(async move {
                if req.method == "POST" && req.path.ends_with("/activate") {
                    return TunnelHttpResponse::from_bytes(
                        200,
                        vec![("content-type".into(), "application/json".into())],
                        br#"{"activeProjectId":"wsl-demo-1234"}"#.to_vec(),
                    );
                }
                if req.method == "GET" && req.path == "/api/hub/attention" {
                    counter.fetch_add(1, Ordering::SeqCst);
                    let body = serde_json::to_vec(&json!({
                        "tasks": [{
                            "id": "task-wsl001",
                            "title": "WSL Attention Task",
                            "derivedStatus": "needs_attention",
                            "projectId": "wsl-demo-1234",
                            "projectName": "wsl-demo",
                            "workspaceKind": "project"
                        }],
                        "elicitations": [{
                            "elicitationId": "el-wsl-live-1",
                            "runId": "run-wsl-live-1",
                            "taskId": "task-wsl001",
                            "projectId": "wsl-demo-1234",
                            "projectName": "wsl-demo",
                            "workspaceKind": "project"
                        }]
                    }))
                    .unwrap();
                    return TunnelHttpResponse::from_bytes(
                        200,
                        vec![("content-type".into(), "application/json".into())],
                        body,
                    );
                }
                TunnelHttpResponse::from_bytes(404, vec![], b"not found".to_vec())
            })
        }),
        handle_preview_http: None,
        open_terminal: None,
        open_preview_ws: None,
        on_status_change: None,
    });
    remote_client.start();
    remote_client
        .wait_until_connected(Duration::from_secs(5))
        .await
        .unwrap();

    // Activate remote project
    let act = client
        .post(format!(
            "{}/api/hub/projects/{}/activate",
            server.url, "wsl%3A%3Awsl-demo-1234"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(act.status().as_u16(), 200);

    // Aggregated /api/hub/state
    let agg: Value = client
        .get(format!("{}/api/hub/state?stats=1", server.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(agg.get("scope").is_none());
    assert_eq!(agg["activeProjectId"], "wsl::wsl-demo-1234");
    assert_eq!(agg["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(agg["projects"].as_array().unwrap().len(), 2);
    assert!(agg.get("inbox").is_none());

    // Local scope /api/hub/state?scope=local
    let local_state: Value = client
        .get(format!("{}/api/hub/state?scope=local&stats=1", server.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(local_state["scope"], "local");
    assert_eq!(local_state["activeProjectId"], local_proj.id);
    assert_eq!(local_state["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(local_state["projects"].as_array().unwrap().len(), 1);
    assert_eq!(local_state["inbox"]["attentionCount"], 2);

    // Local scope /api/hub/attention?scope=local makes ZERO remote calls
    remote_att_calls.store(0, Ordering::SeqCst);
    let local_att: Value = client
        .get(format!("{}/api/hub/attention?scope=local", server.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote_att_calls.load(Ordering::SeqCst), 0);
    assert_eq!(local_att["scope"], "local");
    assert_eq!(local_att["tasks"].as_array().unwrap().len(), 2);

    let agg_att: Value = client
        .get(format!("{}/api/hub/attention", server.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(remote_att_calls.load(Ordering::SeqCst), 1);
    assert!(
        agg_att["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "task-wsl001" && t["projectId"] == "wsl::wsl-demo-1234")
    );

    // Compare /ws vs /ws?scope=local + Automation APIs
    let ws_base = server.url.replace("http://", "ws://");
    let (mut ws_all, _) = connect_async(format!("{ws_base}/ws")).await.unwrap();
    let (mut ws_local, _) = connect_async(format!("{ws_base}/ws?scope=local"))
        .await
        .unwrap();

    let all_events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let local_events = Arc::new(Mutex::new(Vec::<Value>::new()));
    let all_ev_bg = Arc::clone(&all_events);
    let loc_ev_bg = Arc::clone(&local_events);
    let t_all = tokio::spawn(async move {
        while let Some(Ok(WsMsg::Text(t))) = ws_all.next().await {
            if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                all_ev_bg.lock().unwrap().push(v);
            }
        }
    });
    let t_loc = tokio::spawn(async move {
        while let Some(Ok(WsMsg::Text(t))) = ws_local.next().await {
            if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) {
                loc_ev_bg.lock().unwrap().push(v);
            }
        }
    });

    // Create + run an automation rule -> automation.updated reaches ONLY /ws?scope=local!
    let auto_create = client
        .post(format!("{}/api/hub/automations", server.url))
        .json(&json!({
            "name": "Private local query",
            "enabled": true,
            "notify": true,
            "schedule": { "kind": "manual" },
            "action": {
                "kind": "ask",
                "projectId": "removed-project",
                "taskId": "task-missing1",
                "question": "local question"
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(auto_create.status().as_u16(), 201);
    let auto_json: Value = auto_create.json().await.unwrap();
    let rule_id = auto_json["rule"]["id"].as_str().unwrap().to_string();

    let run_res = client
        .post(format!("{}/api/hub/automations/{rule_id}/run", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(run_res.status().as_u16(), 202);

    wait_for(3_000, || {
        let evs = local_events.lock().unwrap();
        let ok = evs
            .iter()
            .any(|e| e["type"] == "automation.updated" && e["title"] == "Private local query");
        async move { ok }
    })
    .await;

    let hist_res: Value = client
        .get(format!(
            "{}/api/hub/automations/{rule_id}/history",
            server.url
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(hist_res["runs"].is_array());

    // Emit remote event + local task creation -> verify scope isolation
    remote_client.send_event(json!({
        "type": "task.updated",
        "projectId": "wsl-demo-1234",
        "taskId": "task-wsl001"
    }));
    let new_local_task = client
        .post(format!(
            "{}/api/tasks?project={}",
            server.url, local_proj.id
        ))
        .json(&json!({ "title": "Local WS Check", "useWorktree": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(new_local_task.status().as_u16(), 201);
    let created_tid = new_local_task.json::<Value>().await.unwrap()["detail"]["state"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    wait_for(3_000, || {
        let a = all_events.lock().unwrap();
        let l = local_events.lock().unwrap();
        let ok = a.iter().any(|e| e["projectId"] == "wsl::wsl-demo-1234")
            && a.iter().any(|e| e["taskId"] == created_tid)
            && l.iter().any(|e| e["taskId"] == created_tid);
        async move { ok }
    })
    .await;

    // Default /ws never sees automation.updated; /ws?scope=local never sees remote node events!
    assert!(
        !all_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "automation.updated")
    );
    assert!(!local_events.lock().unwrap().iter().any(|e| {
        e.get("nodeId")
            .and_then(Value::as_str)
            .is_some_and(|n| n != "local")
    }));

    t_all.abort();
    t_loc.abort();
    remote_client.stop();
    server.stop();
    server.wait_for_shutdown().await;
}

// ===========================================================================
// 5. Full End-to-End Mobile Noise E2EE over live `mgs-relay` + Direct LAN WS
// ===========================================================================

struct TestNoiseSession {
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    transport: NoiseTransport,
    ack: Value,
    req_seq: u64,
}

impl TestNoiseSession {
    async fn connect(
        ws_url: &str,
        client_keys: &X25519KeyPair,
        server_pub_key: [u8; 32],
    ) -> Result<Self, String> {
        let (mut ws, _) = connect_async(ws_url)
            .await
            .map_err(|e| format!("WS connect failed: {e}"))?;
        let mut hs = NoiseHandshake::new(NoiseHandshakeOptions {
            pattern: NoisePattern::IK,
            role: NoiseRole::Initiator,
            local_static: client_keys.clone(),
            remote_static_public_key: Some(server_pub_key.to_vec()),
            prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
            generate_ephemeral: None,
        })
        .map_err(|e| e.to_string())?;
        let m1 = hs
            .write_message(br#"{"appVersion":"0.1.0","deviceName":"Test iPhone"}"#)
            .map_err(|e| e.to_string())?;
        ws.send(WsMsg::Binary(
            tag_frame(MOBILE_WIRE_SESSION_HS, &m1.message).into(),
        ))
        .await
        .map_err(|e| e.to_string())?;

        let frame = Self::next_binary_raw(&mut ws).await?;
        if frame[0] == MOBILE_WIRE_CONTROL_ERR {
            let err_obj: Value = serde_json::from_slice(&frame[1..]).unwrap_or_else(|_| json!({}));
            let code = err_obj["code"].as_str().unwrap_or("unknown");
            let msg = err_obj["message"].as_str().unwrap_or("");
            let _ = ws.close(None).await;
            return Err(format!("HANDSHAKE_REJECTED:{code}:{msg}"));
        }
        assert_eq!(frame[0], MOBILE_WIRE_SESSION_HS);
        let r2 = hs.read_message(&frame[1..]).map_err(|e| e.to_string())?;
        let transport = r2.transport.expect("IK transport ready");
        let ack: Value = serde_json::from_slice(&r2.payload).unwrap();
        Ok(Self {
            ws,
            transport,
            ack,
            req_seq: 0,
        })
    }

    async fn next_binary_raw(
        ws: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Result<Vec<u8>, String> {
        let timeout = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(item) = ws.next().await {
                match item {
                    Ok(WsMsg::Binary(b)) => return Ok(b.to_vec()),
                    Ok(WsMsg::Ping(p)) => {
                        let _ = ws.send(WsMsg::Pong(p)).await;
                    }
                    Ok(WsMsg::Close(cf)) => {
                        return Err(format!("WS_CLOSED:{cf:?}"));
                    }
                    Err(e) => return Err(e.to_string()),
                    _ => {}
                }
            }
            Err("WS stream ended".to_string())
        })
        .await;
        timeout.map_err(|_| "Timed out waiting for binary WS frame".to_string())?
    }

    async fn send_encrypted(&mut self, obj: &Value) {
        let pt = serde_json::to_vec(obj).unwrap();
        let ct = self.transport.encrypt(&pt).unwrap();
        self.ws
            .send(WsMsg::Binary(tag_frame(MOBILE_WIRE_TRANSPORT, &ct).into()))
            .await
            .unwrap();
    }

    async fn recv_encrypted(&mut self) -> Value {
        let frame = Self::next_binary_raw(&mut self.ws).await.unwrap();
        assert_eq!(frame[0], MOBILE_WIRE_TRANSPORT);
        let pt = self.transport.decrypt(&frame[1..]).unwrap();
        serde_json::from_slice(&pt).unwrap()
    }

    async fn rpc(
        &mut self,
        method: &str,
        path: &str,
        body: Option<Value>,
        idempotency_key: Option<&str>,
    ) -> Value {
        self.req_seq += 1;
        let req_id = format!("r-{}", self.req_seq);
        let mut req = json!({
            "type": "rpc_req",
            "reqId": req_id,
            "method": method,
            "path": path,
        });
        if let Some(k) = idempotency_key {
            req.as_object_mut()
                .unwrap()
                .insert("idempotencyKey".into(), json!(k));
        }
        if let Some(b) = body {
            req.as_object_mut().unwrap().insert("body".into(), b);
        }
        self.send_encrypted(&req).await;

        let mut chunks: HashMap<usize, Vec<u8>> = HashMap::new();
        loop {
            let msg = self.recv_encrypted().await;
            if msg["type"] == "rpc_res" && msg["reqId"] == req_id {
                return msg;
            }
            if msg["type"] == "rpc_res_chunk" && msg["reqId"] == req_id {
                let idx = msg["index"].as_u64().unwrap() as usize;
                let total = msg["total"].as_u64().unwrap() as usize;
                let bytes = BASE64_STANDARD
                    .decode(msg["dataB64"].as_str().unwrap())
                    .unwrap();
                chunks.insert(idx, bytes);
                if chunks.len() == total {
                    let mut all = Vec::new();
                    for i in 0..total {
                        all.extend_from_slice(&chunks[&i]);
                    }
                    return serde_json::from_slice(&all).unwrap();
                }
            }
        }
    }
}

#[tokio::test]
async fn mobile_e2ee_over_live_mgs_relay_and_lan_ws_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let proj_a = tmp.path().join("alpha");
    let proj_b = tmp.path().join("secret");
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(&proj_a).unwrap();
    fs::create_dir_all(&proj_b).unwrap();

    init_project(
        &proj_a,
        InitProjectInput {
            name: Some("AlphaRepo".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    init_project(
        &proj_b,
        InitProjectInput {
            name: Some("SecretRepo".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let reg_a = register_hub_project_in_hub(
        &hub_dir,
        &proj_a,
        RegisterHubProjectOptions {
            name: Some("AlphaRepo".into()),
            activate: Some(true),
        },
    )
    .unwrap()
    .project;
    let reg_b = register_hub_project_in_hub(
        &hub_dir,
        &proj_b,
        RegisterHubProjectOptions {
            name: Some("SecretRepo".into()),
            activate: Some(false),
        },
    )
    .unwrap()
    .project;

    // 1. Start live `mgs-relay` with auth token
    let relay = spawn_server(RelayConfig {
        host: "127.0.0.1".into(),
        port: 0,
        relay_token: Some("relay-sec-99".into()),
        ..Default::default()
    })
    .await
    .unwrap();

    // Capture Bark HTTP pushes
    let bark_requests = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let bark_cap = Arc::clone(&bark_requests);
    let bark_fetch: BarkFetchFn = Arc::new(move |url, body| {
        let cap = Arc::clone(&bark_cap);
        Box::pin(async move {
            cap.lock().unwrap().push((url, body));
            Ok(BarkHttpResponse {
                status: 200,
                body_text: r#"{"code":200,"message":"success"}"#.into(),
            })
        })
    });

    // 2. Start Mangosteen Hub server
    let mut cfg = HubServerConfig::new(&proj_a);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = true;
    let server = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            bark_fetch_impl: Some(bark_fetch),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    // Configure Relay + encrypted Bark
    let bark_enc_key = URL_SAFE_NO_PAD.encode([0x42u8; 32]);
    let cfg_res = client
        .put(format!("{}/api/hub/mobile/config", server.url))
        .json(&json!({
            "relayUrl": relay.ws_base_url(),
            "relayToken": "relay-sec-99",
            "bark": {
                "enabled": true,
                "serverUrl": "https://bark.local.test",
                "deviceKey": "bark-dev-01",
                "encryptionKeyB64": bark_enc_key
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cfg_res.status().as_u16(), 200);
    let mobile_status: Value = cfg_res.json().await.unwrap();
    let runtime_id = mobile_status["runtimeId"].as_str().unwrap().to_string();
    let pub_key_b64 = mobile_status["publicKeyB64"].as_str().unwrap().to_string();
    let mailbox_id = mobile_status["mailboxId"].as_str().unwrap().to_string();
    assert_eq!(
        mailbox_id,
        compute_relay_mailbox_id(&runtime_id, &pub_key_b64)
    );

    // Wait for Runtime outbound connection to register mailbox on live mgs-relay
    wait_for(5_000, || {
        let online = relay.stats().online_mailboxes;
        async move { online == 1 }
    })
    .await;

    // 3. Create pairing invite (only allowing AlphaRepo, canDeliver: false)
    let inv_res = client
        .post(format!("{}/api/hub/mobile/invites", server.url))
        .json(&json!({
            "policy": {
                "projectScope": "allowlist",
                "allowedProjectIds": [reg_a.id],
                "canChat": true,
                "canElicit": true,
                "canDeliver": false
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(inv_res.status().as_u16(), 201);
    let inv_json: Value = inv_res.json().await.unwrap();
    let parsed_uri = parse_pairing_uri(inv_json["invite"]["uri"].as_str().unwrap()).unwrap();
    assert_eq!(parsed_uri.runtime_id, runtime_id);

    // 4. Perform Noise_XX pairing over the live Blind Relay!
    let iphone_keys = generate_x25519_key_pair();
    let relay_client_url = format!(
        "{}/client?mailbox={mailbox_id}&token=relay-sec-99",
        relay.ws_base_url()
    );
    let (mut pair_ws, _) = connect_async(&relay_client_url).await.unwrap();
    let mut pair_hs = NoiseHandshake::new(NoiseHandshakeOptions {
        pattern: NoisePattern::XX,
        role: NoiseRole::Initiator,
        local_static: iphone_keys.clone(),
        remote_static_public_key: None,
        prologue: Some(MANGOSTEEN_NOISE_PROLOGUE.to_vec()),
        generate_ephemeral: None,
    })
    .unwrap();
    let pm1 = pair_hs
        .write_message(
            serde_json::to_vec(&json!({
                "inviteId": parsed_uri.invite_id,
                "clientName": "Jackie iPhone"
            }))
            .unwrap()
            .as_slice(),
        )
        .unwrap();
    pair_ws
        .send(WsMsg::Binary(
            tag_frame(MOBILE_WIRE_PAIR_HS, &pm1.message).into(),
        ))
        .await
        .unwrap();

    let pf2 = TestNoiseSession::next_binary_raw(&mut pair_ws)
        .await
        .unwrap();
    assert_eq!(pf2[0], MOBILE_WIRE_PAIR_HS);
    pair_hs.read_message(&pf2[1..]).unwrap();
    assert_eq!(
        pair_hs.remote_static_public_key().copied(),
        Some(parsed_uri.runtime_public_key)
    );

    let pm3 = pair_hs
        .write_message(br#"{"clientName":"Jackie iPhone"}"#)
        .unwrap();
    pair_ws
        .send(WsMsg::Binary(
            tag_frame(MOBILE_WIRE_PAIR_HS, &pm3.message).into(),
        ))
        .await
        .unwrap();
    let mut pair_tx = pm3.transport.unwrap();

    let waiting_frame = TestNoiseSession::next_binary_raw(&mut pair_ws)
        .await
        .unwrap();
    assert_eq!(waiting_frame[0], MOBILE_WIRE_TRANSPORT);
    let waiting_msg: Value =
        serde_json::from_slice(&pair_tx.decrypt(&waiting_frame[1..]).unwrap()).unwrap();
    assert_eq!(waiting_msg["type"], "pair_waiting");
    assert_eq!(waiting_msg["sasCode"], pair_tx.sas_code());

    // Host approves pairing
    let approve_res = client
        .post(format!(
            "{}/api/hub/mobile/invites/{}/approve",
            server.url, parsed_uri.invite_id
        ))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(approve_res.status().as_u16(), 200);
    let approve_json: Value = approve_res.json().await.unwrap();
    let paired_client_id = approve_json["client"]["id"].as_str().unwrap().to_string();

    let approved_frame = TestNoiseSession::next_binary_raw(&mut pair_ws)
        .await
        .unwrap();
    let approved_msg: Value =
        serde_json::from_slice(&pair_tx.decrypt(&approved_frame[1..]).unwrap()).unwrap();
    assert_eq!(approved_msg["type"], "pair_approved");
    assert_eq!(approved_msg["clientId"], paired_client_id);
    let _ = pair_ws.close(None).await;

    // 5. Connect via Noise_IK 1-RTT over Direct LAN `/ws/mobile`
    let lan_ws_url = format!("{}/ws/mobile", server.url.replace("http://", "ws://"));
    let mut session =
        TestNoiseSession::connect(&lan_ws_url, &iphone_keys, parsed_uri.runtime_public_key)
            .await
            .unwrap();
    assert_eq!(session.ack["clientId"], paired_client_id);

    // Also verify Noise_IK 1-RTT works over Blind Relay!
    let mut relay_session = TestNoiseSession::connect(
        &relay_client_url,
        &iphone_keys,
        parsed_uri.runtime_public_key,
    )
    .await
    .unwrap();
    assert_eq!(relay_session.ack["clientId"], paired_client_id);
    let relay_snap = relay_session.rpc("GET", "/v1/snapshot", None, None).await;
    assert_eq!(relay_snap["status"], 200);
    let _ = relay_session.ws.close(None).await;

    // Snapshot respects allowlist (AlphaRepo visible, SecretRepo hidden)
    let snap = session.rpc("GET", "/v1/snapshot", None, None).await;
    assert_eq!(snap["status"], 200);
    let snap_pids: Vec<&str> = snap["body"]["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(snap_pids, vec![reg_a.id.as_str()]);

    // Forbidden project, admin, terminal
    let unauth_proj = session
        .rpc(
            "GET",
            &format!("/v1/projects/{}/tasks", reg_b.id),
            None,
            None,
        )
        .await;
    assert_eq!(unauth_proj["status"], 403);
    let admin_blocked = session.rpc("GET", "/v1/hub/acp-agents", None, None).await;
    assert_eq!(admin_blocked["status"], 501);
    let term_blocked = session
        .rpc(
            "POST",
            &format!("/v1/projects/{}/tasks/task-abcdef12/terminals", reg_a.id),
            None,
            None,
        )
        .await;
    assert_eq!(term_blocked["status"], 501);

    // Idempotent task creation + replay + conflict + lookup
    let idemp_key = "mobile-create-task-001";
    let created1 = session
        .rpc(
            "POST",
            &format!("/v1/projects/{}/tasks", reg_a.id),
            Some(json!({ "title": "iOS Task", "useWorktree": false })),
            Some(idemp_key),
        )
        .await;
    assert_eq!(created1["status"], 201);
    let task_id = created1["body"]["detail"]["state"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let created_replay = session
        .rpc(
            "POST",
            &format!("/v1/projects/{}/tasks", reg_a.id),
            Some(json!({ "title": "iOS Task", "useWorktree": false })),
            Some(idemp_key),
        )
        .await;
    assert_eq!(created_replay["status"], 201);
    assert_eq!(created_replay["replayed"], true);
    assert_eq!(created_replay["body"]["detail"]["state"]["id"], task_id);

    let mismatch = session
        .rpc(
            "POST",
            &format!("/v1/projects/{}/tasks", reg_a.id),
            Some(json!({ "title": "Different Title", "useWorktree": false })),
            Some(idemp_key),
        )
        .await;
    assert_eq!(mismatch["status"], 409);

    let receipt = session
        .rpc("GET", &format!("/v1/idempotency/{idemp_key}"), None, None)
        .await;
    assert_eq!(receipt["status"], 200);
    assert_eq!(receipt["body"]["found"], true);

    // Chunked RPC upload (> 48 KiB)
    let big_png = vec![0xabu8; 60 * 1024];
    let big_payload = serde_json::to_vec(&json!({
        "type": "rpc_req",
        "reqId": "r-chunk-upload",
        "method": "POST",
        "path": "/v1/uploads",
        "body": {
            "files": [{ "name": "screenshot.png", "dataB64": BASE64_STANDARD.encode(&big_png) }]
        }
    }))
    .unwrap();
    let chunk_size = 28 * 1024;
    let total_chunks = big_payload.len().div_ceil(chunk_size);
    assert!(total_chunks > 2);
    for idx in 0..total_chunks {
        let start = idx * chunk_size;
        let end = (start + chunk_size).min(big_payload.len());
        session
            .send_encrypted(&json!({
                "type": "rpc_req_chunk",
                "reqId": "r-chunk-upload",
                "index": idx,
                "total": total_chunks,
                "dataB64": BASE64_STANDARD.encode(&big_payload[start..end]),
            }))
            .await;
    }
    let upload_res = session.recv_encrypted().await;
    assert_eq!(upload_res["type"], "rpc_res");
    assert_eq!(upload_res["reqId"], "r-chunk-upload");
    assert_eq!(upload_res["status"], 201);
    assert_eq!(
        upload_res["body"]["attachments"].as_array().unwrap().len(),
        1
    );

    // Notification preferences GET/PUT
    let notif_get = session
        .rpc("GET", "/v1/notifications/preferences", None, None)
        .await;
    assert_eq!(notif_get["status"], 200);
    assert_eq!(notif_get["body"]["barkConfigured"], true);
    let notif_put = session
        .rpc(
            "PUT",
            "/v1/notifications/preferences",
            Some(json!({ "finished": true })),
            None,
        )
        .await;
    assert_eq!(notif_put["status"], 200);
    assert_eq!(notif_put["body"]["categories"]["finished"], true);

    // Delivery blocked because canDeliver == false
    let deliver_blocked = session
        .rpc(
            "POST",
            &format!("/v1/projects/{}/tasks/{task_id}/deliver/merge", reg_a.id),
            Some(json!({})),
            Some("mobile-deliver-001"),
        )
        .await;
    assert_eq!(deliver_blocked["status"], 403);

    // Bark AES-256-GCM E2EE push test
    let bark_test = client
        .post(format!("{}/api/hub/mobile/bark/test", server.url))
        .send()
        .await
        .unwrap();
    assert_eq!(bark_test.status().as_u16(), 200);
    {
        let reqs = bark_requests.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        let pushed = &reqs[0].1;
        assert!(pushed.get("title").is_none());
        assert!(pushed.get("body").is_none());
        assert!(pushed.get("url").is_none());
        let ct = BASE64_STANDARD
            .decode(pushed["ciphertext"].as_str().unwrap())
            .unwrap();
        let iv = pushed["iv"].as_str().unwrap().as_bytes();
        let key = from_base64_url(&bark_enc_key).unwrap();
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let pt = cipher
            .decrypt(Nonce::from_slice(iv), ct.as_slice())
            .unwrap();
        let decrypted: Value = serde_json::from_slice(&pt).unwrap();
        assert_eq!(decrypted["title"], "Mangosteen");
        assert!(!decrypted["body"].as_str().unwrap().contains("AlphaRepo"));
        assert!(
            decrypted["url"]
                .as_str()
                .unwrap()
                .contains(&format!("mangosteen://open?v=1&rid={runtime_id}"))
        );
    }

    // 6. Seq replay via stream_resume
    let instance_nonce = session.ack["instanceNonce"].as_str().unwrap().to_string();
    session
        .send_encrypted(&json!({
            "type": "stream_resume",
            "instanceNonce": instance_nonce,
            "sinceSeq": 0
        }))
        .await;
    let mut saw_caught_up = false;
    let mut replayed_count = 0usize;
    for _ in 0..30 {
        let ev = session.recv_encrypted().await;
        if ev["type"] == "stream_event" {
            replayed_count += 1;
        }
        if ev["type"] == "stream_caught_up" {
            saw_caught_up = true;
            break;
        }
    }
    assert!(saw_caught_up);
    assert!(replayed_count >= 1);

    // 7. Instant revocation disconnects active session & blocks reconnect over LAN and Relay
    let revoke_res = client
        .delete(format!(
            "{}/api/hub/mobile/clients/{paired_client_id}",
            server.url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(revoke_res.status().as_u16(), 200);
    let revoke_json: Value = revoke_res.json().await.unwrap();
    assert_eq!(revoke_json["revoked"], true);
    assert_eq!(revoke_json["disconnectedSessions"], 1);

    let revoked_notice = session.recv_encrypted().await;
    assert_eq!(revoked_notice["type"], "auth_revoked");

    let lan_err =
        TestNoiseSession::connect(&lan_ws_url, &iphone_keys, parsed_uri.runtime_public_key)
            .await
            .err()
            .expect("revoked client must be rejected on LAN");
    assert!(
        lan_err.contains("HANDSHAKE_REJECTED:client_revoked"),
        "{lan_err}"
    );

    let relay_err = TestNoiseSession::connect(
        &relay_client_url,
        &iphone_keys,
        parsed_uri.runtime_public_key,
    )
    .await
    .err()
    .expect("revoked client must be rejected on Relay");
    assert!(
        relay_err.contains("HANDSHAKE_REJECTED:client_revoked"),
        "{relay_err}"
    );

    server.stop();
    server.wait_for_shutdown().await;
    relay.shutdown().await;
}

// ===========================================================================
// 7. Feishu ChannelManager & HubChannelWorkspaceBackend Wiring Parity
// ===========================================================================

#[tokio::test]
async fn feishu_channel_manager_and_workspace_backend_wiring_parity() {
    use mgs_hub::channels::{
        ChannelWorkspace, ChannelWorkspaceBackend, CloseTaskBackendOptions, CreateTaskBackendInput,
        ListTasksBackendOptions,
    };
    use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
    use mgs_hub::terminal::TerminalManager;
    use mgs_protocol::TaskInteractionMode;
    use mgs_server::{HubChannelWorkspaceBackend, HubChannelWorkspaceBackendDeps};

    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&hub_dir).unwrap();
    init_git_repo(&repo_dir);
    init_project(
        &repo_dir,
        InitProjectInput {
            name: Some("FeishuWiredRepo".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let reg = register_hub_project_in_hub(
        &hub_dir,
        &repo_dir,
        RegisterHubProjectOptions {
            name: Some("FeishuWiredRepo".into()),
            activate: Some(true),
        },
    )
    .unwrap()
    .project;

    // 1. Default Hub-mode server wires FeishuChannelManager automatically (deps.feishu == None)
    let mut cfg = HubServerConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = true;
    let handle = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::new();

    let get_res = client
        .get(format!("{}/api/hub/feishu", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(get_res.status().as_u16(), 200);
    let initial: Value = get_res.json().await.unwrap();
    assert_eq!(initial["source"], "settings");
    assert_eq!(initial["enabled"], false);
    assert_eq!(initial["state"], "disabled");
    assert_eq!(initial["defaultProjectId"], GENERAL_WORKSPACE_ID);
    assert_eq!(initial["secretSet"], false);

    // Invalid appId rejected with 400
    let bad_app = client
        .put(format!("{}/api/hub/feishu", handle.url))
        .json(&json!({ "appId": "bad_id" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_app.status().as_u16(), 400);

    // Save valid settings (disabled) + secret + defaultProjectId -> persists & updates view
    let put_res = client
        .put(format!("{}/api/hub/feishu", handle.url))
        .json(&json!({
            "enabled": false,
            "appId": "cli_a1b2c3d4e5",
            "openId": "ou_1234567890abcdef",
            "appSecret": "test-secret-value-xyz",
            "defaultProjectId": reg.id,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_res.status().as_u16(), 200);
    let saved: Value = put_res.json().await.unwrap();
    assert_eq!(saved["appId"], "cli_a1b2c3d4e5");
    assert_eq!(saved["openId"], "ou_1234567890abcdef");
    assert_eq!(saved["secretSet"], true);
    assert_eq!(saved["defaultProjectId"], reg.id);
    assert_eq!(saved["state"], "disabled");

    // Test send while disabled -> 400 invalid_input
    let test_res = client
        .post(format!("{}/api/hub/feishu/test", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(test_res.status().as_u16(), 400);

    // DELETE /api/hub/feishu/focus?taskId=stale -> 409 conflict; unconditional clear -> 200
    let stale_focus = client
        .delete(format!(
            "{}/api/hub/feishu/focus?taskId=task-stale01",
            handle.url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(stale_focus.status().as_u16(), 409);

    let clear_focus = client
        .delete(format!("{}/api/hub/feishu/focus", handle.url))
        .send()
        .await
        .unwrap();
    assert_eq!(clear_focus.status().as_u16(), 200);

    handle.stop();
    handle.wait_for_shutdown().await;

    // 2. Direct HubChannelWorkspaceBackend verification (task lifecycle, dirty close guard, event bus)
    let bus = RuntimeEventBus::new(RuntimeEventBusOptions::default());
    let received_events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let rx_ev = Arc::clone(&received_events);
    let ws = ChannelWorkspace {
        id: reg.id.clone(),
        name: reg.name.clone(),
        root: reg.root.clone(),
        node_id: Some("local".to_string()),
        node_name: None,
        online: Some(true),
        is_general: None,
    };
    let ws_list = ws.clone();
    let backend = HubChannelWorkspaceBackend::new(HubChannelWorkspaceBackendDeps {
        hub_dir: hub_dir.clone(),
        executor: empty_executor(),
        node_tunnel: None,
        preview_manager: Arc::new(PreviewManager::new(PreviewManagerOptions::default())),
        terminal_manager: Arc::new(TerminalManager::new()),
        event_bus: bus.clone(),
        ensure_watcher_for: Arc::new(|_| {}),
        broadcast_ui: Arc::new(|_| {}),
        resolve_projects: Arc::new(move || vec![ws_list.clone()]),
        github_deps: None,
    });

    assert_eq!(
        backend.get_node_display_name("local").as_deref(),
        Some("本机")
    );
    assert!(backend.list_models_for_node("local").is_some());

    let sub = backend.subscribe(Arc::new(move |ev| {
        rx_ev.lock().unwrap().push(ev);
    }));
    bus.publish(
        json!({ "type": "task.updated", "root": reg.root, "taskId": "task-feishu1" }),
        RuntimeEventSource::Local,
    );
    {
        let evs = received_events.lock().unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0]["nodeId"], "local");
        assert_eq!(evs[0]["taskId"], "task-feishu1");
    }
    sub.unsubscribe();

    let created_id = backend
        .create_task(
            &ws,
            CreateTaskBackendInput {
                initial_prompt: "Feishu backend task".to_string(),
                use_worktree: true,
                mode: Some(TaskInteractionMode::Plan),
            },
        )
        .await
        .unwrap();
    let listed = backend
        .list_tasks(&ws, ListTasksBackendOptions::default())
        .await
        .unwrap();
    assert!(listed.iter().any(|t| t.id == created_id));

    backend
        .set_task_mode(&ws, &created_id, TaskInteractionMode::Auto)
        .await
        .unwrap();
    let state = backend
        .read_task(&ws, &created_id)
        .await
        .unwrap()
        .expect("task exists");
    assert_eq!(state.mode, TaskInteractionMode::Auto);

    // Dirty the worktree -> close_task without discard_worktree returns needs_worktree_decision=true
    let wt_path = PathBuf::from(state.worktree.path.as_deref().unwrap());
    fs::write(wt_path.join("index.ts"), "export const v = 42;\n").unwrap();
    let diff = backend.get_task_diff(&ws, &created_id).await.unwrap();
    assert_eq!(diff.diff_stats.files_changed, 1);

    let needs_decision = backend
        .close_task(&ws, &created_id, CloseTaskBackendOptions::default())
        .await
        .unwrap();
    assert!(!needs_decision.closed);
    assert_eq!(needs_decision.needs_worktree_decision, Some(true));

    let forced_close = backend
        .close_task(
            &ws,
            &created_id,
            CloseTaskBackendOptions {
                discard_worktree: Some(true),
            },
        )
        .await
        .unwrap();
    assert!(forced_close.closed);
    assert_eq!(forced_close.worktree_cleaned, Some(true));
    bus.dispose();
}

#[tokio::test]
async fn task_preview_start_command_override_persist_and_stop() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo = tmp.path().join("preview-web-app");
    fs::create_dir_all(&hub_dir).unwrap();
    init_git_repo(&repo);
    init_project(
        &repo,
        InitProjectInput {
            name: Some("preview-web-app".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    fs::write(repo.join("index.html"), "<h1>Mangosteen Preview</h1>").unwrap();

    let task = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Live Preview Route Test".into()),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mut cfg = HubServerConfig::new(&repo);
    cfg.hub_dir = Some(hub_dir);
    let srv = start_hub_server(
        cfg,
        HubServerDeps {
            executor: Some(empty_executor()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let client = reqwest::Client::new();
    let override_cmd = "python3 -m http.server $PORT --bind 127.0.0.1";

    // Start preview with explicit command override + persist=true
    let start_res = client
        .post(format!("{}/api/tasks/{}/preview", srv.url, task.id))
        .json(&json!({
            "command": override_cmd,
            "persist": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(start_res.status().as_u16(), 200);
    let start_json: Value = start_res.json().await.unwrap();
    assert_eq!(start_json["preview"]["state"], "running");
    assert_eq!(start_json["preview"]["command"], override_cmd);
    let preview_url = start_json["preview"]["url"].as_str().unwrap().to_string();
    assert!(preview_url.starts_with("http://127.0.0.1:"));

    // Verify worktree.previewCommand was persisted into .mangosteen/project.json
    let meta = mgs_core::engine::read_project_meta(&repo).unwrap();
    assert_eq!(
        meta.worktree
            .as_ref()
            .and_then(|w| w.preview_command.as_deref()),
        Some(override_cmd)
    );

    // Verify the live server serves our static index.html
    let page_html = client
        .get(&preview_url)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(page_html.contains("Mangosteen Preview"));

    // Verify GET /api/tasks/:id/preview reflects running state
    let get_json: Value = client
        .get(format!("{}/api/tasks/{}/preview", srv.url, task.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(get_json["preview"]["state"], "running");

    // Stop cleanly via DELETE /api/tasks/:id/preview
    let stop_json: Value = client
        .delete(format!("{}/api/tasks/{}/preview", srv.url, task.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stop_json["preview"]["state"], "stopped");

    srv.stop();
    srv.wait_for_shutdown().await;
}
