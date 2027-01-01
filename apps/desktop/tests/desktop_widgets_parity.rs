//! Headless integration parity tests for Phase 5 Wave 5A desktop GPU widgets:
//! - `mgs_desktop::terminal` (`TerminalTabManager` + `mgs_hub::terminal::TerminalManager`,
//!   ANSI/256/TrueColor, dynamic resize, selection copy, scrollback search, multi-tab cap & close)
//! - `mgs_desktop::sandbox_preview` (`build_sandboxed_shell_doc`, CSP, vendor detection,
//!   `extract_html_document_title`, `parse_sandbox_bridge_message`, `escape_js_single_quoted`,
//!   `SandboxSlotManager` 4-slot LRU/pin eviction, Windows vs Unix `mgs-sandbox` origins,
//!   and optional local `/vendor/chart.umd.min.js` protocol route)

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mgs_desktop::sandbox_preview::{
    MAX_ACTIVE_SANDBOX_SLOTS, SANDBOX_DEFAULT_HEIGHT, SANDBOX_HTML_CSP, SANDBOX_MAX_HEIGHT,
    SANDBOX_MIN_HEIGHT, SANDBOX_OUTER_SHELL_CSP, SANDBOX_PROTOCOL_CSP, SandboxBridgeMessage,
    SandboxDocOptions, SandboxSlotManager, SandboxTheme, SandboxWidgetAction, SharedSandboxSlots,
    build_protocol_response, build_sandboxed_html_doc, build_sandboxed_shell_doc,
    can_manually_preview_html, create_sandbox_instance_token, detect_sandbox_vendor_needs,
    escape_js_single_quoted, extract_html_document_title, is_html_file_path, is_html_language,
    is_previewable_html_document, load_local_chart_js, normalize_request_path,
    parse_sandbox_bridge_message, sandbox_origin_for, sandbox_url_for,
    strip_unsafe_document_directives,
};
use mgs_desktop::terminal::{
    GridPoint, MAX_TERMINALS_PER_TASK, RemoteTerminalSink, Rgb8, SelectionRange,
    TerminalTabManager, TerminalVt, encode_key_input, encode_paste, generate_stress_payload,
};
use mgs_hub::terminal::{CreateTerminalOptions, TerminalManager};
use tempfile::TempDir;

fn wait_for_snapshot_contains(
    mgr: &TerminalTabManager,
    tab_id: &str,
    needle: &str,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(snap) = mgr.snapshot(tab_id) {
            let text: String = (0..snap.rows).map(|r| snap.row_text(r)).collect();
            if text.contains(needle) {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}

#[test]
fn terminal_tab_manager_attaches_live_hub_pty_io_ansi_resize_selection_search_and_cap() {
    let temp = TempDir::new().expect("tempdir");
    let hub = Arc::new(TerminalManager::new());
    let mut tabs = TerminalTabManager::new();

    // 1. Spawn live Hub PTY session via TerminalTabManager
    let tab1 = tabs
        .attach_hub_session(
            Arc::clone(&hub),
            CreateTerminalOptions {
                project_root: temp.path().to_path_buf(),
                task_id: "task-gpu-1".to_string(),
                cwd: temp.path().to_path_buf(),
                cols: Some(80),
                rows: Some(24),
                reuse_existing: false,
                shell: Some("/bin/sh".to_string()),
            },
        )
        .expect("attach hub session 1");
    assert_eq!(tabs.tab_count(), 1);
    assert!(tab1.hub_term_id.is_some());

    // 2. Write ANSI-colored marker command and verify live output in VT grid
    tabs.write_tab(
        &tab1.id,
        b"printf '\\033[1;4;32mMGS_LIVE_OK\\033[0m \\033[38;2;12;34;56mTRUECOLOR\\033[0m\\n'\r",
    )
    .expect("write command");
    assert!(
        wait_for_snapshot_contains(&tabs, &tab1.id, "MGS_LIVE_OK", Duration::from_secs(5)),
        "expected live PTY output to render into TerminalVt"
    );

    let snap = tabs.snapshot(&tab1.id).expect("snapshot");
    let marker_row = (0..snap.rows)
        .find(|&r| snap.row_text(r).contains("MGS_LIVE_OK TRUECOLOR"))
        .expect("marker row present");
    let line = snap.row_text(marker_row);
    let mgs_col = line.find("MGS_LIVE_OK").expect("MGS_LIVE_OK col");
    let tc_col = line.find("TRUECOLOR").expect("TRUECOLOR col");

    // Verify bold + underline + green ANSI + 24-bit TrueColor RGB cells
    let mgs_cell = &snap.grid[marker_row][mgs_col];
    assert!(mgs_cell.bold);
    assert!(mgs_cell.underline);
    assert_eq!(mgs_cell.fg, Rgb8::new(0x4A, 0xDE, 0x80));

    let tc_cell = &snap.grid[marker_row][tc_col];
    assert_eq!(tc_cell.fg, Rgb8::new(12, 34, 56));

    // 3. Selection copy extraction (both forward and reversed drag)
    let sel_fwd = SelectionRange::new(
        GridPoint::new(marker_row, mgs_col),
        GridPoint::new(marker_row, mgs_col + 10),
    );
    let sel_rev = SelectionRange::new(
        GridPoint::new(marker_row, mgs_col + 10),
        GridPoint::new(marker_row, mgs_col),
    );
    assert_eq!(
        tabs.extract_selection(&tab1.id, sel_fwd).as_deref(),
        Some("MGS_LIVE_OK")
    );
    assert_eq!(
        tabs.extract_selection(&tab1.id, sel_rev).as_deref(),
        Some("MGS_LIVE_OK")
    );

    // 4. Incremental search across active screen
    let matches = tabs.search(&tab1.id, "mgs_live_ok", false);
    assert!(
        !matches.is_empty(),
        "case-insensitive search should locate live marker"
    );

    // 5. Dynamic resize propagates to both VT and Hub TerminalManager
    tabs.resize_tab(&tab1.id, 110, 32).expect("resize");
    let resized_snap = tabs.snapshot(&tab1.id).expect("resized snapshot");
    assert_eq!(resized_snap.cols, 110);
    assert_eq!(resized_snap.rows, 32);
    let hub_info = hub
        .get_info(tab1.hub_term_id.as_deref().unwrap())
        .expect("hub info");
    assert_eq!((hub_info.cols, hub_info.rows), (110, 32));

    // 6. Multi-tab cap (`MAX_TERMINALS_PER_TASK = 4`) and clean close
    assert_eq!(MAX_TERMINALS_PER_TASK, 4);
    for _ in 1..MAX_TERMINALS_PER_TASK {
        tabs.attach_hub_session(
            Arc::clone(&hub),
            CreateTerminalOptions {
                project_root: temp.path().to_path_buf(),
                task_id: "task-gpu-1".to_string(),
                cwd: temp.path().to_path_buf(),
                cols: Some(80),
                rows: Some(24),
                reuse_existing: false,
                shell: Some("/bin/sh".to_string()),
            },
        )
        .expect("spawn up to cap");
    }
    assert_eq!(tabs.tab_count(), 4);
    assert!(tabs.is_full());

    // 5th tab must be rejected cleanly
    let err = tabs
        .attach_hub_session(
            Arc::clone(&hub),
            CreateTerminalOptions {
                project_root: temp.path().to_path_buf(),
                task_id: "task-gpu-1".to_string(),
                cwd: temp.path().to_path_buf(),
                cols: Some(80),
                rows: Some(24),
                reuse_existing: false,
                shell: Some("/bin/sh".to_string()),
            },
        )
        .expect_err("5th tab should exceed cap");
    assert!(err.message.contains("4"));

    // Close all tabs -> Hub sessions cleaned up
    let all_ids: Vec<String> = tabs.tabs().into_iter().map(|t| t.id).collect();
    for id in all_ids {
        assert!(tabs.close_tab(&id));
    }
    assert_eq!(tabs.tab_count(), 0);
    assert!(tabs.active_tab_id().is_none());
    assert!(
        hub.list_by_task(temp.path(), "task-gpu-1")
            .expect("list")
            .is_empty()
    );
}

#[test]
fn terminal_vt_scrollback_search_multiline_selection_keys_and_remote_sink() {
    let mut vt = TerminalVt::with_scrollback(60, 6, 500);
    for i in 1..=30 {
        vt.feed_bytes(format!("LOG_LINE_{i:02} alpha beta\r\n").as_bytes());
    }
    assert!(vt.history_size() > 0, "expected scrollback history lines");

    // Search finds lines pushed into scrollback history (negative line indices)
    let matches = vt.search("LOG_LINE_03", true);
    assert_eq!(matches.len(), 1);
    assert!(matches[0].line < 0);

    // Scroll directly to historical match and confirm it enters viewport
    vt.scroll_to_match(&matches[0]);
    let snap = vt.snapshot();
    assert!(snap.display_offset > 0);
    let visible_row = matches[0]
        .viewport_row(snap.display_offset, snap.rows)
        .expect("historical match visible after scroll_to_match");
    assert!(snap.row_text(visible_row).contains("LOG_LINE_03"));
    assert!(!snap.cursor_visible, "cursor hidden while viewing history");

    // Multi-row selection extraction trims padding and joins with newline
    let next_row = (visible_row + 1).min(snap.rows - 1);
    let extracted = snap.extract_selection_text(SelectionRange::new(
        GridPoint::new(visible_row, 0),
        GridPoint::new(next_row, 10),
    ));
    assert!(extracted.contains("LOG_LINE_03"));
    assert!(extracted.contains('\n'));

    vt.scroll_to_bottom();
    assert_eq!(vt.display_offset(), 0);

    // Keyboard & bracketed paste encoding
    assert_eq!(
        encode_key_input("c", true, false, false, None),
        Some(vec![0x03])
    );
    assert_eq!(
        encode_key_input("tab", false, false, true, None),
        Some(b"\x1b[Z".to_vec())
    );
    assert_eq!(
        encode_key_input("f5", false, false, false, None),
        Some(b"\x1b[15~".to_vec())
    );
    assert_eq!(
        encode_paste("echo hi\n\x1b[201~evil", true),
        b"\x1b[200~echo hi\revil\x1b[201~".to_vec()
    );

    // Stress payload runs cleanly
    let stress = generate_stress_payload(500);
    vt.feed_bytes(&stress);
    assert!(vt.bytes_processed() > 20_000);

    // Remote WebSocket sink integration
    struct MockRemoteSink {
        written: Mutex<Vec<u8>>,
        resized: Mutex<Option<(u16, u16)>>,
        closed: Mutex<bool>,
    }
    impl RemoteTerminalSink for MockRemoteSink {
        fn send_input(&self, data: &[u8]) -> anyhow::Result<()> {
            self.written.lock().unwrap().extend_from_slice(data);
            Ok(())
        }
        fn send_resize(&self, cols: u16, rows: u16) -> anyhow::Result<()> {
            *self.resized.lock().unwrap() = Some((cols, rows));
            Ok(())
        }
        fn close(&self) {
            *self.closed.lock().unwrap() = true;
        }
    }

    let sink = Arc::new(MockRemoteSink {
        written: Mutex::new(Vec::new()),
        resized: Mutex::new(None),
        closed: Mutex::new(false),
    });
    let mut mgr = TerminalTabManager::new();
    let remote = mgr
        .attach_remote_stream(
            Some("remote-1".to_string()),
            "Remote Node".to_string(),
            80,
            24,
            sink.clone(),
        )
        .expect("attach remote");
    mgr.feed_bytes(&remote.id, b"remote prompt$ ");
    mgr.write_active(b"ls\r").expect("write remote");
    mgr.resize_active(120, 40).expect("resize remote");
    assert_eq!(*sink.written.lock().unwrap(), b"ls\r");
    assert_eq!(*sink.resized.lock().unwrap(), Some((120, 40)));
    assert!(
        mgr.active_snapshot()
            .unwrap()
            .row_text(0)
            .starts_with("remote prompt$")
    );
    mgr.close_all();
    assert!(*sink.closed.lock().unwrap());
}

#[test]
fn sandbox_shell_doc_csp_vendor_detection_title_and_directive_stripping() {
    assert_eq!(SANDBOX_MIN_HEIGHT, 180);
    assert_eq!(SANDBOX_MAX_HEIGHT, 760);
    assert_eq!(SANDBOX_DEFAULT_HEIGHT, 380);
    assert!(is_html_language("HTML"));
    assert!(is_html_language("xhtml"));
    assert!(!is_html_language("rust"));
    assert!(is_html_file_path("demos/prototype.HTML"));
    assert!(!is_html_file_path("README.md"));

    let raw_html = r#"<!doctype html>
<html>
<head>
  <title>  Revenue <b>Dashboard</b>   2026  </title>
  <base href="https://evil.example/">
  <meta http-equiv="Content-Security-Policy" content="default-src *">
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <script src="https://cdn.example.com/chart.umd.min.js"></script>
  <link rel="stylesheet" href="https://cdn.example.com/app.css">
</head>
<body class="flex gap-4 p-4 bg-white rounded-lg">
  <canvas id="c"></canvas>
  <script>new Chart(document.getElementById('c'), {});</script>
</body>
</html>"#;

    assert!(is_previewable_html_document(raw_html));
    assert!(can_manually_preview_html(
        "<div class='card'>Hello prototype snippet here!</div>"
    ));
    assert_eq!(
        extract_html_document_title(raw_html).as_deref(),
        Some("Revenue Dashboard 2026")
    );

    // Long title truncates cleanly to 80 chars with ellipsis
    let long_title_html = format!("<title>{}</title>", "A".repeat(95));
    let truncated = extract_html_document_title(&long_title_html).unwrap();
    assert_eq!(truncated.chars().count(), 80);
    assert!(truncated.ends_with('…'));

    let needs = detect_sandbox_vendor_needs(raw_html);
    assert!(needs.needs_chart_js);
    assert!(needs.needs_utility_css);

    let stripped = strip_unsafe_document_directives(raw_html);
    assert!(!stripped.contains("evil.example"));
    assert!(!stripped.contains("default-src *"));
    assert!(!stripped.contains("cdn.example.com"));

    let token = create_sandbox_instance_token();
    assert_eq!(token.len(), 36);

    let inner = build_sandboxed_html_doc(
        raw_html,
        SandboxDocOptions {
            token: &token,
            theme: SandboxTheme::Dark,
            vendor_chart_js: Some("window.Chart=function(){};/*</script>*/"),
            vendor_mermaid_js: None,
        },
    );
    assert!(inner.contains(SANDBOX_HTML_CSP));
    assert!(inner.contains("data-mgs-base=\"1\""));
    assert!(inner.contains(".grid-cols-2"));
    assert!(inner.contains("data-mgs-vendor=\"chartjs\""));
    assert!(inner.contains("<\\/script>"));
    assert!(!inner.contains("https://evil.example"));

    let shell = build_sandboxed_shell_doc(
        raw_html,
        SandboxDocOptions {
            token: &token,
            theme: SandboxTheme::Dark,
            vendor_chart_js: Some("window.Chart=function(){};"),
            vendor_mermaid_js: None,
        },
    );
    assert!(shell.contains(SANDBOX_OUTER_SHELL_CSP));
    assert!(shell.contains("sandbox=\"allow-scripts\""));
    assert!(shell.contains("window.ipc.postMessage"));
    assert!(shell.contains("window.__mgsSetTheme"));
}

#[test]
fn sandbox_bridge_message_parsing_and_js_escaping() {
    let token = "tok-12345";

    // Wrong token is strictly rejected
    assert_eq!(
        parse_sandbox_bridge_message(
            r#"{"token":"wrong","type":"mgs:resize","height":400}"#,
            token
        ),
        None
    );

    // Resize clamps to [SANDBOX_MIN_HEIGHT, SANDBOX_MAX_HEIGHT]
    assert_eq!(
        parse_sandbox_bridge_message(
            r#"{"token":"tok-12345","type":"mgs:resize","height":50.2}"#,
            token
        ),
        Some(SandboxBridgeMessage::Resize {
            height: SANDBOX_MIN_HEIGHT
        })
    );
    assert_eq!(
        parse_sandbox_bridge_message(
            r#"{"token":"tok-12345","type":"mgs:resize","height":9999}"#,
            token
        ),
        Some(SandboxBridgeMessage::Resize {
            height: SANDBOX_MAX_HEIGHT
        })
    );
    assert_eq!(
        parse_sandbox_bridge_message(
            r#"{"token":"tok-12345","type":"mgs:resize","height":412.1}"#,
            token
        ),
        Some(SandboxBridgeMessage::Resize { height: 413 })
    );

    // Runtime error strips control chars and preserves line number
    let err_msg = parse_sandbox_bridge_message(
        r#"{"token":"tok-12345","type":"mgs:error","message":"  ReferenceError:\u0007 foo  ","line":42}"#,
        token,
    )
    .expect("valid error");
    assert_eq!(
        err_msg,
        SandboxBridgeMessage::Error {
            message: "ReferenceError: foo".to_string(),
            line: Some(42),
        }
    );

    // Suggest draft converts to SandboxWidgetAction::FillComposer
    let draft = parse_sandbox_bridge_message(
        r#"{"token":"tok-12345","type":"mgs:suggest_draft","text":"Update chart palette","label":"Style"}"#,
        token,
    )
    .expect("valid draft");
    match draft.into_widget_action() {
        SandboxWidgetAction::FillComposer { text, label, .. } => {
            assert_eq!(text, "Update chart palette");
            assert_eq!(label.as_deref(), Some("Style"));
        }
        other => panic!("unexpected action: {other:?}"),
    }

    // Single-quoted JS escaping
    assert_eq!(
        escape_js_single_quoted("a\\b'c\nd\re\u{2028}f\u{2029}"),
        "a\\\\b\\'c\\nd\\re\\u2028f\\u2029"
    );
}

#[test]
fn sandbox_protocol_origins_routes_csp_and_local_chart_js() {
    // Platform origin conventions: Windows vs macOS/Linux
    assert_eq!(sandbox_origin_for(false), "mgs-sandbox://localhost");
    assert_eq!(sandbox_origin_for(true), "http://mgs-sandbox.localhost");
    assert_eq!(
        sandbox_url_for("/index.html", false),
        "mgs-sandbox://localhost/index.html"
    );
    assert_eq!(
        sandbox_url_for("index.html", true),
        "http://mgs-sandbox.localhost/index.html"
    );

    assert_eq!(
        normalize_request_path("http://mgs-sandbox.localhost/?r=3#top").as_deref(),
        Some("/index.html")
    );
    assert_eq!(
        normalize_request_path("mgs-sandbox://localhost/../etc/passwd"),
        None
    );

    let shell_html = "<!doctype html><html><body>ok</body></html>";
    let index_resp = build_protocol_response("mgs-sandbox://localhost/", shell_html, None);
    assert_eq!(index_resp.status, 200);
    assert_eq!(index_resp.content_type, "text/html; charset=utf-8");
    assert_eq!(index_resp.csp, SANDBOX_PROTOCOL_CSP);
    assert!(index_resp.csp.contains("connect-src 'none'"));

    // Local chart.umd.min.js route returns 200 when present and 404 when absent
    let chart_missing = build_protocol_response(
        "mgs-sandbox://localhost/vendor/chart.umd.min.js",
        shell_html,
        None,
    );
    assert_eq!(chart_missing.status, 404);

    let chart_ok = build_protocol_response(
        "http://mgs-sandbox.localhost/vendor/chart.umd.min.js",
        shell_html,
        Some("/* chartjs */"),
    );
    assert_eq!(chart_ok.status, 200);
    assert_eq!(
        chart_ok.content_type,
        "application/javascript; charset=utf-8"
    );
    assert_eq!(chart_ok.body.as_ref(), b"/* chartjs */");

    let traversal = build_protocol_response("mgs-sandbox://localhost/..\\secret", shell_html, None);
    assert_eq!(traversal.status, 400);

    // Disk loader helper
    let temp = TempDir::new().expect("tempdir");
    let vendor_dir = temp.path().join("vendor");
    std::fs::create_dir_all(&vendor_dir).unwrap();
    std::fs::write(vendor_dir.join("chart.umd.min.js"), "window.Chart={};").unwrap();
    assert_eq!(
        load_local_chart_js(&[temp.path().to_path_buf()]).as_deref(),
        Some("window.Chart={};")
    );
}

#[test]
fn sandbox_slot_manager_enforces_4_slot_lru_with_pin_protection_and_zero_at_startup() {
    let mut slots = SandboxSlotManager::new();
    assert_eq!(slots.max_slots(), MAX_ACTIVE_SANDBOX_SLOTS);
    assert_eq!(slots.max_slots(), 4);
    assert_eq!(slots.active_count(), 0);

    // Claim 4 slots, pinning s1 (e.g. fullscreen)
    assert!(slots.claim("s1", true).is_empty());
    assert!(slots.claim("s2", false).is_empty());
    assert!(slots.claim("s3", false).is_empty());
    assert!(slots.claim("s4", false).is_empty());
    assert_eq!(slots.active_count(), 4);
    assert!(slots.is_pinned("s1"));

    // Touch s2 so s3 becomes oldest unpinned
    assert!(slots.claim("s2", false).is_empty());

    // 5th claim must skip pinned s1 and evict s3
    let evicted = slots.claim("s5", false);
    assert_eq!(evicted, vec!["s3".to_string()]);
    assert!(slots.is_active("s1"));
    assert!(slots.is_active("s2"));
    assert!(!slots.is_active("s3"));
    assert!(slots.is_active("s4"));
    assert!(slots.is_active("s5"));
    assert_eq!(slots.total_evictions(), 1);

    // SharedSandboxSlots invokes eviction hooks cleanly
    let shared = SharedSandboxSlots::new();
    assert_eq!(shared.active_count(), 0);
    let evicted_flag = Arc::new(Mutex::new(false));
    let flag_clone = Arc::clone(&evicted_flag);
    shared.claim(
        "a",
        false,
        Some(Arc::new(move || {
            *flag_clone.lock().unwrap() = true;
        })),
    );
    shared.claim("b", false, None);
    shared.claim("c", false, None);
    shared.claim("d", false, None);
    assert!(!*evicted_flag.lock().unwrap());

    let shared_evicted = shared.claim("e", false, None);
    assert_eq!(shared_evicted, vec!["a".to_string()]);
    assert!(*evicted_flag.lock().unwrap());
    assert_eq!(shared.active_count(), 4);

    assert!(shared.release("b"));
    assert!(shared.release("c"));
    assert!(shared.release("d"));
    assert!(shared.release("e"));
    assert_eq!(shared.active_count(), 0);
}

#[test]
fn remote_terminal_ws_url_frame_parsing_and_error_formatting() {
    use mgs_desktop::terminal::{
        RemoteTerminalFrame, build_remote_terminal_ws_url, compute_terminal_origin,
        format_remote_terminal_error, parse_remote_terminal_frame,
    };

    assert_eq!(
        build_remote_terminal_ws_url("http://192.168.1.20:4318", "term-abc123", None).unwrap(),
        "ws://192.168.1.20:4318/ws/terminal?termId=term-abc123"
    );
    assert_eq!(
        build_remote_terminal_ws_url("https://hub.example.com", "term-xyz789", Some("node-2"))
            .unwrap(),
        "wss://hub.example.com/ws/terminal?termId=term-xyz789&node=node-2"
    );
    assert_eq!(
        compute_terminal_origin("http://192.168.1.20:4318/api").as_deref(),
        Some("http://192.168.1.20:4318")
    );

    assert_eq!(
        parse_remote_terminal_frame(
            r#"{"type":"replay","data":"hello\r\n","status":"running","exitCode":null}"#
        ),
        Some(RemoteTerminalFrame::Replay {
            data: "hello\r\n".to_string(),
            exited: false,
            exit_code: None,
        })
    );
    assert_eq!(
        parse_remote_terminal_frame(r#"{"type":"output","data":"$ ls\r\n"}"#),
        Some(RemoteTerminalFrame::Output("$ ls\r\n".to_string()))
    );
    assert_eq!(
        parse_remote_terminal_frame(r#"{"type":"exit","exitCode":0}"#),
        Some(RemoteTerminalFrame::Exit(Some(0)))
    );
    assert_eq!(
        parse_remote_terminal_frame(r#"{"type":"error","message":"remote terminal disabled"}"#),
        Some(RemoteTerminalFrame::Error(
            "remote terminal disabled".to_string()
        ))
    );
    assert!(format_remote_terminal_error("HTTP 403 Forbidden").contains("远程终端"));
    assert!(format_remote_terminal_error("HTTP 401 Unauthorized").contains("访问密码"));
}

#[test]
fn sandbox_bundled_chart_js_and_mermaid_document_generation() {
    use mgs_desktop::sandbox_preview::{
        build_mermaid_sandbox_html, detect_sandbox_vendor_needs, load_local_chart_js,
    };

    // Even with empty search roots, embedded Chart.js fallback is available offline.
    let chart = load_local_chart_js(&[]).expect("embedded chart.umd.min.js fallback");
    assert!(chart.len() > 10_000);

    let mermaid_doc = build_mermaid_sandbox_html("graph TD;\n  A[Start] --> B[End];");
    let needs = detect_sandbox_vendor_needs(&mermaid_doc);
    assert!(needs.needs_mermaid_js);
    assert!(!needs.needs_chart_js);

    let rendered = build_sandboxed_html_doc(
        &mermaid_doc,
        SandboxDocOptions {
            token: "tok-mermaid",
            theme: SandboxTheme::Dark,
            vendor_chart_js: None,
            vendor_mermaid_js: Some(
                "window.mermaid={initialize:function(){},render:function(){}};",
            ),
        },
    );
    assert!(rendered.contains("data-mgs-vendor=\"mermaid\""));
    assert!(rendered.contains("data-mgs-mermaid=\"1\""));
}

#[test]
fn live_preview_model_url_ipc_and_prompt_formatting() {
    use mgs_desktop::sandbox_preview::{
        LiveConsoleLevel, LiveDrawerTab, LivePickedElement, LivePreviewIpcEvent, LivePreviewModel,
        LiveViewportPreset, LiveZoomPreset, MAX_LIVE_CONSOLE_ENTRIES,
        build_live_preview_init_script, format_console_errors_chip, format_picked_element_chip,
        format_server_log_error_chip, normalize_preview_navigation_url, parse_live_preview_ipc,
    };
    use mgs_desktop::state::TaskPreviewStatusSummary;

    // 1. URL normalization + scheme safety
    assert_eq!(
        normalize_preview_navigation_url("http://127.0.0.1:5173", "/dashboard").unwrap(),
        "http://127.0.0.1:5173/dashboard"
    );
    assert_eq!(
        normalize_preview_navigation_url("http://127.0.0.1:5173", "settings?tab=preview").unwrap(),
        "http://127.0.0.1:5173/settings?tab=preview"
    );
    assert_eq!(
        normalize_preview_navigation_url("http://127.0.0.1:5173", "https://localhost:3000/app")
            .unwrap(),
        "https://localhost:3000/app"
    );
    assert!(normalize_preview_navigation_url("http://127.0.0.1:5173", "").is_err());
    assert!(
        normalize_preview_navigation_url("http://127.0.0.1:5173", "javascript:alert(1)").is_err()
    );
    assert!(
        normalize_preview_navigation_url("http://127.0.0.1:5173", "file:///etc/passwd").is_err()
    );

    // 2. Init script contains nonce + hooks
    let token = "tok-live-99";
    let script = build_live_preview_init_script(token);
    assert!(script.contains(token));
    assert!(script.contains("__mgsSetPickerActive"));
    assert!(script.contains("console.error"));
    assert!(script.contains("window.fetch"));

    // 3. IPC token verification & event parsing
    assert!(
        parse_live_preview_ipc(r#"{"token":"wrong","type":"picker_cancelled"}"#, token).is_none()
    );
    assert_eq!(
        parse_live_preview_ipc(
            r#"{"token":"tok-live-99","type":"location","url":"http://127.0.0.1:5173/home","title":"Home"}"#,
            token
        ),
        Some(LivePreviewIpcEvent::Location {
            url: "http://127.0.0.1:5173/home".to_string(),
            title: Some("Home".to_string()),
        })
    );
    assert!(
        parse_live_preview_ipc(
            r#"{"token":"tok-live-99","type":"location","url":"javascript:void(0)"}"#,
            token
        )
        .is_none()
    );
    assert_eq!(
        parse_live_preview_ipc(
            r#"{"token":"tok-live-99","type":"console","level":"network","message":"GET /api/items -> 500","source":"fetch"}"#,
            token
        ),
        Some(LivePreviewIpcEvent::Console {
            level: LiveConsoleLevel::Network,
            message: "GET /api/items -> 500".to_string(),
            source: Some("fetch".to_string()),
            stack: None,
            page_url: None,
        })
    );
    assert_eq!(
        parse_live_preview_ipc(
            r#"{"token":"tok-live-99","type":"picker_cancelled"}"#,
            token
        ),
        Some(LivePreviewIpcEvent::PickerCancelled)
    );

    let picked_evt = parse_live_preview_ipc(
        r#"{"token":"tok-live-99","type":"element_picked","selector":"button.primary-cta","tag":"button","id":"submit-btn","classes":["primary-cta","rounded"],"text":"保存设置","width":128,"height":36,"styles":"color: #fff; font-size: 13px","url":"http://127.0.0.1:5173/settings","viewportWidth":1280}"#,
        token,
    )
    .expect("element_picked parsed");
    let LivePreviewIpcEvent::ElementPicked(picked) = picked_evt else {
        panic!("expected ElementPicked");
    };
    assert_eq!(picked.selector, "button.primary-cta");
    assert_eq!(picked.id_attr.as_deref(), Some("submit-btn"));
    assert_eq!(picked.text_excerpt, "保存设置");
    assert_eq!(picked.rect_w, 128);
    assert_eq!(picked.rect_h, 36);
    assert_eq!(picked.viewport_width, 1280);

    // 4. Structured chip formatters
    let (el_label, el_detail) = format_picked_element_chip(&LivePickedElement {
        selector: "button.primary-cta".to_string(),
        tag: "button".to_string(),
        id_attr: Some("submit-btn".to_string()),
        classes: vec!["primary-cta".to_string()],
        text_excerpt: "保存设置".to_string(),
        rect_w: 128,
        rect_h: 36,
        styles_summary: "color: #fff".to_string(),
        page_url: "http://127.0.0.1:5173/settings".to_string(),
        viewport_width: 1280,
    });
    assert!(el_label.contains("button.primary-cta"));
    assert!(el_label.contains("保存设置"));
    assert!(el_detail.contains("`button.primary-cta`"));
    assert!(el_detail.contains("`#submit-btn`"));
    assert!(el_detail.contains("128×36 px"));

    // 5. ViewModel state machine & caps
    let mut model = LivePreviewModel::default();
    assert_eq!(LiveViewportPreset::Desktop.width_px(), None);
    assert_eq!(LiveViewportPreset::Tablet.width_px(), Some(768.0));
    assert_eq!(LiveViewportPreset::Mobile.width_px(), Some(390.0));
    assert_eq!(LiveZoomPreset::Zoom100.next(), LiveZoomPreset::Zoom125);
    assert_eq!(LiveZoomPreset::Zoom125.next(), LiveZoomPreset::Zoom75);

    model.apply_status(TaskPreviewStatusSummary {
        state: "running".to_string(),
        url: Some("http://127.0.0.1:5173".to_string()),
        port: Some(5173),
        command: "npm run dev".to_string(),
        log_tail: Some("VITE ready\nERROR: failed to resolve import".to_string()),
        ..Default::default()
    });
    assert!(model.is_running());
    assert_eq!(model.current_url, "http://127.0.0.1:5173");
    model.log_filter = "error".to_string();
    assert_eq!(model.filtered_log_lines().len(), 1);

    for i in 0..(MAX_LIVE_CONSOLE_ENTRIES + 5) {
        model.push_console_entry(
            if i % 2 == 0 {
                LiveConsoleLevel::Error
            } else {
                LiveConsoleLevel::Warn
            },
            format!("msg-{i}"),
            Some("app.tsx:10".to_string()),
            None,
            None,
        );
    }
    assert_eq!(model.console_entries.len(), MAX_LIVE_CONSOLE_ENTRIES);
    assert_eq!(model.error_count(), MAX_LIVE_CONSOLE_ENTRIES / 2);

    let (err_label, err_detail) = format_console_errors_chip(&model.console_entries);
    assert!(err_label.contains("条页面报错"));
    assert!(err_detail.contains("[错误]"));

    let (log_label, log_detail) =
        format_server_log_error_chip("npm run dev", Some("EADDRINUSE"), "line1\nline2");
    assert!(log_label.contains("EADDRINUSE"));
    assert!(log_detail.contains("npm run dev"));
    assert!(log_detail.contains("line2"));

    // Failed state auto-opens server logs drawer
    model.apply_status(TaskPreviewStatusSummary {
        state: "failed".to_string(),
        error: Some("exit code 1".to_string()),
        ..Default::default()
    });
    assert!(model.drawer_open);
    assert_eq!(model.drawer_tab, LiveDrawerTab::ServerLogs);

    model.reset_for_task_switch();
    assert!(!model.is_running());
    assert!(model.console_entries.is_empty());
}

#[tokio::test]
async fn live_preview_controller_context_chips_and_sub_mode() {
    use mgs_desktop::platform::MemorySecretStore;
    use mgs_desktop::state::{
        DesktopAppController, DesktopControllerOptions, PreviewContextKind, PreviewSubMode,
        RightPanelTab,
    };

    let tmp = tempfile::TempDir::new().unwrap();
    let cfg_dir = tmp.path().join("cfg");
    let hub_dir = tmp.path().join("hub");
    let root_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&root_dir).unwrap();
    let controller = DesktopAppController::start(DesktopControllerOptions::for_test(
        &cfg_dir,
        &hub_dir,
        &root_dir,
        Arc::new(MemorySecretStore::new()),
    ))
    .await
    .expect("boot headless desktop controller");

    // Default sub-mode is LiveApp; open_artifact / open_live switch tab + sub-mode cleanly
    assert_eq!(controller.preview_sub_mode(), PreviewSubMode::LiveApp);
    controller.open_artifact_preview_tab();
    assert_eq!(controller.preview_sub_mode(), PreviewSubMode::Artifact);
    assert_eq!(
        controller.navigation_snapshot().right_panel_tab,
        RightPanelTab::SandboxPreview
    );
    assert!(controller.navigation_snapshot().right_panel_open);

    controller.open_live_preview_tab();
    assert_eq!(controller.preview_sub_mode(), PreviewSubMode::LiveApp);

    // Context chip add / list / remove / cap / clear lifecycle
    let c1 = controller.add_preview_context(
        None,
        "proj-1",
        "task-1",
        PreviewContextKind::Element,
        "button.cta",
        "- Selector: `button.cta`",
        Some("http://127.0.0.1:5173/".to_string()),
    );
    let c2 = controller.add_preview_context(
        None,
        "proj-1",
        "task-1",
        PreviewContextKind::ConsoleError,
        "TypeError: undefined",
        "- [错误] TypeError",
        None,
    );
    let listed = controller.list_preview_contexts(None, "proj-1", "task-1");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, c1.id);
    assert_eq!(listed[1].id, c2.id);

    controller.remove_preview_context(None, "proj-1", "task-1", &c1.id);
    let listed = controller.list_preview_contexts(None, "proj-1", "task-1");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, c2.id);

    // Cap at 12 chips per task
    for i in 0..15 {
        controller.add_preview_context(
            None,
            "proj-1",
            "task-1",
            PreviewContextKind::ServerLog,
            format!("log-{i}"),
            format!("detail-{i}"),
            None,
        );
    }
    assert_eq!(
        controller
            .list_preview_contexts(None, "proj-1", "task-1")
            .len(),
        12
    );

    controller.clear_preview_contexts(None, "proj-1", "task-1");
    assert!(
        controller
            .list_preview_contexts(None, "proj-1", "task-1")
            .is_empty()
    );
}
