//! Platform window chrome helpers:
//! - Windows `GPUI_DISABLE_DIRECT_COMPOSITION=true` bootstrap helper (required for WebView2)
//! - Linux `WindowingModes::X11` selector (required for WebKitGTK `gpui-webview` embedding)
//! - macOS `objc2` traffic-light / frameless & floating panel helper (`#[cfg(target_os = "macos")]`)

use serde::{Deserialize, Serialize};

use crate::theme::LayoutMetrics;

pub const WINDOWS_DIRECT_COMPOSITION_ENV: &str = "GPUI_DISABLE_DIRECT_COMPOSITION";

/// Cross-platform logical window specification shared by GPUI shell & auxiliary windows.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromeSpec {
    pub width: f32,
    pub height: f32,
    pub min_width: f32,
    pub min_height: f32,
    pub frameless: bool,
    pub macos_traffic_light_x: f32,
    pub macos_traffic_light_y: f32,
    pub corner_radius: f32,
}

#[must_use]
pub const fn default_main_window_spec() -> WindowChromeSpec {
    let m = LayoutMetrics::MANGOSTEEN;
    WindowChromeSpec {
        width: m.default_window_width,
        height: m.default_window_height,
        min_width: m.min_window_width,
        min_height: m.min_window_height,
        frameless: true,
        // macOS close/min/zoom button frame height is 16px; y=12 gives an exact 40px titlebar
        // container (12 + 16 + 12 = 40px, vertical center = 20px) with equal top/bottom padding
        // and pixel-perfect alignment with our 40px expanded/collapsed sidebar top bar.
        macos_traffic_light_x: 14.0,
        macos_traffic_light_y: 12.0,
        corner_radius: m.paper_card_radius,
    }
}

#[must_use]
pub const fn default_quickbar_spec() -> WindowChromeSpec {
    WindowChromeSpec {
        width: 640.0,
        height: 380.0,
        min_width: 520.0,
        min_height: 280.0,
        frameless: true,
        macos_traffic_light_x: 0.0,
        macos_traffic_light_y: 0.0,
        corner_radius: 12.0,
    }
}

/// Applies the Windows WebView2 DirectComposition workaround **before** spawning threads or
/// initializing GPUI. Returns `true` when the environment variable was set (Windows only).
pub fn configure_windows_direct_composition() -> bool {
    #[cfg(target_os = "windows")]
    {
        if std::env::var_os(WINDOWS_DIRECT_COMPOSITION_ENV).is_none() {
            // SAFETY: Must be called single-threaded at process startup before GPUI/WebView2 init.
            unsafe {
                std::env::set_var(WINDOWS_DIRECT_COMPOSITION_ENV, "true");
            }
        }
        true
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Returns the Linux windowing backend name selected for `gpui-webview` compatibility.
#[must_use]
pub const fn preferred_linux_windowing_backend() -> &'static str {
    "x11"
}

/// Builds the platform-tuned `gpui_kit::Application`:
/// - On Linux: explicitly selects `WindowingModes::X11` so `gpui-webview` (WebKitGTK) can embed
///   reliably into X11 / XWayland windows.
/// - On macOS & Windows: uses the default native GPUI platform backend.
#[cfg(feature = "gui")]
pub fn create_gpui_application() -> gpui_kit::Application {
    let _ = configure_windows_direct_composition();
    #[cfg(target_os = "linux")]
    {
        gpui_kit::platform::linux(gpui_kit::WindowingModes::X11)
    }
    #[cfg(not(target_os = "linux"))]
    {
        gpui_kit::application()
    }
}

/// Constructs centered frameless `WindowOptions` for the Mangosteen main window:
/// - On macOS: enables native `WindowBackgroundAppearance::Blurred` (`NSVisualEffectView` vibrancy)
///   and places the traffic lights cleanly inside the `48px` unified full-height sidebar header.
/// - On Windows/Linux: uses `gpui_kit::component::TitleBar::window_options()` for custom chrome.
#[cfg(feature = "gui")]
pub fn main_window_options(cx: &gpui_kit::App) -> gpui_kit::WindowOptions {
    use gpui_kit::component::TitleBar;
    use gpui_kit::{
        TitlebarOptions, WindowBackgroundAppearance, WindowBounds, WindowOptions, point, px, size,
    };

    let spec = default_main_window_spec();
    let base = if cfg!(target_os = "macos") {
        WindowOptions {
            window_background: WindowBackgroundAppearance::Blurred,
            titlebar: Some(TitlebarOptions {
                title: None,
                appears_transparent: true,
                traffic_light_position: Some(point(
                    px(spec.macos_traffic_light_x),
                    px(spec.macos_traffic_light_y),
                )),
            }),
            ..Default::default()
        }
    } else {
        TitleBar::window_options()
    };

    WindowOptions {
        window_bounds: Some(WindowBounds::centered(
            None,
            size(px(spec.width), px(spec.height)),
            cx,
        )),
        window_min_size: Some(size(px(spec.min_width), px(spec.min_height))),
        ..base
    }
}

/// Configures a macOS `NSWindow` for seamless transparent titlebar integration while allowing
/// macOS to own native window corner rounding and drop shadows (Apple HIG T3).
///
/// # Safety
/// `raw_ns_window` must be a valid main-thread `NSWindow` pointer (or null, which is a no-op).
#[cfg(target_os = "macos")]
pub unsafe fn configure_macos_frameless_window(
    raw_ns_window: *mut std::ffi::c_void,
    _corner_radius: f64,
) {
    use objc2_app_kit::{NSWindow, NSWindowTitleVisibility};

    if raw_ns_window.is_null() {
        return;
    }
    let ns_win = unsafe { &*(raw_ns_window as *const NSWindow) };
    ns_win.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    ns_win.setTitlebarAppearsTransparent(true);
    ns_win.setHasShadow(true);
}

/// Configures a macOS floating auxiliary panel (QuickBar / Tray Popover) to float across spaces
/// with transparent rounded corners and shadow.
///
/// # Safety
/// `raw_ns_window` must be a valid main-thread `NSWindow` pointer (or null, which is a no-op).
#[cfg(target_os = "macos")]
pub unsafe fn configure_macos_floating_panel(
    raw_ns_window: *mut std::ffi::c_void,
    corner_radius: f64,
) {
    use objc2_app_kit::{NSColor, NSWindow, NSWindowCollectionBehavior};

    if raw_ns_window.is_null() {
        return;
    }
    let ns_win = unsafe { &*(raw_ns_window as *const NSWindow) };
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
