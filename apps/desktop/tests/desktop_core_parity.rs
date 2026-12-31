//! Headless integration & parity tests for Phase 5 Wave 5A (`mgs-desktop` Core, Theme,
//! Platform & State Controller).
//!
//! Runs 100% headlessly under `--no-default-features`:
//! `cargo test -p mgs-desktop --no-default-features --test desktop_core_parity`

use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use mgs_client::app_settings::{UpdateAppPreferencesInput, UpsertDesktopMcpServerInput};
use mgs_client::deeplink::DeepLinkResolution;
use mgs_client::profiles::HubProfileKind;
use mgs_client::registry::ConnectionStatus;
use mgs_client::stream::{DeltaKind, LiveRunInfo, StreamEvent};
use mgs_desktop::platform::{
    HotkeyController, MemorySecretStore, MonitorRect, NoopHotkeyController, NoopTrayController,
    SecretStore, SingleInstanceOutcome, TrayAction, TrayController, TrayMenuModel,
    acquire_or_forward, compute_popover_position, default_main_window_spec,
    extract_deeplinks_from_argv, format_shortcut_for_os, format_tray_tooltip, parse_shortcut,
    preferred_linux_windowing_backend,
};
use mgs_desktop::state::{
    ActiveView, ComposerDraft, CreateTaskRequest, DesktopAppController, DesktopControllerOptions,
    LastBranchChoice, LastModelChoice, PlanQuoteDraft, RightPanelTab, SaveProfileInput,
    SendTurnRequest, SettingsSection, TaskFilter, UpdateTaskMetaRequest,
};
use mgs_desktop::theme::{
    DensityTokens, LayoutMetrics, MangosteenColorPalette, MangosteenThemeMode,
    MangosteenThemeTokens, MotionPreference, MotionTimings, ResolvedThemeMode, SpacingScale,
    TypographyScale, ZIndexLadder,
};
use mgs_hub::drivers::registry::RunDriverRegistry;
use mgs_hub::drivers::types::{
    DeltaChannel, DriverAttachOptions, DriverResolveContext, DriverRunResult, DriverSpawn,
    HarnessRunDriver, RunDriverId, RunDriverSession,
};
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::types::{DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, HarnessInfo};
use mgs_protocol::{DriverCapabilities, HarnessId, RunBillingMode, SteerMode};
use serde_json::{Value, json};
use tempfile::TempDir;

// =============================================================================
// Test Helpers: Real Temp Git Repo + Deterministic In-Process Mock Driver
// =============================================================================

fn init_temp_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Mangosteen Desktop Test")
            .env("GIT_AUTHOR_EMAIL", "desktop-test@mangosteen.local")
            .env("GIT_COMMITTER_NAME", "Mangosteen Desktop Test")
            .env("GIT_COMMITTER_EMAIL", "desktop-test@mangosteen.local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    std::fs::write(dir.join("README.md"), "# Desktop GPUI Parity Repo\n").unwrap();
    std::fs::write(dir.join("app.txt"), "initial line\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial commit"]);
}

struct FakeEchoDriver;

impl HarnessRunDriver for FakeEchoDriver {
    fn id(&self) -> RunDriverId {
        RunDriverId::CodexAppServer
    }

    fn capabilities(&self, _ctx: &DriverResolveContext) -> DriverCapabilities {
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: None,
        }
    }

    fn can_handle(&self, _ctx: &DriverResolveContext) -> bool {
        true
    }

    fn resolve_spawn(
        &self,
        _ctx: &DriverResolveContext,
    ) -> mgs_protocol::MangosteenResult<DriverSpawn> {
        #[cfg(windows)]
        let (command, args) = (
            "cmd".to_string(),
            vec!["/C".to_string(), "exit 0".to_string()],
        );
        #[cfg(not(windows))]
        let (command, args) = ("true".to_string(), Vec::new());

        Ok(DriverSpawn {
            command: command.clone(),
            args,
            display_command: command,
            stdio_pipe: false,
            env: None,
        })
    }

    fn attach(
        &self,
        mut child: tokio::process::Child,
        options: DriverAttachOptions,
    ) -> RunDriverSession {
        let caps = DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: None,
        };
        let reply = format!("Echo reply for prompt ({} chars)", options.prompt.len());
        let reply_for_tail = reply.clone();
        let on_delta = Arc::clone(&options.on_delta);
        let on_reply_text = Arc::clone(&options.on_reply_text);
        let on_session_id = Arc::clone(&options.on_session_id);

        let done = Box::pin(async move {
            let _ = child.wait().await;
            on_session_id("sess-fake-desktop-01");
            on_delta(DeltaChannel::Text, &reply);
            on_reply_text(&reply);
            DriverRunResult {
                exit_code: Some(0),
                session_id: Some("sess-fake-desktop-01".to_string()),
                error_message: None,
                handshake_failed: None,
                resumed: Some(false),
                reusable: Some(false),
            }
        });

        RunDriverSession::new(
            RunDriverId::CodexAppServer,
            caps,
            done,
            Arc::new(|| {}),
            None,
            Arc::new(|| {}),
            Arc::new(move || reply_for_tail.clone()),
            None,
        )
    }
}

fn build_test_executor(hub_dir: &Path) -> HubExecutor {
    let fake_harness = HarnessInfo {
        id: HarnessId::Codex,
        label: "Codex (Test)".to_string(),
        subscription: "test".to_string(),
        installed: true,
        executable: Some("codex".to_string()),
        models: vec![DiscoveredModel {
            id: "gpt-5-test".to_string(),
            label: Some("GPT-5 Test".to_string()),
            provider: Some("openai".to_string()),
            tier: DiscoveredModelTier::Balanced,
            source: DiscoveredModelSource::Builtin,
            supported_efforts: None,
            default_effort: None,
            intelligence: None,
            cost: None,
            context_window: Some(128_000),
            is_free: Some(true),
            is_legacy: Some(false),
            priority: Some(100),
            effort_locked: None,
            effort_variants: None,
        }],
        default_model: Some("gpt-5-test".to_string()),
        detected_at: 1_700_000_000_000,
        note: None,
        billing_mode: Some(RunBillingMode::Subscription),
        slash_commands: Some(Vec::new()),
    };
    let harnesses_for_probe = vec![fake_harness.clone()];
    let hub_dir_prefs = hub_dir.to_path_buf();
    HubExecutor::new(HubExecutorOptions {
        get_hub_preferences: Some(Arc::new(move || {
            let cfg = mgs_hub::registry::read_hub_config_in_hub(&hub_dir_prefs);
            mgs_hub::executor::types::HubPreferences {
                output_language: cfg.output_language,
                model_visibility: cfg.model_visibility,
                observability: cfg.observability,
            }
        })),
        initial_harnesses: Some(vec![fake_harness]),
        harness_probe: Some(Arc::new(move || {
            let list = harnesses_for_probe.clone();
            Box::pin(async move { list })
        })),
        driver_registry: Some(RunDriverRegistry::new(vec![Arc::new(FakeEchoDriver)])),
        ..Default::default()
    })
}

// =============================================================================
// 1. Theme Tokens, WCAG AA Contrast, Density vs Reading Measure, Reduced Motion
// =============================================================================

#[test]
fn theme_tokens_enforce_plum_surfaces_wcag_aa_and_neutral_accent_isolation() {
    assert_eq!(
        MangosteenThemeMode::Light.resolve(true),
        ResolvedThemeMode::Light
    );
    assert_eq!(
        MangosteenThemeMode::Dark.resolve(false),
        ResolvedThemeMode::Dark
    );
    assert_eq!(
        MangosteenThemeMode::System.resolve(true),
        ResolvedThemeMode::Dark
    );
    assert_eq!(
        MangosteenThemeMode::System.resolve(false),
        ResolvedThemeMode::Light
    );
    assert_eq!(
        MangosteenThemeMode::Light.next_mode(),
        MangosteenThemeMode::Dark
    );
    assert_eq!(
        MangosteenThemeMode::Dark.next_mode(),
        MangosteenThemeMode::System
    );
    assert_eq!(
        MangosteenThemeMode::System.next_mode(),
        MangosteenThemeMode::Light
    );

    let light = MangosteenColorPalette::plum_light();
    let dark = MangosteenColorPalette::plum_dark();

    // Exact surface hexes from docs/design/tokens.md
    assert_eq!(light.surface_navigator.to_hex(), "#f3f2f5");
    assert_eq!(light.surface_sunken.to_hex(), "#f5f5f7");
    assert_eq!(light.surface_paper.to_hex(), "#ffffff");
    assert_eq!(light.brand.to_hex(), "#7a2264");

    assert_eq!(dark.surface_navigator.to_hex(), "#0c0c0f");
    assert_eq!(dark.surface_sunken.to_hex(), "#101014");
    assert_eq!(dark.surface_paper.to_hex(), "#141418");
    assert_eq!(dark.surface_raised.to_hex(), "#1b1b21");
    assert_eq!(dark.surface_floating.to_hex(), "#222229");
    assert_eq!(dark.brand.to_hex(), "#df86cc");

    // Plum Dark monotonic elevation = lightness invariant
    let dark_lums: Vec<f64> = dark
        .all_surfaces()
        .iter()
        .map(|s| s.relative_luminance())
        .collect();
    for pair in dark_lums.windows(2) {
        assert!(
            pair[0] < pair[1],
            "Plum Dark surface elevation luminance must strictly increase: {dark_lums:?}"
        );
    }

    // Critical coss accent isolation invariant: neutral hover tint, NEVER Plum purple!
    assert!(light.accent.is_neutral_gray());
    assert!(dark.accent.is_neutral_gray());
    assert!(!light.brand.is_neutral_gray());
    assert!(!dark.brand.is_neutral_gray());

    // WCAG AA (>= 4.5:1) contrast checks across all 5 surfaces for primary/secondary/tertiary text & brand
    for (label, pal) in [("light", &light), ("dark", &dark)] {
        for surface in pal.all_surfaces() {
            assert!(
                pal.text_primary.contrast_ratio(surface) >= 4.5,
                "{label} text_primary failed WCAG AA on {}",
                surface.to_hex()
            );
            assert!(
                pal.text_secondary.contrast_ratio(surface) >= 4.5,
                "{label} text_secondary failed WCAG AA on {}",
                surface.to_hex()
            );
            assert!(
                pal.text_tertiary.contrast_ratio(surface) >= 4.5,
                "{label} text_tertiary failed WCAG AA on {}",
                surface.to_hex()
            );
            assert!(
                pal.brand_text.contrast_ratio(surface) >= 4.5,
                "{label} brand_text failed WCAG AA on {}",
                surface.to_hex()
            );
        }
        assert!(pal.brand_foreground.contrast_ratio(pal.brand) >= 4.5);
        for status in [pal.info, pal.success, pal.warning, pal.danger] {
            assert!(status.text.contrast_ratio(status.soft) >= 4.5);
            assert!(status.on_solid.contrast_ratio(status.solid) >= 4.5);
        }
    }
}

#[test]
fn theme_density_reading_measure_layout_and_reduced_motion() {
    let full =
        MangosteenThemeTokens::resolve(MangosteenThemeMode::Dark, false, MotionPreference::Full);
    let reduced = MangosteenThemeTokens::resolve(
        MangosteenThemeMode::System,
        true,
        MotionPreference::Reduced,
    );

    assert_eq!(full.mode, ResolvedThemeMode::Dark);
    assert_eq!(reduced.mode, ResolvedThemeMode::Dark);

    // Compact task-list & tool-summary density vs generous conversation/plan reading measure
    assert_eq!(DensityTokens::MANGOSTEEN.task_row_height, 32.0);
    assert_eq!(DensityTokens::MANGOSTEEN.tool_summary_row_height, 28.0);
    assert_eq!(DensityTokens::MANGOSTEEN.max_reading_width, 768.0);
    assert_eq!(DensityTokens::MANGOSTEEN.reading_column_width, 720.0);
    assert_eq!(TypographyScale::MANGOSTEEN.reading_font_size, 15.0);
    assert_eq!(TypographyScale::MANGOSTEEN.reading_line_height, 24.0);
    assert_eq!(SpacingScale::MANGOSTEEN.one_content_edge(), 16.0);
    assert_eq!(SpacingScale::MANGOSTEEN.space_12, 48.0);

    // Sidebar width clamping & semantic z-index ladder (< 100)
    assert_eq!(LayoutMetrics::MANGOSTEEN.clamp_sidebar_width(120.0), 220.0);
    assert_eq!(LayoutMetrics::MANGOSTEEN.clamp_sidebar_width(300.0), 300.0);
    assert_eq!(LayoutMetrics::MANGOSTEEN.clamp_sidebar_width(900.0), 420.0);
    assert_eq!(full.z_index, ZIndexLadder::MANGOSTEEN);
    assert_eq!(full.z_index.toast, 80);
    assert!(full.z_index.toast < 100);

    // Motion preference timings
    assert_eq!(
        MotionTimings::for_preference(MotionPreference::Full).instant_ms,
        0
    );
    assert_eq!(
        MotionTimings::for_preference(MotionPreference::Full).panel_reveal_ms,
        220
    );
    assert!(full.motion.allow_looping_animations);
    assert_eq!(reduced.motion.fast_ms, 0);
    assert_eq!(reduced.motion.panel_reveal_ms, 0);
    assert_eq!(reduced.motion.toast_success_ms, 0);
    assert!(!reduced.motion.allow_looping_animations);
}

// =============================================================================
// 2. Platform: In-Memory Keychain, Tray/Hotkey/Window Chrome Helpers
// =============================================================================

#[test]
fn memory_secret_store_handles_hub_passwords_feishu_secrets_and_validation() {
    let store = MemorySecretStore::new();
    let dir_a = Path::new("/tmp/mgs-dir-a");
    let dir_b = Path::new("/tmp/mgs-dir-b");

    assert!(!store.has_hub_password(dir_a, "hub-1"));
    store
        .store_hub_password(dir_a, "hub-1", "  s3cr3t-pass  ")
        .unwrap();
    assert!(store.has_hub_password(dir_a, "hub-1"));
    assert_eq!(
        store.load_hub_password(dir_a, "hub-1").as_deref(),
        Some("s3cr3t-pass")
    );
    // Directory isolation
    assert_eq!(store.load_hub_password(dir_b, "hub-1"), None);

    // Feishu secret CRUD
    assert!(!store.has_feishu_secret(dir_a));
    store.store_feishu_secret(dir_a, "cli-secret-xyz").unwrap();
    assert!(store.has_feishu_secret(dir_a));
    assert_eq!(
        store.load_feishu_secret(dir_a).as_deref(),
        Some("cli-secret-xyz")
    );
    store.delete_feishu_secret(dir_a).unwrap();
    assert!(!store.has_feishu_secret(dir_a));

    // Empty password deletes cleanly
    store.store_hub_password(dir_a, "hub-1", "   ").unwrap();
    assert!(!store.has_hub_password(dir_a, "hub-1"));

    // Invalid IDs rejected (path traversal / empty)
    assert!(store.store_hub_password(dir_a, "../escape", "pw").is_err());
    assert!(store.store_hub_password(dir_a, "", "pw").is_err());
    assert!(store.store_named_secret(dir_a, "bad/name", "sec").is_err());
}

#[test]
fn platform_tray_hotkey_and_window_chrome_helpers_work_headlessly() {
    assert_eq!(
        format_shortcut_for_os("CommandOrControl+Shift+M", true),
        "⌘⇧M"
    );
    assert_eq!(format_shortcut_for_os("Alt+Shift+Space", true), "⌥⇧Space");
    assert_eq!(
        format_shortcut_for_os("CommandOrControl+Shift+M", false),
        "CommandOrControl+Shift+M"
    );
    assert_eq!(format_tray_tooltip(0), "Mangosteen");
    assert_eq!(format_tray_tooltip(3), "Mangosteen · 3 项待处理");

    let left_mon = MonitorRect {
        x: -1920,
        y: 0,
        width: 1920,
        height: 1080,
    };
    let (lx, ly) = compute_popover_position(-100, 1060, 368, 480, left_mon);
    assert!(lx < 0 && lx + 368 <= -8);
    assert_eq!(ly, 1060 - 480 - 14);

    let tray = NoopTrayController::new();
    tray.update_menu(&TrayMenuModel {
        badge_count: 2,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(tray.status().badge_count, 2);
    assert_eq!(tray.status().tooltip, "Mangosteen · 2 项待处理");

    let parsed = parse_shortcut("CommandOrControl+Shift+M", true).unwrap();
    assert!(parsed.meta && parsed.shift && !parsed.ctrl && parsed.key == "KeyM");
    let parsed_win = parse_shortcut("CommandOrControl+Shift+M", false).unwrap();
    assert!(parsed_win.ctrl && parsed_win.shift && !parsed_win.meta && parsed_win.key == "KeyM");
    assert!(parse_shortcut("Shift+M", false).is_err());
    assert!(parse_shortcut("Ctrl+Shift", false).is_err());

    let mut hk = NoopHotkeyController::default();
    let status = hk.rebind("Ctrl+Alt+K").unwrap();
    assert_eq!(status.shortcut, "Ctrl+Alt+K");

    let win_spec = default_main_window_spec();
    assert_eq!(win_spec.width, 1360.0);
    assert_eq!(win_spec.height, 860.0);
    assert_eq!(preferred_linux_windowing_backend(), "x11");
}

// =============================================================================
// 3. Platform: Single-Instance Lock + Deep-Link IPC Forwarder
// =============================================================================

#[tokio::test]
async fn single_instance_forwards_deeplinks_to_primary_and_recovers_after_drop() {
    let tmp = TempDir::new().unwrap();
    let lock_dir = tmp.path().join("inst");

    // First instance claims Primary ownership.
    let (guard, mut activations) = match acquire_or_forward(
        &lock_dir,
        vec!["mangosteen-desktop".to_string()],
        Some("/tmp".to_string()),
    )
    .await
    .expect("first acquire")
    {
        SingleInstanceOutcome::Primary { guard, activations } => (guard, activations),
        SingleInstanceOutcome::ForwardedToExisting => panic!("first instance must be primary"),
    };

    assert!(guard.endpoint_file().exists());

    // Second instance forwards a deep-link argv and exits cleanly.
    let deeplink = "mangosteen://open?runtime=11111111-2222-4333-8444-555555555555&project=demo&task=task-abc123";
    let second = acquire_or_forward(
        &lock_dir,
        vec!["mangosteen-desktop".to_string(), deeplink.to_string()],
        Some("/workspace".to_string()),
    )
    .await
    .expect("second acquire");
    assert!(matches!(second, SingleInstanceOutcome::ForwardedToExisting));

    // Primary receives the forwarded activation & extracted deep link.
    let received = tokio::time::timeout(Duration::from_secs(2), activations.recv())
        .await
        .expect("activation timeout")
        .expect("activation payload");
    assert_eq!(received.deeplinks, vec![deeplink.to_string()]);
    assert_eq!(received.cwd.as_deref(), Some("/workspace"));
    assert_eq!(
        extract_deeplinks_from_argv(&received.argv),
        vec![deeplink.to_string()]
    );

    // Dropping primary guard removes lock files so a new instance cleanly becomes Primary.
    let endpoint_path = guard.endpoint_file().to_path_buf();
    drop(guard);
    assert!(!endpoint_path.exists());

    let third = acquire_or_forward(&lock_dir, vec!["mangosteen-desktop".to_string()], None)
        .await
        .expect("third acquire after release");
    assert!(matches!(third, SingleInstanceOutcome::Primary { .. }));
}

// =============================================================================
// 4. End-to-End DesktopAppController Lifecycle (Zero-Hop LocalInProcessTransport)
// =============================================================================

async fn start_test_controller_with_git_repo()
-> (TempDir, std::path::PathBuf, DesktopAppController, String) {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("demo-repo");
    let config_dir = tmp.path().join("desktop-config");
    let hub_dir = tmp.path().join("hub-data");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_temp_git_repo(&repo_dir);

    let secrets = Arc::new(MemorySecretStore::new());
    let mut opts = DesktopControllerOptions::for_test(&config_dir, &hub_dir, &repo_dir, secrets);
    opts.executor = Some(build_test_executor(&hub_dir));

    let controller = DesktopAppController::start(opts)
        .await
        .expect("start DesktopAppController");

    let initial_snap = controller.ui_snapshot();
    assert_eq!(initial_snap.oob_state.state, "ready");
    assert!(!initial_snap.local_runtime_id.is_empty());
    assert_eq!(initial_snap.profiles.len(), 1);
    assert_eq!(
        initial_snap.profiles[0].connection_status,
        ConnectionStatus::Online
    );
    assert!(initial_snap.profiles[0].is_in_process_local);

    let local_source = initial_snap
        .workspace
        .sources
        .iter()
        .find(|s| s.profile_id == controller.local_profile_id())
        .expect("local source online");
    let project_id = local_source
        .projects
        .iter()
        .find(|p| !p.is_general)
        .expect("git project registered")
        .id
        .clone();

    (tmp, repo_dir, controller, project_id)
}

#[tokio::test]
async fn controller_zero_hop_task_turn_draft_diff_checks_delivery_lifecycle() {
    let (_tmp, repo_dir, controller, project_id) = start_test_controller_with_git_repo().await;
    let mut ui_watch = controller.subscribe_ui_changes();

    // Initialize project & configure a deterministic check command.
    let _ = controller.init_project(None, &project_id, None).await;
    controller
        .update_project_config(
            None,
            &project_id,
            json!({
                "checks": {
                    "commands": [
                        {
                            "id": "smoke",
                            "name": "smoke",
                            "command": "echo desktop-check-ok"
                        }
                    ]
                }
            }),
        )
        .await
        .expect("update project checks config");

    // Verify Git branches endpoint over zero-hop transport.
    let branches = controller
        .list_branches(None, &project_id)
        .await
        .expect("list branches");
    assert!(branches.is_object());

    // Create a task with an isolated Git worktree.
    let created = controller
        .create_task(
            None,
            &project_id,
            CreateTaskRequest {
                title: Some("Wave 5A Zero-Hop Task".to_string()),
                use_worktree: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect("create task");
    let task_id = created["detail"]["state"]["id"]
        .as_str()
        .expect("created task id")
        .to_string();
    assert!(task_id.starts_with("task-"));

    // Verify reactive watch channel fired & navigation selected the created task.
    assert!(ui_watch.has_changed().unwrap_or(false));
    let _ = *ui_watch.borrow_and_update();
    let after_create = controller.ui_snapshot();
    assert_eq!(
        after_create.navigation.active_view,
        ActiveView::TaskWorkspace
    );
    assert_eq!(
        after_create.navigation.selected_task_id.as_deref(),
        Some(task_id.as_str())
    );

    // Pin & rename task via update_task_meta.
    controller
        .pin_task(None, &project_id, &task_id, true)
        .await
        .expect("pin task");
    controller
        .update_task_meta(
            None,
            &project_id,
            &task_id,
            UpdateTaskMetaRequest {
                title: Some("Wave 5A Zero-Hop Task (Pinned)".to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("update task title");

    // Per-task SQLite draft persistence + inline diff review comments + last model/branch memory.
    let comment = controller.add_diff_comment(
        None,
        &project_id,
        &task_id,
        "app.txt",
        2,
        "new",
        "Check error handling here",
    );
    assert_eq!(
        controller
            .list_diff_comments(None, &project_id, &task_id)
            .len(),
        1
    );

    let draft = ComposerDraft {
        text: "Draft follow-up prompt persisted in SQLite".to_string(),
        use_worktree: true,
        branch: Some("main".to_string()),
        plan_quotes: vec![PlanQuoteDraft {
            id: "q-1".to_string(),
            text: "Step 1: verify zero-hop local hub".to_string(),
        }],
        diff_comments: vec![comment.clone()],
        ..Default::default()
    };
    controller
        .save_draft(None, &project_id, &task_id, &draft)
        .expect("save SQLite draft");
    let reloaded_draft = controller
        .load_draft(None, &project_id, &task_id)
        .expect("load SQLite draft");
    assert_eq!(reloaded_draft.text, draft.text);
    assert_eq!(reloaded_draft.plan_quotes.len(), 1);
    assert_eq!(reloaded_draft.diff_comments.len(), 1);

    // Zero-hop local attachment staging via `upload_attachments`
    let sample_upload = _tmp.path().join("notes.md");
    std::fs::write(&sample_upload, "# Attachment test\n").expect("write temp attachment");
    let staged_atts = controller
        .upload_attachments(None, &[sample_upload])
        .await
        .expect("upload local attachment");
    assert_eq!(staged_atts.len(), 1);
    assert_eq!(staged_atts[0].name, "notes.md");
    assert!(staged_atts[0].id.starts_with("ATT-"));

    controller.remember_last_model(
        None,
        &project_id,
        LastModelChoice {
            harness: "codex".to_string(),
            model: "gpt-5-test".to_string(),
            reasoning_effort: Some("medium".to_string()),
        },
    );
    assert_eq!(
        controller
            .last_model_for_project(None, &project_id)
            .unwrap()
            .model,
        "gpt-5-test"
    );

    controller.remember_last_branch(
        None,
        &project_id,
        LastBranchChoice {
            branch_mode: "spawn".to_string(),
            branch_name: Some("main".to_string()),
            use_worktree: true,
        },
    );
    assert_eq!(
        controller
            .last_branch_for_project(None, &project_id)
            .unwrap()
            .branch_mode,
        "spawn"
    );

    // Send a conversation turn through FakeEchoDriver via zero-hop LocalInProcessTransport!
    let turn_res = controller
        .send_turn(
            None,
            &project_id,
            &task_id,
            SendTurnRequest {
                text: "Say hello from zero-hop desktop core".to_string(),
                target: Some(json!({
                    "harness": "codex",
                    "model": "gpt-5-test"
                })),
                ..Default::default()
            },
        )
        .await
        .expect("send turn");
    assert!(turn_res["detail"].is_object());

    // Wait briefly for FakeEchoDriver to finish and record assistant message on TaskState.
    let mut got_assistant_reply = false;
    let mut last_detail = Value::Null;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        let detail = controller
            .get_task_detail(None, &project_id, &task_id)
            .await
            .expect("get task detail");
        if let Some(msgs) = detail["detail"]["state"]["messages"].as_array()
            && msgs.iter().any(|m| {
                m["role"].as_str() == Some("assistant")
                    && m["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Echo reply for prompt")
            })
        {
            got_assistant_reply = true;
            break;
        }
        last_detail = detail;
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(
        got_assistant_reply,
        "expected deterministic FakeEchoDriver assistant reply persisted on task; last_detail={last_detail}"
    );

    // Verify 60Hz stream coalescer pushes deltas into StreamStateReducer.
    controller.stream_handle().push(StreamEvent::RunStarted {
        run: LiveRunInfo {
            id: "run-coalesce-1".to_string(),
            project_id: Some(project_id.clone()),
            task_id: Some(task_id.clone()),
            action: "turn".to_string(),
            harness: "codex".to_string(),
            model: "gpt-5-test".to_string(),
            effective_model: None,
            status: "running".to_string(),
            started_at: 1_000,
            ended_at: None,
        },
        at: 1_000,
    });
    controller.stream_handle().push(StreamEvent::RunDelta {
        run_id: "run-coalesce-1".to_string(),
        kind: DeltaKind::Text,
        text: "Chunk A ".to_string(),
        at: 1_001,
    });
    controller.stream_handle().push(StreamEvent::RunDelta {
        run_id: "run-coalesce-1".to_string(),
        kind: DeltaKind::Text,
        text: "Chunk B".to_string(),
        at: 1_002,
    });
    let flush = controller
        .stream_handle()
        .flush_now()
        .await
        .expect("flush 60Hz coalescer");
    assert_eq!(flush.coalesced_count, 1);
    {
        let reducer = controller.stream_reducer().read().unwrap();
        assert_eq!(
            reducer.delta_for_run("run-coalesce-1").unwrap().text,
            "Chunk A Chunk B"
        );
    }

    // Make a real file edit in the task worktree -> verify Diff -> Checks -> Delivery Merge!
    let detail_now = controller
        .get_task_detail(None, &project_id, &task_id)
        .await
        .expect("task detail for worktree path");
    let worktree_path = detail_now["detail"]["state"]["worktree"]["path"]
        .as_str()
        .expect("task worktree path");
    std::fs::write(
        Path::new(worktree_path).join("app.txt"),
        "initial line\nadded by desktop gpui parity test\n",
    )
    .unwrap();

    let diff = controller
        .get_task_diff(None, &project_id, &task_id)
        .await
        .expect("get task diff");
    let diff_str = serde_json::to_string(&diff).unwrap();
    assert!(
        diff_str.contains("app.txt"),
        "expected modified app.txt in task diff: {diff_str}"
    );

    let checks = controller
        .run_checks(None, &project_id, &task_id, None)
        .await
        .expect("run checks");
    let checks_str = serde_json::to_string(&checks).unwrap();
    assert!(
        checks_str.contains("smoke"),
        "expected smoke check result: {checks_str}"
    );

    let merge_res = controller
        .deliver_squash_merge(
            None,
            &project_id,
            &task_id,
            Some("feat: wave 5a desktop core parity"),
        )
        .await
        .expect("deliver squash merge");
    assert!(merge_res.is_object());

    // Confirm merged content landed on main repo!
    let main_content = std::fs::read_to_string(repo_dir.join("app.txt")).unwrap();
    assert!(main_content.contains("added by desktop gpui parity test"));

    // Close & reopen task + remove diff comment + clear draft + clean shutdown.
    controller
        .close_task(None, &project_id, &task_id, false)
        .await
        .expect("close task");
    controller
        .reopen_task(None, &project_id, &task_id)
        .await
        .expect("reopen task");
    assert!(controller.remove_diff_comment(None, &project_id, &task_id, &comment.id));
    controller
        .clear_draft(None, &project_id, &task_id)
        .expect("clear draft");
    assert!(
        controller
            .load_draft(None, &project_id, &task_id)
            .unwrap()
            .is_empty()
    );

    let _detail_val: Value = controller
        .get_task_detail(None, &project_id, &task_id)
        .await
        .expect("final task detail");

    controller.shutdown().await;
}

#[tokio::test]
async fn controller_settings_mcp_feishu_automations_and_profiles_crud() {
    let (_tmp, _repo_dir, controller, _project_id) = start_test_controller_with_git_repo().await;

    // App Preferences + zero-hop sync to local Hub.
    let prefs_res = controller
        .update_app_preferences(UpdateAppPreferencesInput {
            notifications_enabled: Some(true),
            output_language: Some("en".to_string()),
            ..Default::default()
        })
        .await
        .expect("update app preferences");
    assert_eq!(prefs_res.preferences.output_language, "en");
    assert_eq!(prefs_res.sync.synced_count, 1);

    // MCP server CRUD synced to local Hub.
    let mcp_up = controller
        .upsert_mcp_server(UpsertDesktopMcpServerInput {
            id: "demo-mcp".to_string(),
            name: "Demo MCP".to_string(),
            transport: "stdio".to_string(),
            enabled: true,
            command: Some("echo".to_string()),
            args: vec!["hello".to_string()],
            cwd: None,
            env: Default::default(),
            remove_env_keys: Vec::new(),
            url: None,
            headers: Default::default(),
            remove_header_keys: Vec::new(),
            scope: Some("all".to_string()),
            target_profile_ids: Vec::new(),
        })
        .await
        .expect("upsert mcp");
    assert_eq!(mcp_up.servers.len(), 1);
    assert_eq!(mcp_up.servers[0].id, "demo-mcp");
    let mcp_del = controller
        .delete_mcp_server("demo-mcp")
        .await
        .expect("delete mcp");
    assert!(mcp_del.servers.is_empty());

    // Native in-process FeishuChannelManager settings view.
    let feishu = controller.get_feishu_settings();
    assert!(!feishu.enabled);

    // Native in-process AutomationService endpoint.
    let autos = controller
        .list_automations(None)
        .await
        .expect("list automations");
    assert!(autos["rules"].is_array());

    // Profile CRUD with MemorySecretStore password storage.
    let added = controller
        .save_profile(SaveProfileInput {
            id: None,
            name: "Remote Lab".to_string(),
            url: "http://192.168.1.99:4318".to_string(),
            password: Some("remote-pass-42".to_string()),
            clear_password: None,
            activate: Some(false),
            kind: Some(HubProfileKind::ManualUrl),
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: Some(false),
            include_in_workspace: Some(false),
        })
        .await
        .expect("save remote profile");
    assert!(added.has_password);
    assert_eq!(controller.list_profiles().len(), 2);
    let after_del = controller
        .delete_profile(&added.id)
        .await
        .expect("delete remote profile");
    assert_eq!(after_del.len(), 1);

    controller.shutdown().await;
}

#[tokio::test]
async fn controller_global_search_deeplink_routing_and_tray_navigation() {
    let (_tmp, _repo_dir, controller, project_id) = start_test_controller_with_git_repo().await;

    let created = controller
        .create_task(
            None,
            &project_id,
            CreateTaskRequest {
                title: Some("Searchable Deeplink Target".to_string()),
                use_worktree: Some(false),
                ..Default::default()
            },
        )
        .await
        .expect("create task");
    let task_id = created["detail"]["state"]["id"]
        .as_str()
        .expect("task id")
        .to_string();

    // Global Search finds our task.
    let search_hits = controller.search_global("Searchable Deeplink");
    assert!(
        search_hits
            .iter()
            .any(|h| h.kind == "task" && h.task_id.as_deref() == Some(task_id.as_str())),
        "expected search_global to match task, got {search_hits:?}"
    );

    // Deep-link routing: valid bound local runtime navigates straight to TaskWorkspace.
    controller.open_settings(SettingsSection::Mcp);
    assert_eq!(
        controller.ui_snapshot().navigation.active_view,
        ActiveView::Settings
    );

    let valid_dl = format!(
        "mangosteen://open?runtime={}&project={}&task={}",
        controller.local_runtime_id(),
        project_id,
        task_id
    );
    let res = controller
        .route_deeplink(&valid_dl)
        .expect("parse valid deeplink");
    assert!(matches!(res, DeepLinkResolution::OpenDirect { .. }));
    let nav_after_dl = controller.ui_snapshot().navigation;
    assert_eq!(nav_after_dl.active_view, ActiveView::TaskWorkspace);
    assert_eq!(
        nav_after_dl.selected_project_id.as_deref(),
        Some(project_id.as_str())
    );
    assert_eq!(
        nav_after_dl.selected_task_id.as_deref(),
        Some(task_id.as_str())
    );

    // Unknown runtime deep link returns to WorkspaceHome with an actionable notice.
    let unknown_dl = "mangosteen://open?runtime=99999999-9999-4999-8999-999999999999&project=demo";
    let res_unknown = controller
        .route_deeplink(unknown_dl)
        .expect("parse unknown runtime deeplink");
    assert!(matches!(
        res_unknown,
        DeepLinkResolution::ReturnToOverview(_)
    ));
    assert_eq!(
        controller.ui_snapshot().navigation.active_view,
        ActiveView::WorkspaceHome
    );
    let notice = controller
        .take_deeplink_notice()
        .expect("pending deeplink notice");
    assert_eq!(notice.kind, "unknown_runtime");
    assert!(controller.take_deeplink_notice().is_none());

    // Navigation & Tray actions.
    controller.set_right_panel_tab(RightPanelTab::SandboxPreview);
    assert!(controller.ui_snapshot().navigation.right_panel_open);
    assert_eq!(
        controller.ui_snapshot().navigation.right_panel_tab,
        RightPanelTab::SandboxPreview
    );
    controller.toggle_right_panel_tab(RightPanelTab::SandboxPreview);
    assert!(!controller.ui_snapshot().navigation.right_panel_open);
    controller.set_task_filter(TaskFilter::Closed);
    assert_eq!(
        controller.ui_snapshot().navigation.task_filter,
        TaskFilter::Closed
    );
    controller.handle_tray_action(TrayAction::OpenConnections);
    assert_eq!(
        controller.ui_snapshot().navigation.active_view,
        ActiveView::Settings
    );
    assert_eq!(
        controller.ui_snapshot().navigation.settings_section,
        SettingsSection::Connections
    );

    controller.shutdown().await;
}

/// Minimal non-Tokio executor simulating GPUI's `smol` main/background executor
/// (zero ambient Tokio reactor on the calling thread).
fn block_on_non_tokio<F: std::future::Future>(fut: F) -> F::Output {
    use std::pin::pin;
    use std::task::{Context, Poll, Wake, Waker};

    struct ThreadWaker(std::thread::Thread);
    impl Wake for ThreadWaker {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
        fn wake_by_ref(self: &Arc<Self>) {
            self.0.unpark();
        }
    }

    let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));
    let mut cx = Context::from_waker(&waker);
    let mut fut = pin!(fut);
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(out) => return out,
            Poll::Pending => std::thread::park(),
        }
    }
}

#[test]
fn controller_async_methods_are_non_tokio_executor_safe_and_stop_watchers_on_unjoin_save() {
    // Runs on a plain OS test thread with NO ambient Tokio runtime (matches GPUI `smol` `cx.spawn`).
    block_on_non_tokio(async {
        let (_tmp, _repo_dir, controller, project_id) = start_test_controller_with_git_repo().await;

        let created = controller
            .create_task(
                None,
                &project_id,
                CreateTaskRequest {
                    title: Some("Non-Tokio Executor Safe Task".to_string()),
                    use_worktree: Some(false),
                    ..Default::default()
                },
            )
            .await
            .expect("create_task from non-Tokio executor");
        let task_id = created["detail"]["state"]["id"]
            .as_str()
            .expect("task id")
            .to_string();

        let listed = controller
            .list_tasks(None, &project_id)
            .await
            .expect("list_tasks from non-Tokio executor");
        assert!(listed["items"].is_array());

        let detail = controller
            .get_task_detail(None, &project_id, &task_id)
            .await
            .expect("get_task_detail from non-Tokio executor");
        assert!(detail["detail"].is_object());

        let diff = controller
            .get_task_diff(None, &project_id, &task_id)
            .await
            .expect("get_task_diff from non-Tokio executor");
        assert!(diff.is_object());

        let prefs = controller
            .update_app_preferences(UpdateAppPreferencesInput {
                output_language: Some("zh-CN".to_string()),
                ..Default::default()
            })
            .await
            .expect("update_app_preferences from non-Tokio executor");
        assert_eq!(prefs.preferences.output_language, "zh-CN");

        let mcp = controller
            .upsert_mcp_server(UpsertDesktopMcpServerInput {
                id: "smol-safe-mcp".to_string(),
                name: "Smol Safe MCP".to_string(),
                transport: "stdio".to_string(),
                enabled: true,
                command: Some("echo".to_string()),
                args: Vec::new(),
                cwd: None,
                env: Default::default(),
                remove_env_keys: Vec::new(),
                url: None,
                headers: Default::default(),
                remove_header_keys: Vec::new(),
                scope: Some("all".to_string()),
                target_profile_ids: Vec::new(),
            })
            .await
            .expect("upsert_mcp_server from non-Tokio executor");
        assert_eq!(mcp.servers.len(), 1);
        controller
            .delete_mcp_server("smol-safe-mcp")
            .await
            .expect("delete_mcp_server from non-Tokio executor");

        let feishu = controller
            .update_feishu_settings(mgs_hub::channels::FeishuSettingsUpdate {
                enabled: Some(false),
                ..Default::default()
            })
            .await
            .expect("update_feishu_settings from non-Tokio executor");
        assert!(!feishu.enabled);

        // Regression check #2: flipping `include_in_workspace` true -> false via `save_profile`
        // must stop the profile's watcher and reset its connection status to Idle.
        let joined = controller
            .save_profile(SaveProfileInput {
                id: Some("remote-edit-test".to_string()),
                name: "Remote Editable".to_string(),
                url: "http://127.0.0.1:1".to_string(),
                password: None,
                clear_password: None,
                activate: Some(false),
                kind: Some(HubProfileKind::ManualUrl),
                wsl_distro: None,
                ssh_target: None,
                ssh_remote_port: None,
                use_ssh_tunnel: Some(false),
                include_in_workspace: Some(true),
            })
            .await
            .expect("save joined remote profile from non-Tokio executor");
        assert!(joined.include_in_workspace);
        assert!(
            controller
                .registry()
                .get_meta(&joined.id)
                .is_some_and(|m| m.has_active_watcher),
            "expected active watcher after joining remote profile"
        );

        let unjoined = controller
            .save_profile(SaveProfileInput {
                id: Some(joined.id.clone()),
                name: "Remote Editable".to_string(),
                url: "http://127.0.0.1:1".to_string(),
                password: None,
                clear_password: None,
                activate: Some(false),
                kind: Some(HubProfileKind::ManualUrl),
                wsl_distro: None,
                ssh_target: None,
                ssh_remote_port: None,
                use_ssh_tunnel: Some(false),
                include_in_workspace: Some(false),
            })
            .await
            .expect("save unjoined remote profile");
        assert!(!unjoined.include_in_workspace);
        let meta_after = controller
            .registry()
            .get_meta(&joined.id)
            .expect("registry entry exists");
        assert!(
            !meta_after.has_active_watcher,
            "watcher must stop when save_profile flips include_in_workspace to false"
        );
        assert_eq!(meta_after.status, ConnectionStatus::Idle);

        controller.shutdown().await;
    });
}
