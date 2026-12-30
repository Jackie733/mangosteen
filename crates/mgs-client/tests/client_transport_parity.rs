//! Integration & parity test suite for Track 4B (`crates/mgs-client`):
//! 1. `LocalInProcessTransport` driving a real temp project + `mgs-server` in-process (zero HTTP hop)
//! 2. `RemoteHttpWsTransport` against a live `mgs_server::start_hub_server` (`scope=local`, live WS events)
//! 3. `NoiseMobileTransport` & `NoisePairingClient` full E2EE handshake + RPC against live `mgs-server`
//!    over BOTH direct LAN `/ws/mobile` AND live `mgs_relay::spawn_server`
//! 4. `ConnectionRegistry`, `hub_watcher`, and `provisioner` parity (snapshot parsing, deduplicated
//!    badge counts, `DeepLinkSourceSnapshot` conversion, `should_refresh_for_ws_event`, URL/probe/SSH
//!    config parsing, script safety, and live watcher sync).

use std::collections::HashMap;
#[cfg(unix)]
use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mgs_client::deeplink::{DeepLinkResolution, parse_mangosteen_deeplink, resolve_deeplink};
use mgs_client::events::{BroadcastEventSink, ClientEvent};
use mgs_client::hub_watcher::{
    HubWatcherContext, build_local_ws_url, build_native_notification_for_event, hub_origin,
    should_refresh_for_ws_event, spawn_joined_watchers,
};
use mgs_client::profiles::{
    DesktopConfig, HubProfileKind, ProfileMetadataPatch, upsert_profile_with_meta,
};
#[cfg(unix)]
use mgs_client::provisioner::BootstrapJsonLine;
use mgs_client::provisioner::{
    CREATE_NO_WINDOW, HttpHubProbe, HubBootstrapOptions, MgsBinaryBuildInfo,
    MobileExportScriptOptions, ResolvedHubReleaseInstaller, SshTunnelManager, TargetMgsState,
    WslKeepaliveStatus, build_hub_bootstrap_script, build_mobile_export_script,
    build_node_bootstrap_script, build_schtasks_create_args, build_schtasks_delete_args,
    build_ssh_forward_unit_script, classify_ssh_tunnel_error, compare_semver,
    cross_check_runtime_identity, is_hub_state_explicitly_idle, is_insecure_non_loopback_url,
    is_loopback_hub_url, parse_cli_status_json, parse_mobile_export_status_json,
    parse_schtasks_query_output, parse_semver_tuple, parse_ssh_config_hosts,
    parse_target_mgs_state, redact_secrets_in_text, release_is_newer_than_build,
    running_hub_matches_binary, select_latest_hub_release_installer, shell_single_quote,
    should_fetch_installer_for_target, should_fetch_remote_installer, should_seed_binary,
    should_seed_binary_build, validate_bind_or_remote_host, validate_port,
    validate_ssh_forward_spec, validate_ssh_target, wsl_keepalive_task_name,
};
use mgs_client::registry::{
    ConnectionRegistry, ConnectionStatus, DirectConnectionStatus, LocalServiceStatus,
    MobileExportStatus, SourceOnlineUpdate, WorkspaceElicitationItem, WorkspaceInboxSnapshot,
    WorkspaceInboxTaskItem, WorkspaceSnapshot, WorkspaceSourceSnapshot,
    compute_deduplicated_badge_count, merge_workspace_items, merge_workspace_tasks,
    parse_source_snapshot_payload,
};
use mgs_client::transport::{
    HubTransport, LocalInProcessConfig, LocalInProcessTransport, MOBILE_MAX_SINGLE_PAYLOAD_BYTES,
    MobileConnectionState, MobileRouteKind, MobileTransportChunking, MobileTransportRouting,
    NoiseMobileTransport, NoisePairingClient, PairedRuntimeEndpoint, RemoteHttpWsTransport,
    TransportError, TransportEvent,
};
use mgs_crypto::mobile_auth::{
    PairingUriParams, build_pairing_uri, compute_relay_mailbox_id, parse_pairing_uri,
};
use mgs_crypto::noise::{generate_x25519_key_pair, to_base64_url};
use mgs_protocol::mobile::RoutePreference;
use mgs_relay::{RelayConfig, spawn_server};
use mgs_server::{HubServerConfig, HubServerDeps, start_hub_server};
use serde_json::{Value, json};
use tempfile::TempDir;

fn init_temp_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Mangosteen Test")
            .env("GIT_AUTHOR_EMAIL", "test@mangosteen.local")
            .env("GIT_COMMITTER_NAME", "Mangosteen Test")
            .env("GIT_COMMITTER_EMAIL", "test@mangosteen.local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    std::fs::write(dir.join("README.md"), "# Demo Repo\n").unwrap();
    std::fs::write(dir.join("hello.txt"), "hello world\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial commit"]);
}

// =============================================================================
// 1. LocalInProcessTransport (Zero HTTP hop, direct HubApiHandler + EventBus)
// =============================================================================

#[tokio::test]
async fn local_in_process_transport_drives_temp_project_with_zero_http_hop() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("demo-repo");
    let hub_dir = tmp.path().join("hub");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_temp_git_repo(&repo_dir);

    let mut cfg = LocalInProcessConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.hub_mode = true;
    let transport = LocalInProcessTransport::new(cfg).expect("create local in-process transport");
    let dyn_transport: Arc<dyn HubTransport> = Arc::new(transport.clone());

    // Subscribe directly to in-process RuntimeEventBus before mutating.
    let mut sub = dyn_transport
        .subscribe_events()
        .await
        .expect("subscribe in-process events");
    match sub.recv().await {
        Some(TransportEvent::Connected {
            rtt_ms: Some(0), ..
        }) => {}
        other => panic!("expected zero-hop Connected event, got {other:?}"),
    }

    // Fetch hub state (`scope=local`) directly in-process.
    let state = dyn_transport
        .fetch_hub_state()
        .await
        .expect("fetch hub state");
    assert_eq!(state["scope"], "local");
    assert_eq!(state["runtimeId"], transport.runtime_id());
    let projects = state["projects"].as_array().expect("projects array");
    let project_id = projects[0]["id"].as_str().expect("project id").to_string();

    // Fetch attention queue (`scope=local`).
    let attention = dyn_transport
        .fetch_attention()
        .await
        .expect("fetch attention");
    assert!(attention.is_object());

    // Create a task via HubTransport.
    let created = dyn_transport
        .create_task(
            &project_id,
            json!({
                "title": "In-process zero-hop task",
                "prompt": "Verify direct in-process core dispatch",
            }),
        )
        .await
        .expect("create task in-process");
    let task_id = created["detail"]["state"]["id"]
        .as_str()
        .expect("task id")
        .to_string();
    assert!(task_id.starts_with("task-"));

    // Confirm live event arrived directly from RuntimeEventBus (zero WebSocket hop).
    let mut saw_task_event = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(TransportEvent::HubEvent {
            event_type,
            payload,
            ..
        })) = tokio::time::timeout(Duration::from_millis(500), sub.recv()).await
            && (event_type == "task.created" || event_type == "task.updated")
            && payload.get("taskId").and_then(Value::as_str) == Some(task_id.as_str())
        {
            saw_task_event = true;
            break;
        }
    }
    assert!(
        saw_task_event,
        "expected live task event from RuntimeEventBus"
    );

    // List tasks, read task detail, and read task diff.
    let list = dyn_transport
        .list_tasks(&project_id)
        .await
        .expect("list tasks");
    let list_arr = list["items"].as_array().expect("items array");
    assert!(
        list_arr
            .iter()
            .any(|t| t["id"].as_str() == Some(task_id.as_str()))
    );

    let detail = dyn_transport
        .get_task_detail(&project_id, &task_id)
        .await
        .expect("get task detail");
    let detail_title = detail["state"]["title"]
        .as_str()
        .or_else(|| detail["detail"]["state"]["title"].as_str())
        .unwrap_or("");
    assert_eq!(detail_title, "In-process zero-hop task");

    let diff = dyn_transport
        .get_task_diff(&project_id, &task_id)
        .await
        .expect("get task diff");
    assert!(diff.is_object());

    // Arbitrary local JSON request (`/api/health`) works in-process with zero socket.
    let health = dyn_transport
        .http_json_request("GET", "/api/health", None)
        .await
        .expect("in-process health");
    assert_eq!(health["ok"], true);
    assert_eq!(health["runtimeId"], transport.runtime_id());

    // Invalid delivery action rejected locally before dispatch.
    let bad_deliver = dyn_transport
        .deliver_task(&project_id, &task_id, "rm-rf", json!({}))
        .await;
    assert!(matches!(bad_deliver, Err(TransportError::InvalidInput(_))));

    // Unknown elicitation surfaces structured RemoteError.
    let missing_elicit = dyn_transport
        .resolve_elicitation("run-none", "elicit-none", json!({ "action": "accept" }))
        .await;
    assert!(matches!(
        missing_elicit,
        Err(TransportError::RemoteError { .. })
    ));

    transport.shutdown_async().await;
}

// =============================================================================
// 2. RemoteHttpWsTransport & HubWatcher against Live `mgs_server::start_hub_server`
// =============================================================================

#[tokio::test]
async fn remote_http_ws_transport_and_hub_watcher_against_live_server() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("remote-repo");
    let hub_dir = tmp.path().join("hub");
    let config_dir = tmp.path().join("desktop-config");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_temp_git_repo(&repo_dir);

    let mut srv_cfg = HubServerConfig::new(&repo_dir);
    srv_cfg.hub_dir = Some(hub_dir.clone());
    srv_cfg.hub_mode = true;
    srv_cfg.port = 0;
    let server = start_hub_server(srv_cfg, HubServerDeps::default())
        .await
        .expect("start live hub server");

    let remote = RemoteHttpWsTransport::new(&server.url, None).expect("build remote transport");

    // Subscribe to live `/ws?scope=local`.
    let mut sub = remote
        .subscribe_events()
        .await
        .expect("subscribe remote ws");
    match sub.recv().await {
        Some(TransportEvent::Connected { .. }) => {}
        other => panic!("expected Connected event, got {other:?}"),
    }

    // `scope=local` is enforced even when caller passes `/api/hub/state` without query string.
    let state_via_generic = remote
        .http_json_request("GET", "/api/hub/state", None)
        .await
        .expect("generic hub state");
    assert_eq!(state_via_generic["scope"], "local");

    let state = remote.fetch_hub_state().await.expect("fetch_hub_state");
    assert_eq!(state["scope"], "local");
    let runtime_id = state["runtimeId"].as_str().expect("runtimeId").to_string();
    let project_id = state["projects"][0]["id"]
        .as_str()
        .expect("project id")
        .to_string();

    let attention = remote.fetch_attention().await.expect("fetch_attention");
    assert!(attention.is_object());

    // Create task over HTTP and assert live WS event is pushed.
    let created = remote
        .create_task(
            &project_id,
            json!({
                "title": "Remote HTTP+WS parity task",
                "prompt": "Verify live WS event delivery",
            }),
        )
        .await
        .expect("create task over HTTP");
    let task_id = created["detail"]["state"]["id"]
        .as_str()
        .expect("task id")
        .to_string();

    let mut received_ws_event = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(TransportEvent::HubEvent {
            event_type,
            payload,
            ..
        })) = tokio::time::timeout(Duration::from_millis(500), sub.recv()).await
            && (event_type == "task.created" || event_type == "task.updated")
            && payload.get("taskId").and_then(Value::as_str) == Some(task_id.as_str())
        {
            received_ws_event = true;
            break;
        }
    }
    assert!(received_ws_event, "expected live WS event from live server");

    let tasks = remote.list_tasks(&project_id).await.expect("list tasks");
    assert!(
        tasks["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"].as_str() == Some(task_id.as_str()))
    );
    let detail = remote
        .get_task_detail(&project_id, &task_id)
        .await
        .expect("get task detail");
    assert_eq!(
        detail["state"]["title"]
            .as_str()
            .or_else(|| detail["detail"]["state"]["title"].as_str()),
        Some("Remote HTTP+WS parity task")
    );
    let diff = remote
        .get_task_diff(&project_id, &task_id)
        .await
        .expect("get task diff");
    assert!(diff.is_object());

    // Force-refresh server snapshot cache so `hub_watcher`'s immediate `/api/hub/state?scope=local`
    // sees the newly created open task without waiting for the 3s project snapshot TTL.
    let refreshed_state = remote
        .http_json_request("GET", "/api/hub/state?scope=local&stats=1", None)
        .await
        .expect("force-refresh hub state");
    assert_eq!(refreshed_state["scope"], "local");

    // Verify `spawn_joined_watchers` connects, binds runtimeId, populates registry, and emits ClientEvents!
    let mut cfg = DesktopConfig::default();
    upsert_profile_with_meta(
        &mut cfg,
        Some("p-live".into()),
        "Live Test Hub".into(),
        server.url.clone(),
        true,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::ManualUrl),
            include_in_workspace: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    // Unjoined legacy profile MUST NOT be spawned.
    upsert_profile_with_meta(
        &mut cfg,
        Some("p-unjoined".into()),
        "Unjoined".into(),
        "http://127.0.0.1:59999".into(),
        false,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::ManualUrl),
            include_in_workspace: Some(false),
            ..Default::default()
        },
    )
    .unwrap();

    let cfg_arc = Arc::new(Mutex::new(cfg));
    let registry = Arc::new(ConnectionRegistry::new());
    let ssh_tunnel = Arc::new(SshTunnelManager::new());
    let event_bus = BroadcastEventSink::with_default_capacity();
    let mut client_rx = event_bus.subscribe();

    let ctx = HubWatcherContext::new(
        config_dir.clone(),
        Arc::clone(&cfg_arc),
        Arc::clone(&registry),
        Arc::clone(&ssh_tunnel),
        event_bus.into_shared(),
    );

    let spawned = spawn_joined_watchers(ctx);
    assert_eq!(spawned.len(), 1);
    assert_eq!(spawned[0].0, "p-live");

    // Wait for `p-live` to become Online and bind its `runtimeId`.
    let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    let mut went_online = false;
    while tokio::time::Instant::now() < wait_deadline {
        if let Some(meta) = registry.get_meta("p-live")
            && meta.status == ConnectionStatus::Online
        {
            assert_eq!(meta.runtime_id.as_deref(), Some(runtime_id.as_str()));
            went_online = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(went_online, "hub_watcher did not reach Online state");

    // Confirm config bound runtime_id and snapshot contains project + task.
    {
        let cfg_guard = cfg_arc.lock().unwrap();
        let prof = cfg_guard
            .profiles
            .iter()
            .find(|p| p.id == "p-live")
            .unwrap();
        assert_eq!(prof.runtime_id.as_deref(), Some(runtime_id.as_str()));
        let ws_snap = registry.build_workspace_snapshot(&cfg_guard);
        assert_eq!(ws_snap.sources.len(), 1);
        assert_eq!(ws_snap.sources[0].status, ConnectionStatus::Online);
        assert!(
            ws_snap.sources[0]
                .projects
                .iter()
                .any(|p| p.id == project_id)
        );
        assert!(ws_snap.tasks.iter().any(|t| t.task_id == task_id));
    }

    // Confirm ClientEvents (WorkspaceChanged + BadgeCountChanged + ConnectionStatusChanged) were emitted.
    let mut saw_workspace_changed = false;
    let mut saw_badge = false;
    let mut saw_online_status = false;
    while let Ok(ev) = client_rx.try_recv() {
        match ev {
            ClientEvent::WorkspaceChanged { .. } => saw_workspace_changed = true,
            ClientEvent::BadgeCountChanged { .. } => saw_badge = true,
            ClientEvent::ConnectionStatusChanged { status, .. } if status == "online" => {
                saw_online_status = true;
            }
            _ => {}
        }
    }
    assert!(saw_workspace_changed);
    assert!(saw_badge);
    assert!(saw_online_status);

    registry.stop_all_watchers();
    drop(sub);
    server.stop();
    server.wait_for_shutdown().await;
}

// =============================================================================
// 3. NoiseMobileTransport + NoisePairingClient over BOTH LAN `/ws/mobile` AND live `mgs-relay`
// =============================================================================

#[tokio::test]
async fn noise_mobile_transport_full_e2ee_over_lan_and_live_mgs_relay() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("mobile-repo");
    let hub_dir = tmp.path().join("hub");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_temp_git_repo(&repo_dir);

    // 1. Start live `mgs-relay` with auth token.
    let relay = spawn_server(RelayConfig {
        host: "127.0.0.1".into(),
        port: 0,
        relay_token: Some("relay-test-secret-42".into()),
        ..Default::default()
    })
    .await
    .expect("spawn live mgs-relay");

    // 2. Start live `mgs-server`.
    let mut srv_cfg = HubServerConfig::new(&repo_dir);
    srv_cfg.hub_dir = Some(hub_dir.clone());
    srv_cfg.hub_mode = true;
    srv_cfg.port = 0;
    let server = start_hub_server(srv_cfg, HubServerDeps::default())
        .await
        .expect("start hub server");

    let http = reqwest::Client::builder().no_proxy().build().unwrap();

    // Configure server's mobile relay connection.
    let cfg_resp = http
        .put(format!("{}/api/hub/mobile/config", server.url))
        .json(&json!({
            "relayUrl": relay.ws_base_url(),
            "relayToken": "relay-test-secret-42",
            "lanEnabled": true,
        }))
        .send()
        .await
        .expect("put mobile config");
    assert!(cfg_resp.status().is_success());
    let mobile_status: Value = cfg_resp.json().await.unwrap();
    let runtime_id = mobile_status["runtimeId"].as_str().unwrap().to_string();
    let pub_key_b64 = mobile_status["publicKeyB64"].as_str().unwrap().to_string();
    let mailbox_id = mobile_status["mailboxId"].as_str().unwrap().to_string();
    assert_eq!(
        mailbox_id,
        compute_relay_mailbox_id(&runtime_id, &pub_key_b64)
    );

    // Wait for runtime's outbound relay tunnel to register mailbox.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if relay.stats().online_mailboxes >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        relay.stats().online_mailboxes >= 1,
        "runtime did not connect to live mgs-relay"
    );

    // 3. Create single-use pairing invite on host.
    let lan_ws_url = format!("{}/ws/mobile", server.url.replace("http://", "ws://"));
    let inv_resp = http
        .post(format!("{}/api/hub/mobile/invites", server.url))
        .json(&json!({
            "lanAddress": lan_ws_url,
            "policy": {
                "projectScope": "all",
                "canChat": true,
                "canElicit": true,
                "canDeliver": true,
            }
        }))
        .send()
        .await
        .expect("create invite");
    assert_eq!(inv_resp.status().as_u16(), 201);
    let inv_body: Value = inv_resp.json().await.unwrap();
    let invite_id = inv_body["invite"]["inviteId"].as_str().unwrap().to_string();
    let raw_uri = inv_body["invite"]["uri"].as_str().unwrap().to_string();

    // 3a. Verify tampered `rpk` in QR URI fails fast with `PubkeyMismatch` (MITM protection)!
    let parsed_orig = parse_pairing_uri(&raw_uri).unwrap();
    let fake_key = generate_x25519_key_pair();
    let tampered_uri = build_pairing_uri(PairingUriParams {
        runtime_id: &parsed_orig.runtime_id,
        runtime_public_key_b64: &to_base64_url(fake_key.public_key()),
        invite_id: &parsed_orig.invite_id,
        relay_url: None,
        lan_address: Some(&lan_ws_url),
    });
    let mitm_client =
        NoisePairingClient::from_uri(&tampered_uri, generate_x25519_key_pair(), "MITM Test", None)
            .unwrap();
    let mitm_res = mitm_client.pair(|_sas| async {}).await;
    assert!(matches!(mitm_res, Err(TransportError::PubkeyMismatch)));

    // 3b. Run genuine `Noise_XX` pairing OVER LIVE `mgs-relay` (omitting LAN to force Relay route)!
    let relay_only_uri = build_pairing_uri(PairingUriParams {
        runtime_id: &parsed_orig.runtime_id,
        runtime_public_key_b64: &parsed_orig.runtime_public_key_b64,
        invite_id: &parsed_orig.invite_id,
        relay_url: Some(&relay.ws_base_url()),
        lan_address: None,
    });
    let mobile_keys = generate_x25519_key_pair();
    let pairing_client = NoisePairingClient::from_uri(
        &relay_only_uri,
        mobile_keys.clone(),
        "iPhone 16 Pro",
        Some("relay-test-secret-42".into()),
    )
    .expect("build pairing client");

    let http_approve = http.clone();
    let server_url_approve = server.url.clone();
    let invite_id_approve = invite_id.clone();
    let observed_sas = Arc::new(Mutex::new(None::<String>));
    let observed_sas_cb = Arc::clone(&observed_sas);

    let outcome = pairing_client
        .pair(move |sas| {
            let http = http_approve.clone();
            let base = server_url_approve.clone();
            let inv_id = invite_id_approve.clone();
            let slot = Arc::clone(&observed_sas_cb);
            async move {
                *slot.lock().unwrap() = Some(sas.clone());
                // Poll host invite until `pending_approval` with identical 6-digit SAS code.
                for _ in 0..40 {
                    let resp = http
                        .get(format!("{base}/api/hub/mobile/invites/{inv_id}"))
                        .send()
                        .await
                        .unwrap();
                    let body: Value = resp.json().await.unwrap();
                    if body["invite"]["status"] == "pending_approval" {
                        assert_eq!(body["invite"]["sasCode"].as_str(), Some(sas.as_str()));
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                let app_resp = http
                    .post(format!("{base}/api/hub/mobile/invites/{inv_id}/approve"))
                    .json(&json!({ "name": "iPhone 16 Pro" }))
                    .send()
                    .await
                    .unwrap();
                assert!(app_resp.status().is_success());
            }
        })
        .await
        .expect("Noise_XX pairing over live relay");

    assert_eq!(outcome.runtime_id, runtime_id);
    assert_eq!(outcome.route, MobileRouteKind::BlindRelay);
    assert_eq!(outcome.sas_code.len(), 6);
    assert_eq!(
        observed_sas.lock().unwrap().as_deref(),
        Some(outcome.sas_code.as_str())
    );
    let paired_client_id = outcome.client_id.clone();
    assert!(paired_client_id.starts_with("mob-"));

    // 4. Connect `NoiseMobileTransport` over Direct LAN `/ws/mobile` (Noise_IK 1-RTT).
    let lan_endpoint = PairedRuntimeEndpoint::new(
        &runtime_id,
        &pub_key_b64,
        Some(lan_ws_url.clone()),
        None,
        None,
    );
    let lan_transport = NoiseMobileTransport::new(lan_endpoint, mobile_keys.clone(), None);
    let lan_ack = lan_transport
        .connect()
        .await
        .expect("Noise_IK connect over LAN");
    assert_eq!(lan_ack.client_id, paired_client_id);
    assert_eq!(lan_ack.runtime_id, runtime_id);
    assert_eq!(
        lan_transport.active_route().await,
        Some(MobileRouteKind::LanDirect)
    );
    assert!(lan_transport.state().is_online());

    // Heartbeat ping/pong over encrypted Noise channel.
    let rtt = lan_transport.ping().await.expect("LAN Noise ping");
    assert!(rtt < 5_000);

    // Subscribe to encrypted live events (`stream_resume`).
    let mut lan_sub = lan_transport
        .subscribe_events()
        .await
        .expect("subscribe LAN Noise events");

    // Fetch snapshot via HubTransport trait.
    let lan_snap = lan_transport
        .fetch_hub_state()
        .await
        .expect("LAN fetch_hub_state");
    assert_eq!(lan_snap["runtimeId"], runtime_id);
    let project_id = lan_snap["projects"][0]["id"]
        .as_str()
        .expect("project id")
        .to_string();

    // Create task over LAN Noise_IK (auto idempotency key) & verify encrypted stream event!
    let created_lan = lan_transport
        .create_task(
            &project_id,
            json!({
                "title": "LAN Noise_IK task",
                "prompt": "Created over Noise_IK direct LAN",
            }),
        )
        .await
        .expect("create task over LAN Noise");
    let lan_task_id = created_lan["detail"]["state"]["id"]
        .as_str()
        .expect("lan task id")
        .to_string();

    let mut saw_lan_stream_event = false;
    let stream_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < stream_deadline {
        if let Ok(Some(TransportEvent::HubEvent {
            event_type,
            payload,
            ..
        })) = tokio::time::timeout(Duration::from_millis(500), lan_sub.recv()).await
            && (event_type == "task.created" || event_type == "task.updated")
            && payload.get("taskId").and_then(Value::as_str) == Some(lan_task_id.as_str())
        {
            saw_lan_stream_event = true;
            break;
        }
    }
    assert!(
        saw_lan_stream_event,
        "expected encrypted stream_event over LAN Noise"
    );

    // Exercise chunked outgoing RPC (> 44 KiB payload) via `/v1/uploads`!
    let big_bytes = vec![b'A'; MOBILE_MAX_SINGLE_PAYLOAD_BYTES + 12_000];
    let big_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &big_bytes);
    let upload_resp = lan_transport
        .rpc_request(
            "POST",
            "/v1/uploads",
            Some(json!({
                "files": [{ "name": "chunked.txt", "dataB64": big_b64 }]
            })),
            None,
        )
        .await
        .expect("chunked upload over Noise");
    assert_eq!(upload_resp.status, 201);
    assert_eq!(
        upload_resp.body["attachments"][0]["name"].as_str(),
        Some("chunked.txt")
    );

    drop(lan_sub);
    lan_transport.disconnect().await;

    // 5. Connect `NoiseMobileTransport` over live `mgs-relay` (`BlindRelay`)!
    let relay_endpoint = PairedRuntimeEndpoint::new(
        &runtime_id,
        &pub_key_b64,
        None,
        Some(relay.ws_base_url()),
        Some("relay-test-secret-42".into()),
    );
    let relay_transport = NoiseMobileTransport::new(relay_endpoint, mobile_keys.clone(), None);
    let relay_ack = relay_transport
        .connect()
        .await
        .expect("Noise_IK connect over Blind Relay");
    assert_eq!(relay_ack.client_id, paired_client_id);
    assert_eq!(
        relay_transport.active_route().await,
        Some(MobileRouteKind::BlindRelay)
    );

    let relay_rtt = relay_transport.ping().await.expect("Relay Noise ping");
    assert!(relay_rtt < 5_000);

    let relay_tasks = relay_transport
        .list_tasks(&project_id)
        .await
        .expect("list tasks over Blind Relay");
    assert!(
        relay_tasks["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"].as_str() == Some(lan_task_id.as_str()))
    );

    let relay_detail = relay_transport
        .get_task_detail(&project_id, &lan_task_id)
        .await
        .expect("get task detail over Blind Relay");
    assert_eq!(
        relay_detail["state"]["title"]
            .as_str()
            .or_else(|| relay_detail["detail"]["state"]["title"].as_str()),
        Some("LAN Noise_IK task")
    );

    let relay_diff = relay_transport
        .get_task_diff(&project_id, &lan_task_id)
        .await
        .expect("get task diff over Blind Relay");
    assert!(relay_diff.is_object());

    // 6. Revoke mobile client and verify BOTH LAN and Relay reconnects fail fast with `client_revoked`.
    let rev_resp = http
        .delete(format!(
            "{}/api/hub/mobile/clients/{paired_client_id}",
            server.url
        ))
        .send()
        .await
        .expect("revoke client");
    assert!(rev_resp.status().is_success());

    // Brief yield to let server close active session.
    tokio::time::sleep(Duration::from_millis(100)).await;
    relay_transport.disconnect().await;

    let lan_revoked = lan_transport.connect().await;
    assert!(matches!(
        lan_revoked,
        Err(TransportError::ServerRejected { ref code, .. }) if code == "client_revoked"
    ));
    assert!(lan_transport.state().is_revoked());

    let relay_revoked = relay_transport
        .reconnect_with_backoff(3, Duration::from_millis(50), Duration::from_millis(200))
        .await;
    assert!(matches!(
        relay_revoked,
        Err(TransportError::ServerRejected { ref code, .. }) if code == "client_revoked"
    ));
    assert!(matches!(
        relay_transport.state(),
        MobileConnectionState::Revoked { .. }
    ));

    server.stop();
    server.wait_for_shutdown().await;
    relay.shutdown().await;
}

#[test]
fn mobile_transport_routing_and_chunking_parity() {
    let ep = PairedRuntimeEndpoint::new(
        "11111111-1111-4111-8111-111111111111",
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        Some("192.168.1.50:4318".into()),
        Some("https://relay.example.com/v1".into()),
        Some("tok-99".into()),
    );

    // Default Automatic order: LAN first, Blind Relay second.
    let routes = MobileTransportRouting::candidate_routes(&ep, None, None);
    assert_eq!(routes.len(), 2);
    assert_eq!(routes[0].0, MobileRouteKind::LanDirect);
    assert_eq!(routes[0].1, "ws://192.168.1.50:4318/ws/mobile");
    assert_eq!(routes[1].0, MobileRouteKind::BlindRelay);
    assert!(
        routes[1]
            .1
            .starts_with("wss://relay.example.com/v1/client?")
    );
    assert!(routes[1].1.contains("token=tok-99"));

    // Preferred BlindRelay flips order.
    let relay_first = MobileTransportRouting::candidate_routes(
        &ep,
        Some("10.0.0.2:4318"),
        Some(MobileRouteKind::BlindRelay),
    );
    assert_eq!(relay_first[0].0, MobileRouteKind::BlindRelay);
    assert_eq!(relay_first[1].0, MobileRouteKind::LanDirect);
    assert_eq!(relay_first[1].1, "ws://10.0.0.2:4318/ws/mobile");

    // LanOnly excludes relay.
    let mut lan_only = ep.clone();
    lan_only.route_preference = RoutePreference::LanOnly;
    let only = MobileTransportRouting::candidate_routes(&lan_only, None, None);
    assert_eq!(only.len(), 1);
    assert_eq!(only[0].0, MobileRouteKind::LanDirect);

    // Chunking splits payloads above 44 KiB into 32 KiB `rpc_req_chunk` envelopes.
    let small = vec![b'x'; 512];
    assert_eq!(
        MobileTransportChunking::split_outgoing_request("r1", &small)
            .unwrap()
            .len(),
        1
    );
    let large = vec![b'y'; 80_000];
    let chunks = MobileTransportChunking::split_outgoing_request("r2", &large).unwrap();
    assert_eq!(chunks.len(), 3);
    let first: Value = serde_json::from_slice(&chunks[0]).unwrap();
    assert_eq!(first["type"], "rpc_req_chunk");
    assert_eq!(first["reqId"], "r2");
    assert_eq!(first["index"], 0);
    assert_eq!(first["total"], 3);
}

// =============================================================================
// 4. ConnectionRegistry, DeepLink Adapter, HubWatcher & Provisioner Parity
// =============================================================================

fn sample_source(
    profile_id: &str,
    runtime_id: &str,
    name: &str,
    status: ConnectionStatus,
    att_items: Vec<(&str, &str, &str, u64)>,
    elicits: Vec<(&str, &str, &str, &str)>,
) -> WorkspaceSourceSnapshot {
    let attention: Vec<WorkspaceInboxTaskItem> = att_items
        .into_iter()
        .enumerate()
        .map(|(idx, (proj, tid, st, ts))| WorkspaceInboxTaskItem {
            profile_id: profile_id.into(),
            runtime_id: runtime_id.into(),
            profile_name: name.into(),
            generation: 1,
            project_id: proj.into(),
            project_name: proj.into(),
            is_general: proj == "__general__",
            task_id: tid.into(),
            title: format!("{name}-{tid}"),
            derived_status: st.into(),
            is_running: false,
            updated_at: ts,
            attention_reason: None,
            waiting_elicitation_count: 0,
            task: json!({ "id": tid, "updatedAt": ts }),
            source_order: idx,
        })
        .collect();
    let elicitations: Vec<WorkspaceElicitationItem> = elicits
        .into_iter()
        .map(|(proj, tid, run_id, eid)| WorkspaceElicitationItem {
            profile_id: profile_id.into(),
            runtime_id: runtime_id.into(),
            profile_name: name.into(),
            generation: 1,
            project_id: Some(proj.into()),
            project_name: Some(proj.into()),
            task_id: Some(tid.into()),
            task_title: Some(format!("{name}-{tid}")),
            run_id: run_id.into(),
            elicitation_id: eid.into(),
            message: "Approve?".into(),
            mode: None,
            fields: vec![],
            created_at: Some(100),
            raw: json!({}),
        })
        .collect();
    let attention_count = attention.len();
    WorkspaceSourceSnapshot {
        profile_id: profile_id.into(),
        runtime_id: Some(runtime_id.into()),
        observed_runtime_id: None,
        name: name.into(),
        kind: HubProfileKind::ManualUrl,
        url: "http://127.0.0.1:4318".into(),
        wsl_distro: None,
        ssh_target: None,
        use_ssh_tunnel: false,
        generation: 1,
        status,
        stale: false,
        last_seen_at: Some(1000),
        error: None,
        hub_version: Some("7.2.0".into()),
        capabilities: vec!["scope-local".into()],
        bridge_url: None,
        legacy_aggregated_url: None,
        api_base_url: "http://127.0.0.1:4318".into(),
        aggregated_api_base_url: "http://127.0.0.1:4318".into(),
        local_service_status: LocalServiceStatus::default(),
        direct_status: DirectConnectionStatus {
            state: status,
            detail: None,
            via: "loopback".into(),
        },
        mobile_export_status: MobileExportStatus::default(),
        keepalive_status: WslKeepaliveStatus::default(),
        projects: vec![],
        tasks: attention.clone(),
        inbox: WorkspaceInboxSnapshot {
            all_active: attention.clone(),
            attention,
            running: vec![],
            attention_count,
            running_count: 0,
        },
        elicitations,
    }
}

#[test]
fn registry_merges_deduplicates_badges_drops_stale_generations_and_adapts_deeplinks() {
    let rt_wsl = "11111111-1111-4111-8111-111111111111";
    let rt_ubuntu = "22222222-2222-4222-8222-222222222222";

    let wsl = sample_source(
        "p-wsl",
        rt_wsl,
        "WSL",
        ConnectionStatus::Online,
        vec![("demo", "task-abc123", "needs_attention", 500)],
        vec![("demo", "task-abc123", "run-1", "elicit-1")],
    );
    let ubuntu = sample_source(
        "p-ubuntu",
        rt_ubuntu,
        "Ubuntu",
        ConnectionStatus::Online,
        vec![("demo", "task-abc123", "checks_failed", 600)],
        vec![],
    );
    let offline = sample_source(
        "p-off",
        "33333333-3333-4333-8333-333333333333",
        "Offline",
        ConnectionStatus::Offline,
        vec![("demo", "task-zzz999", "needs_attention", 999)],
        vec![("demo", "task-zzz999", "run-9", "elicit-9")],
    );

    let sources = vec![wsl, ubuntu, offline];
    let (att, _run, elicits) = merge_workspace_items(&sources);
    assert_eq!(att.len(), 2);
    assert_eq!(att[0].profile_id, "p-wsl");
    assert_eq!(att[1].profile_id, "p-ubuntu");
    assert_eq!(elicits.len(), 1);
    assert_eq!(compute_deduplicated_badge_count(&sources), 2);

    let agg = WorkspaceSnapshot::from_sources(sources);
    assert_eq!(agg.badge_count, 2);
    assert_eq!(agg.attention_count, 2);
    assert_eq!(agg.tasks.len(), 2);

    // Generation guard, remote-leak stripping, offline degradation, and DeepLinkSourceSnapshot conversion.
    let reg = ConnectionRegistry::new();
    let (gen1, _stop1, _ref1) = reg.begin_profile_watcher("p-wsl", Some(rt_wsl.into()));
    assert_eq!(gen1, 1);

    let state_json = json!({
        "scope": "local",
        "runtimeId": rt_wsl,
        "generalWorkspace": { "id": "__general__", "name": "通用对话", "openCount": 1, "openTasks": [
            { "id": "task-gen001", "title": "General chat", "status": "open", "derivedStatus": "idle", "updatedAt": 1500 }
        ]},
        "projects": [
            {
                "id": "demo",
                "name": "Demo",
                "root": "/home/me/demo",
                "nodeId": "local",
                "openCount": 2,
                "attentionCount": 1,
                "runningCount": 1,
                "openTasks": [
                    { "id": "task-abc123", "title": "Fix bug", "status": "open", "derivedStatus": "idle", "updatedAt": 1300 }
                ]
            },
            { "id": "wsl::leak", "name": "Leaked", "root": "/x", "nodeId": "wsl", "openCount": 9 }
        ],
        "inbox": {
            "attention": [{
                "projectId": "demo",
                "projectName": "Demo",
                "isGeneral": false,
                "derivedStatus": "needs_attention",
                "isRunning": true,
                "task": { "id": "task-abc123", "title": "Fix bug", "updatedAt": 1400, "status": "open" }
            }],
            "running": []
        }
    });
    let attention_json = json!({
        "elicitations": [{
            "projectId": "demo",
            "projectName": "Demo",
            "taskId": "task-abc123",
            "runId": "run-1",
            "elicitationId": "elicit-1",
            "message": "Confirm?"
        }]
    });
    let (projects, inbox, tasks, elicitations, mobile) = parse_source_snapshot_payload(
        "p-wsl",
        "WSL",
        rt_wsl,
        gen1,
        &state_json,
        Some(&attention_json),
        Some(
            &json!({ "enabled": true, "connected": true, "nodeId": "wsl", "hubUrl": "http://127.0.0.1:14318" }),
        ),
    );
    assert_eq!(projects.len(), 2);
    assert_eq!(tasks.len(), 2);
    assert_eq!(mobile.state, "connected");

    let mut aliases = HashMap::new();
    aliases.insert("wsl-alias".to_string(), rt_wsl.to_string());
    assert!(reg.apply_online_snapshot(
        "p-wsl",
        gen1,
        SourceOnlineUpdate {
            runtime_id: rt_wsl.into(),
            effective_url: "http://127.0.0.1:4318".into(),
            hub_version: Some("7.2.0".into()),
            capabilities: vec!["scope-local".into()],
            pid: Some(42),
            projects,
            inbox,
            tasks,
            elicitations,
            mobile_export_status: mobile,
            keepalive_status: WslKeepaliveStatus::default(),
            node_runtime_aliases: aliases,
            seen_at: 2000,
        },
    ));

    assert!(
        reg.validate_write_target(
            "p-wsl",
            Some(rt_wsl),
            Some(gen1),
            Some("demo"),
            Some(("run-1", "elicit-1"))
        )
        .is_ok()
    );
    assert!(
        reg.validate_write_target("p-wsl", Some(rt_ubuntu), Some(gen1), Some("demo"), None)
            .is_err()
    );
    assert!(
        reg.validate_write_target("p-wsl", Some(rt_wsl), Some(gen1 + 1), Some("demo"), None)
            .is_err()
    );
    assert_eq!(
        reg.validate_write_target(
            "p-wsl",
            Some(rt_wsl),
            Some(gen1),
            Some("demo"),
            Some(("run-1", "gone"))
        )
        .unwrap_err(),
        "ELICITATION_ALREADY_RESOLVED"
    );

    // DeepLinkSourceSnapshot adapter resolves both direct runtime links and legacy node aliases!
    let mut cfg = DesktopConfig::default();
    upsert_profile_with_meta(
        &mut cfg,
        Some("p-wsl".into()),
        "WSL".into(),
        "http://127.0.0.1:4318".into(),
        true,
        ProfileMetadataPatch {
            include_in_workspace: Some(true),
            runtime_id: Some(Some(rt_wsl.into())),
            ..Default::default()
        },
    )
    .unwrap();

    let dl_sources = reg.build_deeplink_source_snapshots(&cfg);
    let node_aliases = reg.collect_node_runtime_aliases();
    let target =
        parse_mangosteen_deeplink("mangosteen://open?project=wsl-alias::demo&task=task-abc123")
            .expect("parse alias deeplink");
    let resolved = resolve_deeplink(&target, &cfg.profiles, &dl_sources, &node_aliases);
    assert_eq!(
        resolved,
        DeepLinkResolution::OpenDirect {
            profile_id: "p-wsl".into(),
            runtime_id: rt_wsl.into(),
            project: Some("demo".into()),
            task: Some("task-abc123".into()),
        }
    );

    // Offline degradation preserves project names as stale, clears live tasks/inbox, rejects writes.
    assert!(reg.mark_status(
        "p-wsl",
        gen1,
        ConnectionStatus::Offline,
        Some("network down".into()),
        None,
        None,
        None,
    ));
    let snaps = reg.build_joined_source_snapshots(&cfg);
    assert!(snaps[0].stale);
    assert_eq!(snaps[0].projects.len(), 2);
    assert!(snaps[0].projects.iter().all(|p| p.stale && !p.online));
    assert!(snaps[0].tasks.is_empty());
    assert!(merge_workspace_tasks(&snaps).is_empty());

    // Advancing generation drops late writes from gen1.
    let (gen2, _stop2, _ref2) = reg.begin_profile_watcher("p-wsl", Some(rt_wsl.into()));
    assert_eq!(gen2, 2);
    assert!(!reg.mark_status(
        "p-wsl",
        gen1,
        ConnectionStatus::Online,
        None,
        None,
        None,
        None,
    ));
}

#[test]
fn hub_watcher_event_filters_urls_and_notifications_parity() {
    assert!(!should_refresh_for_ws_event("run.delta"));
    assert!(!should_refresh_for_ws_event("run.log"));
    assert!(!should_refresh_for_ws_event("run.trace"));
    assert!(!should_refresh_for_ws_event("terminal.output"));
    assert!(!should_refresh_for_ws_event("pong"));
    assert!(!should_refresh_for_ws_event(""));

    assert!(should_refresh_for_ws_event("hub.updated"));
    assert!(should_refresh_for_ws_event("task.created"));
    assert!(should_refresh_for_ws_event("task.attention"));
    assert!(should_refresh_for_ws_event("run.started"));
    assert!(should_refresh_for_ws_event("run.ended"));
    assert!(should_refresh_for_ws_event("elicitation.pending"));
    assert!(should_refresh_for_ws_event("preferences.updated"));

    assert_eq!(
        build_local_ws_url("http://127.0.0.1:4318/").as_deref(),
        Some("ws://127.0.0.1:4318/ws?scope=local")
    );
    assert_eq!(
        build_local_ws_url("https://hub.example.com").as_deref(),
        Some("wss://hub.example.com/ws?scope=local")
    );
    assert_eq!(
        hub_origin("http://127.0.0.1:4318/api/health").as_deref(),
        Some("http://127.0.0.1:4318")
    );

    // Notification filtering & formatting parity.
    assert_eq!(
        build_native_notification_for_event(
            "WSL",
            &json!({ "type": "run.ended", "automation": true, "run": { "action": "ask", "status": "succeeded" } })
        ),
        None
    );
    assert_eq!(
        build_native_notification_for_event(
            "WSL",
            &json!({ "type": "run.ended", "taskId": "task-abc123", "run": { "action": "summarize", "status": "succeeded" } })
        ),
        None
    );
    assert_eq!(
        build_native_notification_for_event(
            "WSL",
            &json!({ "type": "run.ended", "taskId": "task-abc123", "ephemeral": true, "run": { "action": "code", "status": "failed" } })
        ),
        None
    );
    assert_eq!(
        build_native_notification_for_event(
            "Ubuntu",
            &json!({
                "type": "run.ended",
                "taskId": "task-abc123",
                "run": { "action": "code", "status": "failed", "errorSummary": "typecheck exited 1" }
            })
        ),
        Some((
            "[Ubuntu] Mangosteen · 任务失败".into(),
            "「task-abc123」：typecheck exited 1".into(),
        ))
    );
    assert_eq!(
        build_native_notification_for_event(
            "WSL",
            &json!({
                "type": "task.attention",
                "kind": "elicitation",
                "taskId": "task-abc123",
                "taskTitle": "Deploy API",
                "title": "Mangosteen · 需要你确认信息",
                "body": "Confirm deploy?"
            })
        ),
        Some((
            "[WSL] Mangosteen · 需要你确认信息".into(),
            "「Deploy API」：Confirm deploy?".into(),
        ))
    );
    assert_eq!(
        build_native_notification_for_event(
            "WSL",
            &json!({ "type": "automation.updated", "title": "晨报", "body": "2 个需求" })
        ),
        Some(("[WSL] 晨报".into(), "2 个需求".into()))
    );
}

#[test]
fn provisioner_urls_probes_ssh_config_keepalive_and_scripts_parity() {
    assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);

    // SSH target validation & option injection blocking.
    assert_eq!(
        validate_ssh_target("tsien@192.168.1.116").unwrap(),
        "tsien@192.168.1.116"
    );
    assert!(validate_ssh_target("-oProxyCommand=evil").is_err());
    assert!(validate_ssh_target("host; rm -rf /").is_err());

    // Loopback URL strictness.
    assert!(is_loopback_hub_url("http://127.0.0.1:4318"));
    assert!(is_loopback_hub_url("http://p-abc123.localhost:43180"));
    assert!(is_loopback_hub_url("http://[::1]:4318"));
    assert!(!is_loopback_hub_url("http://127.evil.com:4318"));
    assert!(!is_loopback_hub_url("http://192.168.1.116:4318"));

    // SSH config parsing.
    let sample_ssh_cfg = r#"
# Dev servers
Host tsien-server prod-box # inline comment
  HostName 192.168.1.116
Host *.internal !bastion
Host dev_mac
"#;
    assert_eq!(
        parse_ssh_config_hosts(sample_ssh_cfg),
        vec!["tsien-server", "prod-box", "dev_mac"]
    );
    assert_eq!(shell_single_quote("it's"), "'it'\"'\"'s'");

    // CLI status JSON parsing + banner handling + identity cross-check.
    let pretty_cli = "Last login: Mon\n{\n  \"running\": true,\n  \"info\": { \"pid\": 4242, \"version\": \"1.1.0\", \"url\": \"http://127.0.0.1:4318\" },\n  \"runtimeId\": \"11111111-1111-4111-8111-111111111111\",\n  \"capabilities\": [\"scope-local\"]\n}\n";
    let cli = parse_cli_status_json(pretty_cli).unwrap();
    assert!(cli.running);
    assert_eq!(cli.pid, Some(4242));
    assert_eq!(
        cross_check_runtime_identity(
            Some(&cli),
            4318,
            Some("11111111-1111-4111-8111-111111111111")
        )
        .unwrap()
        .as_deref(),
        Some("11111111-1111-4111-8111-111111111111")
    );
    assert!(
        cross_check_runtime_identity(
            Some(&cli),
            4318,
            Some("22222222-2222-4222-8222-222222222222")
        )
        .is_err()
    );
    assert!(
        cross_check_runtime_identity(
            Some(&cli),
            4319,
            Some("11111111-1111-4111-8111-111111111111")
        )
        .is_err()
    );

    // Windows schtasks keepalive builders & parser.
    let create_args =
        build_schtasks_create_args("Ubuntu-22.04", "/home/tsien/.local/bin/mgs").unwrap();
    assert_eq!(create_args[0], "/Create");
    assert!(create_args.last().unwrap().contains("service hold"));
    assert!(!create_args.last().unwrap().contains(".wslconfig"));
    assert!(build_schtasks_create_args("Ubuntu", "../mgs").is_err());
    let del_args = build_schtasks_delete_args("Ubuntu-22.04").unwrap();
    assert_eq!(
        del_args[2],
        wsl_keepalive_task_name("Ubuntu-22.04").unwrap()
    );
    let (reg, active, status) =
        parse_schtasks_query_output("TaskName: \\Mangosteen\nStatus: Running\n");
    assert!(reg && active && status.as_deref() == Some("Running"));

    // Release selection, semver, seed monotonicity, idle guard, validation & redaction.
    let picked = select_latest_hub_release_installer(&[
        json!({ "draft": false, "tag_name": "desktop-v0.5.0", "assets": [{ "name": "install.sh", "browser_download_url": "https://x/desktop" }] }),
        json!({ "draft": true, "tag_name": "hub-v2.0.0", "assets": [{ "name": "install.sh", "browser_download_url": "https://x/draft" }] }),
        json!({ "draft": false, "tag_name": "hub-v1.5.0", "assets": [{ "name": "install.sh", "browser_download_url": "https://x/hub" }] }),
    ])
    .unwrap();
    assert_eq!(picked.tag_name, "hub-v1.5.0");
    assert_eq!(
        compare_semver("desktop-v0.3.0", "0.2.0"),
        std::cmp::Ordering::Greater
    );
    assert_eq!(parse_semver_tuple("hub-v2.0.1-rc.1"), Some((2, 0, 1)));
    assert!(should_seed_binary(None, Some("1.2.0"), false));
    assert!(!should_seed_binary(Some("1.4.0"), Some("1.2.0"), false));
    assert!(!should_seed_binary(None, Some("1.2.0"), true));

    let old_b = MgsBinaryBuildInfo {
        version: "1.2.0".into(),
        commit: Some("aaaa".into()),
        build_time: Some("2026-12-29T05:00:00Z".into()),
    };
    let new_b = MgsBinaryBuildInfo {
        version: "1.2.0".into(),
        commit: Some("bbbb".into()),
        build_time: Some("2026-12-30T01:00:00Z".into()),
    };
    assert!(should_seed_binary_build(Some(&old_b), Some(&new_b), false));
    assert!(!should_seed_binary_build(Some(&new_b), Some(&old_b), false));
    assert!(release_is_newer_than_build("hub-v1.3.0", Some(&new_b)));
    assert!(!release_is_newer_than_build("hub-v1.2.0", Some(&new_b)));

    let matching_probe = HttpHubProbe {
        reachable: true,
        authenticated: true,
        hub_version: Some("1.2.0".into()),
        hub_commit: Some("bbbb".into()),
        hub_build_time: Some("2026-12-30T01:00:00Z".into()),
        capabilities: vec!["scope-local".into()],
        ..Default::default()
    };
    assert!(matching_probe.supports_scope_local());
    assert!(running_hub_matches_binary(&matching_probe, &new_b));
    assert!(is_hub_state_explicitly_idle(&json!({ "activeRuns": [] })));
    assert!(!is_hub_state_explicitly_idle(&json!({})));

    assert!(!should_fetch_remote_installer(true, true));
    assert!(!should_fetch_installer_for_target(
        TargetMgsState::SourceInstall,
        true,
        true
    ));
    assert_eq!(
        parse_target_mgs_state("banner\nMGS_STATE=up_to_date\n"),
        TargetMgsState::UpToDate
    );
    assert!(validate_port(0, "port").is_err());
    assert!(validate_bind_or_remote_host("127.0.0.1;id", "host").is_err());
    assert!(is_insecure_non_loopback_url("http://192.168.1.5:4318"));
    assert!(!is_insecure_non_loopback_url("http://127.0.0.1:4318"));
    assert_eq!(
        redact_secrets_in_text("tok=secret123", &["secret123"]),
        "tok=[REDACTED]"
    );
    assert_eq!(
        parse_mobile_export_status_json(&json!({ "enabled": true, "connected": true })).state,
        "connected"
    );
    assert!(
        classify_ssh_tunnel_error("Permission denied (publickey).", "box", 4318)
            .contains("密钥认证失败")
    );

    // Script generation + POSIX `sh -n` validation.
    let installer = ResolvedHubReleaseInstaller {
        tag_name: "hub-v1.5.0".into(),
        install_script_url: "https://example.invalid/install.sh".into(),
        ..Default::default()
    };
    let hub_script = build_hub_bootstrap_script(
        &HubBootstrapOptions::simple("127.0.0.1", 4318),
        "Jackie733/mangosteen",
        Some(&installer),
    )
    .unwrap();
    let node_script = build_node_bootstrap_script(
        "http://192.168.1.10:4318",
        "wsl-1",
        "tok_secret",
        false,
        "Jackie733/mangosteen",
        Some(&installer),
    );
    let sf = validate_ssh_forward_spec("ubuntu-box", None, None, None).unwrap();
    let fwd_script = build_ssh_forward_unit_script(&sf, true).unwrap();
    let export_script = build_mobile_export_script(&MobileExportScriptOptions {
        enabled: true,
        hub_url: None,
        node_id: Some("wsl-1".into()),
        token: Some("tok_secret".into()),
        allow_insecure_lan: false,
        ssh_forward: Some(sf),
    })
    .unwrap();

    #[cfg(not(unix))]
    let _ = (&hub_script, &node_script, &fwd_script, &export_script);

    #[cfg(unix)]
    {
        for script in [&hub_script, &node_script, &fwd_script, &export_script] {
            let mut child = Command::new("sh")
                .arg("-n")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(script.as_bytes())
                .unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "POSIX sh -n failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        // Verify bootstrap JSON parsing on a simple mock execution.
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let hub_dir = tmp.path().join("hub");
        let bin_dir = home.join(".local").join("bin");
        std::fs::create_dir_all(&hub_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        let mock_mgs = bin_dir.join("mgs");
        std::fs::write(
            &mock_mgs,
            "#!/bin/sh\ncase \"$*\" in\n  *\"--help\"*) echo \"mgs node export enable\"; exit 0 ;;\n  \"service install\"*) exit 0 ;;\nesac\nexit 0\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&mock_mgs, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let mut child = Command::new("sh")
            .arg("-s")
            .env("HOME", &home)
            .env("MANGOSTEEN_HUB_DIR", &hub_dir)
            .env("PATH", &path_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(hub_script.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "bootstrap failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        let parsed: BootstrapJsonLine = stdout
            .lines()
            .rev()
            .find_map(|l| serde_json::from_str(l.trim()).ok())
            .expect("expected BootstrapJsonLine");
        assert_eq!(parsed.ok, Some(true));
        assert_eq!(parsed.url.as_deref(), Some("http://127.0.0.1:4318"));
    }
}
