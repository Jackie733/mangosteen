//! System tray integration (`tray-icon 0.29` / `ksni` under `gui` feature) and headless
//! tray event routing traits/models.

use serde::{Deserialize, Serialize};

/// Canonical tray identifier matching the legacy Tauri desktop app.
pub const TRAY_ID: &str = "mangosteen-tray";

/// Menu & click actions routed from the native system tray into `DesktopAppController`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TrayAction {
    TrayClick,
    ShowWindow,
    HideWindow,
    ToggleWindow,
    OpenWorkspaceHome,
    OpenQuickBar,
    NewTask,
    OpenConnections,
    SwitchProfile { profile_id: String },
    QuitApp,
}

/// Profile item rendered inside the tray switcher section.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayProfileItem {
    pub id: String,
    pub name: String,
    pub is_active: bool,
    pub include_in_workspace: bool,
}

/// Immutable menu model driving both native `tray-icon` menus and headless tests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuModel {
    pub quick_bar_shortcut: String,
    pub profiles: Vec<TrayProfileItem>,
    pub badge_count: u32,
}

impl Default for TrayMenuModel {
    fn default() -> Self {
        Self {
            quick_bar_shortcut: mgs_client::profiles::DEFAULT_QUICK_BAR_SHORTCUT.to_string(),
            profiles: Vec::new(),
            badge_count: 0,
        }
    }
}

/// Runtime diagnostic status of the native system tray handle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatus {
    pub ready: bool,
    pub badge_count: u32,
    pub tooltip: String,
    pub detail: String,
}

/// Formats shortcut strings using native macOS glyphs (`⌘⇧M`) or readable Windows/Linux labels (`Ctrl+Shift+M`).
#[must_use]
pub fn format_shortcut_for_os(shortcut: &str, is_macos: bool) -> String {
    let trimmed = shortcut.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if !is_macos {
        let mut parts = Vec::new();
        for raw in trimmed.split('+') {
            let token = raw.trim();
            if token.is_empty() {
                continue;
            }
            let lower = token.to_ascii_lowercase();
            let formatted = match lower.as_str() {
                "commandorcontrol" | "cmdorctrl" | "control" | "ctrl" => "Ctrl".to_string(),
                "command" | "cmd" | "super" | "meta" => "Super".to_string(),
                "shift" => "Shift".to_string(),
                "alt" | "option" => "Alt".to_string(),
                "enter" | "return" => "Enter".to_string(),
                "escape" | "esc" => "Esc".to_string(),
                "space" => "Space".to_string(),
                _ if token.len() == 1 => token.to_ascii_uppercase(),
                _ => token.to_string(),
            };
            parts.push(formatted);
        }
        return parts.join("+");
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

/// Dynamic tooltip text reflecting pending attention badge counts.
#[must_use]
pub fn format_tray_tooltip(badge_count: u32) -> String {
    if badge_count > 0 {
        format!("Mangosteen · {badge_count} 项待处理")
    } else {
        "Mangosteen".to_string()
    }
}

/// Monitor rectangle used for clamping floating tray popovers across multi-monitor setups.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Computes a clamped tray popover position inside the monitor containing `anchor`,
/// preserving negative coordinates for monitors positioned left or above the primary display.
#[must_use]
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

/// Headless-safe trait for driving the system tray icon and dynamic badge/menu state.
pub trait TrayController: Send + Sync {
    fn update_menu(&self, model: &TrayMenuModel) -> Result<(), String>;
    fn update_badge(&self, badge_count: u32) -> Result<(), String>;
    fn status(&self) -> TrayStatus;
}

/// No-op tray controller used in headless builds and automated tests.
#[derive(Debug, Default)]
pub struct NoopTrayController {
    badge_count: std::sync::atomic::AtomicU32,
}

impl NoopTrayController {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl TrayController for NoopTrayController {
    fn update_menu(&self, model: &TrayMenuModel) -> Result<(), String> {
        self.badge_count
            .store(model.badge_count, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    fn update_badge(&self, badge_count: u32) -> Result<(), String> {
        self.badge_count
            .store(badge_count, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    fn status(&self) -> TrayStatus {
        let count = self.badge_count.load(std::sync::atomic::Ordering::Relaxed);
        TrayStatus {
            ready: false,
            badge_count: count,
            tooltip: format_tray_tooltip(count),
            detail: "Headless no-op tray controller".to_string(),
        }
    }
}

#[cfg(feature = "gui")]
mod native {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::time::Duration;

    use tokio::sync::mpsc;
    use tray_icon::menu::{Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem};
    use tray_icon::{
        Icon as TrayIconImage, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder,
        TrayIconEvent,
    };

    use super::{
        TRAY_ID, TrayAction, TrayMenuModel, TrayStatus, format_shortcut_for_os, format_tray_tooltip,
    };

    const ID_SHOW: &str = "tray_show";
    const ID_HIDE: &str = "tray_hide";
    const ID_OVERVIEW: &str = "tray_overview";
    const ID_QUICKBAR: &str = "tray_quickbar";
    const ID_NEW_TASK: &str = "tray_new_task";
    const ID_CONNECTIONS: &str = "tray_connections";
    const ID_QUIT: &str = "tray_quit";
    const PROFILE_PREFIX: &str = "profile:";

    /// Owns the native `tray-icon 0.29` (`ksni`) handle on the main thread and bridges
    /// menu/click events onto an async `tokio::sync::mpsc` channel.
    pub struct DesktopTrayManager {
        tray: Option<TrayIcon>,
        ready: bool,
        detail: String,
        badge_count: AtomicU32,
        stop_flag: Arc<AtomicBool>,
    }

    impl Drop for DesktopTrayManager {
        fn drop(&mut self) {
            self.stop_flag.store(true, Ordering::SeqCst);
        }
    }

    impl DesktopTrayManager {
        /// Initializes the native system tray on the main thread. Gracefully degrades when
        /// running in a headless session or without a Linux StatusNotifier watcher.
        pub fn init(model: &TrayMenuModel) -> (Self, mpsc::UnboundedReceiver<TrayAction>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let tooltip = format_tray_tooltip(model.badge_count);

            let (tray, ready, detail) = match build_menu(model) {
                Ok(menu) => match procedural_mangosteen_icon() {
                    Ok(icon) => match TrayIconBuilder::new()
                        .with_id(TRAY_ID)
                        .with_menu(Box::new(menu))
                        .with_tooltip(&tooltip)
                        .with_icon(icon)
                        .build()
                    {
                        Ok(t) => (
                            Some(t),
                            true,
                            "Active (Show/Hide, QuickBar, New Task, Quit registered)".to_string(),
                        ),
                        Err(err) => (
                            None,
                            false,
                            format!("Tray unavailable in current session (fallback): {err}"),
                        ),
                    },
                    Err(err) => (None, false, format!("Tray icon RGBA build failed: {err}")),
                },
                Err(err) => (None, false, format!("Tray menu build failed: {err}")),
            };

            let stop_flag = Arc::new(AtomicBool::new(false));
            if ready {
                let stop_bg = Arc::clone(&stop_flag);
                let _ = std::thread::Builder::new()
                    .name("mgs-desktop-tray-bridge".to_string())
                    .spawn(move || {
                        let menu_rx = MenuEvent::receiver();
                        let tray_rx = TrayIconEvent::receiver();
                        while !stop_bg.load(Ordering::Relaxed) {
                            while let Ok(ev) = menu_rx.try_recv() {
                                if let Some(action) = map_menu_id(ev.id.as_ref()) {
                                    let _ = tx.send(action);
                                }
                            }
                            while let Ok(ev) = tray_rx.try_recv() {
                                if matches!(
                                    ev,
                                    TrayIconEvent::Click {
                                        button: MouseButton::Left,
                                        button_state: MouseButtonState::Up,
                                        ..
                                    }
                                ) {
                                    let _ = tx.send(TrayAction::TrayClick);
                                }
                            }
                            std::thread::sleep(Duration::from_millis(35));
                        }
                    });
            }

            (
                Self {
                    tray,
                    ready,
                    detail,
                    badge_count: AtomicU32::new(model.badge_count),
                    stop_flag,
                },
                rx,
            )
        }

        pub fn update_menu(&self, model: &TrayMenuModel) -> Result<(), String> {
            self.badge_count.store(model.badge_count, Ordering::Relaxed);
            let Some(tray) = self.tray.as_ref() else {
                return Ok(());
            };
            let menu = build_menu(model)?;
            tray.set_menu(Some(Box::new(menu)));
            let _ = tray.set_tooltip(Some(format_tray_tooltip(model.badge_count)));
            Ok(())
        }

        pub fn update_badge(&self, badge_count: u32) -> Result<(), String> {
            self.badge_count.store(badge_count, Ordering::Relaxed);
            if let Some(tray) = self.tray.as_ref() {
                tray.set_tooltip(Some(format_tray_tooltip(badge_count)))
                    .map_err(|e| format!("更新托盘提示失败: {e}"))?;
            }
            Ok(())
        }

        #[must_use]
        pub fn status(&self) -> TrayStatus {
            let count = self.badge_count.load(Ordering::Relaxed);
            TrayStatus {
                ready: self.ready,
                badge_count: count,
                tooltip: format_tray_tooltip(count),
                detail: self.detail.clone(),
            }
        }
    }

    fn map_menu_id(id: &str) -> Option<TrayAction> {
        match id {
            ID_SHOW => Some(TrayAction::ShowWindow),
            ID_HIDE => Some(TrayAction::HideWindow),
            ID_OVERVIEW => Some(TrayAction::OpenWorkspaceHome),
            ID_QUICKBAR => Some(TrayAction::OpenQuickBar),
            ID_NEW_TASK => Some(TrayAction::NewTask),
            ID_CONNECTIONS => Some(TrayAction::OpenConnections),
            ID_QUIT => Some(TrayAction::QuitApp),
            other => other
                .strip_prefix(PROFILE_PREFIX)
                .filter(|s| !s.is_empty())
                .map(|pid| TrayAction::SwitchProfile {
                    profile_id: pid.to_string(),
                }),
        }
    }

    fn build_menu(model: &TrayMenuModel) -> Result<Menu, String> {
        let menu = Menu::new();
        let show = MenuItem::with_id(MenuId::new(ID_SHOW), "显示主窗口", true, None);
        let hide = MenuItem::with_id(MenuId::new(ID_HIDE), "隐藏窗口", true, None);
        let overview = MenuItem::with_id(MenuId::new(ID_OVERVIEW), "工作空间总览", true, None);
        let shortcut = format_shortcut_for_os(&model.quick_bar_shortcut, cfg!(target_os = "macos"));
        let quickbar_label = if shortcut.is_empty() {
            "快速派发任务".to_string()
        } else {
            format!("快速派发任务 ({shortcut})")
        };
        let quickbar = MenuItem::with_id(MenuId::new(ID_QUICKBAR), quickbar_label, true, None);
        let new_task = MenuItem::with_id(MenuId::new(ID_NEW_TASK), "新建任务", true, None);
        let connections = MenuItem::with_id(MenuId::new(ID_CONNECTIONS), "连接管理…", true, None);

        menu.append_items(&[
            &show,
            &hide,
            &PredefinedMenuItem::separator(),
            &overview,
            &quickbar,
            &new_task,
            &connections,
        ])
        .map_err(|e| format!("构造托盘菜单失败: {e}"))?;

        if !model.profiles.is_empty() {
            menu.append(&PredefinedMenuItem::separator())
                .map_err(|e| format!("追加托盘分隔线失败: {e}"))?;
            for profile in &model.profiles {
                let prefix = if profile.is_active {
                    "✓ "
                } else if profile.include_in_workspace {
                    "• "
                } else {
                    "   "
                };
                let item = MenuItem::with_id(
                    MenuId::new(format!("{PROFILE_PREFIX}{}", profile.id)),
                    format!("{prefix}{}", profile.name),
                    true,
                    None,
                );
                menu.append(&item)
                    .map_err(|e| format!("追加设备菜单项失败: {e}"))?;
            }
        }

        let quit = MenuItem::with_id(MenuId::new(ID_QUIT), "退出 Mangosteen", true, None);
        menu.append_items(&[&PredefinedMenuItem::separator(), &quit])
            .map_err(|e| format!("追加退出菜单项失败: {e}"))?;
        Ok(menu)
    }

    /// Generates a 16x16 RGBA Plum Mangosteen badge icon so no external PNG asset is needed.
    fn procedural_mangosteen_icon() -> Result<TrayIconImage, tray_icon::BadIcon> {
        const W: u32 = 16;
        const H: u32 = 16;
        let mut rgba = Vec::with_capacity((W * H * 4) as usize);
        for y in 0..H {
            for x in 0..W {
                let dx = x as f32 - 7.5;
                let dy = y as f32 - 7.5;
                let dist = (dx * dx + dy * dy).sqrt();
                if dist <= 6.8 {
                    if dist <= 3.0 {
                        // Light plum core (#f5d0fe)
                        rgba.extend_from_slice(&[0xF5, 0xD0, 0xFE, 0xFF]);
                    } else {
                        // Brand Mangosteen plum shell (#7a2264)
                        rgba.extend_from_slice(&[0x7A, 0x22, 0x64, 0xFF]);
                    }
                } else {
                    rgba.extend_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
        TrayIconImage::from_rgba(rgba, W, H)
    }
}

#[cfg(feature = "gui")]
pub use native::DesktopTrayManager;
