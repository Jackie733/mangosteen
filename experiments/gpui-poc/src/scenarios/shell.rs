//! Scenario 2: Desktop Shell — Frameless TitleBar, System Tray (`tray-icon` ksni),
//! Global Hotkey (`global-hotkey`), and Light/Dark Theme Toggle.

use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, Theme, ThemeMode, h_flex, v_flex};
use gpui_kit::*;
use tray_icon::menu::{Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon as TrayIconImage, TrayIcon, TrayIconBuilder, TrayIconEvent};

#[derive(Debug, Clone)]
pub enum ShellSignal {
    TrayClick,
    ShowWindow,
    HideWindow,
    ToggleWindow,
    QuitApp,
    GlobalHotkeyTriggered,
}

#[derive(Debug, Clone)]
pub struct DesktopShellStatus {
    pub tray_ready: bool,
    pub tray_detail: String,
    pub hotkey_ready: bool,
    pub hotkey_detail: String,
    pub shortcut_label: &'static str,
}

/// Owns the native `TrayIcon` and `GlobalHotKeyManager` handles so they stay alive
/// for the lifetime of the application on the main thread (required by macOS AppKit / Win32).
pub struct DesktopShellHandles {
    pub _tray: Option<TrayIcon>,
    pub _hotkey_manager: Option<GlobalHotKeyManager>,
    pub status: DesktopShellStatus,
}

pub fn init_desktop_shell() -> (DesktopShellHandles, smol::channel::Receiver<ShellSignal>) {
    let (tx, rx) = smol::channel::unbounded::<ShellSignal>();

    let show_id = MenuId::new("mgs-poc-show");
    let hide_id = MenuId::new("mgs-poc-hide");
    let quit_id = MenuId::new("mgs-poc-quit");

    // 1. Initialize system tray (gracefully falls back when headless / no StatusNotifier daemon)
    let (tray, tray_ready, tray_detail) = build_tray_icon(&show_id, &hide_id, &quit_id);

    // 2. Initialize global hotkey (Cmd+Shift+M on macOS, Ctrl+Shift+M on Windows/Linux)
    #[cfg(target_os = "macos")]
    let (modifiers, shortcut_label) = (Modifiers::SUPER | Modifiers::SHIFT, "Cmd+Shift+M");
    #[cfg(not(target_os = "macos"))]
    let (modifiers, shortcut_label) = (Modifiers::CONTROL | Modifiers::SHIFT, "Ctrl+Shift+M");

    let (hotkey_manager, hotkey_id, hotkey_ready, hotkey_detail) =
        register_global_hotkey(modifiers, Code::KeyM, shortcut_label);

    // 3. Bridge native crossbeam receivers onto a lightweight background thread -> smol::channel
    let show_id_bg = show_id.clone();
    let hide_id_bg = hide_id.clone();
    let quit_id_bg = quit_id.clone();

    std::thread::Builder::new()
        .name("mgs-poc-shell-bridge".to_string())
        .spawn(move || {
            let menu_rx = MenuEvent::receiver();
            let tray_rx = TrayIconEvent::receiver();
            let hotkey_rx = GlobalHotKeyEvent::receiver();

            loop {
                while let Ok(ev) = menu_rx.try_recv() {
                    let sig = if ev.id == show_id_bg {
                        Some(ShellSignal::ShowWindow)
                    } else if ev.id == hide_id_bg {
                        Some(ShellSignal::HideWindow)
                    } else if ev.id == quit_id_bg {
                        Some(ShellSignal::QuitApp)
                    } else {
                        None
                    };
                    if let Some(sig) = sig {
                        let _ = tx.try_send(sig);
                    }
                }

                while let Ok(ev) = tray_rx.try_recv() {
                    if matches!(ev, TrayIconEvent::Click { .. }) {
                        let _ = tx.try_send(ShellSignal::TrayClick);
                    }
                }

                while let Ok(ev) = hotkey_rx.try_recv() {
                    if Some(ev.id) == hotkey_id && ev.state == HotKeyState::Pressed {
                        let _ = tx.try_send(ShellSignal::GlobalHotkeyTriggered);
                    }
                }

                std::thread::sleep(std::time::Duration::from_millis(35));
            }
        })
        .ok();

    let handles = DesktopShellHandles {
        _tray: tray,
        _hotkey_manager: hotkey_manager,
        status: DesktopShellStatus {
            tray_ready,
            tray_detail,
            hotkey_ready,
            hotkey_detail,
            shortcut_label,
        },
    };

    (handles, rx)
}

fn build_tray_icon(
    show_id: &MenuId,
    hide_id: &MenuId,
    quit_id: &MenuId,
) -> (Option<TrayIcon>, bool, String) {
    let menu = Menu::new();
    let show_item = MenuItem::with_id(show_id.clone(), "Show Window", true, None);
    let hide_item = MenuItem::with_id(hide_id.clone(), "Hide / Minimize", true, None);
    let sep = PredefinedMenuItem::separator();
    let quit_item = MenuItem::with_id(quit_id.clone(), "Quit GPUI PoC", true, None);

    if let Err(err) = menu.append_items(&[&show_item, &hide_item, &sep, &quit_item]) {
        return (None, false, format!("Menu build failed (fallback): {err}"));
    }

    let icon = match procedural_mangosteen_icon() {
        Ok(icon) => icon,
        Err(err) => return (None, false, format!("Tray icon RGBA error: {err}")),
    };

    match TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("Mangosteen GPUI Phase 0 PoC")
        .with_icon(icon)
        .build()
    {
        Ok(tray) => (
            Some(tray),
            true,
            "Active (Show / Hide / Quit menu registered)".to_string(),
        ),
        Err(err) => (
            None,
            false,
            format!("Unavailable in current session (graceful fallback): {err}"),
        ),
    }
}

fn register_global_hotkey(
    modifiers: Modifiers,
    code: Code,
    label: &str,
) -> (Option<GlobalHotKeyManager>, Option<u32>, bool, String) {
    let manager = match GlobalHotKeyManager::new() {
        Ok(m) => m,
        Err(err) => {
            return (
                None,
                None,
                false,
                format!("GlobalHotKeyManager init unavailable (graceful fallback): {err}"),
            );
        }
    };

    let hotkey = HotKey::new(Some(modifiers), code);
    let id = hotkey.id();
    match manager.register(hotkey) {
        Ok(()) => (
            Some(manager),
            Some(id),
            true,
            format!("Registered {label} (id={id})"),
        ),
        Err(err) => (
            Some(manager),
            None,
            false,
            format!("Failed to register {label} (graceful fallback): {err}"),
        ),
    }
}

/// Generates a 16x16 RGBA purple Mangosteen badge icon so no external PNG asset is needed.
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
                    // Inner white/violet core
                    rgba.extend_from_slice(&[0xE9, 0xD5, 0xFF, 0xFF]);
                } else {
                    // Mangosteen purple shell
                    rgba.extend_from_slice(&[0x7C, 0x3A, 0xED, 0xFF]);
                }
            } else {
                rgba.extend_from_slice(&[0, 0, 0, 0]);
            }
        }
    }
    TrayIconImage::from_rgba(rgba, W, H)
}

pub struct ShellScenario {
    status: DesktopShellStatus,
    events: Vec<String>,
    window_hidden: bool,
}

impl ShellScenario {
    pub fn new(status: DesktopShellStatus) -> Self {
        let mut events = Vec::new();
        events.push(format!("Tray: {}", status.tray_detail));
        events.push(format!("Hotkey: {}", status.hotkey_detail));
        Self {
            status,
            events,
            window_hidden: false,
        }
    }

    pub fn handle_signal(
        &mut self,
        signal: ShellSignal,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match signal {
            ShellSignal::TrayClick => {
                self.push_event("Tray icon clicked -> focusing window");
                self.window_hidden = false;
                cx.activate(true);
                window.activate_window();
            }
            ShellSignal::ShowWindow => {
                self.push_event("Tray menu: Show Window");
                self.window_hidden = false;
                cx.activate(true);
                window.activate_window();
            }
            ShellSignal::HideWindow => {
                self.push_event("Tray menu: Hide / Minimize Window");
                self.window_hidden = true;
                window.minimize_window();
            }
            ShellSignal::ToggleWindow | ShellSignal::GlobalHotkeyTriggered => {
                let is_active = window.is_window_active();
                if is_active && !self.window_hidden {
                    self.push_event(format!(
                        "Global hotkey ({}) -> minimizing window",
                        self.status.shortcut_label
                    ));
                    self.window_hidden = true;
                    window.minimize_window();
                } else {
                    self.push_event(format!(
                        "Global hotkey ({}) -> activating window",
                        self.status.shortcut_label
                    ));
                    self.window_hidden = false;
                    cx.activate(true);
                    window.activate_window();
                }
            }
            ShellSignal::QuitApp => {
                self.push_event("Tray menu: Quit GPUI PoC");
                cx.quit();
            }
        }
        cx.notify();
    }

    fn push_event(&mut self, msg: impl Into<String>) {
        self.events.insert(0, msg.into());
        self.events.truncate(16);
    }
}

impl Render for ShellScenario {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let is_dark = theme.is_dark();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let green = theme.green;
        let warning = theme.warning;

        v_flex()
            .id("scenario-shell")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .gap_4()
            .child(
                v_flex()
                    .gap_1()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("Scenario 2 — Desktop Shell (TitleBar, Tray, Global Hotkey, Theme)"),
                    )
                    .child(
                        div().text_xs().text_color(muted).child(
                            "Frameless TitleBar runs at the top of this window (macOS traffic light spacing + Windows/Linux drag & controls).",
                        ),
                    ),
            )
            // Status Cards
            .child(
                h_flex()
                    .gap_3()
                    .child(
                        v_flex()
                            .flex_1()
                            .p_3()
                            .rounded_md()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .gap_1()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child("System Tray (`tray-icon` ksni)"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(if self.status.tray_ready { green } else { warning })
                                    .child(self.status.tray_detail.clone()),
                            ),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .p_3()
                            .rounded_md()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .gap_1()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!(
                                        "Global Hotkey ({})",
                                        self.status.shortcut_label
                                    )),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(if self.status.hotkey_ready {
                                        green
                                    } else {
                                        warning
                                    })
                                    .child(self.status.hotkey_detail.clone()),
                            ),
                    ),
            )
            // Interactive Controls
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
                    .border_1()
                    .border_color(border)
                    .gap_3()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .child("Interactive Shell Controls"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .flex_wrap()
                            .child(
                                Button::new("shell-toggle-theme")
                                    .primary()
                                    .small()
                                    .label(if is_dark {
                                        "Switch to Light Theme"
                                    } else {
                                        "Switch to Dark Theme"
                                    })
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let next = if cx.theme().is_dark() {
                                            ThemeMode::Light
                                        } else {
                                            ThemeMode::Dark
                                        };
                                        Theme::change(next, Some(window), cx);
                                        this.push_event(format!("Theme switched to {:?}", next));
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("shell-minimize")
                                    .small()
                                    .outline()
                                    .label("Minimize Window")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.window_hidden = true;
                                        this.push_event("Window minimized via button");
                                        window.minimize_window();
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("shell-simulate-hotkey")
                                    .small()
                                    .outline()
                                    .label("Simulate Hotkey Toggle")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.handle_signal(
                                            ShellSignal::ToggleWindow,
                                            window,
                                            cx,
                                        );
                                    })),
                            )
                            .child(
                                Button::new("shell-quit")
                                    .danger()
                                    .small()
                                    .label("Quit App")
                                    .on_click(|_, _, cx| {
                                        cx.quit();
                                    }),
                            ),
                    )
                    .child(
                        div().text_xs().text_color(muted).child(format!(
                            "Platform: {} | Active Theme: {} | Window Hidden Flag: {}",
                            std::env::consts::OS,
                            if is_dark { "Dark" } else { "Light" },
                            self.window_hidden
                        )),
                    ),
            )
            // Event Log
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("Shell & Hotkey Event Log"),
                    )
                    .children(
                        self.events
                            .iter()
                            .map(|ev| div().text_xs().text_color(muted).child(ev.clone())),
                    ),
            )
    }
}
