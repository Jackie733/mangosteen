#[cfg(feature = "gui")]
mod gui_app {
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use gpui_kit::*;
    use mgs_client::profiles::desktop_config_dir;
    use mgs_desktop::platform::hotkey::DesktopHotkeyManager;
    use mgs_desktop::platform::single_instance::{
        SingleInstanceOutcome, acquire_or_forward, extract_deeplinks_from_argv,
    };
    use mgs_desktop::platform::tray::{DesktopTrayManager, TrayAction};
    use mgs_desktop::platform::window_chrome::{
        configure_windows_direct_composition, create_gpui_application, default_main_window_spec,
        main_window_options,
    };
    use mgs_desktop::state::{
        DesktopAppController, DesktopControllerOptions, DesktopStateGlobal, DesktopUiChange,
    };
    use mgs_desktop::theme::apply_mangosteen_theme;
    use mgs_desktop::views::shell::{
        HotkeyRebindCallback, MangosteenDesktopApp, QuickBarWindow, TrayPopoverWindow,
        quickbar_window_options, tray_popover_window_options,
    };

    #[cfg(target_os = "macos")]
    fn apply_macos_frameless_hook(corner_radius: f64) {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};

        // SAFETY: Called on the macOS AppKit main thread inside `gpui_kit::open_window`.
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if app.is_null() {
                return;
            }
            let key_win: *mut AnyObject = msg_send![app, keyWindow];
            let win = if !key_win.is_null() {
                key_win
            } else {
                msg_send![app, mainWindow]
            };
            if !win.is_null() {
                mgs_desktop::platform::window_chrome::configure_macos_frameless_window(
                    win.cast::<std::ffi::c_void>(),
                    corner_radius,
                );
            }
        }
    }

    pub fn run() {
        // 1. MUST run before spawning threads or initializing GPUI / WebView2 on Windows.
        let _ = configure_windows_direct_composition();

        let _ = tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .try_init();

        let argv: Vec<String> = std::env::args().collect();
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().to_string());
        let config_dir = desktop_config_dir();

        // 2. Boot dedicated Tokio runtime for single-instance IPC + DesktopAppController.
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("mgs-desktop-main-rt")
            .build()
            .expect("failed to build Tokio runtime for mangosteen-desktop");

        let (single_guard, mut activations_rx) =
            match rt.block_on(acquire_or_forward(&config_dir, argv.clone(), cwd)) {
                Ok(SingleInstanceOutcome::ForwardedToExisting) => {
                    tracing::info!("Forwarded launch/deep-link to existing Mangosteen instance");
                    return;
                }
                Ok(SingleInstanceOutcome::Primary { guard, activations }) => (guard, activations),
                Err(err) => {
                    eprintln!("Failed to acquire single-instance lock: {err}");
                    std::process::exit(1);
                }
            };

        // 3. Boot DesktopAppController (in-process LocalHubStack, SQLite cache, ConnectionRegistry,
        //    HubWatcher, native Rust FeishuChannelManager).
        let controller = match rt.block_on(DesktopAppController::start(
            DesktopControllerOptions::default(),
        )) {
            Ok(ctrl) => Arc::new(ctrl),
            Err(err) => {
                eprintln!("Failed to start Mangosteen DesktopAppController: {err}");
                single_guard.release();
                std::process::exit(1);
            }
        };

        // Route any initial CLI `mangosteen://` deep link arguments before opening the window.
        for deeplink in extract_deeplinks_from_argv(&argv) {
            let _ = controller.route_deeplink(&deeplink);
        }

        let initial_snap = controller.ui_snapshot();
        let initial_tray_model = controller.tray_menu_model();
        let initial_shortcut = initial_tray_model.quick_bar_shortcut.clone();

        let guard_slot = Arc::new(Mutex::new(Some(single_guard)));
        let rt_arc = Arc::new(rt);

        // 4. Create platform-tuned GPUI Application (Linux X11 mode for `gpui-webview` compatibility).
        let app = create_gpui_application();

        app.with_assets(gpui_kit::assets::AllAssets).run(move |cx| {
            gpui_kit::init(cx);
            apply_mangosteen_theme(initial_snap.theme_mode, initial_snap.motion_preference, cx);
            cx.set_global(DesktopStateGlobal::new(controller.as_ref().clone()));

            // 5. Initialize Tray & Global Hotkey on the main thread AFTER platform event loop init.
            let (tray_mgr, mut tray_rx) = DesktopTrayManager::init(&initial_tray_model);
            let tray_mgr = Rc::new(RefCell::new(Some(tray_mgr)));

            let (hotkey_mgr, mut hotkey_rx) = DesktopHotkeyManager::init(&initial_shortcut);
            let hotkey_mgr = Rc::new(RefCell::new(Some(hotkey_mgr)));

            let (rebind_tx, rebind_rx) = smol::channel::unbounded::<String>();
            let hotkey_rebind_cb: HotkeyRebindCallback = Arc::new(move |shortcut: String| {
                let _ = rebind_tx.try_send(shortcut);
            });

            // 6. Open primary frameless main window.
            let main_ctrl = Arc::clone(&controller);
            let main_opts = main_window_options(cx);
            let main_spec = default_main_window_spec();
            let main_win_handle: Rc<RefCell<Option<AnyWindowHandle>>> = Rc::new(RefCell::new(None));
            let main_win_store = Rc::clone(&main_win_handle);
            let init_rebind_cb = hotkey_rebind_cb.clone();

            gpui_kit::open_window(main_opts, cx, move |window, cx| {
                #[cfg(target_os = "macos")]
                apply_macos_frameless_hook(f64::from(main_spec.corner_radius));
                #[cfg(not(target_os = "macos"))]
                let _ = main_spec;

                *main_win_store.borrow_mut() = Some(window.window_handle());
                let app_ctrl_for_appearance = Arc::clone(&main_ctrl);
                window
                    .observe_window_appearance(move |_window, cx| {
                        let snap = app_ctrl_for_appearance.ui_snapshot();
                        if snap.theme_mode == mgs_desktop::theme::MangosteenThemeMode::System {
                            apply_mangosteen_theme(snap.theme_mode, snap.motion_preference, cx);
                        }
                    })
                    .detach();
                cx.new(|cx| MangosteenDesktopApp::new(main_ctrl, Some(init_rebind_cb), window, cx))
            })
            .detach_and_log_err(cx);

            // Track open auxiliary windows so toggling reuses/closes cleanly.
            let quickbar_handle: Rc<RefCell<Option<AnyWindowHandle>>> = Rc::new(RefCell::new(None));
            let tray_popover_handle: Rc<RefCell<Option<AnyWindowHandle>>> =
                Rc::new(RefCell::new(None));

            // Hotkey live rebind listener (main thread).
            let hotkey_for_rebind = Rc::clone(&hotkey_mgr);
            cx.spawn(async move |_cx| {
                while let Ok(next_shortcut) = rebind_rx.recv().await {
                    if let Some(mgr) = hotkey_for_rebind.borrow_mut().as_mut()
                        && let Err(err) = mgr.rebind(&next_shortcut)
                    {
                        tracing::warn!("Failed to rebind global hotkey: {err}");
                    }
                }
            })
            .detach();

            // Global Hotkey (`Cmd/Ctrl+Shift+M`) -> toggle QuickBarWindow.
            let hk_ctrl = Arc::clone(&controller);
            let hk_qb = Rc::clone(&quickbar_handle);
            cx.spawn(async move |cx| {
                while let Some(ev) = hotkey_rx.recv().await {
                    hk_ctrl.handle_hotkey_event(ev);
                    let ctrl_open = Arc::clone(&hk_ctrl);
                    let qb_slot = Rc::clone(&hk_qb);
                    cx.update(|cx| {
                        toggle_quickbar_window(ctrl_open, &qb_slot, cx);
                    });
                }
            })
            .detach();

            // Native System Tray actions -> TrayPopoverWindow / QuickBarWindow / Main / Hide / Quit.
            let tray_ctrl = Arc::clone(&controller);
            let tray_qb = Rc::clone(&quickbar_handle);
            let tray_pop = Rc::clone(&tray_popover_handle);
            let tray_main_win = Rc::clone(&main_win_handle);
            let tray_rebind_cb = hotkey_rebind_cb.clone();
            cx.spawn(async move |cx| {
                while let Some(action) = tray_rx.recv().await {
                    let is_quit = matches!(action, TrayAction::QuitApp);
                    let is_hide = matches!(action, TrayAction::HideWindow);
                    let is_toggle = matches!(action, TrayAction::ToggleWindow);
                    let is_tray_click = matches!(action, TrayAction::TrayClick);
                    let is_quickbar = matches!(action, TrayAction::OpenQuickBar);

                    tray_ctrl.handle_tray_action(action);

                    let ctrl_clone = Arc::clone(&tray_ctrl);
                    let qb_slot = Rc::clone(&tray_qb);
                    let pop_slot = Rc::clone(&tray_pop);
                    let main_slot = Rc::clone(&tray_main_win);
                    let rebind_clone = tray_rebind_cb.clone();
                    cx.update(|cx| {
                        if is_quit {
                            cx.quit();
                        } else if is_hide {
                            hide_main_window(&main_slot, cx);
                        } else if is_toggle {
                            toggle_main_window(ctrl_clone, rebind_clone, &main_slot, cx);
                        } else if is_tray_click {
                            toggle_tray_popover_window(ctrl_clone, &pop_slot, cx);
                        } else if is_quickbar {
                            toggle_quickbar_window(ctrl_clone, &qb_slot, cx);
                        } else {
                            ensure_main_window_visible(ctrl_clone, rebind_clone, &main_slot, cx);
                        }
                    });
                }
            })
            .detach();

            // Single-instance secondary launch deep-link activations.
            let si_ctrl = Arc::clone(&controller);
            let si_main_win = Rc::clone(&main_win_handle);
            let si_rebind_cb = hotkey_rebind_cb.clone();
            cx.spawn(async move |cx| {
                while let Some(activation) = activations_rx.recv().await {
                    let _ = si_ctrl.handle_single_instance_activation(activation);
                    let ctrl_clone = Arc::clone(&si_ctrl);
                    let main_slot = Rc::clone(&si_main_win);
                    let rebind_clone = si_rebind_cb.clone();
                    cx.update(|cx| {
                        ensure_main_window_visible(ctrl_clone, rebind_clone, &main_slot, cx);
                    });
                }
            })
            .detach();

            // Keep system tray menu & badge tooltip synchronized with controller UI updates.
            // Uses `loop` + `RecvError::Lagged` recovery so 60Hz bursts can never terminate the pump.
            let badge_ctrl = Arc::clone(&controller);
            let tray_for_sync = Rc::clone(&tray_mgr);
            let cmd_main_win = Rc::clone(&main_win_handle);
            let cmd_rebind_cb = hotkey_rebind_cb.clone();
            let mut ui_events_rx = controller.subscribe_ui_events();
            let mut last_tray_model = initial_tray_model;
            cx.spawn(async move |cx| {
                loop {
                    match ui_events_rx.recv().await {
                        Ok(DesktopUiChange::StateUpdated { .. }) => {
                            let model = badge_ctrl.tray_menu_model();
                            if model != last_tray_model {
                                last_tray_model = model.clone();
                                cx.update(|_cx| {
                                    if let Some(mgr) = tray_for_sync.borrow().as_ref() {
                                        let _ = mgr.update_menu(&model);
                                    }
                                });
                            }
                        }
                        Ok(DesktopUiChange::WindowCommand { action }) => {
                            let ctrl_clone = Arc::clone(&badge_ctrl);
                            let main_slot = Rc::clone(&cmd_main_win);
                            let rebind_clone = cmd_rebind_cb.clone();
                            cx.update(|cx| match action.as_str() {
                                "show" | "focus" => {
                                    ensure_main_window_visible(
                                        ctrl_clone,
                                        rebind_clone,
                                        &main_slot,
                                        cx,
                                    );
                                }
                                "hide" => hide_main_window(&main_slot, cx),
                                "toggle" => {
                                    toggle_main_window(ctrl_clone, rebind_clone, &main_slot, cx);
                                }
                                "quit" => cx.quit(),
                                _ => {}
                            });
                        }
                        Ok(DesktopUiChange::StreamBatch { .. }) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let model = badge_ctrl.tray_menu_model();
                            if model != last_tray_model {
                                last_tray_model = model.clone();
                                cx.update(|_cx| {
                                    if let Some(mgr) = tray_for_sync.borrow().as_ref() {
                                        let _ = mgr.update_menu(&model);
                                    }
                                });
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            })
            .detach();

            // 7. Clean shutdown on app quit (Cmd+Q, Tray Quit, Alt+F4):
            //    tear down Tray/Hotkey, shut down DesktopAppController, release SingleInstanceGuard.
            let quit_ctrl = Arc::clone(&controller);
            let quit_rt = Arc::clone(&rt_arc);
            let quit_guard = Arc::clone(&guard_slot);
            let quit_tray = Rc::clone(&tray_mgr);
            let quit_hotkey = Rc::clone(&hotkey_mgr);
            cx.on_app_quit(move |_cx| {
                quit_tray.borrow_mut().take();
                quit_hotkey.borrow_mut().take();
                let ctrl = Arc::clone(&quit_ctrl);
                let rt = Arc::clone(&quit_rt);
                let guard = Arc::clone(&quit_guard);
                async move {
                    rt.block_on(async move {
                        let _ = tokio::time::timeout(Duration::from_secs(5), ctrl.shutdown()).await;
                    });
                    if let Ok(mut slot) = guard.lock()
                        && let Some(g) = slot.take()
                    {
                        g.release();
                    }
                }
            })
            .detach();

            cx.activate(true);
        });
    }

    fn toggle_quickbar_window(
        controller: Arc<DesktopAppController>,
        slot: &Rc<RefCell<Option<AnyWindowHandle>>>,
        cx: &mut App,
    ) {
        if let Some(existing) = slot.borrow_mut().take()
            && existing
                .update(cx, |_, window, _| {
                    window.remove_window();
                })
                .is_ok()
        {
            controller.set_quickbar_open(false);
            return;
        }
        let opts = quickbar_window_options(cx);
        let slot_store = Rc::clone(slot);
        gpui_kit::open_window(opts, cx, move |window, cx| {
            *slot_store.borrow_mut() = Some(window.window_handle());
            cx.new(|cx| QuickBarWindow::new(controller, window, cx))
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    }

    fn toggle_tray_popover_window(
        controller: Arc<DesktopAppController>,
        slot: &Rc<RefCell<Option<AnyWindowHandle>>>,
        cx: &mut App,
    ) {
        if let Some(existing) = slot.borrow_mut().take()
            && existing
                .update(cx, |_, window, _| {
                    window.remove_window();
                })
                .is_ok()
        {
            return;
        }
        let opts = tray_popover_window_options(cx);
        let slot_store = Rc::clone(slot);
        gpui_kit::open_window(opts, cx, move |window, cx| {
            *slot_store.borrow_mut() = Some(window.window_handle());
            cx.new(|cx| TrayPopoverWindow::new(controller, cx))
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    }

    fn ensure_main_window_visible(
        controller: Arc<DesktopAppController>,
        rebind_cb: HotkeyRebindCallback,
        slot: &Rc<RefCell<Option<AnyWindowHandle>>>,
        cx: &mut App,
    ) {
        if let Some(existing) = *slot.borrow()
            && existing
                .update(cx, |_, window, _| {
                    window.activate_window();
                })
                .is_ok()
        {
            cx.activate(true);
            return;
        }
        let main_opts = main_window_options(cx);
        let main_spec = default_main_window_spec();
        let slot_store = Rc::clone(slot);
        let app_ctrl_for_appearance = Arc::clone(&controller);
        gpui_kit::open_window(main_opts, cx, move |window, cx| {
            #[cfg(target_os = "macos")]
            apply_macos_frameless_hook(f64::from(main_spec.corner_radius));
            #[cfg(not(target_os = "macos"))]
            let _ = main_spec;
            *slot_store.borrow_mut() = Some(window.window_handle());
            window
                .observe_window_appearance(move |_window, cx| {
                    let snap = app_ctrl_for_appearance.ui_snapshot();
                    if snap.theme_mode == mgs_desktop::theme::MangosteenThemeMode::System {
                        apply_mangosteen_theme(snap.theme_mode, snap.motion_preference, cx);
                    }
                })
                .detach();
            cx.new(|cx| MangosteenDesktopApp::new(controller, Some(rebind_cb), window, cx))
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    }

    fn hide_main_window(slot: &Rc<RefCell<Option<AnyWindowHandle>>>, cx: &mut App) {
        #[cfg(target_os = "macos")]
        {
            let _ = slot;
            cx.hide();
        }
        #[cfg(not(target_os = "macos"))]
        {
            if let Some(existing) = *slot.borrow() {
                let _ = existing.update(cx, |_, window, _| {
                    window.minimize_window();
                });
            }
        }
    }

    fn toggle_main_window(
        controller: Arc<DesktopAppController>,
        rebind_cb: HotkeyRebindCallback,
        slot: &Rc<RefCell<Option<AnyWindowHandle>>>,
        cx: &mut App,
    ) {
        let is_active = slot
            .borrow()
            .and_then(|h| h.update(cx, |_, window, _| window.is_window_active()).ok())
            .unwrap_or(false);
        if is_active {
            hide_main_window(slot, cx);
        } else {
            ensure_main_window_visible(controller, rebind_cb, slot, cx);
        }
    }
}

#[cfg(feature = "gui")]
fn main() {
    gui_app::run();
}

#[cfg(not(feature = "gui"))]
fn main() {
    eprintln!(
        "mangosteen-desktop was built without the `gui` feature; rebuild with `--features gui` to launch the GPUI desktop UI."
    );
}
