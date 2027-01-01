//! Comprehensive parity tests for `mgs-hub` Terminal, Preview, and Automations modules.
//!
//! Covers:
//! - `terminal`: `TerminalRingBuffer` UTF-16 surrogate safety, dimension/size validation,
//!   real `portable-pty` spawn/IO/resize/subscribe/replay/cap/exit/teardown
//! - `preview`: ANSI stripping, candidate port extraction, package.json detection, real HTTP
//!   preview server lifecycle, concurrent start coalescing, OS-verified port sniffing (`-pgid`),
//!   anti-SSRF spoofed-port rejection, excluded ports, early exit & log tail, idle timeout
//! - `automations`: schedule validation & DST-safe next-run computation (TZif), Gitee v5 API
//!   pagination/diff/security parity, read-only `ask` consultation runner, and `AutomationService`
//!   persistence (`0o600`), restart recovery, overlap/sleep skip, and secret isolation

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::DateTime;
use mgs_core::engine::{
    AppendTaskMessageInput, CreateTaskInput, InitProjectInput, append_task_message, create_task,
    init_project, upsert_task_run,
};
use mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub;
use mgs_hub::automations::{
    AutomationAction, AutomationAskExecutor, AutomationConsultEvent, AutomationConsultEventKind,
    AutomationInput, AutomationItemGroup, AutomationQueryResult, AutomationReport,
    AutomationRunStatus, AutomationSchedule, AutomationService, AutomationTrigger,
    AutomationUpdate, GiteeHttpClient, GiteeHttpFuture, GiteeHttpRequest, GiteeHttpResponse,
    GiteeSnapshot, LocalProjectResolver, is_gitee_repo, is_remote_scoped_project_id,
    next_automation_at, parse_automation, query_automation_task, query_gitee, resolve_local_root,
};
use mgs_hub::preview::{
    PreviewManager, PreviewManagerOptions, SandboxPreviewInfo, SandboxPreviewState,
    StartPreviewInput, StopPreviewReason, allocate_free_port, detect_default_preview_command,
    extract_candidate_ports_from_line, format_preview_url, probe_tcp_port, strip_ansi_codes,
};
use mgs_hub::terminal::{
    CreateTerminalOptions, MAX_TERMINAL_INPUT_BYTES, MAX_TERMINALS_PER_TASK, TerminalEvent,
    TerminalManager, TerminalRingBuffer, TerminalSessionStatus, validate_terminal_dimensions,
};
use mgs_protocol::{
    AgentRunRecord, GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult,
    TaskConsultationReport, TaskMessageRole,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;

const HOUR_MS: i64 = 3_600_000;

fn parse_ms(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso)
        .expect("valid rfc3339 timestamp")
        .timestamp_millis()
}

// ===========================================================================
// 1. Terminal Parity Tests
// ===========================================================================

#[test]
fn terminal_ring_buffer_utf16_surrogate_safety_and_cursor() {
    let mut ring = TerminalRingBuffer::new(10);
    ring.append("12345");
    let c = ring.append("🚀abcde");
    assert_eq!(c, 12);

    let mut r2 = TerminalRingBuffer::new(6);
    let c1 = r2.append("12345");
    let c2 = r2.append("🚀xyz");
    assert_eq!(c2, 10);
    assert_eq!(r2.replay_since(Some(c1 as i64)).data, "🚀xyz");
    assert!(!r2.replay_since(Some(c1 as i64)).truncated);

    // Cut lands directly on low surrogate of 🚀 (len 9, max 4 -> cut=5)
    let mut r4 = TerminalRingBuffer::new(4);
    r4.append("1234🚀xyz");
    let snap = r4.replay_since(None);
    assert_eq!(snap.data, "xyz");
    assert!(snap.truncated);
    assert_eq!(snap.cursor, 9);

    // Future cursor returns empty without truncation
    let future = r4.replay_since(Some(100));
    assert_eq!(future.data, "");
    assert!(!future.truncated);
    assert_eq!(future.cursor, 9);

    // Cursor before start returns full buffer with truncated = true
    let stale = r4.replay_since(Some(1));
    assert_eq!(stale.data, "xyz");
    assert!(stale.truncated);
}

#[test]
fn terminal_dimension_validation() {
    assert_eq!(validate_terminal_dimensions(None, None).unwrap(), (100, 30));
    assert_eq!(
        validate_terminal_dimensions(Some(120), Some(40)).unwrap(),
        (120, 40)
    );
    assert_eq!(
        validate_terminal_dimensions(Some(0), Some(24))
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        validate_terminal_dimensions(Some(80), Some(501))
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
}

#[tokio::test]
async fn terminal_pty_spawn_io_resize_replay_cap_and_cleanup() {
    let tmp = TempDir::new().unwrap();
    let mgr = TerminalManager::new();

    let session = mgr
        .create_or_get(CreateTerminalOptions {
            project_root: tmp.path().to_path_buf(),
            task_id: "task-term001".to_string(),
            cwd: tmp.path().to_path_buf(),
            cols: Some(80),
            rows: Some(24),
            reuse_existing: false,
            shell: Some("/bin/sh".to_string()),
        })
        .unwrap();
    assert_eq!(session.status, TerminalSessionStatus::Running);
    assert!(session.id.starts_with("term-"));
    assert_eq!(session.cols, 80);
    assert_eq!(session.rows, 24);

    // Reuse existing running session
    let reused = mgr
        .create_or_get(CreateTerminalOptions {
            project_root: tmp.path().to_path_buf(),
            task_id: "task-term001".to_string(),
            cwd: tmp.path().to_path_buf(),
            cols: None,
            rows: None,
            reuse_existing: true,
            shell: Some("/bin/sh".to_string()),
        })
        .unwrap();
    assert_eq!(reused.id, session.id);

    // Multi-subscriber broadcast
    let collected_a = Arc::new(Mutex::new(String::new()));
    let collected_b = Arc::new(Mutex::new(String::new()));
    let a_clone = Arc::clone(&collected_a);
    let b_clone = Arc::clone(&collected_b);
    let sub_a = mgr.subscribe(
        &session.id,
        Arc::new(move |ev| {
            if let TerminalEvent::Output { data, .. } = ev {
                a_clone.lock().unwrap().push_str(&data);
            }
        }),
    );
    let sub_b = mgr.subscribe(
        &session.id,
        Arc::new(move |ev| {
            if let TerminalEvent::Output { data, .. } = ev {
                b_clone.lock().unwrap().push_str(&data);
            }
        }),
    );

    mgr.write(&session.id, "echo TERM_MGR_OK:$MANGOSTEEN_TASK_ID:$TERM\n")
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if collected_a
            .lock()
            .unwrap()
            .contains("TERM_MGR_OK:task-term001:xterm-256color")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    sub_a.unsubscribe();
    sub_b.unsubscribe();

    assert!(
        collected_a
            .lock()
            .unwrap()
            .contains("TERM_MGR_OK:task-term001:xterm-256color")
    );
    assert!(
        collected_b
            .lock()
            .unwrap()
            .contains("TERM_MGR_OK:task-term001:xterm-256color")
    );

    // Resize updates info and PTY without error
    mgr.resize(&session.id, 132, 42).unwrap();
    let info = mgr.get_info(&session.id).unwrap();
    assert_eq!(info.cols, 132);
    assert_eq!(info.rows, 42);

    // Oversized write rejected (> 1 MiB)
    let huge = "a".repeat(MAX_TERMINAL_INPUT_BYTES + 10);
    assert_eq!(
        mgr.write(&session.id, &huge).unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );

    // Replay returns scrollback including marker
    let replay = mgr.replay(&session.id, None).unwrap();
    assert!(
        replay
            .data
            .contains("TERM_MGR_OK:task-term001:xterm-256color")
    );
    let incremental = mgr.replay(&session.id, Some(replay.cursor as i64)).unwrap();
    assert_eq!(incremental.data, "");
    assert!(!incremental.truncated);

    // Enforce MAX_TERMINALS_PER_TASK cap (4 live PTYs)
    for _ in 1..MAX_TERMINALS_PER_TASK {
        mgr.create_or_get(CreateTerminalOptions {
            project_root: tmp.path().to_path_buf(),
            task_id: "task-term001".to_string(),
            cwd: tmp.path().to_path_buf(),
            cols: Some(80),
            rows: Some(24),
            reuse_existing: false,
            shell: Some("/bin/sh".to_string()),
        })
        .unwrap();
    }
    let over_cap = mgr.create_or_get(CreateTerminalOptions {
        project_root: tmp.path().to_path_buf(),
        task_id: "task-term001".to_string(),
        cwd: tmp.path().to_path_buf(),
        cols: Some(80),
        rows: Some(24),
        reuse_existing: false,
        shell: Some("/bin/sh".to_string()),
    });
    assert_eq!(
        over_cap.unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );

    // close_by_task cleans up all 4 sessions
    assert_eq!(mgr.close_by_task(tmp.path(), "task-term001").unwrap(), 4);
    assert!(
        mgr.list_by_task(tmp.path(), "task-term001")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn terminal_emits_exit_event_when_shell_exits() {
    let tmp = TempDir::new().unwrap();
    let mgr = TerminalManager::new();

    let session = mgr
        .create_or_get(CreateTerminalOptions {
            project_root: tmp.path().to_path_buf(),
            task_id: "task-exit01".to_string(),
            cwd: tmp.path().to_path_buf(),
            cols: Some(80),
            rows: Some(24),
            reuse_existing: false,
            shell: Some("/bin/sh".to_string()),
        })
        .unwrap();

    let exit_seen = Arc::new(Mutex::new(None::<Option<i32>>));
    let exit_clone = Arc::clone(&exit_seen);
    let _sub = mgr.subscribe(
        &session.id,
        Arc::new(move |ev| {
            if let TerminalEvent::Exit { exit_code, .. } = ev {
                *exit_clone.lock().unwrap() = Some(exit_code);
            }
        }),
    );

    mgr.write(&session.id, "exit 0\n").unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if exit_seen.lock().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert_eq!(*exit_seen.lock().unwrap(), Some(Some(0)));
    let info = mgr.get_info(&session.id).unwrap();
    assert_eq!(info.status, TerminalSessionStatus::Exited);
    assert_eq!(info.exit_code, Some(0));
}

// ===========================================================================
// 2. Preview Manager Parity Tests
// ===========================================================================

#[test]
fn preview_ansi_port_extraction_and_command_detection() {
    assert_eq!(
        strip_ansi_codes("\x1b[32mLocal:\x1b[0m   http://localhost:5173/"),
        "Local:   http://localhost:5173/"
    );
    assert_eq!(
        extract_candidate_ports_from_line("\x1b[32m➜  Local:   http://localhost:5173/\x1b[0m"),
        vec![5173]
    );
    assert_eq!(
        extract_candidate_ports_from_line(
            "Listening on http://[::1]:8080 and http://127.0.0.1:9000"
        ),
        vec![8080, 9000]
    );
    // Port conflict lines are intentionally ignored
    assert!(
        extract_candidate_ports_from_line(
            "Port 5173 is in use, trying another one: http://localhost:5173"
        )
        .is_empty()
    );
    assert!(
        extract_candidate_ports_from_line("Error: listen EADDRINUSE http://127.0.0.1:3000")
            .is_empty()
    );

    assert_eq!(
        format_preview_url("127.0.0.1", 3000),
        "http://127.0.0.1:3000"
    );
    assert_eq!(format_preview_url("::1", 3000), "http://[::1]:3000");

    // Package manager detection
    let dir = TempDir::new().unwrap();
    assert_eq!(detect_default_preview_command(dir.path()), None);

    std::fs::write(
        dir.path().join("package.json"),
        r#"{"scripts":{"dev":"vite"}}"#,
    )
    .unwrap();
    assert_eq!(
        detect_default_preview_command(dir.path()).as_deref(),
        Some("npm run dev")
    );

    std::fs::write(dir.path().join("yarn.lock"), "").unwrap();
    assert_eq!(
        detect_default_preview_command(dir.path()).as_deref(),
        Some("yarn dev")
    );

    std::fs::write(dir.path().join("pnpm-lock.yaml"), "").unwrap();
    assert_eq!(
        detect_default_preview_command(dir.path()).as_deref(),
        Some("pnpm run dev")
    );

    std::fs::write(dir.path().join("bun.lock"), "").unwrap();
    assert_eq!(
        detect_default_preview_command(dir.path()).as_deref(),
        Some("bun run dev")
    );

    // Web-dev scripts.start fallback when scripts.dev is absent
    let start_dir = TempDir::new().unwrap();
    std::fs::write(
        start_dir.path().join("package.json"),
        r#"{"scripts":{"start":"vite --port 3000"}}"#,
    )
    .unwrap();
    assert_eq!(
        detect_default_preview_command(start_dir.path()).as_deref(),
        Some("npm run start")
    );

    // Django manage.py fallback
    let django_dir = TempDir::new().unwrap();
    std::fs::write(
        django_dir.path().join("manage.py"),
        "#!/usr/bin/env python3\n",
    )
    .unwrap();
    assert_eq!(
        detect_default_preview_command(django_dir.path()).as_deref(),
        Some("python3 manage.py runserver 127.0.0.1:$PORT")
    );

    // Static index.html fallback
    let static_dir = TempDir::new().unwrap();
    std::fs::write(static_dir.path().join("index.html"), "<h1>hello</h1>").unwrap();
    assert_eq!(
        detect_default_preview_command(static_dir.path()).as_deref(),
        Some("python3 -m http.server $PORT --bind 127.0.0.1")
    );
}

#[tokio::test]
async fn preview_server_lifecycle_probe_coalesce_and_stop() {
    let dir = TempDir::new().unwrap();
    let changes = Arc::new(Mutex::new(Vec::<SandboxPreviewInfo>::new()));
    let changes_cb = Arc::clone(&changes);
    let mgr = PreviewManager::new(PreviewManagerOptions {
        on_change: Some(Arc::new(move |info| {
            changes_cb.lock().unwrap().push(info);
        })),
        ..Default::default()
    });

    // Unconfigured command without package.json returns InvalidInput + messageKey
    let err = mgr
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-nopkg1".to_string(),
            code_root: dir.path().to_path_buf(),
            command: "   ".to_string(),
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: None,
            ready_timeout_ms: Some(2_000),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        err.details
            .as_ref()
            .and_then(|d| d.get("messageKey"))
            .and_then(Value::as_str),
        Some("preview.errCommandNotConfigured")
    );

    // Simple Python HTTP server honoring $PORT and $HOST
    let cmd = r#"python3 -u -c 'import os, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *args): pass
print("PREVIEW_BOOT_LOG", flush=True)
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer((os.environ["HOST"], int(os.environ["PORT"])), H) as s:
    s.serve_forever()'"#;

    // Fire two concurrent start_preview calls -> must coalesce to one process/port
    let input1 = StartPreviewInput {
        project_root: dir.path().to_path_buf(),
        task_id: "task-prev01".to_string(),
        code_root: dir.path().to_path_buf(),
        command: cmd.to_string(),
        expected_worktree_path: None,
        expected_branch: None,
        idle_timeout_ms: None,
        ready_timeout_ms: Some(8_000),
    };
    let input2 = input1.clone();
    let (res1, res2) = tokio::join!(mgr.start_preview(input1), mgr.start_preview(input2));
    let started = res1.unwrap();
    let joined = res2.unwrap();
    assert_eq!(started.state, SandboxPreviewState::Running);
    assert_eq!(started.port, joined.port);
    assert_eq!(started.pid, joined.pid);
    let port = started.port.unwrap();
    let url = started.url.as_ref().unwrap();
    assert_eq!(url, &format!("http://127.0.0.1:{port}"));

    // list_active_previews exposes the active running server
    let active = mgr.list_active_previews();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].task_id, "task-prev01");
    assert_eq!(active[0].port, Some(port));

    // Active port anti-SSRF gates
    assert!(mgr.is_active_port(port, None));
    assert!(mgr.is_active_port(port, Some("task-prev01")));
    assert!(!mgr.is_active_port(port, Some("task-other1")));
    assert!(!mgr.is_active_port(port.saturating_add(1), None));

    let target = mgr.touch_active_port(port, Some("task-prev01")).unwrap();
    assert_eq!(target.host, "127.0.0.1");
    assert_eq!(target.port, port);

    // Verify HTTP response from the running preview server
    let body = reqwest::get(url).await.unwrap().text().await.unwrap();
    assert_eq!(body, "ok");

    // Verify touch_preview & log tail
    let touched = mgr.touch_preview(dir.path(), "task-prev01").unwrap();
    assert!(touched.touched);
    assert!(
        touched
            .preview
            .log_tail
            .as_deref()
            .unwrap_or("")
            .contains("PREVIEW_BOOT_LOG")
    );

    // Stop cleanly
    let stopped = mgr
        .stop_preview(dir.path(), "task-prev01", StopPreviewReason::Manual)
        .unwrap();
    assert!(stopped.stopped);
    assert_eq!(stopped.preview.state, SandboxPreviewState::Stopped);
    assert!(!mgr.is_active_port(port, None));
    assert!(mgr.list_active_previews().is_empty());

    // Port should close promptly after reaping process group
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline && probe_tcp_port("127.0.0.1", port, 100).await {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!probe_tcp_port("127.0.0.1", port, 150).await);
}

#[tokio::test]
async fn preview_os_verified_port_sniffing_and_ssrf_rejection() {
    let dir = TempDir::new().unwrap();

    // 1. Subprocess ignores $PORT and listens on its own freshly allocated port, printing ANSI URL.
    let sniff_port = allocate_free_port("127.0.0.1").unwrap();
    let mgr = PreviewManager::new(PreviewManagerOptions::default());
    let sniff_cmd = format!(
        r#"python3 -u -c 'import socket, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", {sniff_port}))
s.listen(5)
print("\x1b[32mLocal: http://127.0.0.1:{sniff_port}/\x1b[0m", flush=True)
time.sleep(30)'"#
    );

    let started = mgr
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-sniff1".to_string(),
            code_root: dir.path().to_path_buf(),
            command: sniff_cmd,
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: None,
            ready_timeout_ms: Some(8_000),
        })
        .await
        .unwrap();
    assert_eq!(started.state, SandboxPreviewState::Running);
    assert_eq!(started.port, Some(sniff_port));
    mgr.stop_all();

    // 2. Anti-SSRF: Hub/test process binds a local port; a malicious preview prints that port on stdout.
    //    Because this test process owns the socket (NOT the preview's -pgid), PreviewManager MUST reject it!
    let hub_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let hub_port = hub_listener.local_addr().unwrap().port();
    let spoof_cmd = format!(
        r#"python3 -u -c 'import time; print("http://127.0.0.1:{hub_port}", flush=True); time.sleep(10)'"#
    );
    let spoof_res = mgr
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-spoof1".to_string(),
            code_root: dir.path().to_path_buf(),
            command: spoof_cmd,
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: None,
            ready_timeout_ms: Some(800),
        })
        .await;
    assert_eq!(
        spoof_res.unwrap_err().code,
        MangosteenErrorCode::ExecutionFailed
    );
    assert!(!mgr.is_active_port(hub_port, None));
    drop(hub_listener);

    // 3. Excluded port is never accepted even if owned by child.
    let excluded_port = allocate_free_port("127.0.0.1").unwrap();
    let mgr_excl = PreviewManager::new(PreviewManagerOptions {
        get_excluded_ports: Some(Arc::new(move || HashSet::from([excluded_port]))),
        ..Default::default()
    });
    let excl_cmd = format!(
        r#"python3 -u -c 'import socket, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", {excluded_port}))
s.listen(5)
print("http://127.0.0.1:{excluded_port}", flush=True)
time.sleep(10)'"#
    );
    let excl_res = mgr_excl
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-excl01".to_string(),
            code_root: dir.path().to_path_buf(),
            command: excl_cmd,
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: None,
            ready_timeout_ms: Some(800),
        })
        .await;
    assert_eq!(
        excl_res.unwrap_err().code,
        MangosteenErrorCode::ExecutionFailed
    );
    assert!(!mgr_excl.is_active_port(excluded_port, None));
}

#[tokio::test]
async fn preview_early_exit_captures_log_and_idle_timeout_stops_server() {
    let dir = TempDir::new().unwrap();
    let mgr = PreviewManager::new(PreviewManagerOptions::default());

    // Early exit fails cleanly with exit code and log tail
    let err = mgr
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-fail01".to_string(),
            code_root: dir.path().to_path_buf(),
            command: "echo BOOM_EARLY_EXIT >&2; exit 42".to_string(),
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: None,
            ready_timeout_ms: Some(4_000),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::ExecutionFailed);
    assert!(err.message.contains("42"));
    let snap = mgr.get_preview(dir.path(), "task-fail01", "").unwrap();
    assert_eq!(snap.state, SandboxPreviewState::Failed);
    assert!(
        snap.log_tail
            .as_deref()
            .unwrap_or("")
            .contains("BOOM_EARLY_EXIT")
    );

    // Idle timeout stops running preview automatically
    let cmd = r#"python3 -u -c 'import os, socket, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind((os.environ["HOST"], int(os.environ["PORT"])))
s.listen(5)
time.sleep(30)'"#;
    let started = mgr
        .start_preview(StartPreviewInput {
            project_root: dir.path().to_path_buf(),
            task_id: "task-idle01".to_string(),
            code_root: dir.path().to_path_buf(),
            command: cmd.to_string(),
            expected_worktree_path: None,
            expected_branch: None,
            idle_timeout_ms: Some(250),
            ready_timeout_ms: Some(6_000),
        })
        .await
        .unwrap();
    assert_eq!(started.state, SandboxPreviewState::Running);

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if mgr
            .get_preview(dir.path(), "task-idle01", "")
            .unwrap()
            .state
            == SandboxPreviewState::Stopped
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert_eq!(
        mgr.get_preview(dir.path(), "task-idle01", "")
            .unwrap()
            .state,
        SandboxPreviewState::Stopped
    );
}

// ===========================================================================
// 3. Automation Schedule & Validation Parity Tests
// ===========================================================================

#[test]
fn automation_schedule_dst_weekdays_and_validation_parity() {
    let weekdays = AutomationSchedule::Weekdays {
        time: "09:00".to_string(),
        time_zone: "Asia/Shanghai".to_string(),
    };
    // Friday 09:00 CST (01:00Z) -> skips Sat/Sun to Monday 09:00 CST (01:00Z)
    assert_eq!(
        next_automation_at(&weekdays, parse_ms("2026-07-10T01:00:00Z"), None).unwrap(),
        Some(parse_ms("2026-07-13T01:00:00Z"))
    );

    // DST spring-forward gap in America/New_York (2026-03-08 02:30 does not exist -> skips to 03-09 06:30Z)
    let daily_ny_gap = AutomationSchedule::Daily {
        time: "02:30".to_string(),
        time_zone: "America/New_York".to_string(),
    };
    assert_eq!(
        next_automation_at(&daily_ny_gap, parse_ms("2026-03-08T05:00:00Z"), None).unwrap(),
        Some(parse_ms("2026-03-09T06:30:00Z"))
    );

    // DST fall-back repeated hour in America/New_York (2026-11-01 01:30 EDT = 05:30Z -> skips 2nd 01:30 EST, runs 11-02 06:30Z)
    let daily_ny_repeat = AutomationSchedule::Daily {
        time: "01:30".to_string(),
        time_zone: "America/New_York".to_string(),
    };
    assert_eq!(
        next_automation_at(&daily_ny_repeat, parse_ms("2026-11-01T05:30:00Z"), None).unwrap(),
        Some(parse_ms("2026-11-02T06:30:00Z"))
    );

    // Manual -> None
    assert_eq!(
        next_automation_at(&AutomationSchedule::Manual, 1_700_000_000_000, None).unwrap(),
        None
    );

    // Interval stays anchored even after clock suspension
    let interval = AutomationSchedule::Interval { hours: 2 };
    let anchor = 1_700_000_000_000;
    assert_eq!(
        next_automation_at(&interval, anchor + 5 * HOUR_MS, Some(anchor)).unwrap(),
        Some(anchor + 6 * HOUR_MS)
    );

    // Validation rejections
    let base = json!({
        "name": "Gitee 变更提醒",
        "action": { "kind": "changes", "repos": ["org/app"] },
        "token": "secret-marker",
        "schedule": { "kind": "interval", "hours": 2 },
        "enabled": true,
        "notify": true,
    });
    for bad_sched in [
        json!({ "kind": "weekdays", "time": "24:00", "timeZone": "Asia/Shanghai" }),
        json!({ "kind": "weekdays", "time": "09:00", "timeZone": "Zzz/Invalid" }),
        json!({ "kind": "weekdays", "time": "09:00", "timeZone": "../etc/passwd" }),
        json!({ "kind": "interval", "hours": 0 }),
        json!({ "kind": "interval", "hours": 169 }),
    ] {
        let mut payload = base.clone();
        payload["schedule"] = bad_sched;
        assert_eq!(
            parse_automation(&payload, None).unwrap_err().code,
            MangosteenErrorCode::InvalidInput
        );
    }

    let mut bad_repo = base.clone();
    bad_repo["action"] = json!({ "kind": "digest", "repos": ["../bad"] });
    assert_eq!(
        parse_automation(&bad_repo, None).unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );

    // Repo deduplication & sorting, saved_token fallback when token omitted
    let mut multi_repo = base.clone();
    multi_repo.as_object_mut().unwrap().remove("token");
    multi_repo["action"] = json!({ "kind": "digest", "repos": ["b/repo", "a/repo", "b/repo"] });
    let parsed = parse_automation(&multi_repo, Some("saved-tok")).unwrap();
    assert_eq!(parsed.token.as_deref(), Some("saved-tok"));
    assert_eq!(
        parsed.action,
        AutomationAction::Digest {
            repos: vec!["a/repo".to_string(), "b/repo".to_string()],
        }
    );
}

// ===========================================================================
// 4. Gitee Automation Parity Tests
// ===========================================================================

type MockGiteeHandler = Arc<dyn Fn(&url::Url) -> Result<GiteeHttpResponse, String> + Send + Sync>;

struct MockGiteeClient {
    requests: Mutex<Vec<GiteeHttpRequest>>,
    handler: MockGiteeHandler,
}

impl MockGiteeClient {
    fn new(
        handler: impl Fn(&url::Url) -> Result<GiteeHttpResponse, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            handler: Arc::new(handler),
        }
    }

    fn json_resp(val: &Value, extra_headers: &[(&str, &str)]) -> Result<GiteeHttpResponse, String> {
        let mut headers = HashMap::new();
        for (k, v) in extra_headers {
            headers.insert(k.to_ascii_lowercase(), (*v).to_string());
        }
        Ok(GiteeHttpResponse {
            status: 200,
            headers,
            body: serde_json::to_vec(val).unwrap(),
        })
    }
}

impl GiteeHttpClient for MockGiteeClient {
    fn send<'a>(&'a self, request: GiteeHttpRequest) -> GiteeHttpFuture<'a> {
        let url = url::Url::parse(&request.url).unwrap();
        self.requests.lock().unwrap().push(request);
        let handler = Arc::clone(&self.handler);
        Box::pin(async move {
            if url.path() == "/api/v5/user" {
                return Self::json_resp(&json!({ "login": "Dev-A", "name": "开发者" }), &[]);
            }
            handler(&url)
        })
    }
}

fn make_issue(number: &str, extra: Value) -> Value {
    let mut obj = json!({
        "number": number,
        "title": format!("事项 {number}"),
        "state": "open",
        "assignee": { "login": "dev-a" },
    });
    if let (Some(base), Some(ext)) = (obj.as_object_mut(), extra.as_object()) {
        for (k, v) in ext {
            base.insert(k.clone(), v.clone());
        }
    }
    obj
}

#[tokio::test]
async fn gitee_query_baseline_diff_pagination_and_security_parity() {
    let token = "private-test-token";
    let now = parse_ms("2026-07-10T09:00:00+08:00");

    // 1. Previews assigned open & progressing issues without notifying or trusting upstream URLs
    let client = MockGiteeClient::new(move |url| {
        if url.path().contains("/other/") {
            let state = url
                .query_pairs()
                .find(|(k, _)| k == "state")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            if state == "open" {
                return MockGiteeClient::json_resp(
                    &json!([make_issue(
                        "I1",
                        json!({ "title": "另一个仓库", "labels": [{ "name": "BUG" }] })
                    )]),
                    &[],
                );
            }
            return MockGiteeClient::json_resp(&json!([]), &[]);
        }
        let state = url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .unwrap_or_default();
        if state == "progressing" {
            return MockGiteeClient::json_resp(
                &json!([make_issue(
                    "I2",
                    json!({
                        "state": "progressing",
                        "issue_type_detail": { "title": "缺陷" },
                        "issue_state_detail": { "title": "待验证" },
                        "deadline": "2026-07-09",
                        "priority": 4,
                        "html_url": "javascript:alert(1)"
                    })
                )]),
                &[],
            );
        }
        MockGiteeClient::json_resp(
            &json!([
                make_issue("I1", json!({ "deadline": "2026-07-10", "body": token })),
                make_issue("I3", json!({ "assignee": Value::Null })),
                make_issue(
                    "I4",
                    json!({ "assignee": { "login": "another", "name": "开发者" } })
                ),
                make_issue("I5", json!({ "state": "closed" })),
                make_issue("I6", json!({ "state": "rejected" })),
            ]),
            &[],
        )
    });

    let action = AutomationAction::Changes {
        repos: vec![
            "team/project".to_string(),
            "team/other".to_string(),
            "team/project".to_string(),
        ],
    };
    let result = query_gitee(&action, token, None, now, CancellationToken::new(), &client)
        .await
        .unwrap();
    assert!(!result.notify);
    assert!(result.report.summary.contains("建立基线"));
    assert!(result.report.summary.contains("需求 1 项，Bug 2 项"));
    let items = result.report.items.as_ref().unwrap();
    let titles: Vec<&str> = items.iter().map(|i| i.title.as_str()).collect();
    assert_eq!(titles, vec!["事项 I1", "事项 I2", "另一个仓库"]);
    assert!(items[0].detail.contains("即将到期"));
    assert!(items[1].detail.contains("已逾期"));
    assert!(items[1].detail.contains("待验证"));
    assert_eq!(items[1].url, "https://gitee.com/team/project/issues/I2");
    assert!(
        !serde_json::to_string(&result.report)
            .unwrap()
            .contains(token)
    );
    assert!(
        !serde_json::to_string(&result.snapshot)
            .unwrap()
            .contains(token)
    );

    {
        let reqs = client.requests.lock().unwrap();
        assert_eq!(reqs.len(), 5);
        for req in reqs.iter() {
            assert!(req.url.starts_with("https://gitee.com/"));
            assert!(!req.url.contains(token));
            assert_eq!(req.method, "GET");
            assert!(req.redirect_error);
            assert!(
                req.headers
                    .iter()
                    .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {token}"))
            );
        }
    }

    // 2. Compares snapshots by identity, ignoring title edits, order, and equivalent instants
    let run_rows = |rows: Vec<Value>, previous: Option<GiteeSnapshot>, digest: bool| async move {
        let rows_arc = Arc::new(rows);
        let c = MockGiteeClient::new(move |url| {
            let state = url
                .query_pairs()
                .find(|(k, _)| k == "state")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default();
            let filtered: Vec<Value> = rows_arc
                .iter()
                .filter(|r| r.get("state").and_then(Value::as_str) == Some(state.as_str()))
                .cloned()
                .collect();
            MockGiteeClient::json_resp(&Value::Array(filtered), &[])
        });
        let act = if digest {
            AutomationAction::Digest {
                repos: vec!["team/project".to_string()],
            }
        } else {
            AutomationAction::Changes {
                repos: vec!["team/project".to_string()],
            }
        };
        query_gitee(
            &act,
            token,
            previous.as_ref(),
            now,
            CancellationToken::new(),
            &c,
        )
        .await
        .unwrap()
    };

    let first = run_rows(
        vec![
            make_issue(
                "I1",
                json!({ "priority": 2, "deadline": "2026-07-12T09:00:00+08:00" }),
            ),
            make_issue("I2", json!({ "deadline": "2026-07-12T09:00:01+08:00" })),
            make_issue("I3", json!({ "issue_type": "Bug" })),
        ],
        None,
        false,
    )
    .await;
    assert!(
        first.report.items.as_ref().unwrap()[0]
            .detail
            .contains("即将到期")
    );
    assert!(
        !first.report.items.as_ref().unwrap()[1]
            .detail
            .contains("即将到期")
    );

    let prev_roundtrip: GiteeSnapshot =
        serde_json::from_str(&serde_json::to_string(&first.snapshot).unwrap()).unwrap();
    let next_rows = vec![
        make_issue(
            "I2",
            json!({ "title": "新标题", "deadline": "2026-07-12T01:00:01Z" }),
        ),
        make_issue("I4", json!({})),
        make_issue(
            "I1",
            json!({ "state": "progressing", "priority": 4, "deadline": Value::Null }),
        ),
    ];
    let diff = run_rows(next_rows.clone(), Some(prev_roundtrip.clone()), false).await;
    assert!(diff.notify);
    let diff_items = diff.report.items.as_ref().unwrap();
    let diff_titles: Vec<&str> = diff_items.iter().map(|i| i.title.as_str()).collect();
    assert_eq!(diff_titles, vec!["事项 I4", "事项 I1", "事项 I3"]);
    assert!(diff_items[0].detail.contains("新分配"));
    assert!(diff_items[1].detail.contains("待办 → 进行中"));
    assert!(diff_items[1].detail.contains("次要 → 严重"));
    assert!(
        diff_items[1]
            .detail
            .contains("截止：2026-07-12 09:00:00 → 未设置")
    );
    assert!(diff_items[2].detail.contains("已移出"));
    assert_eq!(diff_items[2].group, AutomationItemGroup::Bug);

    let repeated = run_rows(next_rows.clone(), Some(diff.snapshot.clone()), false).await;
    assert!(!repeated.notify);
    assert!(repeated.report.items.as_ref().unwrap().is_empty());

    let digest = run_rows(next_rows, Some(prev_roundtrip), true).await;
    assert!(digest.notify);
    let digest_titles: Vec<&str> = digest
        .report
        .items
        .as_ref()
        .unwrap()
        .iter()
        .map(|i| i.title.as_str())
        .collect();
    assert_eq!(digest_titles, vec!["新标题", "事项 I4", "事项 I1"]);
    assert!(
        digest.report.items.as_ref().unwrap()[1]
            .detail
            .contains("新分配")
    );

    // 3. Pagination at 100 rows without headers + following total_page/total_count
    let page_client = MockGiteeClient::new(|url| {
        let page: usize = url
            .query_pairs()
            .find(|(k, _)| k == "page")
            .and_then(|(_, v)| v.parse().ok())
            .unwrap_or(1);
        let state = url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .unwrap_or_default();
        if state == "open" {
            let batch: Vec<Value> = if page == 1 {
                (0..100)
                    .map(|i| make_issue(&format!("I{i}"), json!({})))
                    .collect()
            } else {
                vec![make_issue("I100", json!({}))]
            };
            return MockGiteeClient::json_resp(&Value::Array(batch), &[]);
        }
        MockGiteeClient::json_resp(
            &json!([make_issue(
                &format!("P{page}"),
                json!({ "state": "progressing" })
            )]),
            &[
                ("total_count", "2"),
                ("total_page", "2"),
                ("Link", r#"<https://elsewhere.test/>; rel="next""#),
            ],
        )
    });
    let paged = query_gitee(
        &AutomationAction::Changes {
            repos: vec!["team/project".to_string()],
        },
        token,
        None,
        now,
        CancellationToken::new(),
        &page_client,
    )
    .await
    .unwrap();
    assert_eq!(paged.report.items.as_ref().unwrap().len(), 103);

    // 4. Rejects unsafe repo paths & pre-cancelled signal before sending any requests
    let zero_client = MockGiteeClient::new(|_| MockGiteeClient::json_resp(&json!([]), &[]));
    for bad in [
        "../repo",
        "owner/.",
        "x/y?token",
        "x/%2e%2e",
        "x/y/z",
        &format!("x/{}", "y".repeat(101)),
    ] {
        assert!(!is_gitee_repo(bad));
        let err = query_gitee(
            &AutomationAction::Changes {
                repos: vec![bad.to_string()],
            },
            token,
            None,
            now,
            CancellationToken::new(),
            &zero_client,
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("仓库路径"));
    }
    let pre_cancelled = CancellationToken::new();
    pre_cancelled.cancel();
    let cancel_err = query_gitee(
        &AutomationAction::Changes {
            repos: vec!["team/project".to_string()],
        },
        token,
        None,
        now,
        pre_cancelled,
        &zero_client,
    )
    .await
    .unwrap_err();
    assert!(cancel_err.message.contains("取消"));
    assert!(zero_client.requests.lock().unwrap().is_empty());

    // 5. Malformed, truncated, HTTP 401/302, and transport errors never leak token
    let bad_cases: Vec<Box<dyn Fn() -> Result<GiteeHttpResponse, String> + Send + Sync>> = vec![
        Box::new(|| {
            MockGiteeClient::json_resp(
                &json!([make_issue("I2", json!({}))]),
                &[("total_page", "1"), ("total_count", "2")],
            )
        }),
        Box::new(|| MockGiteeClient::json_resp(&json!([make_issue("../escape", json!({}))]), &[])),
        Box::new(|| {
            MockGiteeClient::json_resp(
                &json!([make_issue("I2", json!({ "deadline": "2026-02-30" }))]),
                &[],
            )
        }),
        Box::new(move || {
            Ok(GiteeHttpResponse {
                status: 401,
                headers: HashMap::new(),
                body: token.as_bytes().to_vec(),
            })
        }),
        Box::new(move || {
            Ok(GiteeHttpResponse {
                status: 302,
                headers: HashMap::from([(
                    "location".to_string(),
                    format!("https://elsewhere.test/{token}"),
                )]),
                body: Vec::new(),
            })
        }),
        Box::new(move || Err(format!("Failed to fetch: {token}"))),
    ];

    for bad_fn in bad_cases {
        let bad_arc: Arc<dyn Fn() -> Result<GiteeHttpResponse, String> + Send + Sync> =
            Arc::from(bad_fn);
        let c = MockGiteeClient::new(move |url| {
            if url.path().contains("/other/") {
                return bad_arc();
            }
            MockGiteeClient::json_resp(&json!([make_issue("I1", json!({}))]), &[])
        });
        let err = query_gitee(
            &AutomationAction::Changes {
                repos: vec!["team/project".to_string(), "team/other".to_string()],
            },
            token,
            Some(&first.snapshot),
            now,
            CancellationToken::new(),
            &c,
        )
        .await
        .unwrap_err();
        assert!(!err.message.contains(token));
        assert!(!serde_json::to_string(&err).unwrap().contains(token));
    }
}

// ===========================================================================
// 5. Automation Ask Runner Parity Tests
// ===========================================================================

struct MockProjectResolver {
    projects: HashMap<String, PathBuf>,
    general_root: PathBuf,
}

impl LocalProjectResolver for MockProjectResolver {
    fn resolve_local_project_root(&self, project_id: &str) -> Option<PathBuf> {
        self.projects.get(project_id).cloned()
    }

    fn general_workspace_root(&self) -> PathBuf {
        self.general_root.clone()
    }
}

type ConsultHandler = Arc<dyn Fn(&Path, &str, &str) -> MangosteenResult<String> + Send + Sync>;

struct MockAskExecutor {
    tx: broadcast::Sender<AutomationConsultEvent>,
    active_runs: Arc<Mutex<HashSet<String>>>,
    cancelled_runs: Arc<Mutex<Vec<(String, bool)>>>,
    on_consult: ConsultHandler,
}

impl AutomationAskExecutor for MockAskExecutor {
    fn consult_task<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        question: &'a str,
        _automation: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<String>> + Send + 'a>> {
        let res = (self.on_consult)(root, task_id, question);
        Box::pin(async move { res })
    }

    fn is_run_active(&self, run_id: &str) -> bool {
        self.active_runs.lock().unwrap().contains(run_id)
    }

    fn subscribe_events(&self) -> broadcast::Receiver<AutomationConsultEvent> {
        self.tx.subscribe()
    }

    fn cancel_task_run<'a>(
        &'a self,
        _root: &'a Path,
        _task_id: &'a str,
        run_id: &'a str,
        exact: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send + 'a>> {
        self.active_runs.lock().unwrap().remove(run_id);
        self.cancelled_runs
            .lock()
            .unwrap()
            .push((run_id.to_string(), exact));
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn automation_ask_local_remote_and_consultation_report_parity() {
    assert!(is_remote_scoped_project_id("node-1::proj-abc"));
    assert!(!is_remote_scoped_project_id("local::proj-abc"));
    assert!(!is_remote_scoped_project_id("proj-abc"));

    let tmp = TempDir::new().unwrap();
    let project_dir = tmp.path().join("repo");
    let hub_dir = tmp.path().join("hub");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();

    init_project(
        &project_dir,
        InitProjectInput {
            name: Some("AskTest".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let task = create_task(
        &project_dir,
        CreateTaskInput {
            title: Some("Consult Task".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let gw = ensure_general_workspace_initialized_sync_in_hub(&hub_dir).unwrap();
    let resolver = MockProjectResolver {
        projects: HashMap::from([("proj-local".to_string(), project_dir.clone())]),
        general_root: gw.root.clone(),
    };

    // Remote scoped project is rejected with Forbidden
    assert_eq!(
        resolve_local_root("remote-node::proj-1", &resolver)
            .unwrap_err()
            .code,
        MangosteenErrorCode::Forbidden
    );
    // General workspace resolves cleanly
    assert_eq!(
        resolve_local_root(GENERAL_WORKSPACE_ID, &resolver).unwrap(),
        mgs_core::fs::canonical_root(&gw.root).unwrap()
    );
    // Unknown project returns NotFound
    assert_eq!(
        resolve_local_root("missing-proj", &resolver)
            .unwrap_err()
            .code,
        MangosteenErrorCode::NotFound
    );

    // Full async consult_task -> wait for RunEnded -> read consultation report
    let (tx, _) = broadcast::channel::<AutomationConsultEvent>(16);
    let active_runs = Arc::new(Mutex::new(HashSet::<String>::new()));
    let cancelled_runs = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
    let tx_clone = tx.clone();
    let active_clone = Arc::clone(&active_runs);

    let executor = MockAskExecutor {
        tx,
        active_runs: Arc::clone(&active_runs),
        cancelled_runs: Arc::clone(&cancelled_runs),
        on_consult: Arc::new(move |root, task_id, _question| {
            let run_id = "run-consult-01".to_string();
            active_clone.lock().unwrap().insert(run_id.clone());
            let root_owned = root.to_path_buf();
            let task_id_owned = task_id.to_string();
            let run_id_bg = run_id.clone();
            let tx_bg = tx_clone.clone();
            let active_bg = Arc::clone(&active_clone);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(40)).await;
                let run_rec: AgentRunRecord = serde_json::from_value(json!({
                    "id": run_id_bg,
                    "taskId": task_id_owned,
                    "action": "ask",
                    "harness": "codex",
                    "model": "gpt-5",
                    "status": "succeeded",
                    "startedAt": 1000,
                    "endedAt": 1050,
                    "exitCode": 0,
                    "durationMs": 50,
                    "logPath": "runs/run-consult-01.log"
                }))
                .unwrap();
                upsert_task_run(&root_owned, &task_id_owned, run_rec, Default::default())
                    .await
                    .unwrap();
                let mut msg = AppendTaskMessageInput::new(TaskMessageRole::Assistant, "ok");
                msg.run_id = Some(run_id_bg.clone());
                msg.consultation = Some(TaskConsultationReport {
                    id: "consult-01".to_string(),
                    oracle_harness: "codex".to_string(),
                    oracle_model: "gpt-5".to_string(),
                    question: "状态如何？".to_string(),
                    summary: "进展正常".to_string(),
                    markdown: "## 总结\n一切正常".to_string(),
                    recommendations: None,
                    consulted_code_tree_hash: None,
                    consulted_at: 1050,
                });
                append_task_message(&root_owned, &task_id_owned, msg, None)
                    .await
                    .unwrap();
                active_bg.lock().unwrap().remove(&run_id_bg);
                let _ = tx_bg.send(AutomationConsultEvent {
                    kind: AutomationConsultEventKind::RunEnded,
                    root: root_owned,
                    task_id: task_id_owned,
                });
            });
            Ok(run_id)
        }),
    };

    let report = query_automation_task(
        &executor,
        &resolver,
        &AutomationAction::Ask {
            project_id: "proj-local".to_string(),
            task_id: task.id.clone(),
            question: "状态如何？".to_string(),
        },
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(report.summary, "进展正常");
    assert_eq!(report.text.as_deref(), Some("## 总结\n一切正常"));

    // Cancellation invokes cancel_task_run(..., exact = true)
    let (tx2, _) = broadcast::channel::<AutomationConsultEvent>(8);
    let active2 = Arc::new(Mutex::new(HashSet::<String>::new()));
    let cancelled2 = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
    let active2_clone = Arc::clone(&active2);
    let exec_cancel = MockAskExecutor {
        tx: tx2,
        active_runs: Arc::clone(&active2),
        cancelled_runs: Arc::clone(&cancelled2),
        on_consult: Arc::new(move |_, _, _| {
            active2_clone
                .lock()
                .unwrap()
                .insert("run-stuck-1".to_string());
            Ok("run-stuck-1".to_string())
        }),
    };
    let cancel_tok = CancellationToken::new();
    let tok_trigger = cancel_tok.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        tok_trigger.cancel();
    });
    let err = query_automation_task(
        &exec_cancel,
        &resolver,
        &AutomationAction::Ask {
            project_id: "proj-local".to_string(),
            task_id: task.id.clone(),
            question: "卡住测试".to_string(),
        },
        cancel_tok,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::ExecutionFailed);
    assert_eq!(
        *cancelled2.lock().unwrap(),
        vec![("run-stuck-1".to_string(), true)]
    );
}

// ===========================================================================
// 6. AutomationService Persistence, Scheduling & Recovery Parity Tests
// ===========================================================================

fn base_automation_payload() -> Value {
    json!({
        "name": "Gitee 变更提醒",
        "action": { "kind": "changes", "repos": ["org/app"] },
        "token": "secret-marker",
        "schedule": { "kind": "interval", "hours": 2 },
        "enabled": true,
        "notify": true,
    })
}

async fn yield_tasks() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
}

#[tokio::test]
async fn automation_service_schedule_preview_pause_and_manual_run() {
    let dir = TempDir::new().unwrap();
    let clock = Arc::new(AtomicI64::new(parse_ms("2026-07-10T08:59:50+08:00")));
    let updates = Arc::new(Mutex::new(Vec::<AutomationUpdate>::new()));
    let updates_cb = Arc::clone(&updates);
    let clock_cb = Arc::clone(&clock);

    let service = AutomationService::new(
        dir.path(),
        Arc::new(|_input, previous, _now, _cancel| {
            Box::pin(async move {
                let has_prev = previous.is_some();
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: if has_prev {
                            "有更新".to_string()
                        } else {
                            "首次".to_string()
                        },
                        items: None,
                        text: Some("详细正文".to_string()),
                    },
                    snapshot: Some(GiteeSnapshot::new()),
                    notify: has_prev,
                })
            })
        }),
        Arc::new(move |ev| updates_cb.lock().unwrap().push(ev)),
        Some(Arc::new(move || clock_cb.load(Ordering::SeqCst))),
    );
    service.start();

    let mut payload = base_automation_payload();
    payload["schedule"] =
        json!({ "kind": "weekdays", "time": "09:00", "timeZone": "Asia/Shanghai" });
    let rule = service.save(&payload, None).unwrap();

    // Preview must not consume baseline or record history
    let mut prev_payload = payload.clone();
    prev_payload["id"] = json!(rule.id);
    let preview_report = service
        .preview(&prev_payload, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(preview_report.summary, "首次");
    assert!(service.history(&rule.id).unwrap().is_empty());

    // Advance 10s to 09:00:00 -> tick twice, runs exactly once
    clock.fetch_add(10_000, Ordering::SeqCst);
    service.tick(false);
    service.tick(false);
    yield_tasks().await;

    let hist = service.history(&rule.id).unwrap();
    assert_eq!(hist.len(), 1);
    assert_eq!(hist[0].summary, "首次");
    assert_eq!(hist[0].text.as_deref(), Some("详细正文"));
    // list() strips lastRun.text
    assert_eq!(service.list()[0].last_run.as_ref().unwrap().text, None);
    assert!(updates.lock().unwrap().iter().all(|u| u.title.is_none()));

    // Pause clears nextAt, ticks don't fire, manual run still executes
    let paused = service
        .save(&json!({ "enabled": false }), Some(&rule.id))
        .unwrap();
    assert_eq!(paused.next_at, None);
    clock.fetch_add(72 * HOUR_MS, Ordering::SeqCst);
    service.tick(false);
    service.run(&rule.id).unwrap();
    yield_tasks().await;

    assert_eq!(
        updates
            .lock()
            .unwrap()
            .last()
            .and_then(|u| u.body.as_deref()),
        Some("有更新")
    );
    let triggers: Vec<AutomationTrigger> = service
        .history(&rule.id)
        .unwrap()
        .into_iter()
        .map(|r| r.trigger)
        .collect();
    assert_eq!(
        triggers,
        vec![AutomationTrigger::Manual, AutomationTrigger::Scheduled]
    );

    let reenabled = service
        .save(&json!({ "enabled": true }), Some(&rule.id))
        .unwrap();
    assert_eq!(
        reenabled.next_at,
        Some(clock.load(Ordering::SeqCst) + 24 * HOUR_MS)
    );
    service.stop();
}

#[tokio::test]
async fn automation_service_overlap_sleep_and_restart_recovery_no_replay() {
    let dir = TempDir::new().unwrap();
    let initial = parse_ms("2026-07-10T08:59:50+08:00");
    let clock = Arc::new(AtomicI64::new(initial));
    let gate = Arc::new(Notify::new());
    let gate_q = Arc::clone(&gate);
    let clock_cb = Arc::clone(&clock);

    let service = AutomationService::new(
        dir.path(),
        Arc::new(move |_, _, _, _| {
            let g = Arc::clone(&gate_q);
            Box::pin(async move {
                g.notified().await;
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: "ok".to_string(),
                        items: None,
                        text: None,
                    },
                    snapshot: None,
                    notify: true,
                })
            })
        }),
        Arc::new(|_| {}),
        Some(Arc::new(move || clock_cb.load(Ordering::SeqCst))),
    );
    service.start();

    let rule = service.save(&base_automation_payload(), None).unwrap();
    clock.fetch_add(2 * HOUR_MS, Ordering::SeqCst);
    service.tick(false);
    assert!(service.list()[0].running);
    assert_eq!(
        service.run(&rule.id).unwrap_err().code,
        MangosteenErrorCode::AlreadyRunning
    );
    assert_eq!(
        service.remove(&rule.id).unwrap_err().code,
        MangosteenErrorCode::AlreadyRunning
    );

    // Next 2h tick while still running -> skipped
    clock.fetch_add(2 * HOUR_MS, Ordering::SeqCst);
    service.tick(false);
    let hist = service.history(&rule.id).unwrap();
    assert_eq!(hist[0].status, AutomationRunStatus::Skipped);
    assert_eq!(hist[0].at, clock.load(Ordering::SeqCst));

    // Stop while active, advance 5h, restart -> interrupted run fails, missed tick skipped, cadence stays anchored!
    service.stop();
    clock.fetch_add(5 * HOUR_MS, Ordering::SeqCst);
    let clock_cb2 = Arc::clone(&clock);
    let restored = AutomationService::new(
        dir.path(),
        Arc::new(|_, _, _, _| {
            Box::pin(async {
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: "恢复".to_string(),
                        items: None,
                        text: None,
                    },
                    snapshot: None,
                    notify: true,
                })
            })
        }),
        Arc::new(|_| {}),
        Some(Arc::new(move || clock_cb2.load(Ordering::SeqCst))),
    );
    restored.start();
    gate.notify_waiters();
    yield_tasks().await;

    assert_eq!(restored.list()[0].next_at, Some(initial + 10 * HOUR_MS));
    let statuses: Vec<AutomationRunStatus> = restored
        .history(&rule.id)
        .unwrap()
        .into_iter()
        .map(|r| r.status)
        .collect();
    assert_eq!(
        statuses,
        vec![
            AutomationRunStatus::Skipped,
            AutomationRunStatus::Failed,
            AutomationRunStatus::Skipped,
        ]
    );

    // Advance 4h (missed > 60s) -> skipped without replay, cadence remains on 2h anchor
    clock.fetch_add(4 * HOUR_MS, Ordering::SeqCst);
    restored.tick(false);
    assert_eq!(restored.list()[0].next_at, Some(initial + 14 * HOUR_MS));
    assert!(
        restored.history(&rule.id).unwrap()[0]
            .summary
            .contains("不补跑")
    );
    restored.stop();
}

#[tokio::test]
async fn automation_service_failure_preserves_snapshot_permissions_and_hides_token() {
    let dir = TempDir::new().unwrap();
    let updates = Arc::new(Mutex::new(Vec::<AutomationUpdate>::new()));
    let updates_cb = Arc::clone(&updates);

    let service = AutomationService::new(
        dir.path(),
        Arc::new(|_, _, _, _| {
            Box::pin(async {
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: "基线".to_string(),
                        items: None,
                        text: None,
                    },
                    snapshot: Some(GiteeSnapshot::new()),
                    notify: false,
                })
            })
        }),
        Arc::new(move |ev| updates_cb.lock().unwrap().push(ev)),
        None,
    );
    service.start();
    let rule = service.save(&base_automation_payload(), None).unwrap();
    service.run(&rule.id).unwrap();
    yield_tasks().await;
    service.stop();

    let file_path = dir
        .path()
        .join("automations")
        .join(format!("{}.json", rule.id));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    // Corrupt sibling JSON file should increment load_failures without crashing or deleting file
    let bad_file = dir
        .path()
        .join("automations")
        .join("11111111-1111-4111-8111-111111111111.json");
    std::fs::write(&bad_file, "{not-valid-json").unwrap();

    let failed = Arc::new(AtomicBool::new(true));
    let failed_q = Arc::clone(&failed);
    let updates2 = Arc::new(Mutex::new(Vec::<AutomationUpdate>::new()));
    let updates2_cb = Arc::clone(&updates2);

    let restored = AutomationService::new(
        dir.path(),
        Arc::new(move |inp: AutomationInput, previous, _, _| {
            let should_fail = failed_q.load(Ordering::SeqCst);
            Box::pin(async move {
                if should_fail {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "凭据已失效",
                    ));
                }
                let matched = previous.is_some() && inp.token.as_deref() == Some("secret-marker");
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: if matched {
                            "对比成功".to_string()
                        } else {
                            "新基线".to_string()
                        },
                        items: None,
                        text: None,
                    },
                    snapshot: Some(GiteeSnapshot::new()),
                    notify: false,
                })
            })
        }),
        Arc::new(move |ev| updates2_cb.lock().unwrap().push(ev)),
        None,
    );
    restored.start();
    assert_eq!(restored.load_failures(), 1);
    assert!(bad_file.exists());

    // Two consecutive identical failures notify only once
    for _ in 0..2 {
        restored.run(&rule.id).unwrap();
        yield_tasks().await;
    }
    assert_eq!(restored.attention_count(), 2); // 1 load failure + 1 rule attention
    let notified_bodies: Vec<String> = updates2
        .lock()
        .unwrap()
        .iter()
        .filter(|u| u.title.is_some())
        .filter_map(|u| u.body.clone())
        .collect();
    assert_eq!(notified_bodies, vec!["凭据已失效".to_string()]);

    // Rename without re-supplying token preserves token and snapshot
    failed.store(false, Ordering::SeqCst);
    let mut rename_body = base_automation_payload();
    rename_body.as_object_mut().unwrap().remove("token");
    rename_body["name"] = json!("改名");
    restored.save(&rename_body, Some(&rule.id)).unwrap();
    restored.run(&rule.id).unwrap();
    yield_tasks().await;
    assert_eq!(
        restored.list()[0].last_run.as_ref().unwrap().summary,
        "对比成功"
    );
    assert_eq!(restored.attention_count(), 1); // only load_failures remains

    // Scope change resets snapshot
    let mut changed_scope = base_automation_payload();
    changed_scope["action"] = json!({ "kind": "changes", "repos": ["org/new"] });
    restored.save(&changed_scope, Some(&rule.id)).unwrap();
    restored.run(&rule.id).unwrap();
    yield_tasks().await;
    assert_eq!(
        restored.list()[0].last_run.as_ref().unwrap().summary,
        "新基线"
    );

    // Token must NEVER leak in list(), updates, or history()
    let leaked_blob = format!(
        "{}{}{}",
        serde_json::to_string(&restored.list()).unwrap(),
        serde_json::to_string(&*updates2.lock().unwrap()).unwrap(),
        serde_json::to_string(&restored.history(&rule.id).unwrap()).unwrap(),
    );
    assert!(!leaked_blob.contains("secret-marker"));

    // Remove deletes file on disk
    restored.remove(&rule.id).unwrap();
    assert!(!file_path.exists());
    restored.stop();
}

#[tokio::test]
async fn automation_service_preview_converts_first_changes_to_digest() {
    let dir = TempDir::new().unwrap();
    let seen_digest = Arc::new(AtomicUsize::new(0));
    let seen_clone = Arc::clone(&seen_digest);

    let service = AutomationService::new(
        dir.path(),
        Arc::new(move |inp, _, _, _| {
            let s = Arc::clone(&seen_clone);
            Box::pin(async move {
                if matches!(inp.action, AutomationAction::Digest { .. }) {
                    s.fetch_add(1, Ordering::SeqCst);
                }
                Ok(AutomationQueryResult {
                    report: AutomationReport {
                        summary: "ok".to_string(),
                        items: None,
                        text: None,
                    },
                    snapshot: None,
                    notify: false,
                })
            })
        }),
        Arc::new(|_| {}),
        None,
    );
    service.start();
    let report = service
        .preview(&base_automation_payload(), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(report.summary, "ok");
    assert_eq!(seen_digest.load(Ordering::SeqCst), 1);
    service.stop();
}
