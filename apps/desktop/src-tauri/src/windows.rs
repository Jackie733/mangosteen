use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

pub const QUICKBAR_LABEL: &str = "quickbar";
pub const TRAY_POPOVER_LABEL: &str = "tray-popover";

const QUICKBAR_WIDTH: f64 = 640.0;
const QUICKBAR_HEIGHT: f64 = 380.0;
const TRAY_POPOVER_WIDTH: f64 = 368.0;
const TRAY_POPOVER_HEIGHT: f64 = 480.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Computes a clamped tray popover position inside the monitor containing `anchor`,
/// preserving negative coordinates for monitors positioned left or above the primary display.
pub fn compute_popover_position(
    anchor_x: i32,
    anchor_y: i32,
    pop_w: i32,
    pop_h: i32,
    monitor: MonitorRect,
) -> (i32, i32) {
    let margin = 8;
    let min_x = monitor.x + margin;
    let max_x = (monitor.x + monitor.width - pop_w - margin).max(min_x);
    let x = (anchor_x - pop_w / 2).clamp(min_x, max_x);

    let min_y = monitor.y + margin;
    let max_y = (monitor.y + monitor.height - pop_h - margin).max(min_y);
    let anchor_in_top_half = anchor_y < monitor.y + monitor.height / 2;
    let preferred_y = if anchor_in_top_half {
        anchor_y + 12
    } else {
        anchor_y - pop_h - 14
    };
    let y = preferred_y.clamp(min_y, max_y);
    (x, y)
}

fn find_monitor_for_point(app: &AppHandle, px: i32, py: i32) -> Option<MonitorRect> {
    let monitors = app.available_monitors().ok()?;
    for mon in &monitors {
        let pos = mon.position();
        let size = mon.size();
        let rect = MonitorRect {
            x: pos.x,
            y: pos.y,
            width: size.width as i32,
            height: size.height as i32,
        };
        if px >= rect.x && px < rect.x + rect.width && py >= rect.y && py < rect.y + rect.height {
            return Some(rect);
        }
    }
    app.primary_monitor().ok().flatten().map(|mon| {
        let pos = mon.position();
        let size = mon.size();
        MonitorRect {
            x: pos.x,
            y: pos.y,
            width: size.width as i32,
            height: size.height as i32,
        }
    })
}

#[cfg(target_os = "macos")]
fn configure_macos_floating_panel(win: &WebviewWindow, corner_radius: f64) {
    use objc2_app_kit::{NSColor, NSWindow, NSWindowCollectionBehavior};

    let Ok(raw_ns_window) = win.ns_window() else {
        return;
    };
    if raw_ns_window.is_null() {
        return;
    }
    // SAFETY: Tauri guarantees `ns_window()` returns a valid `NSWindow` pointer on the main thread
    // during window construction / setup.
    unsafe {
        let ns_win = &*(raw_ns_window as *const NSWindow);
        let behavior = ns_win.collectionBehavior()
            | NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::IgnoresCycle;
        ns_win.setCollectionBehavior(behavior);
        ns_win.setOpaque(false);
        ns_win.setBackgroundColor(Some(&NSColor::clearColor()));
        ns_win.setHasShadow(true);

        if let Some(content_view) = ns_win.contentView() {
            content_view.setWantsLayer(true);
            if let Some(layer) = content_view.layer() {
                layer.setCornerRadius(corner_radius);
                layer.setMasksToBounds(true);
            }
        }
    }
}

fn ensure_quickbar_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(QUICKBAR_LABEL) {
        return Ok(existing);
    }
    let builder = WebviewWindowBuilder::new(
        app,
        QUICKBAR_LABEL,
        WebviewUrl::App("quickbar.html".into()),
    )
    .title("Mangosteen Quick Bar")
    .inner_size(QUICKBAR_WIDTH, QUICKBAR_HEIGHT)
    .decorations(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .center()
    .visible(false);

    #[cfg(target_os = "macos")]
    let builder = builder
        .transparent(true)
        .shadow(true)
        .visible_on_all_workspaces(true)
        .allow_link_preview(false);

    let win = builder.build()?;

    #[cfg(target_os = "macos")]
    configure_macos_floating_panel(&win, 12.0);

    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let _ = win_clone.hide();
        }
    });
    Ok(win)
}

fn ensure_tray_popover_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(TRAY_POPOVER_LABEL) {
        return Ok(existing);
    }
    let builder = WebviewWindowBuilder::new(
        app,
        TRAY_POPOVER_LABEL,
        WebviewUrl::App("tray.html".into()),
    )
    .title("Mangosteen Tray")
    .inner_size(TRAY_POPOVER_WIDTH, TRAY_POPOVER_HEIGHT)
    .decorations(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false);

    #[cfg(target_os = "macos")]
    let builder = builder
        .transparent(true)
        .shadow(true)
        .visible_on_all_workspaces(true)
        .allow_link_preview(false);

    let win = builder.build()?;

    #[cfg(target_os = "macos")]
    configure_macos_floating_panel(&win, 12.0);

    let win_clone = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let _ = win_clone.hide();
        }
    });
    Ok(win)
}

pub fn prewarm_auxiliary_windows(app: &AppHandle) {
    let _ = ensure_quickbar_window(app);
    let _ = ensure_tray_popover_window(app);
}

pub fn toggle_quickbar(app: &AppHandle) {
    let Ok(win) = ensure_quickbar_window(app) else {
        return;
    };
    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }
    hide_tray_popover(app);
    let _ = win.center();
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(QUICKBAR_LABEL, "desktop:quickbar-opened", ());
}

pub fn show_quickbar(app: &AppHandle) {
    let Ok(win) = ensure_quickbar_window(app) else {
        return;
    };
    hide_tray_popover(app);
    let _ = win.center();
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(QUICKBAR_LABEL, "desktop:quickbar-opened", ());
}

pub fn hide_quickbar(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(QUICKBAR_LABEL) {
        let _ = win.hide();
    }
}

pub fn toggle_tray_popover(app: &AppHandle, anchor: Option<PhysicalPosition<f64>>) {
    let Ok(win) = ensure_tray_popover_window(app) else {
        return;
    };
    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }
    hide_quickbar(app);

    if let Some(pos) = anchor {
        let scale = win.scale_factor().unwrap_or(1.0);
        let width_px = (TRAY_POPOVER_WIDTH * scale) as i32;
        let height_px = (TRAY_POPOVER_HEIGHT * scale) as i32;
        let ax = pos.x as i32;
        let ay = pos.y as i32;
        if let Some(monitor) = find_monitor_for_point(app, ax, ay) {
            let (x, y) = compute_popover_position(ax, ay, width_px, height_px, monitor);
            let _ = win.set_position(PhysicalPosition::new(x, y));
        } else {
            let _ = win.center();
        }
    } else {
        let _ = win.center();
    }

    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(TRAY_POPOVER_LABEL, "desktop:tray-opened", ());
}

pub fn hide_tray_popover(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(TRAY_POPOVER_LABEL) {
        let _ = win.hide();
    }
}

/// Shows/focuses the main desktop window and dispatches in-place navigation to the New Task Composer.
/// Works both when the bundled UI is already mounted and on cold start (via `pending_navigation`).
pub fn open_main_new_task(app: &AppHandle) {
    hide_quickbar(app);
    hide_tray_popover(app);
    crate::tray::show_main_window(app);
    let state = app.state::<crate::DesktopAppState>();
    let _ = crate::commands::dispatch_main_navigation(
        app,
        &state,
        crate::commands::NavigatePayload::new_task(),
        crate::launcher_url(),
    );
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn register_quickbar_shortcut(
    app: &AppHandle,
    shortcut: &str,
    previous_shortcut: Option<&str>,
) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    let clean = shortcut.trim();
    if clean.is_empty() {
        return Err("快捷键不能为空".to_string());
    }
    // Validate syntax BEFORE touching any currently registered shortcut.
    let parsed: Shortcut = clean
        .parse()
        .map_err(|e| format!("快捷键「{clean}」格式无效: {e}"))?;

    let gs = app.global_shortcut();
    let prev_clean = previous_shortcut.map(str::trim).filter(|s| !s.is_empty());
    if prev_clean == Some(clean) && gs.is_registered(parsed) {
        return Ok(());
    }

    // Only unregister the previous binding once syntax is valid, and roll back if the new binding fails.
    if let Some(prev) = prev_clean {
        if let Ok(prev_parsed) = prev.parse::<Shortcut>() {
            let _ = gs.unregister(prev_parsed);
        }
    }

    let bind_result = gs.on_shortcut(parsed, |app_handle, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            open_main_new_task(app_handle);
        }
    });

    if let Err(err) = bind_result {
        if let Some(prev) = prev_clean {
            if let Ok(prev_parsed) = prev.parse::<Shortcut>() {
                let _ = gs.on_shortcut(prev_parsed, |app_handle, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        open_main_new_task(app_handle);
                    }
                });
            }
        }
        return Err(format!("注册全局快捷键「{clean}」失败: {err}"));
    }
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn register_quickbar_shortcut(
    _app: &AppHandle,
    _shortcut: &str,
    _previous_shortcut: Option<&str>,
) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_tray_popover_across_primary_and_negative_secondary_monitors() {
        // Right-edge bottom taskbar on primary 1920x1080
        let primary = MonitorRect { x: 0, y: 0, width: 1920, height: 1080 };
        let (x, y) = compute_popover_position(1900, 1060, 368, 480, primary);
        assert_eq!(x, 1920 - 368 - 8);
        assert_eq!(y, 1060 - 480 - 14);

        // Secondary monitor to the left (negative X)
        let left_mon = MonitorRect { x: -1920, y: 0, width: 1920, height: 1080 };
        let (lx, ly) = compute_popover_position(-100, 1060, 368, 480, left_mon);
        assert!(lx < 0 && lx + 368 <= -8);
        assert_eq!(ly, 1060 - 480 - 14);

        // Secondary monitor above (negative Y, top menu bar)
        let top_mon = MonitorRect { x: 0, y: -1080, width: 1920, height: 1080 };
        let (tx, ty) = compute_popover_position(1600, -1060, 368, 480, top_mon);
        assert_eq!(tx, 1600 - 184);
        assert_eq!(ty, -1060 + 12);
    }
}
