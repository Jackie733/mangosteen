#[cfg(target_os = "macos")]
use crate::commands::{dispatch_main_navigation, NavigatePayload};
#[cfg(target_os = "macos")]
use crate::profiles::DesktopConfig;
#[cfg(target_os = "macos")]
use crate::tray::show_main_window;
#[cfg(target_os = "macos")]
use crate::windows::{
    hide_quickbar, hide_tray_popover, show_quickbar, QUICKBAR_LABEL, TRAY_POPOVER_LABEL,
};
#[cfg(target_os = "macos")]
use crate::{launcher_manage_url, launcher_url, DesktopAppState};
#[cfg(target_os = "macos")]
use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::{
    menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Emitter, Manager,
};

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuActionPayload {
    pub action: String,
}

#[cfg(target_os = "macos")]
pub fn build_macos_app_menu(app: &AppHandle, _cfg: &DesktopConfig) -> tauri::Result<Menu<tauri::Wry>> {
    let pkg_info = app.package_info();
    let about_metadata = AboutMetadata {
        name: Some("Mangosteen".to_string()),
        version: Some(pkg_info.version.to_string()),
        ..Default::default()
    };

    let check_update =
        MenuItem::with_id(app, "menu_check_update", "检查更新…", true, None::<&str>)?;
    let open_overview =
        MenuItem::with_id(app, "menu_open_overview", "返回工作空间", true, None::<&str>)?;
    let open_settings =
        MenuItem::with_id(app, "menu_open_settings", "设置…", true, Some("CmdOrCtrl+,"))?;
    let manage_hubs =
        MenuItem::with_id(app, "menu_manage_hubs", "连接管理…", true, None::<&str>)?;

    let app_submenu = Submenu::with_items(
        app,
        "Mangosteen",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于 Mangosteen"), Some(about_metadata))?,
            &check_update,
            &PredefinedMenuItem::separator(app)?,
            &open_overview,
            &open_settings,
            &manage_hubs,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("服务"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏 Mangosteen"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("退出 Mangosteen"))?,
        ],
    )?;

    let new_task =
        MenuItem::with_id(app, "menu_new_task", "新建任务", true, Some("CmdOrCtrl+Shift+N"))?;
    let open_quickbar =
        MenuItem::with_id(app, "menu_quickbar", "快速派发任务", true, None::<&str>)?;
    let close_window =
        MenuItem::with_id(app, "menu_close_window", "关闭窗口", true, Some("CmdOrCtrl+W"))?;

    let file_submenu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &new_task,
            &open_quickbar,
            &PredefinedMenuItem::separator(app)?,
            &close_window,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
        ],
    )?;

    let global_search =
        MenuItem::with_id(app, "menu_global_search", "全局搜索…", true, Some("CmdOrCtrl+K"))?;
    let reload_page =
        MenuItem::with_id(app, "menu_reload", "重新加载", true, Some("CmdOrCtrl+R"))?;

    let view_submenu = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &global_search,
            &reload_page,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?,
        ],
    )?;

    let show_main = MenuItem::with_id(app, "menu_show_main", "显示主窗口", true, None::<&str>)?;
    let window_submenu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::maximize(app, Some("缩放"))?,
            &PredefinedMenuItem::separator(app)?,
            &show_main,
        ],
    )?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ],
    )
}

#[cfg(target_os = "macos")]
fn emit_main_menu_action(app: &AppHandle, action: &str) {
    show_main_window(app);
    let _ = app.emit_to(
        "main",
        "desktop:menu-action",
        MenuActionPayload {
            action: action.to_string(),
        },
    );
}

#[cfg(target_os = "macos")]
pub fn handle_macos_menu_event(app: &AppHandle, id: &str) {
    match id {
        "menu_open_settings" => emit_main_menu_action(app, "open-settings"),
        "menu_check_update" => emit_main_menu_action(app, "check-update"),
        "menu_new_task" => emit_main_menu_action(app, "new-task"),
        "menu_global_search" => emit_main_menu_action(app, "global-search"),
        "menu_quickbar" => show_quickbar(app),
        "menu_show_main" => show_main_window(app),
        "menu_open_overview" => {
            hide_quickbar(app);
            hide_tray_popover(app);
            show_main_window(app);
            let state = app.state::<DesktopAppState>();
            let _ = dispatch_main_navigation(app, &state, NavigatePayload::inbox(), launcher_url());
        }
        "menu_manage_hubs" => {
            hide_quickbar(app);
            hide_tray_popover(app);
            show_main_window(app);
            let state = app.state::<DesktopAppState>();
            let _ = dispatch_main_navigation(
                app,
                &state,
                NavigatePayload::settings_connections(),
                launcher_manage_url(),
            );
        }
        "menu_reload" => {
            if let Some(win) = app.get_webview_window("main") {
                if win.is_focused().unwrap_or(false) {
                    let _ = win.reload();
                }
            }
        }
        "menu_close_window" => {
            if let Some(qb) = app.get_webview_window(QUICKBAR_LABEL) {
                if qb.is_focused().unwrap_or(false) && qb.is_visible().unwrap_or(false) {
                    let _ = qb.hide();
                    return;
                }
            }
            if let Some(tp) = app.get_webview_window(TRAY_POPOVER_LABEL) {
                if tp.is_focused().unwrap_or(false) && tp.is_visible().unwrap_or(false) {
                    let _ = tp.hide();
                    return;
                }
            }
            if let Some(main_win) = app.get_webview_window("main") {
                let state = app.state::<DesktopAppState>();
                let is_bridge = main_win
                    .url()
                    .ok()
                    .is_some_and(|u| state.bridge.is_bridge_url(&u));
                if is_bridge {
                    let _ = app.emit_to(
                        "main",
                        "desktop:menu-action",
                        MenuActionPayload {
                            action: "close-or-hide".to_string(),
                        },
                    );
                } else {
                    let close_to_tray = state.config.lock().unwrap().close_to_tray;
                    if close_to_tray {
                        let _ = main_win.hide();
                    } else {
                        app.exit(0);
                    }
                }
            }
        }
        _ => {}
    }
}
