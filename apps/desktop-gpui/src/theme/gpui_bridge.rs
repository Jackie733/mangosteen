//! Bridge mapping Mangosteen Plum Light & Plum Dark tokens onto `gpui_kit::component::Theme`.

use std::time::Duration;

use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, Global, Hsla, px, rgba};

use super::tokens::{
    MangosteenThemeMode, MangosteenThemeTokens, MotionPreference, ResolvedThemeMode, RgbaColor,
};

impl RgbaColor {
    /// Converts this 8-bit sRGB color token into a GPUI `Hsla` color.
    #[must_use]
    pub fn to_hsla(self) -> Hsla {
        Hsla::from(rgba(self.to_rgba_u32()))
    }
}

/// GPUI global storing the full resolved Mangosteen token bundle (5-tier surfaces, Plum brand,
/// reading measure, compact density constants, and reduced-motion timings).
#[derive(Debug, Clone)]
pub struct MangosteenThemeGlobal {
    pub requested_mode: MangosteenThemeMode,
    pub tokens: MangosteenThemeTokens,
}

impl Global for MangosteenThemeGlobal {}

impl MangosteenThemeGlobal {
    #[must_use]
    pub fn global(cx: &App) -> &Self {
        cx.global::<Self>()
    }

    #[must_use]
    pub fn try_global(cx: &App) -> Option<&Self> {
        cx.try_global::<Self>()
    }
}

/// Detects whether the host platform window appearance is dark.
#[must_use]
pub fn system_is_dark(cx: &App) -> bool {
    matches!(
        cx.window_appearance(),
        gpui_kit::WindowAppearance::Dark | gpui_kit::WindowAppearance::VibrantDark
    )
}

/// Applies Mangosteen's Plum Light or Plum Dark semantic tokens and motion preference
/// onto both `gpui_kit::component::Theme` and [`MangosteenThemeGlobal`].
pub fn apply_mangosteen_theme(
    mode: MangosteenThemeMode,
    motion: MotionPreference,
    cx: &mut App,
) -> MangosteenThemeTokens {
    let resolved = mode.resolve(system_is_dark(cx));
    let tokens = MangosteenThemeTokens::for_resolved(resolved, motion);

    let gpui_mode = match resolved {
        ResolvedThemeMode::Light => ThemeMode::Light,
        ResolvedThemeMode::Dark => ThemeMode::Dark,
    };

    // Switch base light/dark mode first so `Theme::update` overlays our exact Plum tokens cleanly.
    Theme::change(gpui_mode, None, cx);

    let p = tokens.palette;
    let m = tokens.motion;
    let layout = tokens.layout;
    let typo = tokens.typography;

    Theme::update(cx, |theme| {
        // 5-tier surfaces & neutral chrome
        theme.colors.background = p.surface_paper.to_hsla();
        theme.colors.foreground = p.text_primary.to_hsla();
        theme.colors.sidebar = p.surface_navigator.to_hsla();
        theme.colors.sidebar_foreground = p.text_primary.to_hsla();
        theme.colors.sidebar_border = p.border.to_hsla();
        theme.colors.sidebar_accent = p.accent.to_hsla();
        theme.colors.sidebar_accent_foreground = p.text_primary.to_hsla();
        theme.colors.sidebar_primary = p.brand.to_hsla();
        theme.colors.sidebar_primary_foreground = p.brand_foreground.to_hsla();

        theme.colors.title_bar = p.surface_navigator.to_hsla();
        theme.colors.title_bar_border = gpui_kit::transparent_black();
        theme.colors.status_bar = p.surface_navigator.to_hsla();
        theme.colors.status_bar_border = p.border.to_hsla();

        theme.colors.popover = p.surface_floating.to_hsla();
        theme.colors.popover_foreground = p.text_primary.to_hsla();
        theme.colors.overlay = p.backdrop.to_hsla();

        // Neutral hover accent invariant: NEVER map `accent` to Plum brand purple.
        theme.colors.accent = p.accent.to_hsla();
        theme.colors.accent_foreground = p.accent_foreground.to_hsla();

        // Primary actions use crisp monochrome ink (`--primary`), keeping Plum `--brand`
        // surgical for BrandMark, active indicators, links, and focus rings (`docs/design/principles.md`).
        theme.colors.primary = p.primary.to_hsla();
        theme.colors.primary_foreground = p.primary_foreground.to_hsla();
        theme.colors.primary_hover = p.primary.mix_srgb(p.surface_paper, 86.0).to_hsla();
        theme.colors.primary_active = p.primary.mix_srgb(p.surface_paper, 78.0).to_hsla();

        theme.colors.secondary = p.secondary.to_hsla();
        theme.colors.secondary_foreground = p.secondary_foreground.to_hsla();
        theme.colors.secondary_hover = p.accent.composite_over(p.secondary).to_hsla();
        theme.colors.secondary_active = p.border.to_hsla();

        theme.colors.muted = p.muted.to_hsla();
        theme.colors.muted_foreground = p.muted_foreground.to_hsla();

        // Borders, focus ring, links, inputs, selection
        theme.colors.border = p.border.to_hsla();
        theme.colors.input = p.input_border.to_hsla();
        theme.colors.ring = p.ring.to_hsla();
        theme.colors.caret = p.brand.to_hsla();
        theme.colors.link = p.brand_text.to_hsla();
        theme.colors.link_hover = p.brand.to_hsla();
        theme.colors.link_active = p.brand.to_hsla();
        theme.colors.selection = p.brand_soft.to_hsla();

        // Lists & Tabs
        theme.colors.list = p.surface_navigator.to_hsla();
        theme.colors.list_hover = p.accent.composite_over(p.surface_navigator).to_hsla();
        theme.colors.list_active = p.brand_soft.to_hsla();
        theme.colors.list_active_border = p.brand.to_hsla();
        theme.colors.list_head = p.surface_sunken.to_hsla();
        theme.colors.tab_bar = p.surface_sunken.to_hsla();
        theme.colors.tab = p.surface_sunken.to_hsla();
        theme.colors.tab_foreground = p.text_secondary.to_hsla();
        theme.colors.tab_active = p.surface_paper.to_hsla();
        theme.colors.tab_active_foreground = p.text_primary.to_hsla();

        // 4 functional status roles
        theme.colors.info = p.info.solid.to_hsla();
        theme.colors.info_foreground = p.info.on_solid.to_hsla();
        theme.colors.success = p.success.solid.to_hsla();
        theme.colors.success_foreground = p.success.on_solid.to_hsla();
        theme.colors.warning = p.warning.solid.to_hsla();
        theme.colors.warning_foreground = p.warning.on_solid.to_hsla();
        theme.colors.danger = p.danger.solid.to_hsla();
        theme.colors.danger_foreground = p.danger.on_solid.to_hsla();

        // Typography & Geometry
        theme.font_size = px(typo.base_size);
        theme.mono_font_size = px(typo.mono_size);
        theme.radius = px(layout.control_radius);
        theme.radius_lg = px(layout.paper_card_radius);
        theme.window_radius = px(layout.paper_card_radius);
        theme.focus_ring = true;

        // Motion preference (`prefers-reduced-motion`)
        theme.motion.duration_instant = Duration::from_millis(m.instant_ms);
        theme.motion.duration_fast = Duration::from_millis(m.fast_ms);
        theme.motion.duration_normal = Duration::from_millis(m.panel_reveal_ms);
        theme.motion.duration_slow = Duration::from_millis(m.toast_success_ms);
    });

    Theme::sync_scrollbar_appearance(cx);

    cx.set_global(MangosteenThemeGlobal {
        requested_mode: mode,
        tokens: tokens.clone(),
    });

    tokens
}
