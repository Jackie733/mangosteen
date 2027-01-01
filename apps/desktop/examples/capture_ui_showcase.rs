//! Real Metal/WGPU offscreen UI screenshot showcase generator for `mgs-desktop`.
//!
//! Renders the real `MangosteenDesktopApp`, `QuickBarWindow`, and `TrayPopoverWindow`
//! across all core pages, overlays, and Plum Light / Plum Dark themes into PNG files.
//!
//! Usage:
//! `cargo run -p mgs-desktop --features ui-capture --example capture_ui_showcase -- <out_dir>`

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use gpui_kit::assets::AllAssets;
use gpui_kit::driver::Session;
use gpui_kit::{
    AnyWindowHandle, AppContext as _, Bounds, HeadlessAppContext, WindowBounds, WindowOptions, px,
    size,
};
use mgs_desktop::platform::MemorySecretStore;
use mgs_desktop::state::{
    CreateTaskRequest, DesktopAppController, DesktopControllerOptions, DesktopStateGlobal,
    PreviewContextKind, RightPanelTab, SettingsSection,
};
use mgs_desktop::theme::{MangosteenThemeMode, MotionPreference, apply_mangosteen_theme};
use mgs_desktop::views::shell::{MangosteenDesktopApp, QuickBarWindow, TrayPopoverWindow};
use mgs_hub::drivers::registry::RunDriverRegistry;
use mgs_hub::drivers::types::{
    DeltaChannel, DriverAttachOptions, DriverResolveContext, DriverRunResult, DriverSpawn,
    HarnessRunDriver, RunDriverId, RunDriverSession,
};
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::types::{DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, HarnessInfo};
use mgs_protocol::runs::{
    AgentAction, ElicitationField, ElicitationFieldKind, ElicitationOption, PendingElicitationItem,
};
use mgs_protocol::{DriverCapabilities, HarnessId, ReasoningEffort, RunBillingMode, SteerMode};
use serde_json::Value;

struct ShowcaseDriver;

impl HarnessRunDriver for ShowcaseDriver {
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
        Ok(DriverSpawn {
            command: "true".to_string(),
            args: Vec::new(),
            display_command: "true".to_string(),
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
        let reply = r#"## 原生 Apple Studio Paper 视觉重构总结

已完成 `apps/desktop-gpui` 的核心壳体与原生组件精修，整体材质层级与苹果桌面规范对齐：

1. **原生毛玻璃全高侧栏**：macOS 开启 `WindowBackgroundAppearance::Blurred`，红黄绿交通灯内嵌至侧栏 `48px` 顶缘，右侧 `Joined Paper Card` 延展至完整高度。
2. **消除双层嵌套边框**：为浮动 Composer 与 `⌘K` Spotlight 命令面板的输入控件显式关闭 `.appearance(false).bordered(false)`。
3. **可拖拽分栏与原生设置**：左右栏均已切换为 `h_resizable`，设置页重构为 Apple Inset Grouped 分组行 + 原生 `Switch`。

```rust
Textarea::new(&self.textarea)
    .appearance(false)
    .bordered(false)
```

> 所有 38 项核心与视图回归测试均已通过，零编译警告。"#
            .to_string();
        let reply_tail = reply.clone();
        let on_delta = Arc::clone(&options.on_delta);
        let on_reply_text = Arc::clone(&options.on_reply_text);
        let on_session_id = Arc::clone(&options.on_session_id);

        let done = Box::pin(async move {
            let _ = child.wait().await;
            on_session_id("sess-showcase-01");
            on_delta(DeltaChannel::Text, &reply);
            on_reply_text(&reply);
            DriverRunResult {
                exit_code: Some(0),
                session_id: Some("sess-showcase-01".to_string()),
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
            Arc::new(move || reply_tail.clone()),
            None,
        )
    }
}

fn init_demo_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Mangosteen")
            .env("GIT_AUTHOR_EMAIL", "dev@mangosteen.local")
            .env("GIT_COMMITTER_NAME", "Mangosteen")
            .env("GIT_COMMITTER_EMAIL", "dev@mangosteen.local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("git");
        assert!(status.success(), "git {args:?} failed");
    };
    std::fs::create_dir_all(dir.join("src")).unwrap();
    run(&["init", "-b", "main"]);
    std::fs::write(
        dir.join("src/window_chrome.rs"),
        "pub fn main_window_options() -> WindowOptions {\n    // legacy opaque window\n    WindowOptions::default()\n}\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("src/composer.rs"),
        "pub fn render_composer() {\n    Textarea::new(&state)\n}\n",
    )
    .unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial baseline"]);
}

fn build_demo_executor(hub_dir: &Path) -> HubExecutor {
    let harness = HarnessInfo {
        id: HarnessId::Codex,
        label: "Codex".to_string(),
        subscription: "pro".to_string(),
        installed: true,
        executable: Some("codex".to_string()),
        models: vec![
            DiscoveredModel {
                id: "claude-sonnet-4".to_string(),
                label: Some("Claude Sonnet 4".to_string()),
                provider: Some("anthropic".to_string()),
                tier: DiscoveredModelTier::Balanced,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: Some(vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ]),
                default_effort: Some(ReasoningEffort::Medium),
                intelligence: None,
                cost: None,
                context_window: Some(200_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(100),
                effort_locked: None,
                effort_variants: None,
            },
            DiscoveredModel {
                id: "gpt-5.2-codex".to_string(),
                label: Some("GPT-5.2 Codex".to_string()),
                provider: Some("openai".to_string()),
                tier: DiscoveredModelTier::Balanced,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: Some(vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                    ReasoningEffort::Xhigh,
                ]),
                default_effort: Some(ReasoningEffort::High),
                intelligence: None,
                cost: None,
                context_window: Some(256_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(90),
                effort_locked: None,
                effort_variants: None,
            },
            DiscoveredModel {
                id: "deepseek-r1".to_string(),
                label: Some("DeepSeek R1".to_string()),
                provider: Some("deepseek".to_string()),
                tier: DiscoveredModelTier::Balanced,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: Some(vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ]),
                default_effort: Some(ReasoningEffort::High),
                intelligence: None,
                cost: None,
                context_window: Some(128_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(80),
                effort_locked: None,
                effort_variants: None,
            },
        ],
        default_model: Some("claude-sonnet-4".to_string()),
        detected_at: 1_767_000_000_000,
        note: None,
        billing_mode: Some(RunBillingMode::Subscription),
        slash_commands: Some(Vec::new()),
    };
    let agy_harness = HarnessInfo {
        id: HarnessId::Agy,
        label: "Antigravity".to_string(),
        subscription: "pro".to_string(),
        installed: true,
        executable: Some("agy".to_string()),
        models: vec![
            DiscoveredModel {
                id: "gemini-2.5-pro".to_string(),
                label: Some("Gemini 2.5 Pro".to_string()),
                provider: Some("google".to_string()),
                tier: DiscoveredModelTier::Balanced,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: Some(vec![
                    ReasoningEffort::Low,
                    ReasoningEffort::Medium,
                    ReasoningEffort::High,
                ]),
                default_effort: Some(ReasoningEffort::Medium),
                intelligence: None,
                cost: None,
                context_window: Some(1_000_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(100),
                effort_locked: None,
                effort_variants: None,
            },
            DiscoveredModel {
                id: "qwen3-coder".to_string(),
                label: Some("Qwen3 Coder".to_string()),
                provider: Some("qwen".to_string()),
                tier: DiscoveredModelTier::Fast,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: Some(vec![ReasoningEffort::Low, ReasoningEffort::Medium]),
                default_effort: Some(ReasoningEffort::Medium),
                intelligence: None,
                cost: None,
                context_window: Some(256_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(75),
                effort_locked: None,
                effort_variants: None,
            },
        ],
        default_model: Some("gemini-2.5-pro".to_string()),
        detected_at: 1_767_000_000_000,
        note: None,
        billing_mode: Some(RunBillingMode::Subscription),
        slash_commands: Some(Vec::new()),
    };
    let all_harnesses = vec![harness, agy_harness];
    let harnesses_probe = all_harnesses.clone();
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
        initial_harnesses: Some(all_harnesses),
        harness_probe: Some(Arc::new(move || {
            let list = harnesses_probe.clone();
            Box::pin(async move { list })
        })),
        driver_registry: Some(RunDriverRegistry::new(vec![Arc::new(ShowcaseDriver)])),
        ..Default::default()
    })
}

fn snap(session: &mut Session, cx: &mut HeadlessAppContext, out_dir: &Path, name: &str) {
    // Allow async detail fetches & UI watch tasks a brief window to settle.
    for _ in 0..8 {
        std::thread::sleep(Duration::from_millis(35));
        cx.run_until_parked();
    }
    let path = out_dir.join(name);
    let cmd = format!("screenshot '{}'", path.display());
    let reply_raw = cx
        .update(|cx| session.execute(&cmd, cx))
        .expect("screenshot command reply");
    let reply: Value = serde_json::from_str(&reply_raw).unwrap();
    assert_eq!(reply["ok"], true, "screenshot {name} failed: {reply}");
    println!(
        "Captured {:36} ({}x{} @{}x)",
        name, reply["width"], reply["height"], reply["scale"]
    );
}

fn main() {
    let out_dir = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("target/ui-showcase"));
    std::fs::create_dir_all(&out_dir).expect("create output dir");

    let tmp = tempfile::TempDir::new().expect("tempdir");
    let config_dir = tmp.path().join("config");
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("mangosteen-workbench");
    let repo2_dir = tmp.path().join("ios-companion");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_demo_git_repo(&repo_dir);
    init_demo_git_repo(&repo2_dir);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let (controller, project_id, primary_task_id) = rt.block_on(async {
        let executor = build_demo_executor(&hub_dir);
        let ctrl = DesktopAppController::start(DesktopControllerOptions {
            config_dir,
            hub_dir: Some(hub_dir),
            default_root: repo_dir.clone(),
            in_memory_cache: true,
            secret_store: Some(Arc::new(MemorySecretStore::new())),
            executor: Some(executor),
            start_remote_watchers: false,
            start_feishu: false,
            start_automations: false,
            ..Default::default()
        })
        .await
        .expect("controller");

        let proj = ctrl
            .register_project(
                None,
                repo_dir.to_string_lossy().as_ref(),
                Some("workbench"),
                true,
            )
            .await
            .expect("register project 1");
        let project_id = proj["project"]["id"]
            .as_str()
            .or_else(|| proj["id"].as_str())
            .expect("project id")
            .to_string();

        let _ = ctrl
            .register_project(
                None,
                repo2_dir.to_string_lossy().as_ref(),
                Some("ios-companion"),
                true,
            )
            .await;

        // Create 3 realistic tasks for rich sidebar density
        let t1 = ctrl
            .create_task(
                None,
                &project_id,
                CreateTaskRequest {
                    title: Some("优化 GPUI 原生桌面端视觉体系".to_string()),
                    prompt: Some(
                        "请按照 Apple Studio Paper 规范优化 Rust GPUI 桌面端的侧栏毛玻璃、无边框 Composer 与分组设置页。"
                            .to_string(),
                    ),
                    use_worktree: Some(true),
                    branch_mode: Some("spawn".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect("create task 1");
        let t1_id = t1["detail"]["state"]["id"]
            .as_str()
            .or_else(|| t1["task"]["id"].as_str())
            .or_else(|| t1["id"].as_str())
            .expect("task 1 id")
            .to_string();

        let _ = ctrl
            .create_task(
                None,
                &project_id,
                CreateTaskRequest {
                    title: Some("修复 macOS 无边框毛玻璃阴影与圆角".to_string()),
                    prompt: Some("检查 NSWindow 圆角与阴影绘制。".to_string()),
                    use_worktree: Some(true),
                    ..Default::default()
                },
            )
            .await;

        let _ = ctrl
            .create_task(
                None,
                &project_id,
                CreateTaskRequest {
                    title: Some("拆分 Diff 审查与 PTY 终端双视图".to_string()),
                    prompt: Some("支持在检查器内并行调试 Diff 与终端。".to_string()),
                    use_worktree: Some(true),
                    ..Default::default()
                },
            )
            .await;

        // Wait briefly for the mock echo run to finish & persist assistant markdown reply
        tokio::time::sleep(Duration::from_millis(450)).await;

        // Create real modified files inside task 1's worktree so TaskDiffView renders a real diff!
        if let Ok(detail) = ctrl.get_task_detail(None, &project_id, &t1_id).await {
            let wt_path = detail["detail"]["state"]["worktree"]["path"]
                .as_str()
                .or_else(|| detail["state"]["worktree"]["path"].as_str());
            if let Some(wt) = wt_path {
                let wt_dir = Path::new(wt);
                let _ = std::fs::write(
                    wt_dir.join("src/window_chrome.rs"),
                    "pub fn main_window_options() -> WindowOptions {\n    WindowOptions {\n        window_background: WindowBackgroundAppearance::Blurred,\n        titlebar: Some(TitlebarOptions {\n            appears_transparent: true,\n            traffic_light_position: Some(point(px(16.0), px(18.0))),\n            ..Default::default()\n        }),\n        ..Default::default()\n    }\n}\n",
                );
                let _ = std::fs::write(
                    wt_dir.join("src/composer.rs"),
                    "pub fn render_composer() {\n    Textarea::new(&state)\n        .appearance(false)\n        .bordered(false)\n}\n",
                );
            }
        }

        let _ = ctrl.refresh_local_snapshot().await;
        (Arc::new(ctrl), project_id, t1_id)
    });

    // Boot real macOS Metal offscreen GPUI HeadlessAppContext
    let mut cx = HeadlessAppContext::with_platform(
        gpui_kit::platform::current_platform(true).text_system(),
        Arc::new(AllAssets),
        gpui_kit::platform::current_headless_renderer,
    );
    cx.update(|cx| {
        gpui_kit::init(cx);
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
        cx.set_global(DesktopStateGlobal::new(controller.as_ref().clone()));
    });

    let ctrl_main = Arc::clone(&controller);
    let opening = cx.update(|cx| {
        gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Default::default(),
                    size: size(px(1360.0), px(860.0)),
                })),
                focus: false,
                show: false,
                ..Default::default()
            },
            cx,
            |window, cx| cx.new(|cx| MangosteenDesktopApp::new(ctrl_main, None, window, cx)),
        )
    });
    cx.run_until_parked();
    let main_handle: AnyWindowHandle = cx
        .update(|cx| cx.windows().last().copied())
        .expect("main window");
    drop(opening);

    let mut session = Session::new();
    session.add_window(main_handle);

    // 1. Workspace Home — Plum Light
    controller.open_workspace_home();
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "01_workspace_home_light.png",
    );

    // 2. Workspace Home — Plum Dark
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "02_workspace_home_dark.png",
    );

    // 3. Task Workspace + Diff Inspector — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.select_task(
        Some(controller.local_profile_id().to_string()),
        Some(project_id.clone()),
        Some(primary_task_id.clone()),
    );
    controller.set_right_panel_open(true);
    controller.set_right_panel_tab(RightPanelTab::Diff);
    snap(&mut session, &mut cx, &out_dir, "03_chat_diff_light.png");

    // 4. Task Workspace + Diff Inspector — Plum Dark
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    snap(&mut session, &mut cx, &out_dir, "04_chat_diff_dark.png");

    // 5. Task Workspace + Elicitation Approval Card + Checks Inspector — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.set_right_panel_tab(RightPanelTab::Checks);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if let Ok(mut reducer) = controller.stream_reducer().write() {
        reducer.pending_elicitations.push(PendingElicitationItem {
            elicitation_id: "elicit-showcase-1".to_string(),
            run_id: "run-showcase-1".to_string(),
            root: repo_dir.to_string_lossy().to_string(),
            project_id: Some(project_id.clone()),
            task_id: primary_task_id.clone(),
            action: AgentAction::Turn,
            harness: "codex".to_string(),
            tool_call_id: None,
            mode: None,
            source: None,
            url: None,
            server_name: Some("架构方案确认".to_string()),
            message: "侧栏顶部的窗口控制区希望采用哪种 macOS 布局方案？".to_string(),
            fields: vec![ElicitationField {
                key: "layout_style".to_string(),
                kind: ElicitationFieldKind::SingleSelect,
                header: Some("窗口布局".to_string()),
                title: "选择桌面壳体风格".to_string(),
                description: Some("该决定影响主舞台垂直阅读高度及毛玻璃覆盖范围。".to_string()),
                required: true,
                options: Some(vec![
                    ElicitationOption {
                        value: "studio".to_string(),
                        label: "全高毛玻璃侧栏（Apple Studio Paper）".to_string(),
                        description: Some(
                            "交通灯融入侧栏顶缘，右侧纸卡延展至顶部，多出 34px 阅读空间"
                                .to_string(),
                        ),
                        recommended: Some(true),
                    },
                    ElicitationOption {
                        value: "classic".to_string(),
                        label: "保留独立 40px 全局顶栏".to_string(),
                        description: Some("与旧版 React 桌面壳体保持保守一致".to_string()),
                        recommended: Some(false),
                    },
                ]),
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                secret: None,
                format: None,
                min_length: None,
                max_length: None,
                min_items: None,
                max_items: None,
                minimum: None,
                maximum: None,
                integer: None,
            }],
            requested_at: now_ms,
        });
    }
    // Bump UI revision by toggling filter back and forth or re-selecting tab
    controller.set_right_panel_tab(RightPanelTab::Checks);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "05_chat_elicitation_light.png",
    );

    // Clear elicitation & switch to Audit/Context tab — Plum Dark
    if let Ok(mut reducer) = controller.stream_reducer().write() {
        reducer.pending_elicitations.clear();
    }
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    controller.set_right_panel_tab(RightPanelTab::Context);
    snap(&mut session, &mut cx, &out_dir, "06_chat_audit_dark.png");

    // 7. Global Search Command Palette (⌘K) — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.set_search_dialog_open(true);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "07_global_search_light.png",
    );
    controller.set_search_dialog_open(false);

    // 8. Apple Grouped Settings (General) — Plum Light
    controller.open_settings(SettingsSection::General);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "08_settings_general_light.png",
    );

    // 9. Apple Grouped Settings (General) — Plum Dark
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "09_settings_general_dark.png",
    );

    // 10. Apple Grouped Settings (Feishu) — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.open_settings(SettingsSection::Channels);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "10_settings_feishu_light.png",
    );

    // 10b-10f. Remaining Settings tabs (Connections, Models Dark, MCP, Nodes, MobileExport)
    controller.open_settings(SettingsSection::Connections);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "18_settings_connections_light.png",
    );

    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx);
    });
    controller.open_settings(SettingsSection::Models);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "19_settings_models_dark.png",
    );

    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.open_settings(SettingsSection::Mcp);
    snap(&mut session, &mut cx, &out_dir, "20_settings_mcp_light.png");

    controller.open_settings(SettingsSection::Nodes);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "21_settings_nodes_light.png",
    );

    controller.open_settings(SettingsSection::MobileExport);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "22_settings_mobile_light.png",
    );

    // 11. Automations View (with editor open to verify standard 32px controls) — Plum Light
    controller.open_automations();
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(30));
        cx.run_until_parked();
    }
    // Click "新建自动化" button at top-right of the 860px centered column
    let _ = cx.update(|cx| session.execute("click 1170 84", cx));
    snap(&mut session, &mut cx, &out_dir, "11_automations_light.png");

    // 23. Inspector Terminal Tab — Plum Dark
    controller.select_task(
        Some(controller.local_profile_id().to_string()),
        Some(project_id.clone()),
        Some(primary_task_id.clone()),
    );
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx);
    });
    controller.set_right_panel_open(true);
    controller.set_right_panel_tab(RightPanelTab::Terminal);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "23_inspector_terminal_dark.png",
    );

    // 24. Delivery Root Overlay Modal — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.set_right_panel_tab(RightPanelTab::Diff);
    controller.request_code_dialog("deliver");
    for _ in 0..6 {
        std::thread::sleep(Duration::from_millis(35));
        cx.run_until_parked();
    }
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "24_modal_delivery_light.png",
    );
    let _ = cx.update(|cx| session.execute("click 120 400", cx));
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(25));
        cx.run_until_parked();
    }

    // 25. Rewind Root Overlay Modal — Plum Dark
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx);
    });
    controller.request_code_dialog("rewind");
    for _ in 0..6 {
        std::thread::sleep(Duration::from_millis(35));
        cx.run_until_parked();
    }
    snap(&mut session, &mut cx, &out_dir, "25_modal_rewind_dark.png");
    let _ = cx.update(|cx| session.execute("click 120 400", cx));
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(25));
        cx.run_until_parked();
    }

    // 26. Handoff Root Overlay Modal — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.request_code_dialog("handoff");
    for _ in 0..6 {
        std::thread::sleep(Duration::from_millis(35));
        cx.run_until_parked();
    }
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "26_modal_handoff_light.png",
    );
    let _ = cx.update(|cx| session.execute("click 120 400", cx));
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(25));
        cx.run_until_parked();
    }

    // 27. Inspector Live Preview — Idle Launch Card (Plum Light)
    std::fs::write(
        repo_dir.join("index.html"),
        "<!doctype html><html><body><h1>Mangosteen Workbench</h1></body></html>\n",
    )
    .unwrap();
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.open_live_preview_tab();
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "27_inspector_live_preview_idle_light.png",
    );

    // 28 & 29. Inspector Live Preview — Running Dev Server + Composer Element/Error Context Chips (Dark & Light)
    let _ = rt.block_on(controller.start_task_preview(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
        Some("python3 -m http.server $PORT --bind 127.0.0.1".to_string()),
        true,
    ));
    let _ = controller.add_preview_context(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
        PreviewContextKind::Element,
        "button.primary-cta · \"提交更改\"",
        "- Selector: `button.primary-cta`\n- Tag: `<button>` · `.primary-cta`\n- Box: `128×36 px` (viewport `1280px`)",
        Some("http://127.0.0.1:5173/settings".to_string()),
    );
    let _ = controller.add_preview_context(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
        PreviewContextKind::ConsoleError,
        "2 条页面报错 · TypeError: Cannot read properties of undefined",
        "- [错误] TypeError: Cannot read properties of undefined (app.tsx:42)",
        Some("http://127.0.0.1:5173/settings".to_string()),
    );
    controller.open_live_preview_tab();
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx);
    });
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "28_inspector_live_preview_running_dark.png",
    );

    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "29_inspector_live_preview_running_light.png",
    );

    controller.clear_preview_contexts(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
    );
    let _ = rt.block_on(controller.stop_task_preview(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
    ));

    // 14. Sidebar Collapsed + Task Workspace — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    controller.select_task(
        Some(controller.local_profile_id().to_string()),
        Some(project_id.clone()),
        Some(primary_task_id.clone()),
    );
    controller.set_right_panel_open(false);
    controller.set_sidebar_open(false);
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "14_sidebar_collapsed_light.png",
    );
    controller.set_sidebar_open(true);

    // 15. Antigravity-style Model Picker Popover (with multicolor product logos + uploaded attachment chip) — Plum Light
    let sample_att_path = tmp.path().join("design-spec.md");
    std::fs::write(&sample_att_path, "# Mangosteen Composer Spec\n").unwrap();
    if let Ok(uploaded) = rt.block_on(controller.upload_attachments(None, &[sample_att_path])) {
        let mut draft = controller
            .load_draft(
                Some(controller.local_profile_id()),
                &project_id,
                &primary_task_id,
            )
            .unwrap_or_default();
        draft.attachments = uploaded
            .into_iter()
            .filter_map(|m| serde_json::to_value(m).ok())
            .collect();
        let _ = controller.save_draft(
            Some(controller.local_profile_id()),
            &project_id,
            &primary_task_id,
            &draft,
        );
        // Trigger UI refresh so Composer hydrates the uploaded attachment chip
        controller.set_right_panel_open(false);
    }
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(30));
        cx.run_until_parked();
    }
    // 15. Unified Model + Thinking Depth Picker Popover (Light)
    let click_model_reply = cx.update(|cx| session.execute("click 555 812", cx));
    println!("click composer-model-picker -> {click_model_reply:?}");
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "15_composer_model_picker_light.png",
    );

    // 16. Unified Model + Thinking Depth Picker Popover (Plum Dark), then verify click-outside dismiss!
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "16_composer_model_picker_dark.png",
    );
    // Click outside the popup (in the chat reading stream area) -> must dismiss cleanly
    let click_out_reply = cx.update(|cx| session.execute("click 900 300", cx));
    println!("click outside popup -> {click_out_reply:?}");
    snap(
        &mut session,
        &mut cx,
        &out_dir,
        "17_composer_dismissed_dark.png",
    );
    let _ = controller.clear_draft(
        Some(controller.local_profile_id()),
        &project_id,
        &primary_task_id,
    );

    // 12. QuickBar Floating Window — Plum Dark
    controller.set_theme_mode(MangosteenThemeMode::Dark);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Dark, MotionPreference::Reduced, cx)
    });
    let ctrl_qb = Arc::clone(&controller);
    let qb_open = cx.update(|cx| {
        gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Default::default(),
                    size: size(px(640.0), px(380.0)),
                })),
                focus: false,
                show: false,
                ..Default::default()
            },
            cx,
            |window, cx| cx.new(|cx| QuickBarWindow::new(ctrl_qb, window, cx)),
        )
    });
    cx.run_until_parked();
    let qb_handle = cx
        .update(|cx| cx.windows().last().copied())
        .expect("quickbar");
    drop(qb_open);
    let mut qb_session = Session::new();
    qb_session.add_window(qb_handle);
    snap(&mut qb_session, &mut cx, &out_dir, "12_quickbar_dark.png");

    // 13. Tray Popover Window — Plum Light
    controller.set_theme_mode(MangosteenThemeMode::Light);
    cx.update(|cx| {
        apply_mangosteen_theme(MangosteenThemeMode::Light, MotionPreference::Reduced, cx);
    });
    let ctrl_tray = Arc::clone(&controller);
    let tray_open = cx.update(|cx| {
        gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Default::default(),
                    size: size(px(360.0), px(440.0)),
                })),
                focus: false,
                show: false,
                ..Default::default()
            },
            cx,
            |_window, cx| cx.new(|cx| TrayPopoverWindow::new(ctrl_tray, cx)),
        )
    });
    cx.run_until_parked();
    let tray_handle = cx.update(|cx| cx.windows().last().copied()).expect("tray");
    drop(tray_open);
    let mut tray_session = Session::new();
    tray_session.add_window(tray_handle);
    snap(
        &mut tray_session,
        &mut cx,
        &out_dir,
        "13_tray_popover_light.png",
    );

    rt.block_on(async {
        controller.shutdown().await;
    });
    println!("All 13 screenshots saved to {}", out_dir.display());
}
