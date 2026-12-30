//! Comprehensive CLI parity integration tests for `mgs-cli`.
//!
//! Covers arg parsing, `mgs init`, `mgs tasks`, `mgs status --json`, `mgs check`,
//! `mgs mobile`, `mgs nodes` / `mgs node export`, `mgs diagnose`, `linger`,
//! `systemd` / `launchd` / Windows Task Scheduler unit generation, `mgs service hold`,
//! runtime lease conflict (`exit 78`), and live `mgs serve` -> `/api/health` -> `SIGTERM` clean shutdown.

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mgs_cli::args::{
    FlagValue, default_foreground_serve_port, parse_cli_args, resolve_foreground_serve_port,
};
use mgs_cli::helpers::CliContext;
use mgs_cli::linger::{
    LingerCommandResult, LingerProbeOptions, LingerStatus, ensure_user_linger,
    format_linger_status_lines, format_manual_linger_command, probe_user_linger,
    resolve_linger_user,
};
use mgs_cli::node_service::{
    NodeServiceAction, NodeServiceCommandResult, NodeServiceControlOptions,
    NodeServiceInstallation, NodeServiceManager, NodeServiceOptions, node_command_timeout_ms,
    render_node_service_definition,
};
use mgs_cli::service::{
    ServiceHoldOptions, ServiceHoldProbeResult, ServiceInstallation, render_service_definition,
    render_systemd_definition, run_service_hold,
};
use mgs_cli::user_service_core::{
    ServiceManagerKind, WindowsTaskXmlOptions, build_windows_task_xml, escape_systemd_value,
    quote_windows_task_arg, resolve_service_proxy_env,
};
use mgs_cli::{DefaultCliServices, run_cli_with_context};
use mgs_core::engine::{CreateTaskInput, close_task, create_task};
use mgs_core::runtime_lease::{RUNTIME_CONFLICT_EXIT_CODE, ensure_runtime_id, runtime_lock_path};
use mgs_hub::nodes::node_registry::write_node_client_config;
use mgs_server::{HubServerConfig, HubServerDeps, start_hub_server};
use serde_json::Value;
use tempfile::TempDir;

async fn run_in_mem(argv: &[&str], cwd: PathBuf, hub_dir: PathBuf) -> (i32, String, String) {
    let (ctx, out, err) = CliContext::buffered(cwd, hub_dir.clone());
    let services = DefaultCliServices::new(hub_dir);
    let code = run_cli_with_context(argv, &ctx, &services).await;
    (code, out.to_string_lossy(), err.to_string_lossy())
}

// ---------------------------------------------------------------------------
// 1. Arg parsing & foreground serve port
// ---------------------------------------------------------------------------

#[test]
fn cli_arg_parsing_and_serve_port_parity() {
    let default_port = default_foreground_serve_port();
    assert_eq!(default_port, if cfg!(windows) { 4319 } else { 4318 });
    assert_eq!(resolve_foreground_serve_port(None).unwrap(), default_port);
    assert_eq!(
        resolve_foreground_serve_port(Some(&FlagValue::Bool(true))).unwrap(),
        default_port
    );
    assert_eq!(
        resolve_foreground_serve_port(Some(&FlagValue::Str("4317".into()))).unwrap(),
        4317
    );
    assert_eq!(
        resolve_foreground_serve_port(Some(&FlagValue::Str("0".into()))).unwrap(),
        0
    );

    // --hub and --single are boolean in `serve` and never swallow positionals
    for argv in [
        vec!["serve", "--hub", "project"],
        vec!["--hub", "serve", "project"],
    ] {
        let parsed = parse_cli_args(&argv);
        assert_eq!(parsed.command, "serve");
        assert!(parsed.flag_bool("hub"));
        assert_eq!(parsed.positionals, vec!["project"]);
    }

    let single = parse_cli_args(&["serve", "--single", "project"]);
    assert_eq!(single.command, "serve");
    assert!(single.flag_bool("single"));
    assert_eq!(single.positionals, vec!["project"]);

    // --hub takes a value when command is `nodes`
    let nodes = parse_cli_args(&["nodes", "add", "wsl-box", "--hub", "http://10.0.0.5:4318"]);
    assert_eq!(nodes.command, "nodes");
    assert_eq!(nodes.positionals, vec!["add", "wsl-box"]);
    assert_eq!(nodes.flag_str("hub"), Some("http://10.0.0.5:4318"));

    // -- stops flag parsing, -h / -v / -V aliases work, --key=val works
    let misc = parse_cli_args(&["tasks", "--scope=all", "-v", "--", "--not-a-flag"]);
    assert_eq!(misc.command, "tasks");
    assert_eq!(misc.flag_str("scope"), Some("all"));
    assert!(misc.flag_bool("version"));
    assert_eq!(misc.positionals, vec!["--not-a-flag"]);
}

// ---------------------------------------------------------------------------
// 2. Version, help, init, tasks, status, diagnose
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cli_version_help_init_tasks_status_diagnose() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("repo");
    let hub_dir = tmp.path().join("hub");
    fs::create_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&hub_dir).unwrap();

    // --version --json
    let (code, stdout, _) =
        run_in_mem(&["version", "--json"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let ver: Value = serde_json::from_str(&stdout).unwrap();
    assert!(ver["version"].as_str().is_some_and(|s| !s.is_empty()));

    // --help
    let (code, stdout, _) = run_in_mem(&["--help"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    assert!(stdout.contains("mgs serve"));
    assert!(stdout.contains("mgs mobile"));

    // unknown command -> exit 1 + JSON error envelope
    let (code, _, stderr) =
        run_in_mem(&["bogus-cmd", "--json"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 1);
    let err_json: Value = serde_json::from_str(&stderr).unwrap();
    assert_eq!(err_json["error"]["code"], "invalid_input");

    // mgs init --name Demo --json
    let (code, stdout, stderr) = run_in_mem(
        &["init", "--name", "Demo", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let init_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(init_json["project"]["name"], "Demo");
    assert!(repo_dir.join(".mangosteen/project.json").exists());

    // Create two tasks, close one, verify `mgs tasks` scopes
    let t1 = create_task(
        &repo_dir,
        CreateTaskInput {
            title: Some("Open Task".into()),
            initial_prompt: Some("do open work".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let t2 = create_task(
        &repo_dir,
        CreateTaskInput {
            title: Some("Closed Task".into()),
            initial_prompt: Some("do closed work".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let _ = close_task(&repo_dir, &t2.id).await.unwrap();

    let (code, stdout, _) =
        run_in_mem(&["tasks", "--json"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let open_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(open_json["items"].as_array().unwrap().len(), 1);
    assert_eq!(open_json["items"][0]["id"], t1.id);

    let (code, stdout, _) = run_in_mem(
        &["tasks", "--scope", "closed", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let closed_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(closed_json["items"].as_array().unwrap().len(), 1);
    assert_eq!(closed_json["items"][0]["id"], t2.id);

    let (code, stdout, _) = run_in_mem(
        &["tasks", "--scope", "all", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let all_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(all_json["items"].as_array().unwrap().len(), 2);

    // mgs tasks --general --json
    let (code, stdout, stderr) = run_in_mem(
        &["tasks", "--general", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let gen_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(gen_json["projectId"], "__general__");
    assert!(gen_json["items"].is_array());

    // mgs status --json (before and after runtime.json init)
    let (code, stdout, _) =
        run_in_mem(&["status", "--json"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let st1: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(st1["running"], false);
    assert!(st1["runtimeId"].is_null());
    assert!(st1["runtimeIdError"].is_string());

    let rid = ensure_runtime_id(Some(&hub_dir)).unwrap();
    let (code, stdout, _) =
        run_in_mem(&["status", "--json"], repo_dir.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let st2: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(st2["runtimeId"], rid);
    assert!(st2.get("runtimeIdError").is_none());

    // mgs diagnose --bundle <path> --json
    let bundle_path = tmp.path().join("diag-out.json");
    let bundle_arg = bundle_path.to_string_lossy().into_owned();
    let (code, stdout, stderr) = run_in_mem(
        &["diagnose", "--bundle", &bundle_arg, "--days", "3", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let diag_json: Value = serde_json::from_str(&stdout).unwrap();
    assert!(diag_json["bytes"].as_u64().unwrap() > 50);
    assert!(bundle_path.exists());
}

// ---------------------------------------------------------------------------
// 3. Mobile CLI commands
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cli_mobile_offline_status_relay_bark_list_and_revoke() {
    let tmp = TempDir::new().unwrap();
    let cwd = tmp.path().to_path_buf();
    let hub_dir = tmp.path().join("hub");
    fs::create_dir_all(&hub_dir).unwrap();

    // mobile status --json (offline)
    let (code, stdout, stderr) = run_in_mem(
        &["mobile", "status", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let st: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(st["serviceReachable"], false);
    assert!(st["runtimeId"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(st["mailboxId"].as_str().unwrap().len(), 32);

    // mobile relay set + clear
    let (code, stdout, stderr) = run_in_mem(
        &[
            "mobile",
            "relay",
            "set",
            "wss://relay.example.com/v1",
            "--token",
            "tok-123",
            "--json",
        ],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let relay_res: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(relay_res["relayUrl"], "wss://relay.example.com/v1");

    // mobile bark set --encrypt
    let (code, stdout, stderr) = run_in_mem(
        &[
            "mobile",
            "bark",
            "set",
            "https://bark.example.com",
            "--key",
            "dev-key-1",
            "--encrypt",
            "--json",
        ],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let bark_res: Value = serde_json::from_str(&stdout).unwrap();
    let gen_key = bark_res["generatedEncryptionKeyB64"].as_str().unwrap();
    assert!(gen_key.len() > 30);

    // mobile list --json
    let (code, stdout, _) =
        run_in_mem(&["mobile", "list", "--json"], cwd.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let list_res: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(list_res, serde_json::json!({ "clients": [] }));

    // mobile pair offline -> node_offline
    let (code, _, stderr) =
        run_in_mem(&["mobile", "pair", "--json"], cwd.clone(), hub_dir.clone()).await;
    assert_eq!(code, 1);
    let err_json: Value = serde_json::from_str(&stderr).unwrap();
    assert_eq!(err_json["error"]["code"], "node_offline");

    // mobile relay clear & bark clear
    let (code, _, _) = run_in_mem(
        &["mobile", "relay", "clear", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let (code, _, _) = run_in_mem(
        &["mobile", "bark", "clear", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
}

// ---------------------------------------------------------------------------
// 4. Nodes registry & Node export commands
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cli_nodes_and_node_export_parity() {
    let tmp = TempDir::new().unwrap();
    let cwd = tmp.path().to_path_buf();
    let hub_dir = tmp.path().join("hub");
    fs::create_dir_all(&hub_dir).unwrap();

    // nodes add
    let (code, stdout, stderr) = run_in_mem(
        &[
            "nodes",
            "add",
            "wsl-dev",
            "--name",
            "WSL Dev",
            "--hub",
            "https://hub.example.com",
            "--json",
        ],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let added: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(added["node"]["id"], "wsl-dev");
    assert_eq!(added["node"]["name"], "WSL Dev");
    let token = added["token"].as_str().unwrap().to_string();
    assert!(
        added["connectCommand"]
            .as_str()
            .unwrap()
            .contains("https://hub.example.com")
    );

    // nodes list
    let (code, stdout, _) =
        run_in_mem(&["nodes", "list", "--json"], cwd.clone(), hub_dir.clone()).await;
    assert_eq!(code, 0);
    let list_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(list_json["nodes"].as_array().unwrap().len(), 1);

    // nodes rotate-token
    let (code, stdout, _) = run_in_mem(
        &["nodes", "rotate-token", "wsl-dev", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let rot_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_ne!(rot_json["token"].as_str().unwrap(), token);

    // node connect --save-only (cleartext LAN URL)
    let (code, stdout, stderr) = run_in_mem(
        &[
            "node",
            "connect",
            "http://192.168.1.50:4318",
            "--id",
            "wsl-dev",
            "--token",
            "mgsn_secret_123",
            "--save-only",
            "--json",
        ],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let saved_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(saved_json["saved"], true);

    // node export enable WITHOUT --allow-insecure-lan must fail with insecureUrl detail
    let (code, _, stderr) = run_in_mem(
        &["node", "export", "enable", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 1);
    let err_json: Value = serde_json::from_str(&stderr).unwrap();
    assert_eq!(err_json["error"]["code"], "invalid_input");
    assert_eq!(err_json["error"]["details"]["insecureUrl"], true);

    // node export enable WITH --allow-insecure-lan succeeds
    let (code, stdout, stderr) = run_in_mem(
        &["node", "export", "enable", "--allow-insecure-lan", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let exp_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(exp_json["enabled"], true);
    assert_eq!(exp_json["nodeId"], "wsl-dev");
    assert!(exp_json["warning"].is_string());

    // node export status --json
    let (code, stdout, _) = run_in_mem(
        &["node", "export", "status", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let exp_st: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(exp_st["enabled"], true);
    assert_eq!(exp_st["serviceReachable"], false);

    // node export disable --json
    let (code, stdout, _) = run_in_mem(
        &["node", "export", "disable", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let exp_dis: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(exp_dis["removed"], true);

    // nodes remove
    let (code, stdout, _) = run_in_mem(
        &["nodes", "remove", "wsl-dev", "--json"],
        cwd.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0);
    let rm_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(rm_json["ok"], true);
}

// ---------------------------------------------------------------------------
// 5. Service unit generation (systemd / launchd / Windows Task Scheduler) + password + hold
// ---------------------------------------------------------------------------

#[tokio::test]
async fn service_unit_generation_systemd_launchd_windows_and_hold() {
    let mut proxy = BTreeMap::new();
    proxy.insert(
        "HTTPS_PROXY".to_string(),
        "http://127.0.0.1:7890".to_string(),
    );

    // Systemd unit
    let sys_inst = ServiceInstallation {
        schema_version: 1,
        manager: ServiceManagerKind::Systemd,
        id: "mangosteen-hub-abcdef012345.service".to_string(),
        definition_path: "/home/alice/.config/systemd/user/mangosteen-hub-abcdef012345.service"
            .to_string(),
        bun_path: "/usr/local/bin/mgs".to_string(),
        cli_path: "/usr/local/bin/mgs".to_string(),
        working_directory: "/home/alice/100%work".to_string(),
        hub_dir: "/home/alice/.mangosteen-hub".to_string(),
        port: 4318,
        host: Some("0.0.0.0".to_string()),
        path: "/usr/local/bin:/usr/bin".to_string(),
        proxy_env: Some(proxy.clone()),
    };
    let unit = render_service_definition(&sys_inst).unwrap();
    assert!(unit.contains("RestartPreventExitStatus=78"));
    assert!(unit.contains("KillMode=control-group"));
    assert!(unit.contains("WorkingDirectory=/home/alice/100%%work"));
    assert!(unit.contains("Environment=\"HTTPS_PROXY=http://127.0.0.1:7890\""));
    assert!(unit.contains("ExecStart=\"/usr/local/bin/mgs\" \"serve\" \"--hub\" \"--host\" \"0.0.0.0\" \"--port\" \"4318\""));

    // Pre-M0 systemd unit omits RestartPreventExitStatus
    let pre_m0 = render_systemd_definition(&sys_inst, false).unwrap();
    assert!(!pre_m0.contains("RestartPreventExitStatus=78"));

    // Systemd escaping: % -> %%, $ -> $$ for executable args
    assert_eq!(
        escape_systemd_value("/path/$USER/100%", true).unwrap(),
        "\"/path/$$USER/100%%\""
    );
    assert_eq!(
        escape_systemd_value("KEY=$VAL%1", false).unwrap(),
        "\"KEY=$VAL%%1\""
    );

    // macOS launchd plist
    let mut launchd_inst = sys_inst.clone();
    launchd_inst.manager = ServiceManagerKind::Launchd;
    launchd_inst.id = "com.mangosteen.hub-abcdef012345".to_string();
    let plist = render_service_definition(&launchd_inst).unwrap();
    assert!(plist.contains("<plist version=\"1.0\">"));
    assert!(plist.contains("<key>Label</key><string>com.mangosteen.hub-abcdef012345</string>"));
    assert!(plist.contains("<key>KeepAlive</key><true/>"));
    assert!(plist.contains("<key>HTTPS_PROXY</key><string>http://127.0.0.1:7890</string>"));

    // Windows Task Scheduler XML
    let mut win_inst = sys_inst.clone();
    win_inst.manager = ServiceManagerKind::Schtasks;
    win_inst.id = "MangosteenHub-abcdef012345".to_string();
    win_inst.bun_path = r"C:\Program Files\Mangosteen\mgs.exe".to_string();
    win_inst.cli_path = r"C:\Program Files\Mangosteen\mgs.exe".to_string();
    win_inst.working_directory = r"C:\Users\Alice & Bob".to_string();
    let win_xml = render_service_definition(&win_inst).unwrap();
    assert!(win_xml.contains("<?xml version=\"1.0\" encoding=\"UTF-16\"?>"));
    assert!(win_xml.contains("<LogonTrigger>"));
    assert!(win_xml.contains("<RunLevel>LeastPrivilege</RunLevel>"));
    assert!(win_xml.contains("<Hidden>true</Hidden>"));
    assert!(win_xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
    assert!(win_xml.contains("&amp; Bob"));

    // Windows arg quoting & build_windows_task_xml directly
    assert_eq!(quote_windows_task_arg("simple").unwrap(), "simple");
    assert_eq!(
        quote_windows_task_arg(r#"hello "world"\"#).unwrap(),
        r#""hello \"world\"\\""#
    );
    let custom_xml = build_windows_task_xml(&WindowsTaskXmlOptions {
        marker: "test-marker",
        description: "Test Task",
        command: r"C:\mgs.exe",
        arguments: &["serve".into(), "--port".into(), "4319".into()],
        working_directory: r"C:\Users\Test",
    })
    .unwrap();
    assert!(custom_xml.contains("<!-- test-marker -->"));

    // Proxy env preservation vs --clear-proxy
    let empty_env = BTreeMap::new();
    let preserved = resolve_service_proxy_env(&empty_env, Some(&proxy), false).unwrap();
    assert_eq!(preserved, Some(proxy.clone()));
    let cleared = resolve_service_proxy_env(&empty_env, Some(&proxy), true).unwrap();
    assert_eq!(cleared, None);

    // mgs service password --json
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    fs::create_dir_all(&hub_dir).unwrap();
    let (code, stdout, stderr) = run_in_mem(
        &["service", "password", "--json"],
        tmp.path().to_path_buf(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(code, 0, "stderr: {stderr}");
    let pw_json: Value = serde_json::from_str(&stdout).unwrap();
    let pw = pw_json["password"].as_str().unwrap();
    assert_eq!(pw.len(), 6);
    assert!(pw.bytes().all(|b| b.is_ascii_digit()));

    // mgs service hold --json clean shutdown
    let lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let lines_w = Arc::clone(&lines);
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let hold_task = tokio::spawn(async move {
        run_service_hold(ServiceHoldOptions {
            interval_ms: 50,
            as_json: true,
            hub_dir,
            installation: None,
            probe: Some(Arc::new(|| {
                Box::pin(async {
                    ServiceHoldProbeResult {
                        state: "healthy".to_string(),
                        url: Some("http://127.0.0.1:4318".to_string()),
                        runtime_id: Some("rt-test".to_string()),
                        error: None,
                    }
                })
            })),
            write: Arc::new(move |line| {
                lines_w.lock().unwrap().push(line.to_string());
            }),
            shutdown_rx: Some(rx),
        })
        .await
    });
    tokio::time::sleep(Duration::from_millis(120)).await;
    let _ = tx.send("SIGTERM".to_string());
    let exit_code = hold_task.await.unwrap();
    assert_eq!(exit_code, 0);
    let captured = lines.lock().unwrap().clone();
    assert_eq!(
        captured.len(),
        2,
        "expected deduplicated status + stopped: {captured:?}"
    );
    let first_ev: Value = serde_json::from_str(&captured[0]).unwrap();
    assert_eq!(first_ev["event"], "status");
    assert_eq!(first_ev["state"], "healthy");
    let stop_ev: Value = serde_json::from_str(&captured[1]).unwrap();
    assert_eq!(stop_ev["event"], "stopped");
    assert_eq!(stop_ev["signal"], "SIGTERM");
}

// ---------------------------------------------------------------------------
// 6. Linger helper parity & Node service manager parity
// ---------------------------------------------------------------------------

#[tokio::test]
async fn linger_and_node_service_parity() {
    // resolve_linger_user validation
    assert_eq!(
        resolve_linger_user(None, None, Some("alice")).as_deref(),
        Some("alice")
    );
    assert_eq!(resolve_linger_user(None, None, Some("-bad")), None);
    assert_eq!(resolve_linger_user(None, None, Some("bad;rm")), None);
    assert_eq!(
        format_manual_linger_command(Some("alice@corp.local")).as_deref(),
        Some("sudo loginctl enable-linger 'alice@corp.local'")
    );

    // ensure_user_linger passwordless + --no-linger
    let lingering = Arc::new(Mutex::new(false));
    let ling_clone = Arc::clone(&lingering);
    let runner = Arc::new(move |_cmd: String, args: Vec<String>| {
        let ling = Arc::clone(&ling_clone);
        Box::pin(async move {
            if args.iter().any(|a| a == "show-user") {
                let is_yes = *ling.lock().unwrap();
                return Ok(LingerCommandResult {
                    exit_code: 0,
                    stdout: format!("Linger={}\n", if is_yes { "yes" } else { "no" }),
                    stderr: String::new(),
                });
            }
            if args.iter().any(|a| a == "enable-linger") {
                *ling.lock().unwrap() = true;
                return Ok(LingerCommandResult {
                    exit_code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                });
            }
            Ok(LingerCommandResult {
                exit_code: 0,
                stdout: String::new(),
                stderr: String::new(),
            })
        }) as _
    });
    let opts = LingerProbeOptions {
        env: None,
        uid: Some(999999),
        username: Some("alice".into()),
        run_command: runner,
    };

    let skipped = ensure_user_linger(&opts, true).await;
    assert_eq!(skipped.linger, LingerStatus::Disabled);
    assert!(
        skipped
            .linger_warning
            .as_deref()
            .unwrap()
            .contains("--no-linger")
    );

    let enabled = ensure_user_linger(&opts, false).await;
    assert_eq!(enabled.linger, LingerStatus::Enabled);
    assert_eq!(
        format_linger_status_lines(Some(enabled.linger), None),
        vec!["  会话保活 (linger)：已启用".to_string()]
    );

    // probe_user_linger non-PAM "not logged in or lingering" -> disabled
    let non_pam = probe_user_linger(&LingerProbeOptions {
        env: None,
        uid: Some(999999),
        username: Some("alice".into()),
        run_command: Arc::new(|_, _| {
            Box::pin(async {
                Ok(LingerCommandResult {
                    exit_code: 1,
                    stdout: String::new(),
                    stderr: "User ID 1000 is not logged in or lingering\n".into(),
                })
            })
        }),
    })
    .await;
    assert_eq!(non_pam.linger, LingerStatus::Disabled);

    // NodeService timeout & definition rendering (systemd + launchd)
    assert_eq!(node_command_timeout_ms("loginctl"), Some(5_000));
    assert_eq!(node_command_timeout_ms("systemctl"), None);

    let node_inst = NodeServiceInstallation {
        schema_version: 1,
        manager: ServiceManagerKind::Systemd,
        id: "mangosteen-node.service".into(),
        definition_path: "/home/alice/.config/systemd/user/mangosteen-node.service".into(),
        bun_path: "/usr/local/bin/mgs".into(),
        cli_path: "/usr/local/bin/mgs".into(),
        working_directory: "/home/alice".into(),
        hub_dir: "/home/alice/.mangosteen-hub".into(),
        path: "/usr/local/bin:/usr/bin".into(),
        proxy_env: None,
    };
    let node_unit = render_node_service_definition(&node_inst, "/home/alice").unwrap();
    assert!(node_unit.contains("RestartPreventExitStatus=78"));
    assert!(node_unit.contains("\"node\" \"run\""));

    // NodeServiceManager install + status + uninstall with mock runner
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let hub_dir = home.join(".mangosteen-hub");
    fs::create_dir_all(&hub_dir).unwrap();
    write_node_client_config(
        "https://hub.example.com",
        "box-1",
        "mgsn_tok",
        Some(&hub_dir),
    )
    .unwrap();
    let active = Arc::new(Mutex::new(false));
    let active_c = Arc::clone(&active);
    let mgr = NodeServiceManager::new(NodeServiceOptions {
        hub_dir: Some(hub_dir.clone()),
        home: Some(home.clone()),
        platform: Some("linux".into()),
        uid: Some(999999),
        username: Some("alice".into()),
        env: Some(BTreeMap::from([("PATH".into(), "/usr/bin".into())])),
        run_command: Some(Arc::new(move |cmd, args| {
            let act = Arc::clone(&active_c);
            Box::pin(async move {
                if cmd == "loginctl" && args.iter().any(|a| a == "show-user") {
                    return Ok(NodeServiceCommandResult {
                        exit_code: 0,
                        stdout: "Linger=yes\n".into(),
                        stderr: String::new(),
                    });
                }
                if cmd == "systemctl" {
                    if args.iter().any(|a| a == "enable") {
                        *act.lock().unwrap() = true;
                    } else if args.iter().any(|a| a == "disable" || a == "stop") {
                        *act.lock().unwrap() = false;
                    } else if args.iter().any(|a| a == "is-active") {
                        let s = if *act.lock().unwrap() {
                            "active\n"
                        } else {
                            "inactive\n"
                        };
                        return Ok(NodeServiceCommandResult {
                            exit_code: if *act.lock().unwrap() { 0 } else { 3 },
                            stdout: s.into(),
                            stderr: String::new(),
                        });
                    }
                }
                Ok(NodeServiceCommandResult {
                    exit_code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        })),
        ..Default::default()
    });
    let st = mgr
        .control(
            NodeServiceAction::Install,
            NodeServiceControlOptions::default(),
        )
        .await
        .unwrap();
    assert!(st.installed);
    assert!(st.active);
    assert_eq!(st.linger, Some(LingerStatus::Enabled));
    assert!(hub_dir.join("node_service.json").exists());

    let uninst = mgr
        .control(
            NodeServiceAction::Uninstall,
            NodeServiceControlOptions::default(),
        )
        .await
        .unwrap();
    assert!(!uninst.installed);
    assert!(!hub_dir.join("node_service.json").exists());
}

// ---------------------------------------------------------------------------
// 7. `mgs check` against a live in-process Hub server with web assets
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cli_check_against_live_hub_server() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("repo");
    let hub_dir = tmp.path().join("hub");
    let web_dist = tmp.path().join("web_dist");
    fs::create_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(&web_dist).unwrap();

    fs::write(
        web_dist.join("index.html"),
        r#"<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>"#,
    )
    .unwrap();
    fs::write(web_dist.join("app.js"), "console.log('mgs');\n").unwrap();
    fs::write(web_dist.join("styles.css"), "body { margin: 0; }\n").unwrap();

    let mut cfg = HubServerConfig::new(&repo_dir);
    cfg.hub_dir = Some(hub_dir.clone());
    cfg.port = 0;
    cfg.hostname = "127.0.0.1".to_string();
    cfg.hub_mode = true;
    cfg.web_dist_dir = Some(web_dist);

    let handle = start_hub_server(cfg, HubServerDeps::default())
        .await
        .unwrap();
    let url = handle.url.clone();

    let (code, stdout, stderr) = run_in_mem(
        &["check", "--url", &url, "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    handle.stop();
    handle.wait_for_shutdown().await;

    assert_eq!(code, 0, "stdout={stdout}\nstderr={stderr}");
    let check_json: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(check_json["passed"], true);
    let checks = check_json["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 6);
    assert!(checks.iter().all(|c| c["ok"] == true), "checks: {checks:?}");

    // Rejects invalid --url with path/query
    let (bad_code, _, bad_err) = run_in_mem(
        &["check", "--url", "http://127.0.0.1:4318/api", "--json"],
        repo_dir.clone(),
        hub_dir.clone(),
    )
    .await;
    assert_eq!(bad_code, 1);
    let err_json: Value = serde_json::from_str(&bad_err).unwrap();
    assert_eq!(err_json["error"]["code"], "invalid_input");
}

// ---------------------------------------------------------------------------
// 8. Live `mgs serve` subprocess -> `/api/health` -> lease conflict (78) -> SIGTERM clean shutdown
// ---------------------------------------------------------------------------

#[tokio::test]
async fn live_mgs_serve_health_conflict_and_sigterm_shutdown() {
    let bin = env!("CARGO_BIN_EXE_mgs");
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("repo");
    let hub_dir = tmp.path().join("hub");
    fs::create_dir_all(&repo_dir).unwrap();
    fs::create_dir_all(&hub_dir).unwrap();

    let mut child = Command::new(bin)
        .args([
            "serve",
            "--port",
            "0",
            "--host",
            "127.0.0.1",
            "--hub-dir",
            &hub_dir.to_string_lossy(),
            "--root",
            &repo_dir.to_string_lossy(),
        ])
        .env("MANGOSTEEN_HUB_DIR", &hub_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("failed to spawn mgs binary");

    let child_pid = child.id();
    let stdout = child.stdout.take().unwrap();
    let url = tokio::task::spawn_blocking(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n == 0 {
                break;
            }
            if let Some(pos) = line.find("listening at ") {
                return Some(line[pos + "listening at ".len()..].trim().to_string());
            }
        }
        None
    })
    .await
    .unwrap();

    let url = match url {
        Some(u) => u,
        None => {
            let _ = child.kill();
            let out = child.wait_with_output().unwrap();
            panic!(
                "mgs serve did not print listening URL; stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    };

    // 1. Probe /api/health over HTTP
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let resp = client
        .get(format!("{url}/api/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let health: Value = resp.json().await.unwrap();
    assert_eq!(health["ok"], true);
    assert_eq!(health["hubMode"], true);
    assert_eq!(health["schemaVersion"], 7);
    assert_eq!(health["serverPid"], u64::from(child_pid));

    // 2. Runtime lock exists and second `mgs serve` exits with RUNTIME_CONFLICT_EXIT_CODE (78)
    let lock_file = runtime_lock_path(Some(&hub_dir));
    assert!(
        lock_file.exists(),
        "runtime.lock must exist while mgs serve is running"
    );

    let conflict_out = Command::new(bin)
        .args([
            "serve",
            "--port",
            "0",
            "--host",
            "127.0.0.1",
            "--hub-dir",
            &hub_dir.to_string_lossy(),
            "--root",
            &repo_dir.to_string_lossy(),
            "--json",
        ])
        .env("MANGOSTEEN_HUB_DIR", &hub_dir)
        .output()
        .expect("failed to spawn conflicting mgs serve");
    assert_eq!(
        conflict_out.status.code(),
        Some(RUNTIME_CONFLICT_EXIT_CODE),
        "expected exit 78, stderr={}",
        String::from_utf8_lossy(&conflict_out.stderr)
    );
    let conflict_err: Value = serde_json::from_slice(&conflict_out.stderr).unwrap();
    assert_eq!(conflict_err["error"]["code"], "runtime_already_running");

    // 3. Send SIGTERM and verify clean exit (0) and runtime.lock cleanup
    #[cfg(unix)]
    unsafe {
        libc::kill(child_pid as libc::pid_t, libc::SIGTERM);
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }

    let exit_status = tokio::task::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(st) = child.try_wait().unwrap() {
                return st;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                return child.wait().unwrap();
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    })
    .await
    .unwrap();

    #[cfg(unix)]
    {
        assert_eq!(
            exit_status.code(),
            Some(0),
            "expected clean exit 0 on SIGTERM"
        );
        assert!(
            !lock_file.exists(),
            "runtime.lock should be released after clean SIGTERM shutdown"
        );
    }
    #[cfg(not(unix))]
    {
        // `child.kill()` uses TerminateProcess on Windows and does not run graceful shutdown hooks.
        let _ = (exit_status, lock_file);
    }
}

#[test]
fn cli_hub_dir_flag_propagates_to_service_and_local_interface_addrs_non_empty() {
    let addrs = mgs_cli::hub_http::local_interface_addrs();
    assert!(
        !addrs.is_empty(),
        "expected at least one local interface IP"
    );
    assert!(
        addrs.iter().any(|ip| ip.is_loopback()),
        "expected loopback IP in local_interface_addrs: {addrs:?}"
    );

    let bin = env!("CARGO_BIN_EXE_mgs");
    let tmp = TempDir::new().unwrap();
    let custom_hub = tmp.path().join("custom-hub");
    fs::create_dir_all(&custom_hub).unwrap();

    // `mgs service status --hub-dir <custom> --json` resolves against <custom>, not default home
    let st_out = Command::new(bin)
        .args([
            "service",
            "status",
            "--hub-dir",
            &custom_hub.to_string_lossy(),
            "--json",
        ])
        .output()
        .expect("failed to run mgs service status");
    assert_eq!(
        st_out.status.code(),
        Some(0),
        "stderr={}",
        String::from_utf8_lossy(&st_out.stderr)
    );
    let st_json: Value = serde_json::from_slice(&st_out.stdout).unwrap();
    assert_eq!(st_json["installed"], false);

    // `mgs service password --hub-dir <custom> --json` writes auth.json inside <custom>
    let pw_out = Command::new(bin)
        .args([
            "service",
            "password",
            "--hub-dir",
            &custom_hub.to_string_lossy(),
            "--json",
        ])
        .output()
        .expect("failed to run mgs service password");
    assert_eq!(
        pw_out.status.code(),
        Some(0),
        "stderr={}",
        String::from_utf8_lossy(&pw_out.stderr)
    );
    assert!(
        custom_hub.join("auth.json").exists(),
        "expected auth.json in custom --hub-dir"
    );
}
