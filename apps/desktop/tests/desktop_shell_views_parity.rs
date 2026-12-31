//! Headless viewmodel & parity tests for Phase 5 Wave 5B:
//! App Shell, Multi-Device Sidebar, OOB Onboarding, Right-Panel WebView Visibility Coordination,
//! GlobalSearch, Add/Edit Device, Mobile Export, SettingsCanvas, AutomationView, QuickBar & TrayPopover.
//!
//! Run with:
//! `cargo test -p mgs-desktop --no-default-features --test desktop_shell_views_parity`

use std::collections::HashSet;
use std::sync::Arc;

use mgs_client::app_settings::DesktopAppPreferencesView;
use mgs_client::events::{OobStateSnapshot, ProvisionLogEvent};
use mgs_client::profiles::HubProfileKind;
use mgs_client::provisioner::WslKeepaliveStatus;
use mgs_client::registry::{
    ConnectionStatus, DirectConnectionStatus, LocalServiceStatus, MobileExportStatus,
    WorkspaceInboxSnapshot, WorkspaceInboxTaskItem, WorkspaceProjectSummary, WorkspaceSnapshot,
    WorkspaceSourceSnapshot,
};
use mgs_hub::channels::{FeishuConfigSource, FeishuConnectionState, FeishuSettingsView};
use serde_json::json;

use mgs_desktop::platform::MemorySecretStore;
use mgs_desktop::state::{
    ActiveView, DesktopAppController, DesktopControllerOptions, DesktopUiSnapshot, HubProfileView,
    NavigationState, SettingsSection, TaskFilter,
};
use mgs_desktop::theme::{DensityTokens, MangosteenThemeMode, MotionPreference};
use mgs_desktop::views::settings::{
    AutomationActionKind, AutomationFormState, AutomationScheduleKind, FeishuSettingsForm,
    GeneralSettingsForm, McpServerFormState, McpTransportKind, MobileExportSettingsState,
    ModelsSettingsState, NodesSettingsState, SettingsCanvasState, SettingsTab,
    parse_automations_json,
};
use mgs_desktop::views::shell::{
    AddDeviceFormState, AddDeviceTab, CenterStageRoute, EditDeviceFormState, GlobalQuickAction,
    GlobalSearchEntry, GlobalSearchState, MAX_PROVISION_LOG_LINES, OobFlowState, OobPhase,
    OutboundRelayFormState, ProvisionLogBuffer, QuickBarViewModel, QuickDispatchRunMode,
    ShellLayoutCoordinator, ShellModalKind, SidebarMode, StatusTone, ValidatedAddDeviceAction,
    build_sidebar_model, build_tray_popover_model, is_insecure_plaintext_lan_url,
    parse_mobile_status_json, resolve_center_stage, validate_add_device_form,
};

#[allow(clippy::too_many_arguments)]
fn sample_task(
    profile_id: &str,
    profile_name: &str,
    project_id: &str,
    project_name: &str,
    task_id: &str,
    title: &str,
    derived_status: &str,
    is_running: bool,
    waiting_elicitations: u64,
    updated_at: u64,
) -> WorkspaceInboxTaskItem {
    WorkspaceInboxTaskItem {
        profile_id: profile_id.to_string(),
        runtime_id: format!("rt-{profile_id}"),
        profile_name: profile_name.to_string(),
        generation: 1,
        project_id: project_id.to_string(),
        project_name: project_name.to_string(),
        is_general: project_id == "__general__",
        task_id: task_id.to_string(),
        title: title.to_string(),
        derived_status: derived_status.to_string(),
        is_running,
        updated_at,
        attention_reason: if derived_status == "needs_attention" {
            Some("等待用户确认".to_string())
        } else {
            None
        },
        waiting_elicitation_count: waiting_elicitations,
        task: json!({ "id": task_id, "status": if derived_status == "closed" { "closed" } else { "open" } }),
        source_order: 0,
    }
}

fn sample_snapshot() -> DesktopUiSnapshot {
    let t_att = sample_task(
        "local-default",
        "本机 Linux",
        "proj-alpha",
        "Alpha Repo",
        "task-1",
        "修复并发锁问题",
        "needs_attention",
        false,
        1,
        1000,
    );
    let t_run = sample_task(
        "local-default",
        "本机 Linux",
        "proj-alpha",
        "Alpha Repo",
        "task-2",
        "构建 GPUI 壳层",
        "running",
        true,
        0,
        2000,
    );
    let t_closed = sample_task(
        "local-default",
        "本机 Linux",
        "proj-alpha",
        "Alpha Repo",
        "task-3",
        "已归档重构",
        "closed",
        false,
        0,
        500,
    );
    let t_remote = sample_task(
        "ssh-dev",
        "Ubuntu Dev",
        "proj-beta",
        "Beta Service",
        "task-9",
        "远端检查失败任务",
        "checks_failed",
        false,
        0,
        1500,
    );

    let local_source = WorkspaceSourceSnapshot {
        profile_id: "local-default".to_string(),
        runtime_id: Some("rt-local-default".to_string()),
        observed_runtime_id: Some("rt-local-default".to_string()),
        name: "本机 Linux".to_string(),
        kind: HubProfileKind::LocalMac,
        url: "http://127.0.0.1:4318".to_string(),
        wsl_distro: None,
        ssh_target: None,
        use_ssh_tunnel: false,
        generation: 1,
        status: ConnectionStatus::Online,
        stale: false,
        last_seen_at: Some(2000),
        error: None,
        hub_version: Some("0.5.0".to_string()),
        capabilities: vec!["scope_local".to_string()],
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
        projects: vec![
            WorkspaceProjectSummary {
                profile_id: "local-default".to_string(),
                runtime_id: Some("rt-local-default".to_string()),
                profile_name: "本机 Linux".to_string(),
                id: "__general__".to_string(),
                name: "General".to_string(),
                root: "/tmp/general".to_string(),
                is_general: true,
                initialized: true,
                is_git_repo: false,
                open_count: 0,
                attention_count: 0,
                running_count: 0,
                online: true,
                stale: false,
            },
            WorkspaceProjectSummary {
                profile_id: "local-default".to_string(),
                runtime_id: Some("rt-local-default".to_string()),
                profile_name: "本机 Linux".to_string(),
                id: "proj-alpha".to_string(),
                name: "Alpha Repo".to_string(),
                root: "/code/alpha".to_string(),
                is_general: false,
                initialized: true,
                is_git_repo: true,
                open_count: 2,
                attention_count: 1,
                running_count: 1,
                online: true,
                stale: false,
            },
        ],
        inbox: WorkspaceInboxSnapshot {
            attention: vec![t_att.clone()],
            running: vec![t_run.clone()],
            all_active: vec![t_att.clone(), t_run.clone()],
            attention_count: 1,
            running_count: 1,
        },
        tasks: vec![t_att.clone(), t_run.clone(), t_closed],
        elicitations: Vec::new(),
    };

    let remote_source = WorkspaceSourceSnapshot {
        profile_id: "ssh-dev".to_string(),
        runtime_id: Some("rt-ssh-dev".to_string()),
        observed_runtime_id: Some("rt-ssh-dev".to_string()),
        name: "Ubuntu Dev".to_string(),
        kind: HubProfileKind::RemoteSsh,
        url: "http://127.0.0.1:14318".to_string(),
        wsl_distro: None,
        ssh_target: Some("ubuntu-dev".to_string()),
        use_ssh_tunnel: true,
        generation: 1,
        status: ConnectionStatus::Offline,
        stale: true,
        last_seen_at: Some(1500),
        error: Some("SSH timeout".to_string()),
        hub_version: None,
        capabilities: Vec::new(),
        bridge_url: None,
        legacy_aggregated_url: None,
        api_base_url: "http://127.0.0.1:14318".to_string(),
        aggregated_api_base_url: "http://127.0.0.1:14318".to_string(),
        local_service_status: LocalServiceStatus::default(),
        direct_status: DirectConnectionStatus {
            state: ConnectionStatus::Offline,
            detail: Some("SSH timeout".to_string()),
            via: "ssh_tunnel".to_string(),
        },
        mobile_export_status: MobileExportStatus::default(),
        keepalive_status: WslKeepaliveStatus::default(),
        projects: vec![WorkspaceProjectSummary {
            profile_id: "ssh-dev".to_string(),
            runtime_id: Some("rt-ssh-dev".to_string()),
            profile_name: "Ubuntu Dev".to_string(),
            id: "proj-beta".to_string(),
            name: "Beta Service".to_string(),
            root: "/srv/beta".to_string(),
            is_general: false,
            initialized: true,
            is_git_repo: true,
            open_count: 1,
            attention_count: 1,
            running_count: 0,
            online: false,
            stale: true,
        }],
        inbox: WorkspaceInboxSnapshot {
            attention: vec![t_remote.clone()],
            running: Vec::new(),
            all_active: vec![t_remote.clone()],
            attention_count: 1,
            running_count: 0,
        },
        tasks: vec![t_remote],
        elicitations: Vec::new(),
    };

    let workspace = WorkspaceSnapshot::from_sources(vec![local_source, remote_source]);
    let badge_count = workspace.badge_count;

    DesktopUiSnapshot {
        revision: 1,
        navigation: NavigationState {
            active_view: ActiveView::TaskWorkspace,
            selected_profile_id: Some("local-default".to_string()),
            selected_project_id: Some("proj-alpha".to_string()),
            selected_task_id: Some("task-2".to_string()),
            right_panel_open: true,
            ..NavigationState::default()
        },
        theme_mode: MangosteenThemeMode::Dark,
        motion_preference: MotionPreference::Full,
        oob_state: OobStateSnapshot {
            state: "ready".to_string(),
            message: None,
        },
        active_profile_id: Some("local-default".to_string()),
        default_general_profile_id: None,
        local_profile_id: "local-default".to_string(),
        local_runtime_id: "rt-local-default".to_string(),
        profiles: vec![
            HubProfileView {
                id: "local-default".to_string(),
                name: "本机 Linux".to_string(),
                url: "http://127.0.0.1:4318".to_string(),
                kind: HubProfileKind::LocalMac,
                is_in_process_local: true,
                wsl_distro: None,
                ssh_target: None,
                ssh_remote_port: None,
                use_ssh_tunnel: false,
                has_password: false,
                is_active: true,
                runtime_id: Some("rt-local-default".to_string()),
                observed_runtime_id: Some("rt-local-default".to_string()),
                include_in_workspace: true,
                wsl_keepalive_enabled: false,
                connection_status: ConnectionStatus::Online,
                last_seen_at: Some(2000),
                last_error: None,
                created_at: 1,
                updated_at: 2,
            },
            HubProfileView {
                id: "unjoined-box".to_string(),
                name: "备用机器".to_string(),
                url: "http://10.0.0.8:4318".to_string(),
                kind: HubProfileKind::ManualUrl,
                is_in_process_local: false,
                wsl_distro: None,
                ssh_target: None,
                ssh_remote_port: None,
                use_ssh_tunnel: false,
                has_password: true,
                is_active: false,
                runtime_id: None,
                observed_runtime_id: None,
                include_in_workspace: false,
                wsl_keepalive_enabled: false,
                connection_status: ConnectionStatus::Idle,
                last_seen_at: None,
                last_error: None,
                created_at: 1,
                updated_at: 2,
            },
        ],
        workspace,
        badge_count,
        pending_deeplink_notice: None,
        last_stream_flush_ms: 0,
    }
}

#[test]
fn sidebar_grouping_badges_filtering_and_compact_row_height() {
    let mut snap = sample_snapshot();
    let collapsed_dev = HashSet::new();
    let collapsed_proj = HashSet::new();

    let vm = build_sidebar_model(
        &snap,
        "",
        SidebarMode::Projects,
        &collapsed_dev,
        &collapsed_proj,
    );

    assert_eq!(vm.devices.len(), 2);
    assert_eq!(vm.connection_pill.online_count, 1);
    assert_eq!(vm.connection_pill.total_count, 2);
    assert_eq!(vm.connection_pill.tone, StatusTone::Warning);
    assert_eq!(vm.unjoined_profiles.len(), 1);
    assert_eq!(vm.unjoined_profiles[0].id, "unjoined-box");

    // General workspace sorted before regular projects under local device
    let local_dev = &vm.devices[0];
    assert_eq!(local_dev.projects[0].project_id, "__general__");
    assert_eq!(local_dev.projects[1].project_id, "proj-alpha");

    // Open filter hides closed task-3; attention task sorts ahead of running task
    let alpha_tasks = &local_dev.projects[1].tasks;
    assert_eq!(alpha_tasks.len(), 2);
    assert_eq!(alpha_tasks[0].task_id, "task-1");
    assert!(alpha_tasks[0].needs_attention);
    assert_eq!(alpha_tasks[0].tone, StatusTone::Warning);
    assert_eq!(
        alpha_tasks[0].row_height_px,
        DensityTokens::MANGOSTEEN.task_row_height as u32
    );
    assert_eq!(alpha_tasks[1].task_id, "task-2");
    assert!(alpha_tasks[1].selected);

    // Closed filter reveals only closed tasks
    snap.navigation.task_filter = TaskFilter::Closed;
    let closed_vm = build_sidebar_model(
        &snap,
        "",
        SidebarMode::Timeline,
        &collapsed_dev,
        &collapsed_proj,
    );
    assert_eq!(closed_vm.timeline_tasks.len(), 1);
    assert_eq!(closed_vm.timeline_tasks[0].task_id, "task-3");

    // Search query narrows matching tasks
    snap.navigation.task_filter = TaskFilter::Open;
    let query_vm = build_sidebar_model(
        &snap,
        "并发锁",
        SidebarMode::Timeline,
        &collapsed_dev,
        &collapsed_proj,
    );
    assert_eq!(query_vm.timeline_tasks.len(), 1);
    assert_eq!(query_vm.timeline_tasks[0].task_id, "task-1");
}

#[test]
fn oob_flow_transitions_and_center_stage_routing() {
    let mut snap = sample_snapshot();
    let mut oob = OobFlowState::from_snapshot(&OobStateSnapshot::default());
    assert_eq!(oob.phase, OobPhase::Idle);
    assert!(oob.should_show_onboarding(&snap));

    oob.start_bootstrap();
    assert_eq!(oob.phase, OobPhase::Bootstrapping);
    assert_eq!(oob.attempts, 1);
    assert!(oob.should_show_onboarding(&snap));

    oob.mark_error("bind failed");
    assert_eq!(oob.phase, OobPhase::Error);
    assert_eq!(oob.message.as_deref(), Some("bind failed"));
    assert!(oob.should_show_onboarding(&snap));

    oob.start_bootstrap();
    oob.mark_ready();
    assert_eq!(oob.phase, OobPhase::Ready);
    assert_eq!(oob.attempts, 2);
    // Snapshot already has projects/tasks, so onboarding card hides once ready
    assert!(!oob.should_show_onboarding(&snap));

    // When workspace is empty, ready phase shows welcome onboarding until dismissed
    snap.workspace = WorkspaceSnapshot::default();
    assert!(oob.should_show_onboarding(&snap));
    oob.dismiss_welcome();
    assert!(!oob.should_show_onboarding(&snap));

    // Center-stage route resolution
    snap.navigation.active_view = ActiveView::TaskWorkspace;
    snap.navigation.selected_task_id = None;
    snap.navigation.selected_project_id = None;
    assert_eq!(resolve_center_stage(&snap), CenterStageRoute::WorkspaceHome);

    snap.navigation.selected_task_id = Some("task-2".to_string());
    assert_eq!(resolve_center_stage(&snap), CenterStageRoute::TaskWorkspace);

    snap.navigation.active_view = ActiveView::Settings;
    assert_eq!(resolve_center_stage(&snap), CenterStageRoute::Settings);

    snap.navigation.active_view = ActiveView::Automations;
    assert_eq!(resolve_center_stage(&snap), CenterStageRoute::Automations);
}

#[test]
fn right_panel_and_modal_webview_visibility_coordination() {
    let mut snap = sample_snapshot();
    let mut coord = ShellLayoutCoordinator::new();

    // Active TaskWorkspace + task selected + right_panel_open -> visible (true)
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(true)
    );
    // No duplicate transition if nothing changed
    assert_eq!(coord.next_right_panel_visibility_transition(&snap), None);

    // Opening GlobalSearch MUST hide native WebView right panel
    coord.open_modal(ShellModalKind::GlobalSearch);
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(false)
    );

    // Closing modal restores right panel visibility
    coord.close_modal();
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(true)
    );

    // Opening AddDevice / EditDevice / MobileExport also hides right panel
    for modal in [
        ShellModalKind::AddDevice,
        ShellModalKind::EditDevice {
            profile_id: "p1".into(),
        },
        ShellModalKind::MobileExport {
            profile_id: "p1".into(),
        },
    ] {
        coord.open_modal(modal);
        assert!(!coord.effective_right_panel_visible(&snap));
        assert_eq!(
            coord.next_right_panel_visibility_transition(&snap),
            Some(false)
        );
        coord.close_modal();
        assert_eq!(
            coord.next_right_panel_visibility_transition(&snap),
            Some(true)
        );
    }

    // Navigating away from TaskWorkspace hides right panel
    snap.navigation.active_view = ActiveView::Settings;
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(false)
    );

    snap.navigation.active_view = ActiveView::Automations;
    assert!(!coord.effective_right_panel_visible(&snap));

    snap.navigation.active_view = ActiveView::TaskWorkspace;
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(true)
    );

    // Collapsing right panel hides it
    snap.navigation.right_panel_open = false;
    assert_eq!(
        coord.next_right_panel_visibility_transition(&snap),
        Some(false)
    );

    // Re-opening right panel without a selected task keeps it hidden
    snap.navigation.right_panel_open = true;
    snap.navigation.selected_task_id = None;
    assert!(!coord.effective_right_panel_visible(&snap));
}

#[test]
fn add_edit_device_and_mobile_export_validation_and_provision_logs() {
    // Local tab port validation
    let mut form = AddDeviceFormState {
        tab: AddDeviceTab::Local,
        local_port: "0".to_string(),
        ..AddDeviceFormState::default()
    };
    assert!(validate_add_device_form(&form).is_err());
    form.local_port = "4319".to_string();
    assert!(matches!(
        validate_add_device_form(&form),
        Ok(ValidatedAddDeviceAction::ProvisionLocal { port: 4319, .. })
    ));

    // WSL tab validation
    form.tab = AddDeviceTab::Wsl;
    form.wsl_distro = "".to_string();
    assert!(validate_add_device_form(&form).is_err());
    form.wsl_distro = "Ubuntu-24.04".to_string();
    assert!(matches!(
        validate_add_device_form(&form),
        Ok(ValidatedAddDeviceAction::ProvisionWsl { distro, port: 4318, .. }) if distro == "Ubuntu-24.04"
    ));

    // SSH tab rejects whitespace in host
    form.tab = AddDeviceTab::Ssh;
    form.ssh_target = "bad host".to_string();
    assert!(validate_add_device_form(&form).is_err());
    form.ssh_target = "dev@10.0.0.2".to_string();
    assert!(matches!(
        validate_add_device_form(&form),
        Ok(ValidatedAddDeviceAction::ProvisionSsh { .. })
    ));

    // Manual HTTP URL validation
    form.tab = AddDeviceTab::Manual;
    form.manual_name = "Lab".to_string();
    form.manual_url = "ftp://example.com".to_string();
    assert!(validate_add_device_form(&form).is_err());
    form.manual_url = "https://hub.example.com/".to_string();
    match validate_add_device_form(&form) {
        Ok(ValidatedAddDeviceAction::SaveManual(save)) => {
            assert_eq!(save.url, "https://hub.example.com");
            assert_eq!(save.kind, Some(HubProfileKind::ManualUrl));
        }
        other => panic!("expected SaveManual, got {other:?}"),
    }

    // Live ProvisionLog ring buffer respects MAX_PROVISION_LOG_LINES
    let mut log_buf = ProvisionLogBuffer::default();
    log_buf.start("provisioning");
    for i in 0..(MAX_PROVISION_LOG_LINES + 25) {
        log_buf.push(ProvisionLogEvent {
            profile_id: None,
            line: format!("line-{i}"),
            stream: "stdout".to_string(),
        });
    }
    assert_eq!(log_buf.lines.len(), MAX_PROVISION_LOG_LINES);
    assert_eq!(log_buf.lines.front().unwrap().line, "line-25");

    // EditDevice clears old password when URL changes without a replacement password
    let snap = sample_snapshot();
    let mut edit = EditDeviceFormState::from_profile(&snap.profiles[1]);
    assert!(edit.had_password);
    assert!(!edit.url_changed());
    edit.url = "http://10.0.0.9:4318".to_string();
    assert!(edit.url_changed());
    let save_input = edit.validate().expect("valid edit");
    assert_eq!(save_input.clear_password, Some(true));

    // Mobile export pairing JSON parsing + plaintext LAN gate
    let mobile = parse_mobile_status_json(&json!({
        "pairingUri": "mangosteen://pair?token=abc",
        "pendingApprovals": [{ "sessionId": "s1", "deviceName": "iPhone 16", "sasCode": "482-910" }],
        "devices": [{ "id": "dev-1", "name": "Tsien iPhone", "platform": "iOS", "online": true }]
    }));
    assert_eq!(
        mobile.pairing_uri.as_deref(),
        Some("mangosteen://pair?token=abc")
    );
    assert_eq!(mobile.pending_sas.len(), 1);
    assert_eq!(mobile.pending_sas[0].sas_code, "482-910");
    assert_eq!(mobile.paired_devices.len(), 1);

    assert!(is_insecure_plaintext_lan_url("http://192.168.1.50:4318"));
    assert!(!is_insecure_plaintext_lan_url("http://127.0.0.1:4318"));
    assert!(!is_insecure_plaintext_lan_url("https://hub.example.com"));

    let mut relay = OutboundRelayFormState {
        hub_url: "http://192.168.1.50:4318".to_string(),
        node_id: "wsl".to_string(),
        token: "secret-tok".to_string(),
        allow_insecure_lan: false,
        ..OutboundRelayFormState::default()
    };
    assert!(relay.validate().is_err());
    relay.allow_insecure_lan = true;
    assert!(relay.validate().is_ok());
    relay.clear_sensitive();
    assert!(relay.token.is_empty());
}

#[test]
fn settings_tabs_and_all_section_forms_validation() {
    let mut canvas = SettingsCanvasState::default();
    assert_eq!(canvas.active_tab, SettingsTab::General);
    assert_eq!(
        SettingsTab::from_section(SettingsSection::Channels),
        SettingsTab::Feishu
    );
    canvas.select_tab(SettingsTab::Mcp);
    assert_eq!(canvas.active_tab, SettingsTab::Mcp);

    // General form: invalid shortcut or missing webhook when enabled fails
    let mut general = GeneralSettingsForm::from_preferences(
        &DesktopAppPreferencesView {
            notifications_enabled: true,
            output_language: "zh-CN".to_string(),
            output_language_configured: true,
            webhook_enabled: true,
            webhook_url: "".to_string(),
            public_base_url: "".to_string(),
            webhook_configured: false,
            default_general_profile_id: None,
        },
        MangosteenThemeMode::Dark,
        MotionPreference::Reduced,
        "CommandOrControl+Shift+M",
    );
    assert!(general.validate(false).is_err());
    general.webhook_url = "https://hooks.example.com/mgs".to_string();
    let prefs_input = general.validate(false).expect("valid general settings");
    assert_eq!(prefs_input.output_language.as_deref(), Some("zh-CN"));

    general.quick_bar_shortcut = "JustM".to_string();
    assert!(general.validate(false).is_err());

    // Models visibility hydration & toggle
    let mut models = ModelsSettingsState::default();
    models.hydrate_from_json(&json!({
        "harnesses": [{
            "id": "codex",
            "name": "Codex CLI",
            "available": true,
            "defaultModel": "gpt-5",
            "models": [
                { "id": "gpt-5", "label": "GPT-5", "supportsReasoning": true },
                { "id": "gpt-5-mini", "label": "GPT-5 Mini" }
            ]
        }],
        "modelVisibility": {
            "codex": { "hidden": ["gpt-5-mini"] }
        }
    }));
    assert_eq!(models.harnesses.len(), 1);
    assert!(models.harnesses[0].models[0].visible);
    assert!(!models.harnesses[0].models[1].visible);
    assert!(models.toggle_model_visibility("codex", "gpt-5-mini"));
    assert!(models.dirty);
    let payload = models.build_visibility_payload();
    assert_eq!(payload["harnesses"]["codex"]["mode"], json!("all"));
    assert_eq!(payload["harnesses"]["codex"]["disabled"], json!(false));
    assert!(!models.toggle_model_visibility("codex", "gpt-5-mini"));
    let allowlist_payload = models.build_visibility_payload();
    assert_eq!(
        allowlist_payload["harnesses"]["codex"]["mode"],
        json!("allowlist")
    );
    assert_eq!(
        allowlist_payload["harnesses"]["codex"]["allowedModels"],
        json!(["gpt-5"])
    );

    // MCP form validation (stdio & http)
    let mut mcp_form = McpServerFormState {
        id: "github-mcp".to_string(),
        name: "GitHub MCP".to_string(),
        transport: McpTransportKind::Stdio,
        command: "npx".to_string(),
        args_line: "-y @modelcontextprotocol/server-github".to_string(),
        env_lines: "GITHUB_TOKEN=secret\n# comment".to_string(),
        ..McpServerFormState::default()
    };
    let mcp_in = mcp_form.validate().expect("valid stdio mcp");
    assert_eq!(mcp_in.args.len(), 2);
    assert_eq!(
        mcp_in.env.get("GITHUB_TOKEN").map(String::as_str),
        Some("secret")
    );

    mcp_form.transport = McpTransportKind::Http;
    mcp_form.url = "not-a-url".to_string();
    assert!(mcp_form.validate().is_err());
    mcp_form.url = "https://mcp.example.com/sse".to_string();
    mcp_form.header_lines = "Authorization=Bearer xyz".to_string();
    assert!(mcp_form.validate().is_ok());

    // Nodes hydration
    let mut nodes = NodesSettingsState::default();
    nodes.hydrate_from_json(&json!({
        "nodes": [
            { "id": "local", "name": "Local", "isLocal": true, "online": true, "projects": ["a", "b"] },
            { "id": "wsl-1", "name": "WSL", "isLocal": false, "online": false, "projects": [] }
        ]
    }));
    assert_eq!(nodes.nodes.len(), 2);
    assert_eq!(nodes.nodes[0].project_count, 2);

    // Feishu form validation & Env read-only lock
    let mut feishu = FeishuSettingsForm::from_view(&FeishuSettingsView {
        source: FeishuConfigSource::Env,
        enabled: true,
        app_id: "cli_123".to_string(),
        open_id: "ou_123456".to_string(),
        default_project_id: "".to_string(),
        secret_set: true,
        state: FeishuConnectionState::Connected,
        error: None,
        connected_at: Some(12345),
        focus: None,
    });
    assert!(feishu.is_read_only());
    assert!(feishu.validate_and_build_update().is_err());

    feishu.source = FeishuConfigSource::Settings;
    feishu.open_id = "bad_prefix".to_string();
    assert!(feishu.validate_and_build_update().is_err());
    feishu.open_id = "ou_valid_user".to_string();
    let f_upd = feishu
        .validate_and_build_update()
        .expect("valid feishu update");
    assert_eq!(f_upd.app_secret, None); // untouched secret stays None

    // Mobile Export Bark URL validation
    let mut me = MobileExportSettingsState {
        bark_server_url: "invalid".to_string(),
        ..MobileExportSettingsState::default()
    };
    assert!(me.validate_bark_url().is_err());
    me.bark_server_url = "https://api.day.app/mykey".to_string();
    assert!(me.validate_bark_url().is_ok());
}

#[test]
fn automation_form_validation_and_parsing() {
    let mut form = AutomationFormState {
        name: "每日晨报".to_string(),
        action_kind: AutomationActionKind::Digest,
        schedule_kind: AutomationScheduleKind::Weekdays,
        time_hhmm: "25:00".to_string(),
        gitee_repos: "org/repo1".to_string(),
        ..AutomationFormState::default()
    };
    assert!(form.validate_and_build_payload().is_err());

    form.time_hhmm = "09:30".to_string();
    let digest_payload = form.validate_and_build_payload().expect("valid digest");
    assert_eq!(digest_payload["schedule"]["kind"], "weekdays");
    assert_eq!(digest_payload["action"]["repos"], json!(["org/repo1"]));

    // Cron is rejected cleanly since backend supports manual/daily/weekdays/interval
    form.schedule_kind = AutomationScheduleKind::Cron;
    assert!(form.validate_and_build_payload().is_err());

    // Interval validation (1..=168)
    form.schedule_kind = AutomationScheduleKind::Interval;
    form.interval_hours = "200".to_string();
    assert!(form.validate_and_build_payload().is_err());
    form.interval_hours = "6".to_string();
    assert!(form.validate_and_build_payload().is_ok());

    // `/ask` validation
    form.action_kind = AutomationActionKind::Ask;
    form.ask_project_id = "proj-1".to_string();
    form.ask_task_id = "".to_string();
    form.ask_prompt = "检查构建状态".to_string();
    assert!(form.validate_and_build_payload().is_err());
    form.ask_task_id = "task-1".to_string();
    let ask_payload = form.validate_and_build_payload().expect("valid ask");
    assert_eq!(ask_payload["action"]["kind"], "ask");
    assert_eq!(ask_payload["action"]["question"], "检查构建状态");

    // JSON parsing
    let rules = parse_automations_json(&json!({
        "rules": [{
            "id": "rule-1",
            "name": "晨报",
            "enabled": true,
            "notify": true,
            "running": false,
            "schedule": { "kind": "weekdays", "time": "09:00", "timeZone": "Asia/Shanghai" },
            "action": { "kind": "digest", "repos": ["org/repo1"] },
            "lastRun": { "at": 1700000000, "trigger": "manual", "status": "success", "summary": "OK" }
        }]
    }));
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].action_kind, AutomationActionKind::Digest);
    assert_eq!(rules[0].last_run.as_ref().unwrap().summary, "OK");
}

#[test]
fn quickbar_explicit_target_safety_tray_popover_and_global_search() {
    let mut snap = sample_snapshot();
    let mut qb = QuickBarViewModel::default();
    qb.sync_from_snapshot(&snap);

    // Safety invariant: QuickBar NEVER auto-selects a project on open
    assert!(qb.selected_project_key.is_none());
    qb.prompt = "重构路由".to_string();
    assert!(qb.validate_dispatch().is_err());

    // Offline / stale remote project is rejected
    assert!(qb.select_project("ssh-dev::proj-beta").is_err());

    // Explicitly selecting an online project enables dispatch
    qb.select_project("local-default::proj-alpha")
        .expect("online project selectable");
    qb.dispatch_mode = QuickDispatchRunMode::Plan;
    let payload = qb.validate_dispatch().expect("valid dispatch");
    assert_eq!(payload.profile_id, "local-default");
    assert_eq!(payload.project_id, "proj-alpha");
    assert_eq!(payload.mode, QuickDispatchRunMode::Plan);

    // If selected device goes offline, QuickBar clears selection rather than falling back
    snap.workspace.sources[0].status = ConnectionStatus::Offline;
    qb.sync_from_snapshot(&snap);
    assert!(qb.selected_project_key.is_none());
    assert!(qb.status_banner.is_some());

    // Task switcher filtering & navigation
    qb.set_task_query("GPUI", &snap);
    assert_eq!(qb.filtered_tasks.len(), 1);
    assert_eq!(qb.filtered_tasks[0].task_id, "task-2");

    // Tray popover model
    let tray = build_tray_popover_model(&sample_snapshot());
    assert_eq!(tray.devices.len(), 2);
    assert_eq!(tray.attention_items.len(), 1);
    assert_eq!(tray.running_items.len(), 1);

    // GlobalSearch quick actions + wrap-around keyboard navigation
    let mut gsearch = GlobalSearchState::default();
    gsearch.update_query("设置", Vec::new());
    assert!(gsearch.entries.iter().any(|e| matches!(
        e,
        GlobalSearchEntry::Action(GlobalQuickAction::OpenSettings)
    )));
    let len = gsearch.entries.len();
    gsearch.move_up();
    assert_eq!(gsearch.selected_index, len - 1);
    gsearch.move_down();
    assert_eq!(gsearch.selected_index, 0);
    assert_eq!(GlobalSearchState::shortcut_hint(true), "⌘K");
    assert_eq!(GlobalSearchState::shortcut_hint(false), "Ctrl+K");
}

#[tokio::test]
async fn live_controller_drives_sidebar_search_and_tray_viewmodels() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let cfg_dir = tmp.path().join("cfg");
    let hub_dir = tmp.path().join("hub");
    let root_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&root_dir).expect("mkdir");

    let ctrl = DesktopAppController::start(DesktopControllerOptions::for_test(
        &cfg_dir,
        &hub_dir,
        &root_dir,
        Arc::new(MemorySecretStore::new()),
    ))
    .await
    .expect("boot live controller");

    let snap = ctrl.ui_snapshot();
    let sidebar = build_sidebar_model(
        &snap,
        "",
        SidebarMode::Projects,
        &HashSet::new(),
        &HashSet::new(),
    );
    assert_eq!(sidebar.devices.len(), 1);
    assert_eq!(sidebar.connection_pill.online_count, 1);

    let hits = ctrl.search_global("");
    let mut gsearch = GlobalSearchState::default();
    gsearch.update_query("", hits);
    assert!(!gsearch.entries.is_empty());

    let tray = build_tray_popover_model(&snap);
    assert_eq!(tray.devices.len(), 1);

    ctrl.shutdown().await;
}
