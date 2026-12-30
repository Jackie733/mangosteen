pub mod app_settings;
pub mod bridge;
pub mod commands;
pub mod deeplink;
pub mod editors;
pub mod feishu_daemon;
pub mod hub_watcher;
pub mod keychain;
pub mod menu;
pub mod profiles;
pub mod provisioner;
pub mod registry;
pub mod tray;
pub mod windows;

use bridge::{detect_bridge_routing_strategy, start_local_bridge, BridgeRouteMode, BridgeState};
use commands::{dispatch_main_navigation, open_profile_in_main, NavigatePayload};
use deeplink::{
    parse_mangosteen_deeplink, resolve_deeplink, DeepLinkResolution, DeepLinkTarget, DeeplinkNotice,
};
use hub_watcher::spawn_joined_watchers;
use profiles::{desktop_config_dir, load_config, save_config, DesktopConfig};
use provisioner::SshTunnelManager;
use registry::ConnectionRegistry;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tray::{init_tray, refresh_tray_menu, show_main_window};
use url::Url;
use windows::{
    prewarm_auxiliary_windows, register_quickbar_shortcut, QUICKBAR_LABEL, TRAY_POPOVER_LABEL,
};

pub struct DesktopAppState {
    pub config_dir: PathBuf,
    pub config: Mutex<DesktopConfig>,
    pub bridge: BridgeState,
    pub bridge_port: u16,
    pub registry: Arc<ConnectionRegistry>,
    pub ssh_tunnel: Arc<SshTunnelManager>,
    pub feishu_manager: feishu_daemon::DesktopFeishuManager,
    pub pending_deeplink: Mutex<Option<DeepLinkTarget>>,
    pub pending_navigation: Mutex<Option<NavigatePayload>>,
    pub pending_overview_notice: Mutex<Option<DeeplinkNotice>>,
    pub oob_state: Mutex<commands::OobStateSnapshot>,
    pub main_ui_mounted: AtomicBool,
    pub main_fullscreen: AtomicBool,
}

pub fn is_bundled_tauri_url(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        _ => false,
    }
}

/// Workspace Home (default overview built into the desktop bundle).
pub fn launcher_url() -> Url {
    #[cfg(target_os = "windows")]
    let raw = "http://tauri.localhost/";
    #[cfg(not(target_os = "windows"))]
    let raw = "tauri://localhost/";
    Url::parse(raw).expect("valid tauri launcher url")
}

/// Connection management view (`#manage`) built into the desktop bundle.
pub fn launcher_manage_url() -> Url {
    #[cfg(target_os = "windows")]
    let raw = "http://tauri.localhost/#manage";
    #[cfg(not(target_os = "windows"))]
    let raw = "tauri://localhost/#manage";
    Url::parse(raw).expect("valid tauri launcher manage url")
}

pub fn ensure_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(existing) = app.get_webview_window("main") {
        return Ok(existing);
    }
    let win_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Mangosteen")
        .inner_size(1360.0, 860.0)
        .min_inner_size(920.0, 620.0)
        .center()
        .resizable(true);

    #[cfg(target_os = "macos")]
    let win_builder = win_builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0))
        .allow_link_preview(false);

    #[cfg(not(target_os = "macos"))]
    let win_builder = win_builder.decorations(false);

    win_builder.build()
}

pub fn route_deeplink(app: &AppHandle, raw_url: &str) {
    let Some(target) = parse_mangosteen_deeplink(raw_url) else {
        return;
    };
    show_main_window(app);
    let state = app.state::<DesktopAppState>();
    let cfg = state.config.lock().unwrap().clone();
    let sources = state
        .registry
        .build_joined_source_snapshots(&cfg, &state.bridge);
    let aliases = state.registry.collect_node_runtime_aliases();

    match resolve_deeplink(&target, &cfg.profiles, &sources, &aliases) {
        DeepLinkResolution::OpenDirect {
            profile_id,
            runtime_id,
            project,
            task,
        } => {
            let cfg_clone = {
                let mut cfg_mut = state.config.lock().unwrap();
                if cfg_mut.profiles.iter().any(|p| p.id == profile_id) {
                    cfg_mut.active_profile_id = Some(profile_id.clone());
                    let _ = save_config(&state.config_dir, &cfg_mut);
                }
                cfg_mut.clone()
            };
            refresh_tray_menu(app, &cfg_clone);

            let generation = state
                .bridge
                .route_for(&profile_id, BridgeRouteMode::Local)
                .map(|r| r.generation)
                .unwrap_or_else(|| state.registry.current_generation(&profile_id).max(1));
            let api_base_url = state
                .bridge
                .api_base_url_for(&profile_id, BridgeRouteMode::Local);

            let payload = NavigatePayload::workspace(
                profile_id,
                Some(runtime_id),
                generation,
                BridgeRouteMode::Local,
                api_base_url,
                project,
                task,
            );
            let _ = dispatch_main_navigation(app, &state, payload, launcher_url());
        }
        DeepLinkResolution::ReturnToOverview(notice) => {
            *state.pending_overview_notice.lock().unwrap() = Some(notice.clone());
            let _ = dispatch_main_navigation(app, &state, NavigatePayload::inbox(), launcher_url());
            if let Some(win) = app.get_webview_window("main") {
                if win.url().ok().is_some_and(|u| is_bundled_tauri_url(&u)) {
                    let _ = app.emit_to("main", "desktop:deeplink-notice", &notice);
                }
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let config_dir = desktop_config_dir();
    let mut cfg = load_config(&config_dir);

    let strategy = detect_bridge_routing_strategy();
    let started_bridge = tauri::async_runtime::block_on(start_local_bridge(cfg.bridge_port, strategy))
        .expect("failed to start Mangosteen local loopback bridge");

    // Persist the fixed single-listener bridge port (only changes if previous port was occupied).
    if cfg.bridge_port != Some(started_bridge.port) {
        cfg.bridge_port = Some(started_bridge.port);
        let _ = save_config(&config_dir, &cfg);
    }

    let initial_oob_state = commands::initial_oob_state_for_config(&cfg);

    let app_state = DesktopAppState {
        config_dir,
        config: Mutex::new(cfg.clone()),
        bridge: started_bridge.state.clone(),
        bridge_port: started_bridge.port,
        registry: Arc::new(ConnectionRegistry::default()),
        ssh_tunnel: Arc::new(SshTunnelManager::default()),
        feishu_manager: feishu_daemon::DesktopFeishuManager::default(),
        pending_deeplink: Mutex::new(None),
        pending_navigation: Mutex::new(None),
        pending_overview_notice: Mutex::new(None),
        oob_state: Mutex::new(initial_oob_state),
        main_ui_mounted: AtomicBool::new(false),
        main_fullscreen: AtomicBool::new(false),
    };

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[QUICKBAR_LABEL, TRAY_POPOVER_LABEL])
                .build(),
        );

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
                show_main_window(app);
                for arg in argv {
                    if arg.starts_with("mangosteen://") {
                        route_deeplink(app, &arg);
                        break;
                    }
                }
            }));
    }

    builder
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            commands::desktop_get_info,
            commands::desktop_list_profiles,
            commands::desktop_save_profile,
            commands::desktop_delete_profile,
            commands::desktop_switch_profile,
            commands::desktop_test_hub,
            commands::desktop_open_overview,
            commands::desktop_open_launcher,
            commands::desktop_open_workspace,
            commands::desktop_focus_task,
            commands::desktop_ensure_profile_bridge,
            commands::desktop_set_badge_count,
            commands::desktop_send_notification,
            commands::desktop_set_notifications_enabled,
            commands::desktop_set_close_to_tray,
            commands::desktop_take_pending_deeplink,
            commands::desktop_take_pending_navigation,
            commands::desktop_take_overview_notice,
            commands::desktop_open_external_url,
            // M1–M4: Multi-device Workspace, Identity Binding & WSL Keepalive
            commands::desktop_workspace_snapshot,
            commands::desktop_refresh_workspace,
            commands::desktop_join_workspace,
            commands::desktop_leave_workspace,
            commands::desktop_rebind_runtime,
            commands::desktop_set_wsl_keepalive,
            commands::desktop_connect_wsl_profile,
            // Editors & WSL
            commands::desktop_list_editors,
            commands::desktop_set_preferred_editor,
            commands::desktop_set_node_wsl_distro,
            commands::desktop_open_in_editor,
            commands::desktop_open_in_terminal,
            commands::desktop_reveal_in_file_manager,
            // Quick Command Bar & Tray Popover
            commands::desktop_open_quickbar,
            commands::desktop_hide_quickbar,
            commands::desktop_hide_tray_popover,
            commands::desktop_set_quickbar_shortcut,
            commands::desktop_quick_list_projects,
            commands::desktop_quick_dispatch_task,
            commands::desktop_tray_snapshot,
            commands::desktop_tray_answer_elicitation,
            // Native Dialog
            commands::desktop_pick_directory,
            // Unified Provisioning, Migration, Upgrade, Mobile Export & Auto-Update
            commands::desktop_detect_environment,
            commands::desktop_bootstrap_local_oob,
            commands::desktop_provision_local_hub,
            commands::desktop_provision_wsl_hub,
            commands::desktop_provision_ssh_hub,
            commands::desktop_provision_local_node,
            commands::desktop_provision_wsl_node,
            commands::desktop_provision_ssh_node,
            commands::desktop_migrate_device_runtime,
            commands::desktop_upgrade_device_runtime,
            commands::desktop_set_mobile_export,
            commands::desktop_check_update,
            // Unified App-Level Settings & Cross-Device Sync
            commands::desktop_get_app_preferences,
            commands::desktop_update_app_preferences,
            commands::desktop_test_webhook,
            commands::desktop_list_mcp_servers,
            commands::desktop_upsert_mcp_server,
            commands::desktop_delete_mcp_server,
            commands::desktop_test_mcp_server,
            commands::desktop_sync_app_settings,
            // Desktop-Hosted Cross-Device Feishu Channel
            commands::desktop_get_feishu_settings,
            commands::desktop_update_feishu_settings,
            commands::desktop_test_feishu,
            commands::desktop_clear_feishu_focus,
        ])
        .on_menu_event(|app_handle, event| {
            #[cfg(target_os = "macos")]
            menu::handle_macos_menu_event(app_handle, event.id().as_ref());
            #[cfg(not(target_os = "macos"))]
            let _ = (app_handle, event);
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            // Build frameless main window loading Workspace Home (`index.html`).
            let _main_win = ensure_main_window(&handle)?;

            let cfg_snapshot = handle
                .state::<DesktopAppState>()
                .config
                .lock()
                .unwrap()
                .clone();
            #[cfg(target_os = "macos")]
            if let Ok(app_menu) = menu::build_macos_app_menu(&handle, &cfg_snapshot) {
                let _ = app.set_menu(app_menu);
            }

            prewarm_auxiliary_windows(&handle);
            let _ = register_quickbar_shortcut(&handle, &cfg_snapshot.quick_bar_shortcut, None);

            // System tray with multi-device switcher dispatching in-place navigation on the single-app window.
            let _tray = init_tray(&handle, &cfg_snapshot, |app_handle, profile_id| {
                let app_clone = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let state = app_clone.state::<DesktopAppState>();
                    let nav_res = open_profile_in_main(
                        &app_clone,
                        &state,
                        &profile_id,
                        BridgeRouteMode::Local,
                        None,
                        None,
                    )
                    .await;
                    show_main_window(&app_clone);
                    if nav_res.is_err() {
                        let _ = dispatch_main_navigation(
                            &app_clone,
                            &state,
                            NavigatePayload::settings_connections(),
                            launcher_manage_url(),
                        );
                    }
                });
            })?;

            // Register deep-link listener (`mangosteen://open?runtime=...&project=...&task=...`).
            let dl_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    route_deeplink(&dl_handle, url.as_str());
                }
            });
            if let Ok(Some(startup_urls)) = app.deep_link().get_current() {
                for url in startup_urls {
                    route_deeplink(&handle, url.as_str());
                }
            }

            // Concurrently restore watchers ONLY for profiles explicitly joined to the workspace.
            // Unjoined legacy profiles are never auto-dialed on startup.
            spawn_joined_watchers(&handle);

            // Out-of-the-box local Runtime seeding & auto-bootstrap on fresh Windows/macOS installs.
            // Runs asynchronously in the background without blocking main window startup.
            let oob_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                commands::bootstrap_local_oob_on_startup(oob_handle).await;
            });

            // Auto-start desktop-hosted cross-device Feishu channel if previously enabled.
            let feishu_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let mgr = feishu_handle
                    .state::<DesktopAppState>()
                    .feishu_manager
                    .clone();
                let _ = mgr.reconcile(&feishu_handle).await;
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::Resized(_) => {
                        if let Ok(is_fs) = window.is_fullscreen() {
                            let state = window.app_handle().state::<DesktopAppState>();
                            let prev = state.main_fullscreen.swap(is_fs, Ordering::Relaxed);
                            if prev != is_fs {
                                let _ = window.emit(
                                    "desktop:fullscreen-changed",
                                    serde_json::json!({ "fullscreen": is_fs }),
                                );
                            }
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        let close_to_tray = window
                            .app_handle()
                            .state::<DesktopAppState>()
                            .config
                            .lock()
                            .unwrap()
                            .close_to_tray;
                        if close_to_tray {
                            api.prevent_close();
                            let _ = window.hide();
                        } else {
                            window.app_handle().exit(0);
                        }
                    }
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Mangosteen Desktop")
        .run(|app_handle, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_main_window(app_handle);
            }
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<DesktopAppState>();
                state.feishu_manager.stop(&state.config_dir);
                state.registry.stop_all_watchers();
                state.ssh_tunnel.stop_all();
            }
        });
}
