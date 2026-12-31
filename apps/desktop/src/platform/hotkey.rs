//! Global hotkey registration (`global-hotkey 0.11` under `gui` feature) and headless
//! shortcut parsing / controller abstraction (`Cmd+Shift+M` / `Ctrl+Shift+M`).

use serde::{Deserialize, Serialize};

use super::tray::format_shortcut_for_os;

pub const DEFAULT_SHORTCUT: &str = mgs_client::profiles::DEFAULT_QUICK_BAR_SHORTCUT;

/// Event emitted when the registered global shortcut is pressed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyEvent {
    pub shortcut: String,
}

/// Diagnostic status of the global hotkey registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyStatus {
    pub ready: bool,
    pub shortcut: String,
    pub display_label: String,
    pub detail: String,
}

/// Platform-independent parsed shortcut descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedShortcut {
    pub ctrl: bool,
    pub meta: bool,
    pub shift: bool,
    pub alt: bool,
    pub key: String,
    pub canonical: String,
}

/// Validates and parses a shortcut string such as `CommandOrControl+Shift+M`,
/// `Cmd+Shift+M`, `Ctrl+Shift+M`, or `Alt+Shift+Space`.
pub fn parse_shortcut(raw: &str, is_macos: bool) -> Result<ParsedShortcut, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("快捷键不能为空".to_string());
    }

    let mut ctrl = false;
    let mut meta = false;
    let mut shift = false;
    let mut alt = false;
    let mut key: Option<String> = None;

    for part in trimmed.split('+') {
        let token = part.trim();
        if token.is_empty() {
            return Err(format!("快捷键「{trimmed}」包含空键段"));
        }
        match token.to_ascii_lowercase().as_str() {
            "commandorcontrol" | "cmdorctrl" => {
                if is_macos {
                    meta = true;
                } else {
                    ctrl = true;
                }
            }
            "command" | "cmd" | "super" | "meta" => meta = true,
            "control" | "ctrl" => ctrl = true,
            "shift" => shift = true,
            "alt" | "option" => alt = true,
            other => {
                if key.is_some() {
                    return Err(format!("快捷键「{trimmed}」只能包含一个主键"));
                }
                let normalized = normalize_key_token(other)
                    .ok_or_else(|| format!("不支持的快捷键主键: {token}"))?;
                key = Some(normalized);
            }
        }
    }

    let key = key.ok_or_else(|| format!("快捷键「{trimmed}」缺少主键"))?;
    if !(ctrl || meta || alt) {
        return Err("全局快捷键至少需要包含 Command / Ctrl / Alt 修饰键".to_string());
    }

    Ok(ParsedShortcut {
        ctrl,
        meta,
        shift,
        alt,
        key,
        canonical: trimmed.to_string(),
    })
}

fn normalize_key_token(lower: &str) -> Option<String> {
    if lower.len() == 1 {
        let ch = lower.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(format!("Key{}", ch.to_ascii_uppercase()));
        }
        if ch.is_ascii_digit() {
            return Some(format!("Digit{ch}"));
        }
    }
    match lower {
        "space" => Some("Space".to_string()),
        "enter" | "return" => Some("Enter".to_string()),
        "escape" | "esc" => Some("Escape".to_string()),
        "tab" => Some("Tab".to_string()),
        "backspace" => Some("Backspace".to_string()),
        "slash" | "/" => Some("Slash".to_string()),
        "period" | "." => Some("Period".to_string()),
        "comma" | "," => Some("Comma".to_string()),
        "f1" => Some("F1".to_string()),
        "f2" => Some("F2".to_string()),
        "f3" => Some("F3".to_string()),
        "f4" => Some("F4".to_string()),
        "f5" => Some("F5".to_string()),
        "f6" => Some("F6".to_string()),
        "f7" => Some("F7".to_string()),
        "f8" => Some("F8".to_string()),
        "f9" => Some("F9".to_string()),
        "f10" => Some("F10".to_string()),
        "f11" => Some("F11".to_string()),
        "f12" => Some("F12".to_string()),
        _ => None,
    }
}

/// Headless-safe global hotkey manager contract.
pub trait HotkeyController: Send + Sync {
    fn rebind(&mut self, shortcut: &str) -> Result<HotkeyStatus, String>;
    fn status(&self) -> HotkeyStatus;
}

/// No-op fallback controller used in headless builds and automated tests.
#[derive(Debug, Clone)]
pub struct NoopHotkeyController {
    shortcut: String,
}

impl Default for NoopHotkeyController {
    fn default() -> Self {
        Self::new(DEFAULT_SHORTCUT)
    }
}

impl NoopHotkeyController {
    #[must_use]
    pub fn new(shortcut: impl Into<String>) -> Self {
        Self {
            shortcut: shortcut.into(),
        }
    }
}

impl HotkeyController for NoopHotkeyController {
    fn rebind(&mut self, shortcut: &str) -> Result<HotkeyStatus, String> {
        let parsed = parse_shortcut(shortcut, cfg!(target_os = "macos"))?;
        self.shortcut = parsed.canonical;
        Ok(self.status())
    }

    fn status(&self) -> HotkeyStatus {
        HotkeyStatus {
            ready: false,
            shortcut: self.shortcut.clone(),
            display_label: format_shortcut_for_os(&self.shortcut, cfg!(target_os = "macos")),
            detail: "Headless no-op hotkey controller".to_string(),
        }
    }
}

#[cfg(feature = "gui")]
mod native {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, RwLock};
    use std::time::Duration;

    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
    use tokio::sync::mpsc;

    use super::{HotkeyEvent, HotkeyStatus, ParsedShortcut, parse_shortcut};
    use crate::platform::tray::format_shortcut_for_os;

    /// Main-thread owner of `global-hotkey 0.11` (`Cmd+Shift+M` / `Ctrl+Shift+M`)
    /// with graceful fallback when running headless.
    pub struct DesktopHotkeyManager {
        manager: Option<GlobalHotKeyManager>,
        current_hotkey: Option<HotKey>,
        active_id: Arc<AtomicU32>,
        active_shortcut: Arc<RwLock<String>>,
        status: HotkeyStatus,
        stop_flag: Arc<AtomicBool>,
    }

    impl Drop for DesktopHotkeyManager {
        fn drop(&mut self) {
            self.stop_flag.store(true, Ordering::SeqCst);
            if let (Some(mgr), Some(hk)) = (self.manager.as_ref(), self.current_hotkey.take()) {
                let _ = mgr.unregister(hk);
            }
        }
    }

    impl DesktopHotkeyManager {
        /// Initializes the global hotkey manager on the main thread and registers `shortcut`.
        pub fn init(shortcut: &str) -> (Self, mpsc::UnboundedReceiver<HotkeyEvent>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let display_label = format_shortcut_for_os(shortcut, cfg!(target_os = "macos"));
            let active_id = Arc::new(AtomicU32::new(0));
            let active_shortcut = Arc::new(RwLock::new(shortcut.to_string()));
            let stop_flag = Arc::new(AtomicBool::new(false));

            let (manager, current_hotkey, ready, detail) = match GlobalHotKeyManager::new() {
                Ok(mgr) => match to_native_hotkey(shortcut) {
                    Ok(hk) => {
                        let id = hk.id();
                        match mgr.register(hk) {
                            Ok(()) => {
                                active_id.store(id, Ordering::SeqCst);
                                (
                                    Some(mgr),
                                    Some(hk),
                                    true,
                                    format!("Registered {display_label} (id={id})"),
                                )
                            }
                            Err(err) => (
                                Some(mgr),
                                None,
                                false,
                                format!(
                                    "Failed to register {display_label} (graceful fallback): {err}"
                                ),
                            ),
                        }
                    }
                    Err(err) => (
                        Some(mgr),
                        None,
                        false,
                        format!("Invalid hotkey «{shortcut}»: {err}"),
                    ),
                },
                Err(err) => (
                    None,
                    None,
                    false,
                    format!("GlobalHotKeyManager unavailable (graceful fallback): {err}"),
                ),
            };

            if manager.is_some() {
                let stop_bg = Arc::clone(&stop_flag);
                let id_bg = Arc::clone(&active_id);
                let sc_bg = Arc::clone(&active_shortcut);
                let _ = std::thread::Builder::new()
                    .name("mgs-desktop-hotkey-bridge".to_string())
                    .spawn(move || {
                        let rx_native = GlobalHotKeyEvent::receiver();
                        while !stop_bg.load(Ordering::Relaxed) {
                            let expected = id_bg.load(Ordering::Relaxed);
                            while let Ok(ev) = rx_native.try_recv() {
                                if expected != 0
                                    && ev.id == expected
                                    && ev.state == HotKeyState::Pressed
                                {
                                    let shortcut_str =
                                        sc_bg.read().unwrap_or_else(|e| e.into_inner()).clone();
                                    let _ = tx.send(HotkeyEvent {
                                        shortcut: shortcut_str,
                                    });
                                }
                            }
                            std::thread::sleep(Duration::from_millis(30));
                        }
                    });
            }

            let status = HotkeyStatus {
                ready,
                shortcut: shortcut.to_string(),
                display_label,
                detail,
            };

            (
                Self {
                    manager,
                    current_hotkey,
                    active_id,
                    active_shortcut,
                    status,
                    stop_flag,
                },
                rx,
            )
        }

        /// Re-registers the global shortcut with atomic rollback to the previous binding on error.
        pub fn rebind(&mut self, shortcut: &str) -> Result<HotkeyStatus, String> {
            let next_hk = to_native_hotkey(shortcut)?;
            let display_label = format_shortcut_for_os(shortcut, cfg!(target_os = "macos"));

            let Some(mgr) = self.manager.as_ref() else {
                self.status = HotkeyStatus {
                    ready: false,
                    shortcut: shortcut.to_string(),
                    display_label,
                    detail: "GlobalHotKeyManager unavailable in current session".to_string(),
                };
                return Ok(self.status.clone());
            };

            let prev_hk = self.current_hotkey.take();
            if let Some(prev) = prev_hk {
                let _ = mgr.unregister(prev);
            }

            match mgr.register(next_hk) {
                Ok(()) => {
                    let id = next_hk.id();
                    self.current_hotkey = Some(next_hk);
                    self.active_id.store(id, Ordering::SeqCst);
                    *self
                        .active_shortcut
                        .write()
                        .unwrap_or_else(|e| e.into_inner()) = shortcut.to_string();
                    self.status = HotkeyStatus {
                        ready: true,
                        shortcut: shortcut.to_string(),
                        display_label: display_label.clone(),
                        detail: format!("Registered {display_label} (id={id})"),
                    };
                    Ok(self.status.clone())
                }
                Err(err) => {
                    if let Some(prev) = prev_hk
                        && mgr.register(prev).is_ok()
                    {
                        self.current_hotkey = Some(prev);
                        self.active_id.store(prev.id(), Ordering::SeqCst);
                    }
                    Err(format!("注册全局快捷键「{shortcut}」失败: {err}"))
                }
            }
        }

        #[must_use]
        pub fn status(&self) -> &HotkeyStatus {
            &self.status
        }
    }

    fn to_native_hotkey(shortcut: &str) -> Result<HotKey, String> {
        let parsed = parse_shortcut(shortcut, cfg!(target_os = "macos"))?;
        let mods = modifiers_from_parsed(&parsed);
        let code = code_from_name(&parsed.key)
            .ok_or_else(|| format!("不支持的全局快捷键主键: {}", parsed.key))?;
        Ok(HotKey::new(Some(mods), code))
    }

    fn modifiers_from_parsed(parsed: &ParsedShortcut) -> Modifiers {
        let mut mods = Modifiers::empty();
        if parsed.ctrl {
            mods |= Modifiers::CONTROL;
        }
        if parsed.meta {
            mods |= Modifiers::META;
        }
        if parsed.shift {
            mods |= Modifiers::SHIFT;
        }
        if parsed.alt {
            mods |= Modifiers::ALT;
        }
        mods
    }

    fn code_from_name(name: &str) -> Option<Code> {
        match name {
            "KeyA" => Some(Code::KeyA),
            "KeyB" => Some(Code::KeyB),
            "KeyC" => Some(Code::KeyC),
            "KeyD" => Some(Code::KeyD),
            "KeyE" => Some(Code::KeyE),
            "KeyF" => Some(Code::KeyF),
            "KeyG" => Some(Code::KeyG),
            "KeyH" => Some(Code::KeyH),
            "KeyI" => Some(Code::KeyI),
            "KeyJ" => Some(Code::KeyJ),
            "KeyK" => Some(Code::KeyK),
            "KeyL" => Some(Code::KeyL),
            "KeyM" => Some(Code::KeyM),
            "KeyN" => Some(Code::KeyN),
            "KeyO" => Some(Code::KeyO),
            "KeyP" => Some(Code::KeyP),
            "KeyQ" => Some(Code::KeyQ),
            "KeyR" => Some(Code::KeyR),
            "KeyS" => Some(Code::KeyS),
            "KeyT" => Some(Code::KeyT),
            "KeyU" => Some(Code::KeyU),
            "KeyV" => Some(Code::KeyV),
            "KeyW" => Some(Code::KeyW),
            "KeyX" => Some(Code::KeyX),
            "KeyY" => Some(Code::KeyY),
            "KeyZ" => Some(Code::KeyZ),
            "Digit0" => Some(Code::Digit0),
            "Digit1" => Some(Code::Digit1),
            "Digit2" => Some(Code::Digit2),
            "Digit3" => Some(Code::Digit3),
            "Digit4" => Some(Code::Digit4),
            "Digit5" => Some(Code::Digit5),
            "Digit6" => Some(Code::Digit6),
            "Digit7" => Some(Code::Digit7),
            "Digit8" => Some(Code::Digit8),
            "Digit9" => Some(Code::Digit9),
            "Space" => Some(Code::Space),
            "Enter" => Some(Code::Enter),
            "Escape" => Some(Code::Escape),
            "Tab" => Some(Code::Tab),
            "Backspace" => Some(Code::Backspace),
            "Slash" => Some(Code::Slash),
            "Period" => Some(Code::Period),
            "Comma" => Some(Code::Comma),
            "F1" => Some(Code::F1),
            "F2" => Some(Code::F2),
            "F3" => Some(Code::F3),
            "F4" => Some(Code::F4),
            "F5" => Some(Code::F5),
            "F6" => Some(Code::F6),
            "F7" => Some(Code::F7),
            "F8" => Some(Code::F8),
            "F9" => Some(Code::F9),
            "F10" => Some(Code::F10),
            "F11" => Some(Code::F11),
            "F12" => Some(Code::F12),
            _ => None,
        }
    }
}

#[cfg(feature = "gui")]
pub use native::DesktopHotkeyManager;
