//! Bridge mapping Mangosteen Plum Light & Plum Dark tokens onto `gpui_kit::component::Theme`.

use std::time::Duration;

use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, BoxShadow, Global, Hsla, point, px, rgba};

use super::tokens::{
    ElevationTokens, MangosteenColorPalette, MangosteenThemeMode, MangosteenThemeTokens,
    MotionPreference, ResolvedThemeMode, RgbaColor, ShadowLayer, StatusColorTokens,
};

impl RgbaColor {
    /// Converts this 8-bit sRGB color token into a GPUI `Hsla` color.
    #[must_use]
    pub fn to_hsla(self) -> Hsla {
        Hsla::from(rgba(self.to_rgba_u32()))
    }
}

impl ShadowLayer {
    /// Converts this pure-Rust shadow layer token into a GPUI `BoxShadow`.
    #[must_use]
    pub fn to_box_shadow(self) -> BoxShadow {
        BoxShadow {
            color: self.color.to_hsla(),
            offset: point(px(self.offset_x), px(self.offset_y)),
            blur_radius: px(self.blur_radius),
            spread_radius: px(self.spread_radius),
            inset: self.inset,
        }
    }
}

/// Precomputed GPUI `Hsla` status colors (computed once per theme switch for 120Hz zero-overhead render).
#[derive(Debug, Clone, Copy)]
pub struct HslaStatusColors {
    pub raw: Hsla,
    pub text: Hsla,
    pub soft: Hsla,
    pub solid: Hsla,
    pub on_solid: Hsla,
}

impl From<StatusColorTokens> for HslaStatusColors {
    fn from(s: StatusColorTokens) -> Self {
        Self {
            raw: s.raw.to_hsla(),
            text: s.text.to_hsla(),
            soft: s.soft.to_hsla(),
            solid: s.solid.to_hsla(),
            on_solid: s.on_solid.to_hsla(),
        }
    }
}

/// Precomputed GPUI `Hsla` palette cached inside [`MangosteenThemeGlobal`].
#[derive(Debug, Clone, Copy)]
pub struct HslaPalette {
    pub surface_navigator: Hsla,
    pub surface_navigator_vibrant: Hsla,
    pub surface_sunken: Hsla,
    pub surface_paper: Hsla,
    pub surface_raised: Hsla,
    pub surface_floating: Hsla,
    pub text_primary: Hsla,
    pub text_secondary: Hsla,
    pub text_tertiary: Hsla,
    pub border: Hsla,
    pub border_strong: Hsla,
    pub border_control: Hsla,
    pub input_border: Hsla,
    pub brand: Hsla,
    pub brand_text: Hsla,
    pub brand_foreground: Hsla,
    pub brand_soft: Hsla,
    pub accent: Hsla,
    pub accent_foreground: Hsla,
    pub active_tint: Hsla,
    pub primary: Hsla,
    pub primary_foreground: Hsla,
    pub secondary: Hsla,
    pub secondary_foreground: Hsla,
    pub muted: Hsla,
    pub muted_foreground: Hsla,
    pub ring: Hsla,
    pub backdrop: Hsla,
    pub dark_specular_highlight: Hsla,
    pub info: HslaStatusColors,
    pub success: HslaStatusColors,
    pub warning: HslaStatusColors,
    pub danger: HslaStatusColors,
}

impl HslaPalette {
    #[must_use]
    pub fn from_palette(p: &MangosteenColorPalette, is_dark: bool) -> Self {
        Self {
            surface_navigator: p.surface_navigator.to_hsla(),
            surface_navigator_vibrant: p.surface_navigator_vibrant(is_dark).to_hsla(),
            surface_sunken: p.surface_sunken.to_hsla(),
            surface_paper: p.surface_paper.to_hsla(),
            surface_raised: p.surface_raised.to_hsla(),
            surface_floating: p.surface_floating.to_hsla(),
            text_primary: p.text_primary.to_hsla(),
            text_secondary: p.text_secondary.to_hsla(),
            text_tertiary: p.text_tertiary.to_hsla(),
            border: p.border.to_hsla(),
            border_strong: p.border_strong.to_hsla(),
            border_control: p.border_control.to_hsla(),
            input_border: p.input_border.to_hsla(),
            brand: p.brand.to_hsla(),
            brand_text: p.brand_text.to_hsla(),
            brand_foreground: p.brand_foreground.to_hsla(),
            brand_soft: p.brand_soft.to_hsla(),
            accent: p.accent.to_hsla(),
            accent_foreground: p.accent_foreground.to_hsla(),
            active_tint: p.active_tint.to_hsla(),
            primary: p.primary.to_hsla(),
            primary_foreground: p.primary_foreground.to_hsla(),
            secondary: p.secondary.to_hsla(),
            secondary_foreground: p.secondary_foreground.to_hsla(),
            muted: p.muted.to_hsla(),
            muted_foreground: p.muted_foreground.to_hsla(),
            ring: p.ring.to_hsla(),
            backdrop: p.backdrop.to_hsla(),
            dark_specular_highlight: p.dark_specular_highlight.to_hsla(),
            info: HslaStatusColors::from(p.info),
            success: HslaStatusColors::from(p.success),
            warning: HslaStatusColors::from(p.warning),
            danger: HslaStatusColors::from(p.danger),
        }
    }
}

/// Precomputed GPUI `BoxShadow` bundles cached once per theme switch.
#[derive(Debug, Clone)]
pub struct ElevationShadows {
    pub brand_mark_rim: Vec<BoxShadow>,
    pub card_subtle: Vec<BoxShadow>,
    pub paper_card: Vec<BoxShadow>,
    pub composer_card: Vec<BoxShadow>,
    pub floating: Vec<BoxShadow>,
    pub segment_pill: Vec<BoxShadow>,
}

impl ElevationShadows {
    #[must_use]
    pub fn from_elevation(e: &ElevationTokens) -> Self {
        let conv = |layers: &[ShadowLayer]| -> Vec<BoxShadow> {
            layers
                .iter()
                .copied()
                .map(ShadowLayer::to_box_shadow)
                .collect()
        };
        Self {
            brand_mark_rim: conv(&e.brand_mark_rim),
            card_subtle: conv(&e.card_subtle),
            paper_card: conv(&e.paper_card),
            composer_card: conv(&e.composer_card),
            floating: conv(&e.floating),
            segment_pill: conv(&e.segment_pill),
        }
    }
}

/// GPUI global storing the full resolved Mangosteen token bundle plus precomputed `HslaPalette`
/// and `ElevationShadows` (computed once per theme switch for 120Hz zero-overhead rendering).
#[derive(Debug, Clone)]
pub struct MangosteenThemeGlobal {
    pub requested_mode: MangosteenThemeMode,
    pub tokens: MangosteenThemeTokens,
    pub hsla: HslaPalette,
    pub shadows: ElevationShadows,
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
        theme.colors.list_active = p.accent.composite_over(p.surface_navigator).to_hsla();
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

    let hsla = HslaPalette::from_palette(&tokens.palette, tokens.mode.is_dark());
    let shadows = ElevationShadows::from_elevation(&tokens.elevation);

    cx.set_global(MangosteenThemeGlobal {
        requested_mode: mode,
        tokens: tokens.clone(),
        hsla,
        shadows,
    });

    tokens
}
