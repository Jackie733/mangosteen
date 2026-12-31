//! Design tokens, Plum Light/Dark themes, reading/density scales, reduced-motion preferences,
//! and `gpui-kit` theme bridge aligned with `docs/design/`.

pub mod tokens;

#[cfg(feature = "gui")]
pub mod gpui_bridge;
#[cfg(feature = "gui")]
pub mod ui_kit;

pub use tokens::{
    DensityTokens, LayoutMetrics, MangosteenColorPalette, MangosteenThemeMode,
    MangosteenThemeTokens, MotionPreference, MotionTimings, ResolvedThemeMode, RgbaColor,
    SpacingScale, StatusColorTokens, TypographyScale, ZIndexLadder,
};

#[cfg(feature = "gui")]
pub use gpui_bridge::{MangosteenThemeGlobal, apply_mangosteen_theme, system_is_dark};

/// Module linkage marker preserved for Phase 5 scaffolding compatibility.
pub const MODULE_READY: bool = true;
