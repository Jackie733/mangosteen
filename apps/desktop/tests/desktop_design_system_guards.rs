//! Headless static & behavioral guard tests enforcing the Mangosteen Desktop design system
//! and 120Hz GPUI performance boundaries.
//!
//! Run with:
//! `cargo test -p mgs-desktop --no-default-features --test desktop_design_system_guards`

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use mgs_client::events::OobStateSnapshot;
use mgs_client::profiles::HubProfileKind;
use mgs_client::provisioner::WslKeepaliveStatus;
use mgs_client::registry::{
    ConnectionStatus, DirectConnectionStatus, LocalServiceStatus, MobileExportStatus,
    WorkspaceInboxSnapshot, WorkspaceInboxTaskItem, WorkspaceProjectSummary, WorkspaceSnapshot,
    WorkspaceSourceSnapshot,
};
use mgs_client::stream::{DeltaKind, LiveRunInfo, StreamEvent};
use mgs_desktop::platform::MemorySecretStore;
use mgs_desktop::state::{
    DesktopAppController, DesktopControllerOptions, DesktopUiSnapshot, NavigationState,
};
use mgs_desktop::theme::{
    ElevationTokens, LayoutMetrics, MangosteenThemeMode, MangosteenThemeTokens, MotionPreference,
    RadiusScale, ResolvedThemeMode,
};
use mgs_desktop::views::shell::{
    FlatSidebarRow, SidebarMode, build_sidebar_model, flatten_sidebar_rows,
    resolve_narrow_panel_mode, task_status_meta,
};
use serde_json::json;
use tempfile::TempDir;

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

fn desktop_src_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src")
}

fn strip_line_comment(line: &str) -> &str {
    line.split("//").next().unwrap_or("")
}

#[test]
fn static_guard_zero_cursor_pointer_xsmall_and_raw_lucide() {
    let src_dir = desktop_src_dir();
    let mut files = Vec::new();
    collect_rs_files(&src_dir, &mut files);
    assert!(!files.is_empty(), "expected desktop src files");

    let mut violations = Vec::new();
    for file in files {
        let rel = file
            .strip_prefix(&src_dir)
            .unwrap_or(&file)
            .display()
            .to_string();
        let content = fs::read_to_string(&file).expect("read rs file");
        for (line_no, raw_line) in content.lines().enumerate() {
            let code = strip_line_comment(raw_line);
            if code.contains(".cursor_pointer()") {
                violations.push(format!(
                    "{rel}:{}: forbidden .cursor_pointer()",
                    line_no + 1
                ));
            }
            if code.contains(".xsmall()") {
                violations.push(format!("{rel}:{}: forbidden .xsmall()", line_no + 1));
            }
            if code.contains("lucide(") {
                violations.push(format!(
                    "{rel}:{}: forbidden raw lucide() — use icon(_, IconSize, _)",
                    line_no + 1
                ));
            }
            if rel != "theme/tokens.rs" && (code.contains("rgba(0x") || code.contains("rgb(0x")) {
                violations.push(format!(
                    "{rel}:{}: hardcoded rgba/rgb hex outside theme/tokens.rs",
                    line_no + 1
                ));
            }
            if !rel.starts_with("theme/")
                && code.match_indices("hsla(").any(|(idx, _)| {
                    idx == 0
                        || (!code.as_bytes()[idx - 1].is_ascii_alphanumeric()
                            && code.as_bytes()[idx - 1] != b'_')
                })
            {
                violations.push(format!(
                    "{rel}:{}: hardcoded hsla(...) outside theme/ — use current_tokens(cx) palette",
                    line_no + 1
                ));
            }
            if code.contains(".text_color(theme.danger")
                || code.contains(".text_color(cx.theme().danger")
            {
                violations.push(format!(
                    "{rel}:{}: forbidden low-contrast .text_color(theme.danger) — use p.danger.text.to_hsla()",
                    line_no + 1
                ));
            }
            if code.contains("\"[✓]\"") || code.contains("\"[ ]\"") {
                violations.push(format!(
                    "{rel}:{}: forbidden ASCII checkbox — use ui_kit::checkbox_row",
                    line_no + 1
                ));
            }
            for banned_px in [
                "text_size(px(10.5",
                "text_size(px(11.0",
                "text_size(px(11.5",
                "text_size(px(13.5",
                "text_size(px(22.0",
            ] {
                if code.contains(banned_px) {
                    violations.push(format!(
                        "{rel}:{}: off-scale font size literal ({banned_px})",
                        line_no + 1
                    ));
                }
            }
        }
    }

    assert!(
        violations.is_empty(),
        "Design system static guard violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn static_guard_views_use_domain_isolated_channels() {
    let views_dir = desktop_src_dir().join("views");
    let mut files = Vec::new();
    collect_rs_files(&views_dir, &mut files);

    let mut violations = Vec::new();
    for file in files {
        let rel = file
            .strip_prefix(&views_dir)
            .unwrap_or(&file)
            .display()
            .to_string();
        let content = fs::read_to_string(&file).expect("read view rs file");
        for (line_no, raw_line) in content.lines().enumerate() {
            let code = strip_line_comment(raw_line);
            if code.contains("subscribe_ui_changes(") {
                violations.push(format!(
                    "views/{rel}:{}: uses legacy subscribe_ui_changes(); subscribe to nav/workspace/stream/elicitation channels instead",
                    line_no + 1
                ));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "Views must not subscribe to global 60Hz union channel:\n{}",
        violations.join("\n")
    );
}

#[test]
fn design_tokens_radius_and_elevation_invariants() {
    let r = RadiusScale::MANGOSTEEN;
    assert!(r.xs < r.sm && r.sm < r.control && r.control < r.card && r.card < r.panel);

    let light = MangosteenThemeTokens::light();
    let dark = MangosteenThemeTokens::dark();
    assert_eq!(light.mode, ResolvedThemeMode::Light);
    assert_eq!(dark.mode, ResolvedThemeMode::Dark);

    // Dark elevation layers must include top 1px inset specular highlight.
    let dark_elev = ElevationTokens::for_mode(ResolvedThemeMode::Dark);
    assert!(dark_elev.paper_card.iter().any(|s| s.inset));
    assert!(dark_elev.composer_card.iter().any(|s| s.inset));
    assert!(dark_elev.floating.iter().any(|s| s.inset));
    assert!(dark_elev.card_subtle.iter().any(|s| s.inset));

    // Active tint must remain neutral achromatic gray (never Plum purple).
    assert!(light.palette.active_tint.is_neutral_gray());
    assert!(dark.palette.active_tint.is_neutral_gray());

    // Unified Chinese product terminology check.
    let (label, _, urgent) = task_status_meta("open", false, 1, None);
    assert_eq!(label, "待确认");
    assert!(urgent);
}

#[test]
fn narrow_window_disposition_protects_center_stage_width() {
    let layout = LayoutMetrics::MANGOSTEEN;
    assert_eq!(layout.expanded_breakpoint, 1200.0);
    assert_eq!(layout.center_stage_min_width, 420.0);

    // Wide desktop (>= 1200px): sidebar + center + inline right inspector fit side by side.
    let wide = resolve_narrow_panel_mode(1360.0, true, true);
    assert!(wide.show_inline_sidebar);
    assert!(wide.show_inline_right_panel);
    assert!(!wide.show_overlay_right_panel);

    // Narrow desktop (920..1199px) with sidebar + right panel: inspector degrades to overlay drawer.
    for w in [920.0_f32, 1024.0, 1199.0] {
        let narrow = resolve_narrow_panel_mode(w, true, true);
        assert!(narrow.show_inline_sidebar);
        assert!(!narrow.show_inline_right_panel);
        assert!(narrow.show_overlay_right_panel);
    }

    // Narrow desktop with sidebar closed: inline right panel fits whenever w >= 420 + 360 = 780.
    let narrow_no_sb = resolve_narrow_panel_mode(920.0, false, true);
    assert!(!narrow_no_sb.show_inline_sidebar);
    assert!(narrow_no_sb.show_inline_right_panel);
    assert!(!narrow_no_sb.show_overlay_right_panel);
}

#[test]
fn flatten_sidebar_rows_produces_uniform_rows_for_both_modes() {
    let task = WorkspaceInboxTaskItem {
        profile_id: "local".to_string(),
        runtime_id: "rt-local".to_string(),
        profile_name: "本机".to_string(),
        generation: 1,
        project_id: "proj-1".to_string(),
        project_name: "Workbench".to_string(),
        is_general: false,
        task_id: "task-1".to_string(),
        title: "Refactor GPUI".to_string(),
        derived_status: "running".to_string(),
        is_running: true,
        updated_at: 1000,
        attention_reason: None,
        waiting_elicitation_count: 0,
        task: json!({"id": "task-1", "status": "open"}),
        source_order: 0,
    };
    let snap = DesktopUiSnapshot {
        revision: 1,
        navigation: NavigationState {
            selected_profile_id: Some("local".to_string()),
            selected_project_id: Some("proj-1".to_string()),
            selected_task_id: Some("task-1".to_string()),
            ..NavigationState::default()
        },
        theme_mode: MangosteenThemeMode::System,
        motion_preference: MotionPreference::Full,
        oob_state: OobStateSnapshot {
            state: "ready".to_string(),
            message: None,
        },
        active_profile_id: Some("local".to_string()),
        default_general_profile_id: Some("local".to_string()),
        local_profile_id: "local".to_string(),
        local_runtime_id: "rt-local".to_string(),
        profiles: vec![],
        badge_count: 0,
        workspace: WorkspaceSnapshot {
            sources: vec![WorkspaceSourceSnapshot {
                profile_id: "local".to_string(),
                runtime_id: Some("rt-local".to_string()),
                observed_runtime_id: Some("rt-local".to_string()),
                name: "本机".to_string(),
                kind: HubProfileKind::LocalMac,
                url: "http://127.0.0.1:4318".to_string(),
                wsl_distro: None,
                ssh_target: None,
                use_ssh_tunnel: false,
                generation: 1,
                status: ConnectionStatus::Online,
                stale: false,
                last_seen_at: Some(1000),
                error: None,
                hub_version: Some("1.4.0".to_string()),
                capabilities: vec![],
                bridge_url: None,
                legacy_aggregated_url: None,
                api_base_url: "http://127.0.0.1:4318".to_string(),
                aggregated_api_base_url: "http://127.0.0.1:4318".to_string(),
                local_service_status: LocalServiceStatus::default(),
                direct_status: DirectConnectionStatus {
                    state: ConnectionStatus::Online,
                    detail: None,
                    via: "loopback".to_string(),
                },
                mobile_export_status: MobileExportStatus::default(),
                keepalive_status: WslKeepaliveStatus::default(),
                projects: vec![WorkspaceProjectSummary {
                    profile_id: "local".to_string(),
                    runtime_id: Some("rt-local".to_string()),
                    profile_name: "本机".to_string(),
                    id: "proj-1".to_string(),
                    name: "Workbench".to_string(),
                    root: "/tmp/workbench".to_string(),
                    is_general: false,
                    initialized: true,
                    is_git_repo: true,
                    open_count: 1,
                    running_count: 1,
                    attention_count: 0,
                    online: true,
                    stale: false,
                }],
                inbox: WorkspaceInboxSnapshot {
                    attention: vec![],
                    running: vec![task.clone()],
                    all_active: vec![task.clone()],
                    attention_count: 0,
                    running_count: 1,
                },
                tasks: vec![task.clone()],
                elicitations: vec![],
            }],
            tasks: vec![task.clone()],
            attention: vec![],
            running: vec![task],
            running_count: 1,
            attention_count: 0,
            elicitations: vec![],
            badge_count: 0,
        },
        pending_deeplink_notice: None,
        last_stream_flush_ms: 0,
    };

    let collapsed_dev = HashSet::new();
    let collapsed_proj = HashSet::new();
    let vm_proj = build_sidebar_model(
        &snap,
        "",
        SidebarMode::Projects,
        &collapsed_dev,
        &collapsed_proj,
    );
    let rows_proj = flatten_sidebar_rows(&vm_proj, "local");
    assert_eq!(rows_proj.len(), 2);
    assert!(matches!(rows_proj[0], FlatSidebarRow::ProjectHeader { .. }));
    assert!(matches!(rows_proj[1], FlatSidebarRow::Task(_)));

    let vm_tl = build_sidebar_model(
        &snap,
        "",
        SidebarMode::Timeline,
        &collapsed_dev,
        &collapsed_proj,
    );
    let rows_tl = flatten_sidebar_rows(&vm_tl, "local");
    assert_eq!(rows_tl.len(), 1);
    assert!(matches!(rows_tl[0], FlatSidebarRow::Task(_)));
}

#[tokio::test]
async fn stream_delta_flushes_do_not_wake_nav_or_workspace_channels() {
    let tmp = TempDir::new().expect("tempdir");
    let config_dir = tmp.path().join("cfg");
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();

    let opts = DesktopControllerOptions::for_test(
        &config_dir,
        &hub_dir,
        &repo_dir,
        Arc::new(MemorySecretStore::new()),
    );
    let ctrl = DesktopAppController::start(opts)
        .await
        .expect("start desktop controller");

    // Seed an active running task first so subsequent delta flushes keep running_sig constant.
    ctrl.stream_handle().push(StreamEvent::RunStarted {
        run: LiveRunInfo {
            id: "run-iso-1".to_string(),
            project_id: Some("__general__".to_string()),
            task_id: Some("task-iso-1".to_string()),
            action: "turn".to_string(),
            harness: "codex".to_string(),
            model: "gpt-5.4".to_string(),
            effective_model: Some("gpt-5.4".to_string()),
            status: "running".to_string(),
            started_at: 1_000,
            ended_at: None,
        },
        at: 1_000,
    });
    let _ = ctrl.stream_handle().flush_now().await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let nav_rx = ctrl.subscribe_nav_changes();
    let ws_rx = ctrl.subscribe_workspace_changes();
    let mut stream_rx = ctrl.subscribe_stream_changes();
    let nav_before = *nav_rx.borrow();
    let ws_before = *ws_rx.borrow();

    // Push pure streaming text delta chunks (60Hz hot path).
    ctrl.stream_handle().push(StreamEvent::RunDelta {
        run_id: "run-iso-1".to_string(),
        kind: DeltaKind::Text,
        text: "hello streaming chunk".to_string(),
        at: 1_002,
    });
    let _ = ctrl.stream_handle().flush_now().await;

    tokio::time::timeout(Duration::from_secs(2), stream_rx.changed())
        .await
        .expect("stream channel must receive 60Hz delta flush")
        .expect("stream watch open");

    // Give event loop a brief beat to verify nav/workspace stay completely silent.
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        *nav_rx.borrow(),
        nav_before,
        "60Hz stream delta must NOT wake nav channel"
    );
    assert_eq!(
        *ws_rx.borrow(),
        ws_before,
        "60Hz stream delta must NOT wake workspace/sidebar channel when running status is unchanged"
    );

    ctrl.shutdown().await;
}

#[test]
fn phase0_shortcut_format_for_non_macos_os() {
    assert_eq!(
        mgs_desktop::platform::tray::format_shortcut_for_os("CommandOrControl+Shift+M", false),
        "Ctrl+Shift+M"
    );
    assert_eq!(
        mgs_desktop::platform::tray::format_shortcut_for_os("CommandOrControl+Shift+M", true),
        "⌘⇧M"
    );
}

#[test]
fn phase0_gitee_automation_token_lives_at_top_level() {
    use mgs_desktop::views::settings::{AutomationActionKind, AutomationFormState};

    let form = AutomationFormState {
        name: "每日巡检".to_string(),
        action_kind: AutomationActionKind::Digest,
        gitee_repos: "org/repo-a, org/repo-b".to_string(),
        gitee_token: "secret-gitee-token".to_string(),
        ..AutomationFormState::default()
    };
    let payload = form
        .validate_and_build_payload()
        .expect("valid gitee automation payload");
    assert_eq!(
        payload.get("token").and_then(serde_json::Value::as_str),
        Some("secret-gitee-token"),
        "Gitee token must be serialized at top-level payload[\"token\"]"
    );
    assert!(
        payload.get("action").and_then(|a| a.get("token")).is_none(),
        "Gitee token must NOT be nested inside payload[\"action\"][\"token\"]"
    );
}

#[test]
fn phase0_elicitation_url_mode_rejects_unsafe_or_missing_urls() {
    use mgs_desktop::views::chat::ElicitationCardModel;
    use mgs_protocol::{
        AgentAction, ElicitationAction, ElicitationMode, ElicitationSource, PendingElicitationItem,
    };

    let make_item = |url: Option<&str>| PendingElicitationItem {
        elicitation_id: "el-url-1".to_string(),
        run_id: "run-1".to_string(),
        root: "/tmp/repo".to_string(),
        project_id: Some("proj-1".to_string()),
        task_id: "task-1".to_string(),
        action: AgentAction::Turn,
        harness: "codex".to_string(),
        tool_call_id: None,
        mode: Some(ElicitationMode::Url),
        source: Some(ElicitationSource::CodexMcpElicitation),
        url: url.map(ToString::to_string),
        server_name: Some("oauth-server".to_string()),
        message: "请打开链接完成授权".to_string(),
        fields: vec![],
        requested_at: 1000,
    };

    let missing = ElicitationCardModel::new(make_item(None));
    assert!(!missing.validate().ok);
    assert!(
        missing
            .to_answer_request(None, ElicitationAction::Accept)
            .is_err()
    );

    let unsafe_js = ElicitationCardModel::new(make_item(Some("javascript:alert(1)")));
    assert!(!unsafe_js.validate().ok);
    assert!(
        unsafe_js
            .to_answer_request(None, ElicitationAction::Accept)
            .is_err()
    );

    let valid = ElicitationCardModel::new(make_item(Some("https://example.com/oauth")));
    assert!(valid.validate().ok);
    assert!(
        valid
            .to_answer_request(None, ElicitationAction::Accept)
            .is_ok()
    );
}

#[test]
fn phase0_settings_mobile_export_section_round_trip() {
    use mgs_desktop::state::SettingsSection;
    use mgs_desktop::views::settings::SettingsTab;

    let tab = SettingsTab::from_section(SettingsSection::MobileExport);
    assert_eq!(tab, SettingsTab::MobileExport);
    assert_eq!(tab.to_section(), SettingsSection::MobileExport);
}

#[test]
fn phase0_overlay_hides_right_panel_webview_until_cleared() {
    use mgs_desktop::state::ActiveView;
    use mgs_desktop::views::shell::ShellLayoutCoordinator;

    let mut coord = ShellLayoutCoordinator::new();
    let mut snap = DesktopUiSnapshot {
        revision: 1,
        navigation: NavigationState {
            active_view: ActiveView::TaskWorkspace,
            selected_task_id: Some("task-1".to_string()),
            right_panel_open: true,
            ..NavigationState::default()
        },
        theme_mode: MangosteenThemeMode::System,
        motion_preference: MotionPreference::Full,
        oob_state: OobStateSnapshot {
            state: "ready".to_string(),
            message: None,
        },
        active_profile_id: Some("local".to_string()),
        default_general_profile_id: Some("local".to_string()),
        local_profile_id: "local".to_string(),
        local_runtime_id: "rt-local".to_string(),
        profiles: vec![],
        badge_count: 0,
        workspace: WorkspaceSnapshot::default(),
        pending_deeplink_notice: None,
        last_stream_flush_ms: 0,
    };

    assert_eq!(
        coord.next_right_panel_visibility_transition_with_overlay(&snap, false),
        Some(true)
    );
    // Toast or overlay active must hide native WebView.
    assert_eq!(
        coord.next_right_panel_visibility_transition_with_overlay(&snap, true),
        Some(false)
    );
    // Clearing overlay restores WebView visibility.
    assert_eq!(
        coord.next_right_panel_visibility_transition_with_overlay(&snap, false),
        Some(true)
    );
    // QuickBar open also hides native WebView.
    snap.navigation.quickbar_open = true;
    assert_eq!(
        coord.next_right_panel_visibility_transition_with_overlay(&snap, false),
        Some(false)
    );
}
