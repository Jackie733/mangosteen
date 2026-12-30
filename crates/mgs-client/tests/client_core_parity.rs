use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use mgs_client::app_settings::{
    DesktopMcpConfigFile, DesktopMcpServerConfig, SyncProfileTarget, UpdateAppPreferencesInput,
    UpsertDesktopMcpServerInput, apply_preferences_update, build_app_preferences_view,
    delete_desktop_mcp, format_webhook_test_payload, load_desktop_mcp, mcp_applies_to_profile,
    normalize_output_language, sanitize_mcp_server, save_desktop_mcp, send_test_webhook,
    sync_app_settings_to_profile, sync_app_settings_to_profiles, upsert_desktop_mcp,
    validate_public_base_url,
};
use mgs_client::deeplink::{
    DeepLinkActiveTaskRef, DeepLinkProjectRef, DeepLinkResolution, DeepLinkSourceSnapshot,
    DeepLinkSourceStatus, parse_mangosteen_deeplink, parse_scoped_project_param, resolve_deeplink,
};
use mgs_client::editors::{
    CommandSpec, DetectedEditor, build_editor_command, build_file_manager_command,
    build_terminal_command, detect_wsl_distros_with, invalidate_wsl_distro_cache,
    linux_path_to_wsl_unc, parse_wsl_distro_list, resolve_effective_wsl_distro, spawn_detached,
};
use mgs_client::events::{
    BroadcastEventSink, CallbackEventSink, ClientEvent, ClientEventSink, NoopEventSink,
    OobStateSnapshot, ProvisionLogEvent,
};
use mgs_client::profiles::{
    DEFAULT_WINDOWS_LOCAL_HUB_PORT, DesktopConfig, DesktopFeishuConfig, DesktopFeishuDefaultTarget,
    DesktopWebhookConfig, HubProfile, HubProfileKind, ProfileMetadataPatch, delete_profile,
    find_profile_by_runtime_id, is_local_host_profile_kind, load_config, matches_ssh_profile,
    matches_wsl_profile, normalize_hub_url, profile_aggregated_bridge_host,
    profile_local_bridge_host, profile_short_hash, profile_url_port, profiles_file_path,
    save_config, upsert_profile_with_meta,
};
use mgs_client::store::{
    CURRENT_SCHEMA_VERSION, CachedDeviceRecord, CachedMessageRecord, CachedProjectRecord,
    CachedTaskRecord, ClientCacheStore, PendingWriteOperation, PendingWriteState,
};
use mgs_client::stream::{
    CoalescedStreamHandle, DeltaKind, LiveRunInfo, PipelinePhaseEvent, PipelinePhaseName,
    RunEndedInput, RunExecutionPhase, SETTLED_RUN_TTL_MS, StreamCoalescer, StreamEvent,
    StreamStateReducer, SyncSnapshotInput, stream_task_key,
};
use mgs_protocol::mobile::{
    MobileClientInfo, MobileClientPolicy, MobileInboxSnapshot, MobileSnapshotResponse,
    RuntimeTaskKey,
};
use mgs_protocol::runs::{
    AgentAction, AssistantMessagePhase, PendingElicitationItem, RunTerminalStatus, RunToolCategory,
    RunTraceEvent, RunTraceEventPayload,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

// =============================================================================
// Lightweight HTTP mock server helper (zero extra dev-dependencies)
// =============================================================================

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: String,
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<RecordedHttpRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }

    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.lines();
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut headers = BTreeMap::new();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    while buf.len() < header_end + content_length {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    let body = String::from_utf8_lossy(&buf[header_end..header_end + content_length]).to_string();
    Some(RecordedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn spawn_mock_http_server<F>(handler: F) -> (String, Arc<Mutex<Vec<RecordedHttpRequest>>>)
where
    F: Fn(&RecordedHttpRequest) -> (u16, Value) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log: Arc<Mutex<Vec<RecordedHttpRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let log_clone = Arc::clone(&log);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let log_ref = Arc::clone(&log_clone);
            let handler_ref = Arc::clone(&handler);
            tokio::spawn(async move {
                if let Some(req) = read_http_request(&mut socket).await {
                    let (status, json_body) = handler_ref(&req);
                    log_ref.lock().unwrap().push(req);
                    let body_str = json_body.to_string();
                    let reason = match status {
                        200 => "OK",
                        201 => "Created",
                        400 => "Bad Request",
                        404 => "Not Found",
                        500 => "Internal Server Error",
                        _ => "OK",
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                }
            });
        }
    });

    (format!("http://{addr}"), log)
}

// =============================================================================
// 1. Events Bus Tests
// =============================================================================

#[tokio::test]
async fn event_bus_broadcast_callback_and_wire_serialization() {
    let sink = BroadcastEventSink::new(16);
    let mut rx1 = sink.subscribe();
    let mut rx2 = sink.subscribe();
    assert_eq!(sink.receiver_count(), 2);

    sink.emit_provision_log("installing mgs...", "stdout");
    sink.emit_oob_state("bootstrapping", Some("starting local hub".into()));
    sink.emit_badge_count(3, 2);

    let e1 = rx1.recv().await.unwrap();
    let e2 = rx2.recv().await.unwrap();
    assert_eq!(e1, e2);
    assert_eq!(
        e1,
        ClientEvent::ProvisionLog(ProvisionLogEvent {
            profile_id: None,
            line: "installing mgs...".into(),
            stream: "stdout".into(),
        })
    );

    let oob = rx1.recv().await.unwrap();
    assert_eq!(
        oob,
        ClientEvent::OobStateChanged(OobStateSnapshot {
            state: "bootstrapping".into(),
            message: Some("starting local hub".into()),
        })
    );

    let badge = rx1.recv().await.unwrap();
    let wire = serde_json::to_value(&badge).unwrap();
    assert_eq!(wire["kind"], "badge_count_changed");
    assert_eq!(wire["attentionCount"], 3);
    assert_eq!(wire["runningCount"], 2);
    let roundtrip: ClientEvent = serde_json::from_value(wire).unwrap();
    assert_eq!(roundtrip, badge);

    let seen = Arc::new(AtomicUsize::new(0));
    let seen_clone = Arc::clone(&seen);
    let cb = CallbackEventSink::shared(move |_| {
        seen_clone.fetch_add(1, Ordering::SeqCst);
    });
    cb.emit_workspace_changed(Some("p-1".into()), Some("task.updated".into()));
    assert_eq!(seen.load(Ordering::SeqCst), 1);

    let noop = NoopEventSink::shared();
    noop.emit_workspace_changed(None, None);
}

// =============================================================================
// 2. Profiles Parity Tests
// =============================================================================

#[test]
fn profiles_url_normalization_and_tauri_json_roundtrip_parity() {
    assert_eq!(
        normalize_hub_url("http://127.0.0.1:4318/").unwrap(),
        "http://127.0.0.1:4318"
    );
    assert_eq!(
        normalize_hub_url("192.168.1.116:4318").unwrap(),
        "http://192.168.1.116:4318"
    );
    assert_eq!(
        normalize_hub_url("https://mgs.example.com/").unwrap(),
        "https://mgs.example.com"
    );
    assert!(normalize_hub_url("ftp://example.com").is_err());
    assert!(normalize_hub_url("http://user:pass@127.0.0.1:4318").is_err());
    assert!(normalize_hub_url("http://127.0.0.1:4318/?a=1").is_err());

    let dir = TempDir::new().unwrap();
    let mut cfg = load_config(dir.path());
    assert!(cfg.profiles.is_empty());
    assert_eq!(cfg.active_profile_id, None);
    assert_eq!(cfg.schema_version, 2);

    cfg.bridge_port = Some(43991);
    cfg.webhook = Some(DesktopWebhookConfig {
        enabled: true,
        webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/test".into(),
        public_base_url: "mangosteen://open".into(),
    });
    cfg.feishu = DesktopFeishuConfig {
        enabled: true,
        app_id: "cli_abc".into(),
        open_id: "ou_123".into(),
        default_target: Some(DesktopFeishuDefaultTarget {
            profile_id: "hub-wsl".into(),
            project_id: "demo".into(),
        }),
    };

    let wsl = upsert_profile_with_meta(
        &mut cfg,
        Some("hub-wsl".into()),
        "WSL Ubuntu".into(),
        "http://127.0.0.1:4318".into(),
        true,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::LocalWsl),
            wsl_distro: Some(Some("Ubuntu-22.04".into())),
            runtime_id: Some(Some("11111111-1111-4111-8111-111111111111".into())),
            include_in_workspace: Some(true),
            wsl_keepalive_enabled: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let ssh = upsert_profile_with_meta(
        &mut cfg,
        Some("hub-ubuntu".into()),
        "Ubuntu SSH".into(),
        "http://127.0.0.1:4318".into(),
        false,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::RemoteSsh),
            ssh_target: Some(Some("tsien@192.168.1.116".into())),
            ssh_remote_port: Some(Some(4318)),
            use_ssh_tunnel: Some(true),
            runtime_id: Some(Some("22222222-2222-4222-8222-222222222222".into())),
            include_in_workspace: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let win = upsert_profile_with_meta(
        &mut cfg,
        Some("hub-win".into()),
        "本机 Windows".into(),
        "http://127.0.0.1:4319".into(),
        false,
        ProfileMetadataPatch {
            kind: Some(HubProfileKind::LocalWindows),
            include_in_workspace: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    save_config(dir.path(), &cfg).unwrap();

    // Verify exact camelCase/snake_case wire JSON produced on disk matches Tauri format.
    let raw_json: Value =
        serde_json::from_str(&fs::read_to_string(profiles_file_path(dir.path())).unwrap()).unwrap();
    assert_eq!(raw_json["schemaVersion"], 2);
    assert_eq!(raw_json["bridgePort"], 43991);
    assert_eq!(raw_json["profiles"][0]["kind"], "local_wsl");
    assert_eq!(raw_json["profiles"][0]["wslDistro"], "Ubuntu-22.04");
    assert_eq!(raw_json["profiles"][0]["includeInWorkspace"], true);
    assert_eq!(raw_json["profiles"][1]["kind"], "remote_ssh");
    assert_eq!(raw_json["profiles"][2]["kind"], "local_windows");

    let reloaded = load_config(dir.path());
    assert_eq!(reloaded, cfg);
    assert!(is_local_host_profile_kind(&win.kind));
    assert_eq!(profile_url_port(&win.url), DEFAULT_WINDOWS_LOCAL_HUB_PORT);

    assert_eq!(
        find_profile_by_runtime_id(
            &reloaded,
            "11111111-1111-4111-8111-111111111111",
            Some(&ssh.id)
        )
        .map(|p| p.id.as_str()),
        Some("hub-wsl")
    );
    assert!(
        find_profile_by_runtime_id(
            &reloaded,
            "11111111-1111-4111-8111-111111111111",
            Some(&wsl.id)
        )
        .is_none()
    );

    assert!(matches_wsl_profile(
        &reloaded.profiles[0],
        "ubuntu-22.04",
        4318
    ));
    assert!(!matches_wsl_profile(&reloaded.profiles[0], "Debian", 4318));
    assert!(!matches_wsl_profile(
        &reloaded.profiles[0],
        "Ubuntu-22.04",
        4319
    ));
    assert!(matches_ssh_profile(
        &reloaded.profiles[1],
        "tsien@192.168.1.116",
        4318
    ));
    assert!(!matches_ssh_profile(
        &reloaded.profiles[1],
        "tsien@192.168.1.116",
        4319
    ));

    // Deterministic subdomain hashing
    assert_eq!(profile_short_hash("hub-wsl").len(), 12);
    assert_eq!(
        profile_local_bridge_host("hub-wsl"),
        profile_local_bridge_host("hub-wsl")
    );
    assert_ne!(
        profile_local_bridge_host("hub-wsl"),
        profile_aggregated_bridge_host("hub-wsl")
    );

    // Deleting all profiles clears active_profile_id cleanly
    let mut cfg2 = reloaded;
    delete_profile(&mut cfg2, &wsl.id).unwrap();
    delete_profile(&mut cfg2, &ssh.id).unwrap();
    delete_profile(&mut cfg2, &win.id).unwrap();
    assert!(cfg2.profiles.is_empty());
    assert_eq!(cfg2.active_profile_id, None);

    // Legacy Tauri schemaVersion 1 JSON loads cleanly with safe defaults (`includeInWorkspace=false`).
    let legacy_json = r#"{
      "schemaVersion": 1,
      "closeToTray": true,
      "activeProfileId": "hub-legacy",
      "profiles": [{
        "id": "hub-legacy",
        "name": "Legacy",
        "url": "http://192.168.1.5:4318",
        "createdAt": 1,
        "updatedAt": 2
      }]
    }"#;
    fs::write(profiles_file_path(dir.path()), legacy_json).unwrap();
    let legacy_loaded = load_config(dir.path());
    assert_eq!(legacy_loaded.profiles[0].kind, HubProfileKind::ManualUrl);
    assert!(!legacy_loaded.profiles[0].include_in_workspace);
    assert!(!legacy_loaded.profiles[0].wsl_keepalive_enabled);
    assert_eq!(legacy_loaded.profiles[0].runtime_id, None);
}

// =============================================================================
// 3. App Settings, MCP Validation & Cross-Profile Sync Tests
// =============================================================================

#[test]
fn app_settings_preferences_atomicity_and_mcp_validation_parity() {
    let mut cfg = DesktopConfig::default();
    assert!(cfg.desktop_notifications_enabled);

    // Validation failure MUST NOT mutate notifications_enabled or output_language.
    let err = apply_preferences_update(
        &mut cfg,
        UpdateAppPreferencesInput {
            notifications_enabled: Some(false),
            output_language: Some("zh-CN".into()),
            webhook_enabled: Some(true),
            webhook_url: Some("".into()),
            public_base_url: None,
            default_general_profile_id: None,
        },
    );
    assert!(err.is_err());
    assert!(cfg.desktop_notifications_enabled);
    assert!(cfg.output_language.is_none());
    assert!(cfg.webhook.is_none());

    assert!(normalize_output_language("fr").is_err());
    assert!(validate_public_base_url("ftp://bad").is_err());

    apply_preferences_update(
        &mut cfg,
        UpdateAppPreferencesInput {
            notifications_enabled: Some(false),
            output_language: Some("zh-CN".into()),
            webhook_enabled: Some(true),
            webhook_url: Some("https://open.feishu.cn/open-apis/bot/v2/hook/abc".into()),
            public_base_url: Some("mangosteen://open/".into()),
            default_general_profile_id: None,
        },
    )
    .unwrap();
    let view = build_app_preferences_view(&cfg);
    assert!(!view.notifications_enabled);
    assert_eq!(view.output_language, "zh-CN");
    assert!(view.output_language_configured);
    assert!(view.webhook_enabled);
    assert_eq!(view.public_base_url, "mangosteen://open");

    // Webhook provider payload formats
    let feishu = format_webhook_test_payload(
        "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
        "mangosteen://",
    );
    assert_eq!(feishu["msg_type"], "text");
    assert!(
        feishu["content"]["text"]
            .as_str()
            .unwrap()
            .contains("mangosteen://open")
    );

    let ding =
        format_webhook_test_payload("https://oapi.dingtalk.com/robot/send?access_token=x", "");
    assert_eq!(ding["msgtype"], "text");

    let generic =
        format_webhook_test_payload("https://hooks.example.com/notify", "https://mgs.dev");
    assert_eq!(generic["event"]["kind"], "attention");

    // MCP validation & credential clearing on destination change
    let mut mcp_file = DesktopMcpConfigFile::default();
    assert!(
        upsert_desktop_mcp(
            &mut mcp_file,
            UpsertDesktopMcpServerInput {
                id: "bad-scope".into(),
                name: "Bad Scope".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                remove_env_keys: vec![],
                url: None,
                headers: BTreeMap::new(),
                remove_header_keys: vec![],
                scope: Some("selected".into()),
                target_profile_ids: vec![],
            },
        )
        .is_err()
    );

    let mut env = BTreeMap::new();
    env.insert("API_KEY".into(), "secret-123".into());
    upsert_desktop_mcp(
        &mut mcp_file,
        UpsertDesktopMcpServerInput {
            id: "my-mcp".into(),
            name: "My MCP".into(),
            transport: "stdio".into(),
            enabled: true,
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo".into()],
            cwd: None,
            env,
            remove_env_keys: vec![],
            url: None,
            headers: BTreeMap::new(),
            remove_header_keys: vec![],
            scope: Some("selected".into()),
            target_profile_ids: vec!["prof-a".into()],
        },
    )
    .unwrap();

    // Same command keeps secret env
    let same = upsert_desktop_mcp(
        &mut mcp_file,
        UpsertDesktopMcpServerInput {
            id: "my-mcp".into(),
            name: "My MCP v2".into(),
            transport: "stdio".into(),
            enabled: true,
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo".into()],
            cwd: None,
            env: BTreeMap::new(),
            remove_env_keys: vec![],
            url: None,
            headers: BTreeMap::new(),
            remove_header_keys: vec![],
            scope: Some("selected".into()),
            target_profile_ids: vec!["prof-a".into()],
        },
    )
    .unwrap();
    assert_eq!(
        same.env.get("API_KEY").map(String::as_str),
        Some("secret-123")
    );
    assert!(mcp_applies_to_profile(&same, "prof-a"));
    assert!(!mcp_applies_to_profile(&same, "prof-b"));
    assert_eq!(sanitize_mcp_server(&same).env_keys, vec!["API_KEY"]);

    // Changed command clears secret env
    let changed = upsert_desktop_mcp(
        &mut mcp_file,
        UpsertDesktopMcpServerInput {
            id: "my-mcp".into(),
            name: "My MCP v3".into(),
            transport: "stdio".into(),
            enabled: true,
            command: Some("uvx".into()),
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            remove_env_keys: vec![],
            url: None,
            headers: BTreeMap::new(),
            remove_header_keys: vec![],
            scope: Some("selected".into()),
            target_profile_ids: vec!["prof-a".into()],
        },
    )
    .unwrap();
    assert!(changed.env.is_empty());

    // HTTP origin change clears old headers
    let mut headers = BTreeMap::new();
    headers.insert("Authorization".into(), "Bearer tok".into());
    upsert_desktop_mcp(
        &mut mcp_file,
        UpsertDesktopMcpServerInput {
            id: "http-mcp".into(),
            name: "HTTP MCP".into(),
            transport: "http".into(),
            enabled: true,
            command: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            remove_env_keys: vec![],
            url: Some("https://a.example.com/mcp".into()),
            headers,
            remove_header_keys: vec![],
            scope: Some("all".into()),
            target_profile_ids: vec![],
        },
    )
    .unwrap();
    let moved = upsert_desktop_mcp(
        &mut mcp_file,
        UpsertDesktopMcpServerInput {
            id: "http-mcp".into(),
            name: "HTTP MCP".into(),
            transport: "http".into(),
            enabled: true,
            command: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            remove_env_keys: vec![],
            url: Some("https://b.example.com/mcp".into()),
            headers: BTreeMap::new(),
            remove_header_keys: vec![],
            scope: Some("all".into()),
            target_profile_ids: vec![],
        },
    )
    .unwrap();
    assert!(moved.headers.is_empty());

    // Disk persistence roundtrip (`mcp.json`)
    let dir = TempDir::new().unwrap();
    save_desktop_mcp(dir.path(), &mcp_file).unwrap();
    let loaded = load_desktop_mcp(dir.path());
    assert_eq!(loaded, mcp_file);
    assert!(delete_desktop_mcp(&mut mcp_file, "http-mcp"));
    assert!(!delete_desktop_mcp(&mut mcp_file, "nonexistent"));
}

#[tokio::test]
async fn app_settings_cross_profile_sync_and_webhook_test_parity() {
    let (base_url, log) =
        spawn_mock_http_server(|req| match (req.method.as_str(), req.path.as_str()) {
            ("POST", "/webhook-ok") => (200, json!({ "ok": true })),
            ("PUT", "/api/hub/preferences") => (200, json!({ "ok": true })),
            ("GET", "/api/hub/mcp") => (
                200,
                json!({
                    "ok": true,
                    "servers": [
                        { "id": "shared-mcp", "envKeys": ["KEEP_ME", "OLD_SECRET"] },
                        { "id": "hub-only-same-id", "envKeys": [] }
                    ]
                }),
            ),
            ("PUT", "/api/hub/mcp") => (200, json!({ "ok": true })),
            ("POST", "/api/hub/mcp") => (201, json!({ "ok": true })),
            ("DELETE", "/api/hub/mcp/shared-mcp") => (200, json!({ "ok": true })),
            _ => (404, json!({ "error": "not found" })),
        })
        .await;

    let client = reqwest::Client::new();

    // 1. Test webhook delivery
    let wh_res = send_test_webhook(
        &client,
        &format!("{base_url}/webhook-ok"),
        "mangosteen://open",
    )
    .await
    .unwrap();
    assert!(wh_res.ok);
    assert_eq!(wh_res.status, Some(200));

    // 2. Test per-profile MCP ownership, removeEnvKeys, cwd omission, and preferences push
    let cfg = DesktopConfig {
        output_language: Some("en".into()),
        ..Default::default()
    };

    let mut env = BTreeMap::new();
    env.insert("KEEP_ME".into(), "val".into());
    let mut mcp_file = DesktopMcpConfigFile {
        schema_version: 1,
        managed: true,
        managed_by_profile: BTreeMap::from([
            ("prof-a".into(), vec!["hub-only-same-id".into()]),
            ("prof-b".into(), vec!["shared-mcp".into()]),
        ]),
        servers: vec![
            DesktopMcpServerConfig {
                id: "shared-mcp".into(),
                name: "Shared".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec![],
                cwd: None,
                env,
                url: None,
                headers: BTreeMap::new(),
                scope: "all".into(),
                target_profile_ids: vec![],
            },
            DesktopMcpServerConfig {
                id: "hub-only-same-id".into(),
                name: "Only A".into(),
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: vec![],
                cwd: None,
                env: BTreeMap::new(),
                url: None,
                headers: BTreeMap::new(),
                scope: "selected".into(),
                target_profile_ids: vec!["prof-a".into()],
            },
        ],
    };

    let targets = vec![SyncProfileTarget {
        profile_id: "prof-b".into(),
        profile_name: "Device B".into(),
        base_url: base_url.clone(),
        bearer_token: Some("secret-token".into()),
    }];
    let report = sync_app_settings_to_profiles(&client, &targets, &cfg, &mut mcp_file).await;
    assert_eq!(report.synced_count, 1);
    assert!(report.failed_profiles.is_empty());
    assert_eq!(
        mcp_file.managed_by_profile.get("prof-b"),
        Some(&vec!["shared-mcp".to_string()])
    );

    {
        let reqs = log.lock().unwrap();
        let put_prefs = reqs
            .iter()
            .find(|r| r.method == "PUT" && r.path == "/api/hub/preferences")
            .unwrap();
        assert_eq!(
            put_prefs.headers.get("authorization").map(String::as_str),
            Some("Bearer secret-token")
        );
        let put_mcp = reqs
            .iter()
            .find(|r| r.method == "PUT" && r.path == "/api/hub/mcp")
            .unwrap();
        let put_body: Value = serde_json::from_str(&put_mcp.body).unwrap();
        assert_eq!(put_body["removeEnvKeys"], json!(["OLD_SECRET"]));
        assert!(put_body.get("cwd").is_none());
        assert!(!reqs.iter().any(|r| r.method == "DELETE"));
    }

    // Remove `shared-mcp` -> prof-b owns it so DELETE MUST fire.
    mcp_file.servers.retain(|s| s.id != "shared-mcp");
    let owned_after = sync_app_settings_to_profile(
        &client,
        &base_url,
        None,
        "prof-b",
        &DesktopConfig::default(),
        &mcp_file,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(owned_after.is_empty());
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/api/hub/mcp/shared-mcp")
    );

    // 3. Verify HTTP 400 Hub error detail extraction
    let (err_url, _) = spawn_mock_http_server(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/hub/mcp") => (200, json!({ "ok": true, "servers": [] })),
        ("POST", "/api/hub/mcp") => (
            400,
            json!({ "error": { "code": "invalid_input", "message": "mcpServer.cwd 格式不合法" } }),
        ),
        _ => (404, json!({})),
    })
    .await;
    let err_mcp = DesktopMcpConfigFile {
        schema_version: 1,
        managed: true,
        managed_by_profile: BTreeMap::new(),
        servers: vec![DesktopMcpServerConfig {
            id: "gitee-ent".into(),
            name: "Gitee MCP".into(),
            transport: "stdio".into(),
            enabled: true,
            command: Some("npx".into()),
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            url: None,
            headers: BTreeMap::new(),
            scope: "all".into(),
            target_profile_ids: vec![],
        }],
    };
    let err = sync_app_settings_to_profile(
        &client,
        &err_url,
        None,
        "prof-a",
        &DesktopConfig::default(),
        &err_mcp,
    )
    .await
    .unwrap_err();
    assert!(err.contains("HTTP 400"));
    assert!(err.contains("mcpServer.cwd 格式不合法"));
}

// =============================================================================
// 4. Editors & WSL Parsers Parity Tests
// =============================================================================

#[test]
fn editors_wsl_parsers_command_builders_and_cache_ttl_parity() {
    let cursor = DetectedEditor {
        id: "cursor".into(),
        label: "Cursor".into(),
        command: "cursor".into(),
        supports_wsl_remote: true,
    };
    let zed = DetectedEditor {
        id: "zed".into(),
        label: "Zed".into(),
        command: "zed".into(),
        supports_wsl_remote: false,
    };

    let wsl_dir = build_editor_command(
        &cursor,
        "/home/tsien/code/app",
        None,
        None,
        Some("Ubuntu-22.04"),
        true,
    )
    .unwrap();
    assert_eq!(
        wsl_dir.args,
        vec!["--remote", "wsl+Ubuntu-22.04", "/home/tsien/code/app"]
    );

    let wsl_goto = build_editor_command(
        &cursor,
        "/home/tsien/code/app/src/main.rs",
        Some(42),
        Some(7),
        Some("Ubuntu"),
        true,
    )
    .unwrap();
    assert_eq!(
        wsl_goto.args,
        vec![
            "--remote",
            "wsl+Ubuntu",
            "--goto",
            "/home/tsien/code/app/src/main.rs:42:7"
        ]
    );

    // Non-WSL-remote editor receives Windows UNC path
    let zed_wsl = build_editor_command(
        &zed,
        "/home/tsien/app/lib.rs",
        Some(10),
        Some(3),
        Some("Ubuntu"),
        true,
    )
    .unwrap();
    assert_eq!(
        zed_wsl.args,
        vec![r"\\wsl.localhost\Ubuntu\home\tsien\app\lib.rs:10:3"]
    );

    assert_eq!(
        linux_path_to_wsl_unc("Ubuntu", "/home/tsien/code/workbench"),
        r"\\wsl.localhost\Ubuntu\home\tsien\code\workbench"
    );

    // UTF-16LE with BOM decoding for `wsl.exe -l -q`
    let mut utf16 = vec![0xFFu8, 0xFEu8];
    for ch in "Ubuntu-22.04\r\nDebian\r\n".encode_utf16() {
        utf16.extend_from_slice(&ch.to_le_bytes());
    }
    assert_eq!(
        parse_wsl_distro_list(&utf16),
        vec!["Ubuntu-22.04".to_string(), "Debian".to_string()]
    );

    // Security rejections: invalid distro, NUL bytes, .cmd/.bat wrappers
    assert!(
        build_editor_command(
            &cursor,
            "/home/tsien/app",
            None,
            None,
            Some("Ubuntu; calc.exe"),
            true
        )
        .is_err()
    );
    assert!(build_file_manager_command("/home/a\0b", None, "linux").is_err());
    let bad_spec = CommandSpec {
        program: r"C:\Users\dev\bin\code.cmd".into(),
        args: vec!["foo & calc".into()],
    };
    assert!(spawn_detached(&bad_spec).is_err());

    // Never auto-guess WSL distro
    let empty_map = BTreeMap::new();
    assert_eq!(
        resolve_effective_wsl_distro(None, Some("remote-linux"), &empty_map),
        None
    );
    let mut map = BTreeMap::new();
    map.insert("wsl-node".into(), "Ubuntu-22.04".into());
    assert_eq!(
        resolve_effective_wsl_distro(None, Some("wsl-node"), &map).as_deref(),
        Some("Ubuntu-22.04")
    );

    // macOS Finder reveal (`-R` for file vs directory) & Windows UNC explorer
    let tmp = TempDir::new().unwrap();
    let dir_spec = build_file_manager_command(tmp.path().to_str().unwrap(), None, "macos").unwrap();
    assert_eq!(dir_spec.program, "open");
    assert_eq!(
        dir_spec.args,
        vec![tmp.path().to_str().unwrap().to_string()]
    );

    let file_path = tmp.path().join("sample.txt");
    fs::write(&file_path, "ok").unwrap();
    let file_spec = build_file_manager_command(file_path.to_str().unwrap(), None, "macos").unwrap();
    assert_eq!(
        file_spec.args,
        vec!["-R".to_string(), file_path.to_str().unwrap().to_string()]
    );

    let win_fm = build_file_manager_command("/home/dev/repo", Some("Ubuntu"), "windows").unwrap();
    assert_eq!(win_fm.program, "explorer.exe");
    assert_eq!(win_fm.args, vec![r"\\wsl.localhost\Ubuntu\home\dev\repo"]);

    let mac_term = build_terminal_command("/tmp", None, "macos").unwrap();
    assert_eq!(mac_term.program, "open");
    assert_eq!(mac_term.args[0], "-a");

    // 30s TTL cache test
    invalidate_wsl_distro_cache();
    let calls = AtomicUsize::new(0);
    let t0 = Instant::now();
    let first = detect_wsl_distros_with(t0, || {
        calls.fetch_add(1, Ordering::SeqCst);
        vec!["Ubuntu-22.04".to_string()]
    });
    assert_eq!(first, vec!["Ubuntu-22.04"]);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let cached = detect_wsl_distros_with(t0 + Duration::from_secs(10), || {
        calls.fetch_add(1, Ordering::SeqCst);
        vec!["Debian".to_string()]
    });
    assert_eq!(cached, vec!["Ubuntu-22.04"]);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let expired = detect_wsl_distros_with(t0 + Duration::from_secs(45), || {
        calls.fetch_add(1, Ordering::SeqCst);
        vec!["Arch".to_string()]
    });
    assert_eq!(expired, vec!["Arch"]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    invalidate_wsl_distro_cache();
}

// =============================================================================
// 5. Deep-Link Parsing & Resolution Parity Tests
// =============================================================================

fn make_profile(id: &str, name: &str, rt: Option<&str>) -> HubProfile {
    HubProfile {
        id: id.into(),
        name: name.into(),
        url: "http://127.0.0.1:4318".into(),
        kind: HubProfileKind::ManualUrl,
        wsl_distro: None,
        ssh_target: None,
        ssh_remote_port: None,
        use_ssh_tunnel: false,
        runtime_id: rt.map(ToString::to_string),
        include_in_workspace: true,
        wsl_keepalive_enabled: false,
        fallback_bridge_port: None,
        created_at: 1,
        updated_at: 1,
    }
}

fn make_source(
    profile_id: &str,
    name: &str,
    rt: &str,
    status: DeepLinkSourceStatus,
    project_ids: &[&str],
    active_tasks: &[(&str, &str)],
) -> DeepLinkSourceSnapshot {
    DeepLinkSourceSnapshot {
        profile_id: profile_id.into(),
        runtime_id: Some(rt.into()),
        name: name.into(),
        status,
        projects: project_ids
            .iter()
            .map(|pid| DeepLinkProjectRef {
                id: (*pid).into(),
                online: status == DeepLinkSourceStatus::Online,
                stale: status != DeepLinkSourceStatus::Online,
            })
            .collect(),
        active_tasks: active_tasks
            .iter()
            .map(|(tid, pid)| DeepLinkActiveTaskRef {
                task_id: (*tid).into(),
                project_id: (*pid).into(),
            })
            .collect(),
    }
}

#[test]
fn deeplink_parsing_and_three_case_resolution_parity() {
    let rt_wsl = "11111111-1111-4111-8111-111111111111";
    let rt_ubu = "22222222-2222-4222-8222-222222222222";
    let rt_off = "33333333-3333-4333-8333-333333333333";
    let rt_bad = "44444444-4444-4444-8444-444444444444";

    let t1 = parse_mangosteen_deeplink(&format!(
        "mangosteen://open?runtime={rt_wsl}&project=demo&task=task-abc12345"
    ))
    .unwrap();
    assert_eq!(t1.to_relative_route(), "/?project=demo&task=task-abc12345");

    assert_eq!(
        parse_scoped_project_param("wsl::demo-1"),
        Some((Some("wsl".into()), "demo-1".into()))
    );
    assert!(parse_scoped_project_param("local::demo").is_none());
    assert!(parse_scoped_project_param("wsl::__general__").is_none());
    assert!(
        parse_mangosteen_deeplink("mangosteen://open?runtime=not-a-uuid&project=demo").is_none()
    );
    assert!(parse_mangosteen_deeplink("mangosteen://open?project=a&project=b").is_none());
    assert!(
        parse_mangosteen_deeplink("mangosteen://open?project=../etc&task=task-abc12345").is_none()
    );
    assert!(parse_mangosteen_deeplink("https://evil.com/?task=task-abc12345").is_none());

    let profiles = vec![
        make_profile("p-wsl", "WSL", Some(rt_wsl)),
        make_profile("p-ubuntu", "Ubuntu", Some(rt_ubu)),
        make_profile("p-off", "OfflineBox", Some(rt_off)),
        make_profile("p-bad", "MismatchBox", Some(rt_bad)),
    ];
    let sources = vec![
        make_source(
            "p-wsl",
            "WSL",
            rt_wsl,
            DeepLinkSourceStatus::Online,
            &["demo", "wsl-only"],
            &[("task-unique99", "wsl-only")],
        ),
        make_source(
            "p-ubuntu",
            "Ubuntu",
            rt_ubu,
            DeepLinkSourceStatus::Online,
            &["demo", "ubu-only"],
            &[],
        ),
        make_source(
            "p-off",
            "OfflineBox",
            rt_off,
            DeepLinkSourceStatus::Offline,
            &["off-proj"],
            &[],
        ),
        make_source(
            "p-bad",
            "MismatchBox",
            rt_bad,
            DeepLinkSourceStatus::IdentityMismatch,
            &["bad-proj"],
            &[],
        ),
    ];
    let aliases = vec![("p-ubuntu".into(), "wsl".into(), rt_wsl.into())];

    // Direct open with explicit runtime
    assert_eq!(
        resolve_deeplink(&t1, &profiles, &sources, &aliases),
        DeepLinkResolution::OpenDirect {
            profile_id: "p-wsl".into(),
            runtime_id: rt_wsl.into(),
            project: Some("demo".into()),
            task: Some("task-abc12345".into()),
        }
    );

    // IdentityMismatch blocks direct jump
    let mismatch = parse_mangosteen_deeplink(&format!(
        "mangosteen://open?runtime={rt_bad}&project=bad-proj"
    ))
    .unwrap();
    match resolve_deeplink(&mismatch, &profiles, &sources, &aliases) {
        DeepLinkResolution::ReturnToOverview(n) => assert_eq!(n.kind, "identity_mismatch"),
        other => panic!("expected identity_mismatch, got {other:?}"),
    }

    // Offline runtime never auto-dials
    let offline = parse_mangosteen_deeplink(&format!(
        "mangosteen://open?runtime={rt_off}&project=off-proj"
    ))
    .unwrap();
    match resolve_deeplink(&offline, &profiles, &sources, &aliases) {
        DeepLinkResolution::ReturnToOverview(n) => assert_eq!(n.kind, "offline"),
        other => panic!("expected offline, got {other:?}"),
    }

    // Legacy `wsl::demo` resolves via node alias
    let scoped =
        parse_mangosteen_deeplink("mangosteen://open?project=wsl::demo&task=task-abc123").unwrap();
    assert_eq!(
        resolve_deeplink(&scoped, &profiles, &sources, &aliases),
        DeepLinkResolution::OpenDirect {
            profile_id: "p-wsl".into(),
            runtime_id: rt_wsl.into(),
            project: Some("demo".into()),
            task: Some("task-abc123".into()),
        }
    );

    // Task-only deep link resolves uniquely via active_tasks
    let task_only = parse_mangosteen_deeplink("mangosteen://task/task-unique99").unwrap();
    assert_eq!(
        resolve_deeplink(&task_only, &profiles, &sources, &aliases),
        DeepLinkResolution::OpenDirect {
            profile_id: "p-wsl".into(),
            runtime_id: rt_wsl.into(),
            project: Some("wsl-only".into()),
            task: Some("task-unique99".into()),
        }
    );

    // Ambiguous unscoped project returns candidates
    let ambiguous =
        parse_mangosteen_deeplink("mangosteen://open?project=demo&task=task-abc123").unwrap();
    match resolve_deeplink(&ambiguous, &profiles, &sources, &aliases) {
        DeepLinkResolution::ReturnToOverview(n) => {
            assert_eq!(n.kind, "ambiguous");
            assert_eq!(n.candidates.len(), 2);
        }
        other => panic!("expected ambiguous, got {other:?}"),
    }
}

// =============================================================================
// 6. Unified SQLite Cache Store Tests (CRUD, WAL, Persistence, Migrations)
// =============================================================================

#[test]
fn sqlite_store_wal_crud_isolation_persistence_and_v0_migration() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("cache.sqlite3");

    // 1. Simulate a legacy Swift iOS LocalDatabase v0 file before migration!
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE cached_snapshots (
                runtime_id TEXT PRIMARY KEY,
                payload BLOB NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE local_drafts (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                text TEXT NOT NULL,
                updated_at REAL NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id)
            );
            CREATE TABLE pending_ops (
                idempotency_key TEXT PRIMARY KEY,
                runtime_id TEXT NOT NULL,
                payload BLOB NOT NULL,
                created_at REAL NOT NULL
            );
            INSERT INTO local_drafts (runtime_id, project_id, task_id, text, updated_at)
                VALUES ('rt-a', 'proj-1', 'task-111111', 'legacy ios draft', 1000.5);
            INSERT INTO pending_ops (idempotency_key, runtime_id, payload, created_at)
                VALUES ('legacy-op', 'rt-a',
                    CAST('{\"idempotencyKey\":\"legacy-op\",\"runtimeId\":\"rt-a\",\"projectId\":\"proj-1\",\"taskId\":\"task-111111\",\"summary\":\"Legacy Swift Op\",\"state\":\"unknown\",\"createdAt\":1700000000000.25}' AS BLOB),
                    1700000000000.25);
            ",
        )
        .unwrap();
    }

    // 2. Open with ClientCacheStore -> migrates cleanly to v1 in WAL mode preserving v0 data!
    {
        let store = ClientCacheStore::open(&db_path).unwrap();
        assert_eq!(store.schema_version().unwrap(), CURRENT_SCHEMA_VERSION);
        assert_eq!(store.journal_mode().unwrap().to_ascii_lowercase(), "wal");

        let migrated_draft = store
            .load_draft("rt-a", "proj-1", "task-111111")
            .unwrap()
            .unwrap();
        assert_eq!(migrated_draft.text, "legacy ios draft");
        assert_eq!(migrated_draft.scope_key, "rt-a::proj-1::task-111111");
        let legacy_ops = store.load_pending_ops(Some("rt-a")).unwrap();
        assert_eq!(legacy_ops.len(), 1);
        assert_eq!(legacy_ops[0].idempotency_key, "legacy-op");
        assert_eq!(legacy_ops[0].created_at, 1_700_000_000_000);
        store.remove_pending_op("legacy-op").unwrap();

        // Devices CRUD
        store
            .upsert_device(&CachedDeviceRecord {
                runtime_id: "rt-a".into(),
                profile_id: Some("p-a".into()),
                name: "Mac Studio".into(),
                kind: "local_mac".into(),
                url: Some("http://127.0.0.1:4318".into()),
                payload_json: "{}".into(),
                updated_at: 100,
            })
            .unwrap();
        store
            .upsert_device(&CachedDeviceRecord {
                runtime_id: "rt-b".into(),
                profile_id: Some("p-b".into()),
                name: "Ubuntu Box".into(),
                kind: "remote_ssh".into(),
                url: Some("http://192.168.1.20:4318".into()),
                payload_json: "{}".into(),
                updated_at: 200,
            })
            .unwrap();
        assert_eq!(store.list_devices().unwrap().len(), 2);

        // MobileSnapshotResponse CRUD
        let snap = MobileSnapshotResponse {
            protocol_version: 1,
            runtime_id: "rt-a".into(),
            instance_nonce: "nonce-1".into(),
            current_seq: 42,
            host_name: "mac-studio".into(),
            client: MobileClientInfo {
                id: "c-1".into(),
                name: "iPhone".into(),
                policy: MobileClientPolicy::default(),
            },
            general_workspace: None,
            projects: vec![],
            inbox: MobileInboxSnapshot::default(),
            harnesses: vec![],
            active_runs: vec![],
            pending_elicitations: vec![],
            active_cooldowns: None,
            pool_cooldowns: None,
        };
        store.save_mobile_snapshot(&snap).unwrap();
        assert_eq!(
            store
                .load_mobile_snapshot("rt-a")
                .unwrap()
                .unwrap()
                .current_seq,
            42
        );

        // Projects, Tasks, TaskDetails, Messages with identical project/task IDs on rt-a vs rt-b
        store
            .replace_projects(
                "rt-a",
                &[CachedProjectRecord {
                    runtime_id: "rt-a".into(),
                    project_id: "demo".into(),
                    name: "Demo A".into(),
                    root: Some("/a/demo".into()),
                    is_general: false,
                    open_count: 2,
                    attention_count: 1,
                    running_count: 0,
                    payload_json: "{}".into(),
                    updated_at: 100,
                }],
            )
            .unwrap();
        store
            .replace_projects(
                "rt-b",
                &[CachedProjectRecord {
                    runtime_id: "rt-b".into(),
                    project_id: "demo".into(),
                    name: "Demo B".into(),
                    root: Some("/b/demo".into()),
                    is_general: false,
                    open_count: 5,
                    attention_count: 0,
                    running_count: 1,
                    payload_json: "{}".into(),
                    updated_at: 100,
                }],
            )
            .unwrap();
        assert_eq!(store.list_projects("rt-a").unwrap()[0].name, "Demo A");
        assert_eq!(store.list_projects("rt-b").unwrap()[0].name, "Demo B");

        let key_a = RuntimeTaskKey {
            runtime_id: "rt-a".into(),
            project_id: "demo".into(),
            task_id: "task-111111".into(),
        };
        let key_b = RuntimeTaskKey {
            runtime_id: "rt-b".into(),
            project_id: "demo".into(),
            task_id: "task-111111".into(),
        };
        store
            .upsert_task(&CachedTaskRecord {
                runtime_id: "rt-a".into(),
                project_id: "demo".into(),
                task_id: "task-111111".into(),
                title: "Task on A".into(),
                status: "open".into(),
                derived_status: "running".into(),
                is_running: true,
                payload_json: "{}".into(),
                updated_at: 500,
            })
            .unwrap();
        store
            .save_task_detail(&key_a, &json!({ "title": "Detail A" }))
            .unwrap();
        store
            .save_task_detail(&key_b, &json!({ "title": "Detail B" }))
            .unwrap();
        assert_eq!(
            store.load_task_detail(&key_a).unwrap().unwrap()["title"],
            "Detail A"
        );
        assert_eq!(
            store.load_task_detail(&key_b).unwrap().unwrap()["title"],
            "Detail B"
        );

        store
            .replace_messages(
                &key_a,
                &[
                    CachedMessageRecord {
                        runtime_id: "rt-a".into(),
                        project_id: "demo".into(),
                        task_id: "task-111111".into(),
                        message_id: "m-2".into(),
                        seq: 2,
                        role: "assistant".into(),
                        payload_json: r#"{"text":"hi"}"#.into(),
                        created_at: 20,
                    },
                    CachedMessageRecord {
                        runtime_id: "rt-a".into(),
                        project_id: "demo".into(),
                        task_id: "task-111111".into(),
                        message_id: "m-1".into(),
                        seq: 1,
                        role: "user".into(),
                        payload_json: r#"{"text":"hello"}"#.into(),
                        created_at: 10,
                    },
                ],
            )
            .unwrap();
        let msgs = store.list_messages(&key_a).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].message_id, "m-1");
        assert_eq!(msgs[1].message_id, "m-2");

        // Monotonic sync cursor guard
        assert!(
            store
                .advance_sync_cursor_monotonic("rt-a", Some("nonce-1"), 10)
                .unwrap()
        );
        assert!(
            !store
                .advance_sync_cursor_monotonic("rt-a", Some("nonce-1"), 8)
                .unwrap()
        );
        assert!(
            !store
                .advance_sync_cursor_monotonic("rt-a", Some("nonce-1"), 10)
                .unwrap()
        );
        assert!(
            store
                .advance_sync_cursor_monotonic("rt-a", Some("nonce-1"), 15)
                .unwrap()
        );
        assert_eq!(
            store
                .load_sync_cursor("rt-a")
                .unwrap()
                .unwrap()
                .last_seen_seq,
            15
        );
        // Runtime restart (new instance_nonce) resets cursor cleanly!
        assert!(
            store
                .advance_sync_cursor_monotonic("rt-a", Some("nonce-2"), 1)
                .unwrap()
        );
        let cursor = store.load_sync_cursor("rt-a").unwrap().unwrap();
        assert_eq!(cursor.instance_nonce.as_deref(), Some("nonce-2"));
        assert_eq!(cursor.last_seen_seq, 1);

        // Drafts & pending ops
        store
            .save_draft(
                "rt-b",
                "demo",
                "task-111111",
                "draft on b",
                Some(r#"{"useWorktree":true}"#),
            )
            .unwrap();
        store
            .save_pending_op(&PendingWriteOperation {
                idempotency_key: "idem-a".into(),
                runtime_id: "rt-a".into(),
                project_id: "demo".into(),
                task_id: Some("task-111111".into()),
                summary: "Send turn".into(),
                state: PendingWriteState::Sending,
                created_at: 1000,
            })
            .unwrap();
        store
            .save_pending_op(&PendingWriteOperation {
                idempotency_key: "idem-b".into(),
                runtime_id: "rt-b".into(),
                project_id: "demo".into(),
                task_id: Some("task-111111".into()),
                summary: "Approve".into(),
                state: PendingWriteState::Unknown,
                created_at: 2000,
            })
            .unwrap();
    }

    // 3. Reopen from disk: verify persistence, clearCachePreservingDrafts, and wipeRuntime!
    let store = ClientCacheStore::open(&db_path).unwrap();
    assert_eq!(store.list_devices().unwrap().len(), 2);
    assert_eq!(store.load_all_drafts().unwrap().len(), 2);
    assert_eq!(store.load_pending_ops(None).unwrap().len(), 2);

    // clear_cache_preserving_drafts MUST keep drafts & pending_ops intact!
    store.clear_cache_preserving_drafts().unwrap();
    assert!(store.list_devices().unwrap().is_empty());
    assert!(store.load_all_mobile_snapshots().unwrap().is_empty());
    assert!(store.list_projects("rt-a").unwrap().is_empty());
    assert!(store.load_sync_cursor("rt-a").unwrap().is_none());
    assert_eq!(store.load_all_drafts().unwrap().len(), 2);
    assert_eq!(store.load_pending_ops(None).unwrap().len(), 2);

    // Re-populate rt-a & rt-b cache, then wipe ONLY rt-a
    store
        .save_snapshot_json("rt-a", &json!({ "ok": true }))
        .unwrap();
    store
        .save_snapshot_json("rt-b", &json!({ "ok": true }))
        .unwrap();
    store.wipe_runtime("rt-a").unwrap();

    assert!(store.load_snapshot_json("rt-a").unwrap().is_none());
    assert!(store.load_snapshot_json("rt-b").unwrap().is_some());
    assert!(
        store
            .load_draft("rt-a", "proj-1", "task-111111")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .load_draft("rt-b", "demo", "task-111111")
            .unwrap()
            .is_some()
    );
    assert!(store.load_pending_ops(Some("rt-a")).unwrap().is_empty());
    assert_eq!(store.load_pending_ops(Some("rt-b")).unwrap().len(), 1);

    // Saving whitespace-only draft without meta deletes it
    store
        .save_draft("rt-b", "demo", "task-111111", "   \n ", None)
        .unwrap();
    assert!(
        store
            .load_draft("rt-b", "demo", "task-111111")
            .unwrap()
            .is_none()
    );
}

// =============================================================================
// 7. 60Hz Stream Coalescer & Monotonicity Guards Tests
// =============================================================================

fn make_live_run(id: &str, project_id: &str, task_id: &str, started_at: i64) -> LiveRunInfo {
    LiveRunInfo {
        id: id.into(),
        project_id: Some(project_id.into()),
        task_id: Some(task_id.into()),
        action: "chat".into(),
        harness: "codex".into(),
        model: "gpt-5".into(),
        effective_model: None,
        status: "running".into(),
        started_at,
        ended_at: None,
    }
}

fn make_elicitation(
    id: &str,
    run_id: &str,
    project_id: &str,
    task_id: &str,
) -> PendingElicitationItem {
    PendingElicitationItem {
        elicitation_id: id.into(),
        run_id: run_id.into(),
        root: "/code/demo".into(),
        project_id: Some(project_id.into()),
        task_id: task_id.into(),
        action: AgentAction::Turn,
        harness: "codex".into(),
        tool_call_id: Some("call-1".into()),
        mode: None,
        source: None,
        url: None,
        server_name: None,
        message: "Confirm command?".into(),
        fields: vec![],
        requested_at: 1000,
    }
}

#[test]
fn stream_coalescer_merges_high_frequency_deltas_and_preserves_causal_tool_boundaries() {
    let mut reducer = StreamStateReducer::new();
    let mut coalescer = StreamCoalescer::new();

    let run = make_live_run("run-1", "proj-a", "task-aaa111", 1000);
    coalescer.push(StreamEvent::RunStarted { run, at: 1000 });

    // Push 250 rapid token deltas before a tool call (substantial multi-paragraph prose -> retained!)
    for i in 0..250 {
        let chunk = if i == 0 { "## Findings\n\n" } else { "x" };
        coalescer.push(StreamEvent::RunDelta {
            run_id: "run-1".into(),
            kind: DeltaKind::Text,
            text: chunk.into(),
            at: 1000 + i,
        });
    }

    // Tool start boundary MUST NOT be reordered ahead of the 250 pre-tool deltas!
    coalescer.push(StreamEvent::RunTrace {
        run_id: "run-1".into(),
        event: RunTraceEvent {
            seq: 1,
            ts: 1300,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 0,
                call_id: "call-1".into(),
                parent_call_id: None,
                tool_name: "read_file".into(),
                category: RunToolCategory::Read,
                summary: "Read src/lib.rs".into(),
                input_text: None,
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        at: 1300,
    });

    // Push 250 post-tool deltas + 100 log lines
    for i in 0..250 {
        coalescer.push(StreamEvent::RunDelta {
            run_id: "run-1".into(),
            kind: DeltaKind::Text,
            text: "y".into(),
            at: 1400 + i,
        });
    }
    for i in 0..100 {
        coalescer.push(StreamEvent::RunLog {
            run_id: "run-1".into(),
            stream: "stderr".into(),
            text: format!("line-{i}\n"),
            at: 1700 + i,
        });
    }

    // 1 RunStarted + 1 coalesced pre-tool delta + 1 ToolStart + 1 coalesced post-tool delta + 1 coalesced RunLog = 5!
    assert_eq!(coalescer.ingested_count(), 602);
    assert_eq!(coalescer.pending_len(), 5);

    let report = coalescer.flush(&mut reducer);
    assert_eq!(report.events_ingested, 602);
    assert_eq!(report.events_applied, 5);
    assert_eq!(report.coalesced_count, 597);
    assert_eq!(report.dirty_runs, vec!["run-1"]);
    assert_eq!(
        report.dirty_tasks,
        vec![stream_task_key(Some("proj-a"), "task-aaa111")]
    );

    let delta = reducer.delta_for_run("run-1").unwrap();
    // Pre-tool heading + 249 'x' chars was retained across tool boundary!
    assert_eq!(delta.retained_segments.len(), 1);
    assert!(delta.retained_segments[0].starts_with("## Findings\n\nxxx"));
    // Text has clean `\n\n` paragraph break before the 250 'y' chars!
    assert!(delta.text.contains("xxx\n\nyyy"));
    assert_eq!(delta.segment_text.len(), 250);
    assert_eq!(reducer.step_count_for_run("run-1"), 1);
    assert_eq!(reducer.logs_for_run("run-1").len(), 1);
    assert!(reducer.logs_for_run("run-1")[0].text.contains("line-99"));
}

#[test]
fn stream_reducer_enforces_timestamp_seq_monotonicity_and_per_task_isolation() {
    let mut reducer = StreamStateReducer::new();

    // Start run-a on proj-a/task-1 and run-b on proj-b/task-2
    let run_a = make_live_run("run-a", "proj-a", "task-1", 1000);
    let run_b = make_live_run("run-b", "proj-b", "task-2", 1050);
    reducer.handle_run_started(run_a.clone(), 1000);
    reducer.handle_run_started(run_b.clone(), 1050);
    reducer.handle_run_phase("run-a", RunExecutionPhase::Initializing, None, 1010);
    reducer.handle_run_delta("run-a", DeltaKind::Text, "hello", 1020);
    // First non-empty delta clears run_phase_by_run
    assert!(!reducer.run_phase_by_run.contains_key("run-a"));

    assert!(reducer.is_task_running(Some("proj-a"), "task-1"));
    assert!(reducer.is_task_running(Some("proj-b"), "task-2"));

    // End run-a at t=2000
    reducer.handle_run_ended(RunEndedInput {
        run_id: "run-a".into(),
        at: 2000,
        project_id: Some("proj-a".into()),
        task_id: Some("task-1".into()),
        action: Some("chat".into()),
        status: Some(RunTerminalStatus::Succeeded),
        ephemeral: false,
    });
    assert!(!reducer.is_task_running(Some("proj-a"), "task-1"));
    assert!(reducer.is_task_running(Some("proj-b"), "task-2"));
    assert_eq!(
        reducer
            .settled_runs_for_task(Some("proj-a"), "task-1")
            .len(),
        1
    );

    // Late delta/log/trace for already-ended run-a MUST be dropped!
    assert!(!reducer.handle_run_delta("run-a", DeltaKind::Text, "late", 2050));
    assert!(!reducer.handle_run_log("run-a", "stdout", "late log", 2050));

    // Stale HTTP snapshot at t=1500 listing run-a as still running MUST NOT resurrect run-a!
    // And run-c started at t=2100 MUST NOT be erased by a snapshot at t=1900!
    let run_c = make_live_run("run-c", "proj-a", "task-3", 2100);
    reducer.handle_run_started(run_c.clone(), 2100);

    assert!(reducer.sync_snapshot(SyncSnapshotInput {
        runs: Some(vec![run_a.clone(), run_b.clone()]),
        elicitations: None,
        snapshot_at: 1900,
        scope_project_id: None,
    }));
    assert!(
        !reducer.active_runs.contains_key("run-a"),
        "stale snapshot must not resurrect ended run"
    );
    assert!(reducer.active_runs.contains_key("run-b"));
    assert!(
        reducer.active_runs.contains_key("run-c"),
        "older snapshot must not erase newer WS run"
    );

    // Even older global snapshot (t=1800 < lastGlobalSnapshotAt=1900) is completely rejected!
    assert!(!reducer.sync_snapshot(SyncSnapshotInput {
        runs: Some(vec![]),
        elicitations: None,
        snapshot_at: 1800,
        scope_project_id: None,
    }));
    assert!(reducer.active_runs.contains_key("run-b"));

    // Per-project snapshot at t=2500 protects proj-a from an older global snapshot at t=2200
    assert!(reducer.sync_snapshot(SyncSnapshotInput {
        runs: Some(vec![run_c.clone()]),
        elicitations: None,
        snapshot_at: 2500,
        scope_project_id: Some("proj-a".into()),
    }));
    assert!(reducer.sync_snapshot(SyncSnapshotInput {
        runs: Some(vec![run_b.clone()]),
        elicitations: None,
        snapshot_at: 2200,
        scope_project_id: None,
    }));
    assert!(
        reducer.active_runs.contains_key("run-c"),
        "older global snapshot must not clobber project covered by newer project snapshot"
    );

    // Elicitation isolation + resolved guard against stale snapshot resurrection
    let elic = make_elicitation("el-1", "run-b", "proj-b", "task-2");
    reducer.handle_elicitation_pending(elic.clone(), 2600);
    assert_eq!(
        reducer.pending_elicitation_count_for_task(Some("proj-b"), "task-2"),
        1
    );
    assert_eq!(
        reducer.pending_elicitation_count_for_task(Some("proj-a"), "task-1"),
        0
    );
    reducer.handle_elicitation_resolved("el-1", 2700);
    assert_eq!(
        reducer.pending_elicitation_count_for_task(Some("proj-b"), "task-2"),
        0
    );

    reducer.sync_snapshot(SyncSnapshotInput {
        runs: None,
        elicitations: Some(vec![elic]),
        snapshot_at: 2800,
        scope_project_id: None,
    });
    assert_eq!(
        reducer.pending_elicitation_count_for_task(Some("proj-b"), "task-2"),
        0,
        "resolved elicitation must not be resurrected by snapshot"
    );

    // Trace seq monotonicity + merge_run_traces keeps longer untruncated live delta
    reducer.handle_run_delta(
        "run-b",
        DeltaKind::Text,
        "Full untruncated live answer text",
        2900,
    );
    assert!(reducer.handle_run_trace(
        "run-b",
        RunTraceEvent {
            seq: 5,
            ts: 2910,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 0,
                text: "Short trace".into(),
                phase: Some(AssistantMessagePhase::FinalAnswer),
                truncated: Some(true),
            },
        },
        2910,
    ));
    // Duplicate/older trace seq=4 is dropped
    assert!(!reducer.handle_run_trace(
        "run-b",
        RunTraceEvent {
            seq: 4,
            ts: 2905,
            payload: RunTraceEventPayload::Thinking {
                turn_index: 0,
                text: "out of order".into(),
                duration_ms: None,
                truncated: None,
            },
        },
        2905,
    ));
    reducer.merge_run_traces(
        "run-b",
        vec![RunTraceEvent {
            seq: 5,
            ts: 2910,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 0,
                text: "Truncated".into(),
                phase: Some(AssistantMessagePhase::FinalAnswer),
                truncated: Some(true),
            },
        }],
    );
    assert_eq!(
        reducer.delta_for_run("run-b").unwrap().pending_segments,
        vec!["Full untruncated live answer text".to_string()]
    );

    // Monotonic transport seq guard (`apply_sequenced`)
    assert!(
        reducer
            .apply_sequenced(
                10,
                StreamEvent::PipelinePhase(PipelinePhaseEvent {
                    project_id: Some("proj-b".into()),
                    task_id: "task-2".into(),
                    source_run_id: "run-b".into(),
                    phase: Some(PipelinePhaseName::Checks),
                    started_at: Some(3000),
                    check_name: Some("cargo test".into()),
                    at: 3000,
                })
            )
            .is_some()
    );
    assert!(
        reducer
            .apply_sequenced(
                10,
                StreamEvent::PipelinePhase(PipelinePhaseEvent {
                    project_id: Some("proj-b".into()),
                    task_id: "task-2".into(),
                    source_run_id: "run-b".into(),
                    phase: None,
                    started_at: None,
                    check_name: None,
                    at: 3001,
                })
            )
            .is_none()
    );

    // Settled runs expire cleanly after 30s TTL
    let settled_at = reducer.settled_runs_for_task(Some("proj-a"), "task-1")[0].settled_local_at;
    assert!(!reducer.prune_expired_settled_runs(settled_at + SETTLED_RUN_TTL_MS - 1));
    assert!(reducer.prune_expired_settled_runs(settled_at + SETTLED_RUN_TTL_MS + 1));
    assert!(
        reducer
            .settled_runs_for_task(Some("proj-a"), "task-1")
            .is_empty()
    );
}

#[tokio::test]
async fn async_60hz_coalesced_stream_handle_batches_and_notifies_event_sink() {
    let reducer = Arc::new(RwLock::new(StreamStateReducer::new()));
    let sink = BroadcastEventSink::new(32);
    let mut rx = sink.subscribe();

    let handle = CoalescedStreamHandle::spawn_60hz(Arc::clone(&reducer), sink.into_shared());
    assert!(handle.push(StreamEvent::RunStarted {
        run: make_live_run("run-async", "proj-x", "task-xyz123", 100),
        at: 100,
    }));
    for i in 0..200 {
        assert!(handle.push(StreamEvent::RunDelta {
            run_id: "run-async".into(),
            kind: DeltaKind::Text,
            text: "a".into(),
            at: 101 + i,
        }));
    }

    let report = handle.flush_now().await.unwrap();
    // Either the 16ms tick or flush_now flushed all 201 events; verify final reducer state and event!
    let _ = report;
    let text_len = reducer
        .read()
        .unwrap()
        .delta_for_run("run-async")
        .unwrap()
        .text
        .len();
    assert_eq!(text_len, 200);

    let ev = tokio::time::timeout(Duration::from_secs(1), rx.recv())
        .await
        .unwrap()
        .unwrap();
    match ev {
        ClientEvent::StreamBatchFlushed {
            dirty_runs,
            dirty_tasks,
            ..
        } => {
            assert_eq!(dirty_runs, vec!["run-async"]);
            assert_eq!(
                dirty_tasks,
                vec![stream_task_key(Some("proj-x"), "task-xyz123")]
            );
        }
        other => panic!("expected StreamBatchFlushed, got {other:?}"),
    }

    let _ = handle.shutdown().await;
}
