pub mod bridge;
pub mod capture;
pub mod commands;
pub mod deeplink;
pub mod editors;
pub mod hub_watcher;
pub mod keychain;
pub mod menu;
pub mod profiles;
pub mod provisioner;
pub mod tray;
pub mod windows;

use bridge::{start_local_bridge, BridgeState, BridgeTarget};
use commands::sync_bridge_to_active_profile;
use deeplink::{parse_mangosteen_deeplink, DeepLinkTarget};
use hub_watcher::spawn_hub_watcher;
use keychain::load_hub_password;
use profiles::{desktop_config_dir, load_config, save_config, DesktopConfig, HubProfileKind};
use provisioner::SshTunnelManager;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tokio::sync::watch;
use tray::{init_tray, show_main_window};
use url::Url;
use windows::{
    prewarm_auxiliary_windows, register_quickbar_shortcut, QUICKBAR_LABEL, TRAY_POPOVER_LABEL,
};

pub struct DesktopAppState {
    pub config_dir: PathBuf,
    pub config: Mutex<DesktopConfig>,
    pub bridge: BridgeState,
    pub bridge_url: String,
    pub pending_deeplink: Mutex<Option<DeepLinkTarget>>,
    pub watcher_gen_tx: watch::Sender<u64>,
    pub ssh_tunnel: Arc<SshTunnelManager>,
    pub main_fullscreen: AtomicBool,
}

impl DesktopAppState {
    pub fn bump_watcher_generation(&self) {
        let next = self.watcher_gen_tx.borrow().wrapping_add(1);
        let _ = self.watcher_gen_tx.send(next);
    }
}

pub fn launcher_url() -> Url {
    #[cfg(target_os = "windows")]
    let raw = "http://tauri.localhost/";
    #[cfg(not(target_os = "windows"))]
    let raw = "tauri://localhost/";
    Url::parse(raw).expect("valid tauri launcher url")
}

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

fn route_deeplink(app: &AppHandle, raw_url: &str) {
    let Some(target) = parse_mangosteen_deeplink(raw_url) else {
        return;
    };
    show_main_window(app);
    let state = app.state::<DesktopAppState>();
    let current_is_bridge = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .is_some_and(|u| u.as_str().starts_with(&state.bridge_url));

    if current_is_bridge {
        let _ = app.emit("desktop:navigate", &target);
    } else {
        *state.pending_deeplink.lock().unwrap() = Some(target.clone());
        if let Some(win) = app.get_webview_window("main") {
            let route = target.to_relative_route();
            if let Ok(url) = Url::parse(&format!("{}{}", state.bridge_url, route)) {
                let _ = win.navigate(url);
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let config_dir = desktop_config_dir();
    let cfg = load_config(&config_dir);
    // Fail closed for tunneled SSH profiles until the SSH tunnel is explicitly established.
    let initial_target = cfg
        .active_profile_id
        .as_deref()
        .and_then(|id| cfg.profiles.iter().find(|p| p.id == id))
        .filter(|p| !(p.kind == HubProfileKind::RemoteSsh && p.use_ssh_tunnel))
        .map(|p| BridgeTarget {
            profile_id: p.id.clone(),
            profile_name: p.name.clone(),
            base_url: p.url.clone(),
            bearer_token: load_hub_password(&config_dir, &p.id),
        });

    let started_bridge = tauri::async_runtime::block_on(start_local_bridge(initial_target))
        .expect("failed to start Mangosteen local loopback bridge");
    let (watcher_gen_tx, watcher_gen_rx) = watch::channel(0u64);

    let app_state = DesktopAppState {
        config_dir,
        config: Mutex::new(cfg.clone()),
        bridge: started_bridge.state.clone(),
        bridge_url: started_bridge.url.clone(),
        pending_deeplink: Mutex::new(None),
        watcher_gen_tx,
        ssh_tunnel: Arc::new(SshTunnelManager::default()),
        main_fullscreen: AtomicBool::new(false),
    };

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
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
            commands::desktop_open_launcher,
            commands::desktop_open_workspace,
            commands::desktop_focus_task,
            commands::desktop_set_badge_count,
            commands::desktop_send_notification,
            commands::desktop_set_notifications_enabled,
            commands::desktop_set_close_to_tray,
            commands::desktop_take_pending_deeplink,
            commands::desktop_open_external_url,
            // M2: Editors & WSL
            commands::desktop_list_editors,
            commands::desktop_set_preferred_editor,
            commands::desktop_set_node_wsl_distro,
            commands::desktop_open_in_editor,
            commands::desktop_open_in_terminal,
            commands::desktop_reveal_in_file_manager,
            // M2: Quick Command Bar & Tray Popover
            commands::desktop_toggle_quickbar,
            commands::desktop_open_quickbar,
            commands::desktop_hide_quickbar,
            commands::desktop_hide_tray_popover,
            commands::desktop_set_quickbar_shortcut,
            commands::desktop_quick_list_projects,
            commands::desktop_quick_dispatch_task,
            commands::desktop_tray_snapshot,
            commands::desktop_tray_answer_elicitation,
            // M2: Native Dialog, Clipboard & Screenshot
            commands::desktop_pick_directory,
            commands::desktop_read_clipboard_text,
            commands::desktop_write_clipboard_text,
            commands::desktop_capture_screenshot,
            // Unified Provisioning, SSH Tunnel & Auto-Update
            commands::desktop_detect_environment,
            commands::desktop_provision_local_hub,
            commands::desktop_provision_wsl_hub,
            commands::desktop_provision_ssh_hub,
            commands::desktop_provision_local_node,
            commands::desktop_provision_wsl_node,
            commands::desktop_provision_ssh_node,
            commands::desktop_check_update,
        ])
        .on_menu_event(|app_handle, event| {
            #[cfg(target_os = "macos")]
            menu::handle_macos_menu_event(app_handle, event.id().as_ref());
            #[cfg(not(target_os = "macos"))]
            let _ = (app_handle, event);
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            // Build frameless main window with OS-appropriate native chrome.
            let _main_win = ensure_main_window(&handle)?;

            // Install a native macOS menu bar with standard Edit/View/Window items + Mangosteen actions.
            let cfg_snapshot = handle.state::<DesktopAppState>().config.lock().unwrap().clone();
            #[cfg(target_os = "macos")]
            if let Ok(app_menu) = menu::build_macos_app_menu(&handle, &cfg_snapshot) {
                let _ = app.set_menu(app_menu);
            }

            // Pre-warm hidden Quick Command Bar and Tray Popover windows for instant pop-up.
            prewarm_auxiliary_windows(&handle);

            // Register global shortcut for Quick Command Bar (ignore conflict errors gracefully).
            let _ = register_quickbar_shortcut(&handle, &cfg_snapshot.quick_bar_shortcut, None);

            // System tray with live multi-Hub switcher + Tray Popover on left click.
            let _tray = init_tray(&handle, &cfg_snapshot, |app_handle, profile_id| {
                let app_clone = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let state = app_clone.state::<DesktopAppState>();
                    {
                        let mut cfg = state.config.lock().unwrap();
                        if cfg.profiles.iter().any(|p| p.id == profile_id) {
                            cfg.active_profile_id = Some(profile_id);
                            let _ = save_config(&state.config_dir, &cfg);
                        }
                    }
                    let sync_res = sync_bridge_to_active_profile(&app_clone, &state).await;
                    show_main_window(&app_clone);
                    if let Some(win) = app_clone.get_webview_window("main") {
                        let dest = if sync_res.is_ok() {
                            Url::parse(&format!("{}/", state.bridge_url)).ok()
                        } else {
                            Some(launcher_manage_url())
                        };
                        if let Some(url) = dest {
                            let _ = win.navigate(url);
                        }
                    }
                });
            })?;

            // Register deep-link listener (`mangosteen://open?project=...&task=...`).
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

            // Start background Hub WS watcher for reliable native notifications while in tray.
            spawn_hub_watcher(handle, started_bridge.state.clone(), watcher_gen_rx);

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
                            // Exit cleanly so pre-warmed hidden auxiliary windows don't keep a zombie process alive.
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
                state.ssh_tunnel.stop_active();
            }
        });
}
