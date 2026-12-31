//! OS integration: native keychain (`keyring 3`), system tray (`tray-icon 0.29` / `ksni`),
//! global hotkey (`global-hotkey 0.11`), single-instance deep-link forwarder, and platform
//! window chrome helpers.

pub mod hotkey;
pub mod keychain;
pub mod single_instance;
pub mod tray;
pub mod window_chrome;

pub use hotkey::{
    DEFAULT_SHORTCUT, HotkeyController, HotkeyEvent, HotkeyStatus, NoopHotkeyController,
    ParsedShortcut, parse_shortcut,
};
pub use keychain::{
    FEISHU_APP_SECRET_NAME, KEYRING_SERVICE, MemorySecretStore, OsKeychainStore, SecretStore,
    delete_hub_password, delete_named_secret, has_hub_password, has_named_secret,
    load_hub_password, load_named_secret, store_hub_password, store_named_secret,
};
pub use single_instance::{
    SingleInstanceActivation, SingleInstanceGuard, SingleInstanceOutcome, acquire_or_forward,
    extract_deeplinks_from_argv,
};
pub use tray::{
    MonitorRect, NoopTrayController, TRAY_ID, TrayAction, TrayController, TrayMenuModel,
    TrayProfileItem, TrayStatus, compute_popover_position, format_shortcut_for_os,
    format_tray_tooltip,
};
pub use window_chrome::{
    WINDOWS_DIRECT_COMPOSITION_ENV, WindowChromeSpec, configure_windows_direct_composition,
    default_main_window_spec, default_quickbar_spec, preferred_linux_windowing_backend,
};

#[cfg(feature = "gui")]
pub use hotkey::DesktopHotkeyManager;
#[cfg(feature = "gui")]
pub use tray::DesktopTrayManager;
#[cfg(feature = "gui")]
pub use window_chrome::{create_gpui_application, main_window_options};
