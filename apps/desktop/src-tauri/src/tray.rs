use crate::commands::{dispatch_main_navigation, NavigatePayload};
use crate::profiles::DesktopConfig;
use crate::windows::{hide_quickbar, hide_tray_popover, show_quickbar, toggle_tray_popover};
use crate::DesktopAppState;
#[cfg(target_os = "macos")]
use tauri::image::Image;
use tauri::{
    menu::{Menu, MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub const TRAY_ID: &str = "mangosteen-tray";

pub fn format_shortcut_for_os(shortcut: &str, is_macos: bool) -> String {
    let trimmed = shortcut.trim();
    if !is_macos || trimmed.is_empty() {
        return trimmed.to_string();
    }
    let mut out = String::new();
    for raw in trimmed.split('+') {
        let token = raw.trim();
        let lower = token.to_ascii_lowercase();
        match lower.as_str() {
            "commandorcontrol" | "cmdorctrl" | "command" | "cmd" | "super" | "meta" => {
                out.push('⌘')
            }
            "shift" => out.push('⇧'),
            "alt" | "option" => out.push('⌥'),
            "control" | "ctrl" => out.push('⌃'),
            "enter" | "return" => out.push('↩'),
            "escape" | "esc" => out.push('⎋'),
            "space" => out.push_str("Space"),
            _ => out.push_str(&token.to_ascii_uppercase()),
        }
    }
    out
}

pub fn build_tray_menu(app: &AppHandle, cfg: &DesktopConfig) -> tauri::Result<Menu<tauri::Wry>> {
    let mut builder = MenuBuilder::new(app);
    let show_item = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
    let overview_item =
        MenuItem::with_id(app, "tray_overview", "工作空间总览", true, None::<&str>)?;
    let shortcut_display =
        format_shortcut_for_os(&cfg.quick_bar_shortcut, cfg!(target_os = "macos"));
    let quickbar_label = format!("快速派发任务 ({shortcut_display})");
    let quickbar_item =
        MenuItem::with_id(app, "tray_quickbar", quickbar_label, true, None::<&str>)?;
    let launcher_item = MenuItem::with_id(app, "tray_launcher", "连接管理…", true, None::<&str>)?;
    builder = builder
        .item(&show_item)
        .item(&overview_item)
        .item(&quickbar_item)
        .item(&launcher_item);

    if !cfg.profiles.is_empty() {
        builder = builder.separator();
        for profile in &cfg.profiles {
            let is_active = cfg.active_profile_id.as_deref() == Some(profile.id.as_str());
            let prefix = if is_active {
                "✓ "
            } else if profile.include_in_workspace {
                "• "
            } else {
                "   "
            };
            let label = format!("{prefix}{}", profile.name);
            let item = MenuItem::with_id(
                app,
                format!("profile:{}", profile.id),
                label,
                true,
                None::<&str>,
            )?;
            builder = builder.item(&item);
        }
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

pub fn init_tray<F>(
    app: &AppHandle,
    cfg: &DesktopConfig,
    on_switch_profile: F,
) -> tauri::Result<TrayIcon>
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
            } else if id == "tray_overview" {
                hide_quickbar(app_handle);
                hide_tray_popover(app_handle);
                show_main_window(app_handle);
                let state = app_handle.state::<DesktopAppState>();
                let _ = dispatch_main_navigation(
                    app_handle,
                    &state,
                    NavigatePayload::inbox(),
                    crate::launcher_url(),
                );
            } else if id == "tray_quickbar" {
                show_quickbar(app_handle);
            } else if id == "tray_launcher" {
                hide_quickbar(app_handle);
                hide_tray_popover(app_handle);
                show_main_window(app_handle);
                let state = app_handle.state::<DesktopAppState>();
                let _ = dispatch_main_navigation(
                    app_handle,
                    &state,
                    NavigatePayload::settings_connections(),
                    crate::launcher_manage_url(),
                );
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

    #[cfg(target_os = "macos")]
    {
        if let Ok(template_icon) = Image::from_bytes(include_bytes!("../icons/tray-template.png")) {
            builder = builder.icon_templated(template_icon);
        } else if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_shortcuts_with_macos_glyphs_and_keeps_windows_readable() {
        assert_eq!(
            format_shortcut_for_os("CommandOrControl+Shift+M", true),
            "⌘⇧M"
        );
        assert_eq!(
            format_shortcut_for_os("Alt+Shift+Space", true),
            "⌥⇧Space"
        );
        assert_eq!(
            format_shortcut_for_os("CommandOrControl+Shift+M", false),
            "CommandOrControl+Shift+M"
        );
    }
}
