use crate::profiles::DesktopConfig;
use crate::windows::{show_quickbar, toggle_tray_popover};
use tauri::{
    menu::{Menu, MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub const TRAY_ID: &str = "mangosteen-tray";

pub fn build_tray_menu(app: &AppHandle, cfg: &DesktopConfig) -> tauri::Result<Menu<tauri::Wry>> {
    let mut builder = MenuBuilder::new(app);
    let show_item = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
    let quickbar_label = format!("快速派发任务 ({})", cfg.quick_bar_shortcut);
    let quickbar_item = MenuItem::with_id(app, "tray_quickbar", quickbar_label, true, None::<&str>)?;
    let launcher_item = MenuItem::with_id(app, "tray_launcher", "管理主控服务器（Hub）…", true, None::<&str>)?;
    builder = builder
        .item(&show_item)
        .item(&quickbar_item)
        .item(&launcher_item)
        .separator();

    for profile in &cfg.profiles {
        let is_active = cfg.active_profile_id.as_deref() == Some(profile.id.as_str());
        let label = if is_active {
            format!("✓ {}", profile.name)
        } else {
            format!("   {}", profile.name)
        };
        let item = MenuItem::with_id(app, format!("profile:{}", profile.id), label, true, None::<&str>)?;
        builder = builder.item(&item);
    }

    let quit_item = MenuItem::with_id(app, "tray_quit", "退出 Mangosteen", true, None::<&str>)?;
    builder = builder.separator().item(&quit_item);
    builder.build()
}

pub fn show_main_window(app: &AppHandle) {
    if let Ok(win) = crate::ensure_main_window(app) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn init_tray<F>(app: &AppHandle, cfg: &DesktopConfig, on_switch_profile: F) -> tauri::Result<TrayIcon>
where
    F: Fn(&AppHandle, String) + Send + Sync + 'static,
{
    let menu = build_tray_menu(app, cfg)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Mangosteen")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| {
            let id = event.id().as_ref();
            if id == "tray_show" {
                show_main_window(app_handle);
            } else if id == "tray_quickbar" {
                show_quickbar(app_handle);
            } else if id == "tray_launcher" {
                show_main_window(app_handle);
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.navigate(crate::launcher_manage_url());
                }
            } else if id == "tray_quit" {
                app_handle.exit(0);
            } else if let Some(profile_id) = id.strip_prefix("profile:") {
                on_switch_profile(app_handle, profile_id.to_string());
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                position,
                ..
            } = event
            {
                toggle_tray_popover(tray.app_handle(), Some(position));
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)
}

pub fn refresh_tray_menu(app: &AppHandle, cfg: &DesktopConfig) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app, cfg) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

pub fn update_tray_badge(app: &AppHandle, count: u32) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if count > 0 {
            format!("Mangosteen · {count} 项待处理")
        } else {
            "Mangosteen".to_string()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    if let Some(win) = app.get_webview_window("main") {
        let badge = if count > 0 { Some(count as i64) } else { None };
        let _ = win.set_badge_count(badge);
    }
}
