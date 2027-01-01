//! Design tokens, Plum Light/Dark themes, reading/density scales, reduced-motion preferences,
//! and `gpui-kit` theme bridge aligned with `docs/design/`.

pub mod tokens;
pub mod vendor_icons;

#[cfg(feature = "gui")]
pub mod gpui_bridge;
#[cfg(feature = "gui")]
pub mod ui_kit;

pub use tokens::{
    DensityTokens, ElevationTokens, LayoutMetrics, MangosteenColorPalette, MangosteenThemeMode,
    MangosteenThemeTokens, MotionPreference, MotionTimings, RadiusScale, ResolvedThemeMode,
    RgbaColor, ShadowLayer, SpacingScale, StatusColorTokens, TypographyScale, ZIndexLadder,
};
pub use vendor_icons::{ModelVendorId, resolve_model_vendor};

#[cfg(feature = "gui")]
pub use gpui_bridge::{
    ElevationShadows, HslaPalette, HslaStatusColors, MangosteenThemeGlobal, apply_mangosteen_theme,
    system_is_dark,
};
#[cfg(feature = "gui")]
pub use vendor_icons::model_vendor_icon;

/// Module linkage marker preserved for Phase 5 scaffolding compatibility.
pub const MODULE_READY: bool = true;
