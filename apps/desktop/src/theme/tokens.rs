//! Mangosteen Plum Light & Plum Dark design tokens aligned with `docs/design/`
//! and `src/web/styles/tokens.css`.
//!
//! 100% pure Rust (compiles identically with and without the `gui` feature).

use serde::{Deserialize, Serialize};

/// User-selectable theme mode (aligned with `docs/design/colors.md`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MangosteenThemeMode {
    Light,
    Dark,
    #[default]
    System,
}

impl MangosteenThemeMode {
    /// Resolves `System` against the current OS dark-mode state.
    #[must_use]
    pub const fn resolve(self, system_is_dark: bool) -> ResolvedThemeMode {
        match self {
            Self::Light => ResolvedThemeMode::Light,
            Self::Dark => ResolvedThemeMode::Dark,
            Self::System => {
                if system_is_dark {
                    ResolvedThemeMode::Dark
                } else {
                    ResolvedThemeMode::Light
                }
            }
        }
    }

    /// Cycles `Light -> Dark -> System -> Light`.
    #[must_use]
    pub const fn next_mode(self) -> Self {
        match self {
            Self::Light => Self::Dark,
            Self::Dark => Self::System,
            Self::System => Self::Light,
        }
    }

    /// Toggles directly between `Light` and `Dark` given the current resolved appearance.
    #[must_use]
    pub const fn toggled(self, system_is_dark: bool) -> Self {
        match self.resolve(system_is_dark) {
            ResolvedThemeMode::Light => Self::Dark,
            ResolvedThemeMode::Dark => Self::Light,
        }
    }
}

/// Concrete resolved appearance: Plum Light or Plum Dark.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResolvedThemeMode {
    Light,
    Dark,
}

impl ResolvedThemeMode {
    #[must_use]
    pub const fn is_dark(self) -> bool {
        matches!(self, Self::Dark)
    }
}

/// Motion preference aligned with `docs/design/motion.md` (`prefers-reduced-motion`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MotionPreference {
    #[default]
    Full,
    Reduced,
}

impl MotionPreference {
    #[must_use]
    pub const fn is_reduced(self) -> bool {
        matches!(self, Self::Reduced)
    }
}

/// Immutable 8-bit sRGB RGBA color token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RgbaColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl RgbaColor {
    pub const TRANSPARENT: Self = Self::from_rgba(0, 0, 0, 0);

    #[must_use]
    pub const fn from_rgb(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b, a: 255 }
    }

    #[must_use]
    pub const fn from_rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    /// Parses a `#RRGGBB` or `#RRGGBBAA` hex color literal at runtime or compile-time.
    #[must_use]
    pub const fn from_hex_u32(rgb: u32) -> Self {
        Self {
            r: ((rgb >> 16) & 0xFF) as u8,
            g: ((rgb >> 8) & 0xFF) as u8,
            b: (rgb & 0xFF) as u8,
            a: 255,
        }
    }

    /// Constructs a color from 0xRRGGBB plus an alpha float in `0.0..=1.0`.
    #[must_use]
    pub fn from_hex_alpha(rgb: u32, alpha: f32) -> Self {
        let clamped = alpha.clamp(0.0, 1.0);
        Self {
            r: ((rgb >> 16) & 0xFF) as u8,
            g: ((rgb >> 8) & 0xFF) as u8,
            b: (rgb & 0xFF) as u8,
            a: (clamped * 255.0).round() as u8,
        }
    }

    /// Returns a copy of this color with an explicit float alpha in `0.0..=1.0`.
    #[must_use]
    pub fn with_alpha(self, alpha: f32) -> Self {
        let clamped = alpha.clamp(0.0, 1.0);
        Self {
            a: (clamped * 255.0).round() as u8,
            ..self
        }
    }

    /// Equivalent to CSS `color-mix(in srgb, self <weight_pct>%, other)`.
    #[must_use]
    pub fn mix_srgb(self, other: Self, weight_pct: f32) -> Self {
        let w = (weight_pct / 100.0).clamp(0.0, 1.0);
        let inv = 1.0 - w;
        let mix_ch = |a: u8, b: u8| -> u8 { ((a as f32) * w + (b as f32) * inv).round() as u8 };
        Self {
            r: mix_ch(self.r, other.r),
            g: mix_ch(self.g, other.g),
            b: mix_ch(self.b, other.b),
            a: mix_ch(self.a, other.a),
        }
    }

    /// Alpha-composites `self` (foreground) over an opaque `background` color.
    #[must_use]
    pub fn composite_over(self, background: Self) -> Self {
        if self.a == 255 {
            return self;
        }
        let alpha = (self.a as f32) / 255.0;
        let inv = 1.0 - alpha;
        Self {
            r: ((self.r as f32) * alpha + (background.r as f32) * inv).round() as u8,
            g: ((self.g as f32) * alpha + (background.g as f32) * inv).round() as u8,
            b: ((self.b as f32) * alpha + (background.b as f32) * inv).round() as u8,
            a: 255,
        }
    }

    /// Packs into `0xRRGGBBAA` for GPUI `rgba(u32)`.
    #[must_use]
    pub const fn to_rgba_u32(self) -> u32 {
        ((self.r as u32) << 24) | ((self.g as u32) << 16) | ((self.b as u32) << 8) | (self.a as u32)
    }

    /// Formats as lowercase `#rrggbb` (when opaque) or `#rrggbbaa`.
    #[must_use]
    pub fn to_hex(self) -> String {
        if self.a == 255 {
            format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
        } else {
            format!("#{:02x}{:02x}{:02x}{:02x}", self.r, self.g, self.b, self.a)
        }
    }

    /// WCAG 2.1 relative luminance (`0.0` black .. `1.0` white).
    #[must_use]
    pub fn relative_luminance(self) -> f64 {
        fn linearize(ch: u8) -> f64 {
            let s = (ch as f64) / 255.0;
            if s <= 0.04045 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        }
        0.2126 * linearize(self.r) + 0.7152 * linearize(self.g) + 0.0722 * linearize(self.b)
    }

    /// WCAG 2.1 contrast ratio (`1.0..=21.0`). Composites `self` over `background` if translucent.
    #[must_use]
    pub fn contrast_ratio(self, background: Self) -> f64 {
        let fg = self.composite_over(background);
        let l1 = fg.relative_luminance();
        let l2 = background.relative_luminance();
        let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
        (hi + 0.05) / (lo + 0.05)
    }

    /// Returns true if the color is achromatic (R == G == B), used to guard neutral hover accents.
    #[must_use]
    pub const fn is_neutral_gray(self) -> bool {
        let max_ch = if self.r >= self.g && self.r >= self.b {
            self.r
        } else if self.g >= self.b {
            self.g
        } else {
            self.b
        };
        let min_ch = if self.r <= self.g && self.r <= self.b {
            self.r
        } else if self.g <= self.b {
            self.g
        } else {
            self.b
        };
        max_ch.saturating_sub(min_ch) <= 4
    }
}

/// 5-token semantic status group (`info`, `success`, `warning`, `danger`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusColorTokens {
    /// Indicator dots and thin borders (`>= 3.0:1` vs all 5 surfaces).
    pub raw: RgbaColor,
    /// Status text (`>= 4.5:1` vs `soft` and all surfaces).
    pub text: RgbaColor,
    /// Badge, diff line, and callout soft background.
    pub soft: RgbaColor,
    /// Solid status pill background.
    pub solid: RgbaColor,
    /// Foreground text on `solid` pill (`>= 4.5:1`).
    pub on_solid: RgbaColor,
}

/// Complete Mangosteen semantic color palette for either Plum Light or Plum Dark.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MangosteenColorPalette {
    // 5-tier Surface hierarchy
    pub surface_navigator: RgbaColor,
    pub surface_sunken: RgbaColor,
    pub surface_paper: RgbaColor,
    pub surface_raised: RgbaColor,
    pub surface_floating: RgbaColor,

    // Text & border roles (OKLab WCAG AA verified)
    pub text_primary: RgbaColor,
    pub text_secondary: RgbaColor,
    pub text_tertiary: RgbaColor,
    pub border: RgbaColor,
    pub border_strong: RgbaColor,
    pub border_control: RgbaColor,
    pub input_border: RgbaColor,

    // Brand role (Plum purple, strictly isolated from neutral hover `accent`)
    pub brand: RgbaColor,
    pub brand_text: RgbaColor,
    pub brand_foreground: RgbaColor,
    pub brand_soft: RgbaColor,

    // Neutral interactive hover & active tints (`--coss-accent` — NEVER Plum purple)
    pub accent: RgbaColor,
    pub accent_foreground: RgbaColor,
    pub active_tint: RgbaColor,

    // Primary / secondary / muted controls
    pub primary: RgbaColor,
    pub primary_foreground: RgbaColor,
    pub secondary: RgbaColor,
    pub secondary_foreground: RgbaColor,
    pub muted: RgbaColor,
    pub muted_foreground: RgbaColor,
    pub ring: RgbaColor,
    pub backdrop: RgbaColor,
    pub dark_specular_highlight: RgbaColor,

    // 4 functional status roles
    pub info: StatusColorTokens,
    pub success: StatusColorTokens,
    pub warning: StatusColorTokens,
    pub danger: StatusColorTokens,
}

impl MangosteenColorPalette {
    /// Exact Plum Light palette matching `src/web/styles/tokens.css` `:root`.
    #[must_use]
    pub fn plum_light() -> Self {
        let surface_navigator = RgbaColor::from_hex_u32(0xf3f2f5);
        let surface_sunken = RgbaColor::from_hex_u32(0xf5f5f7);
        let surface_paper = RgbaColor::from_hex_u32(0xffffff);
        let surface_raised = RgbaColor::from_hex_u32(0xffffff);
        let surface_floating = RgbaColor::from_hex_u32(0xffffff);

        let text_primary = RgbaColor::from_hex_u32(0x18181b);
        let text_secondary = RgbaColor::from_hex_u32(0x52525b);
        let text_tertiary = RgbaColor::from_hex_u32(0x616164);
        let border = text_primary.mix_srgb(surface_paper, 9.0);
        let border_strong = text_primary.mix_srgb(surface_paper, 16.0);
        let border_control = RgbaColor::from_hex_u32(0x8a8a8c);
        let input_border = text_primary.mix_srgb(surface_paper, 15.0);

        let brand = RgbaColor::from_hex_u32(0x7a2264);
        let brand_soft = brand.mix_srgb(surface_paper, 10.0);

        let info_raw = RgbaColor::from_hex_u32(0x0369a1);
        let success_raw = RgbaColor::from_hex_u32(0x15803d);
        let warning_raw = RgbaColor::from_hex_u32(0xb45309);
        let danger_raw = RgbaColor::from_hex_u32(0xc81e1e);

        Self {
            surface_navigator,
            surface_sunken,
            surface_paper,
            surface_raised,
            surface_floating,
            text_primary,
            text_secondary,
            text_tertiary,
            border,
            border_strong,
            border_control,
            input_border,
            brand,
            brand_text: brand,
            brand_foreground: RgbaColor::from_hex_u32(0xffffff),
            brand_soft,
            accent: RgbaColor::from_hex_alpha(0x18181b, 0.055),
            accent_foreground: text_primary,
            active_tint: RgbaColor::from_hex_alpha(0x18181b, 0.095),
            primary: text_primary,
            primary_foreground: surface_paper,
            secondary: surface_sunken,
            secondary_foreground: text_primary,
            muted: surface_sunken,
            muted_foreground: text_secondary,
            ring: brand,
            backdrop: RgbaColor::from_hex_alpha(0x18181b, 0.32),
            dark_specular_highlight: RgbaColor::TRANSPARENT,
            info: StatusColorTokens {
                raw: info_raw,
                text: RgbaColor::from_hex_u32(0x00679f),
                soft: info_raw.mix_srgb(surface_paper, 10.0),
                solid: info_raw,
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
            success: StatusColorTokens {
                raw: success_raw,
                text: RgbaColor::from_hex_u32(0x007232),
                soft: success_raw.mix_srgb(surface_paper, 10.0),
                solid: success_raw,
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
            warning: StatusColorTokens {
                raw: warning_raw,
                text: RgbaColor::from_hex_u32(0xa24800),
                soft: warning_raw.mix_srgb(surface_paper, 10.0),
                solid: warning_raw,
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
            danger: StatusColorTokens {
                raw: danger_raw,
                text: RgbaColor::from_hex_u32(0xc31619),
                soft: danger_raw.mix_srgb(surface_paper, 10.0),
                solid: danger_raw,
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
        }
    }

    /// Exact Plum Dark palette matching `src/web/styles/tokens.css` `[data-theme="dark"]`.
    /// Enforces monotonic `elevation = lightness`:
    /// `navigator (#0c0c0f) < sunken (#101014) < paper (#141418) < raised (#1b1b21) < floating (#222229)`.
    #[must_use]
    pub fn plum_dark() -> Self {
        let surface_navigator = RgbaColor::from_hex_u32(0x0c0c0f);
        let surface_sunken = RgbaColor::from_hex_u32(0x101014);
        let surface_paper = RgbaColor::from_hex_u32(0x141418);
        let surface_raised = RgbaColor::from_hex_u32(0x1b1b21);
        let surface_floating = RgbaColor::from_hex_u32(0x222229);

        let text_primary = RgbaColor::from_hex_u32(0xf4f4f5);
        let text_secondary = RgbaColor::from_hex_u32(0xa1a1aa);
        let text_tertiary = RgbaColor::from_hex_u32(0xa1a1a4);
        let border = text_primary.mix_srgb(surface_paper, 11.0);
        let border_strong = text_primary.mix_srgb(surface_paper, 19.0);
        let border_control = RgbaColor::from_hex_u32(0x6e6e71);
        let input_border = text_primary.mix_srgb(surface_paper, 19.0);

        let brand = RgbaColor::from_hex_u32(0xdf86cc);
        let brand_soft = brand.mix_srgb(surface_paper, 16.0);

        let info_raw = RgbaColor::from_hex_u32(0x60a5fa);
        let success_raw = RgbaColor::from_hex_u32(0x34d399);
        let warning_raw = RgbaColor::from_hex_u32(0xfbbf24);
        let danger_raw = RgbaColor::from_hex_u32(0xf87171);

        Self {
            surface_navigator,
            surface_sunken,
            surface_paper,
            surface_raised,
            surface_floating,
            text_primary,
            text_secondary,
            text_tertiary,
            border,
            border_strong,
            border_control,
            input_border,
            brand,
            brand_text: brand,
            brand_foreground: surface_paper,
            brand_soft,
            accent: RgbaColor::from_hex_alpha(0xffffff, 0.06),
            accent_foreground: text_primary,
            active_tint: RgbaColor::from_hex_alpha(0xffffff, 0.105),
            primary: text_primary,
            primary_foreground: surface_paper,
            secondary: surface_raised,
            secondary_foreground: text_primary,
            muted: surface_raised,
            muted_foreground: text_secondary,
            ring: brand,
            backdrop: RgbaColor::from_hex_alpha(0x141418, 0.72),
            dark_specular_highlight: RgbaColor::from_hex_alpha(0xffffff, 0.05),
            info: StatusColorTokens {
                raw: info_raw,
                text: info_raw,
                soft: info_raw.mix_srgb(surface_paper, 15.0),
                solid: RgbaColor::from_hex_u32(0x3276c7),
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
            success: StatusColorTokens {
                raw: success_raw,
                text: success_raw,
                soft: success_raw.mix_srgb(surface_paper, 15.0),
                solid: success_raw,
                on_solid: RgbaColor::from_hex_u32(0x18181b),
            },
            warning: StatusColorTokens {
                raw: warning_raw,
                text: warning_raw,
                soft: warning_raw.mix_srgb(surface_paper, 15.0),
                solid: warning_raw,
                on_solid: RgbaColor::from_hex_u32(0x18181b),
            },
            danger: StatusColorTokens {
                raw: danger_raw,
                text: RgbaColor::from_hex_u32(0xfe7676),
                soft: danger_raw.mix_srgb(surface_paper, 16.0),
                solid: RgbaColor::from_hex_u32(0xcb484c),
                on_solid: RgbaColor::from_hex_u32(0xffffff),
            },
        }
    }

    #[must_use]
    pub fn for_mode(mode: ResolvedThemeMode) -> Self {
        match mode {
            ResolvedThemeMode::Light => Self::plum_light(),
            ResolvedThemeMode::Dark => Self::plum_dark(),
        }
    }

    /// Returns all 5 surface tiers in elevation order.
    #[must_use]
    pub const fn all_surfaces(&self) -> [RgbaColor; 5] {
        [
            self.surface_navigator,
            self.surface_sunken,
            self.surface_paper,
            self.surface_raised,
            self.surface_floating,
        ]
    }

    /// Translucent navigator canvas tint tuned for macOS `WindowBackgroundAppearance::Blurred`
    /// (`NSVisualEffectView` vibrancy). On non-macOS platforms, callers use opaque `surface_navigator`.
    #[must_use]
    pub fn surface_navigator_vibrant(&self, is_dark: bool) -> RgbaColor {
        if is_dark {
            self.surface_navigator.with_alpha(0.74)
        } else {
            self.surface_navigator.with_alpha(0.78)
        }
    }

    /// Tactile active/pressed background tint (slightly deeper than neutral hover `accent`).
    #[must_use]
    pub const fn active_tint(&self, _is_dark: bool) -> RgbaColor {
        self.active_tint
    }
}

/// Unified concentric radius scale eliminating magic pixel radii across views.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RadiusScale {
    /// 4px: checkboxes, inline tags, micro badges.
    pub xs: f32,
    /// 6px: inner segmented pills, compact chips.
    pub sm: f32,
    /// 8px: standard buttons, inputs, list rows, recessed segment tracks.
    pub control: f32,
    /// 10px: approval option rows, composer cards, grouped sub-surfaces.
    pub card: f32,
    /// 12px: Joined Paper Card, Settings grouped cards, popovers, modals.
    pub panel: f32,
    /// Full capsule radius.
    pub pill: f32,
}

impl Default for RadiusScale {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl RadiusScale {
    pub const MANGOSTEEN: Self = Self {
        xs: 4.0,
        sm: 6.0,
        control: 8.0,
        card: 10.0,
        panel: 12.0,
        pill: 9999.0,
    };
}

/// Pure-Rust shadow layer descriptor translated to GPUI `BoxShadow` in `gpui_bridge`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ShadowLayer {
    pub color: RgbaColor,
    pub offset_x: f32,
    pub offset_y: f32,
    pub blur_radius: f32,
    pub spread_radius: f32,
    pub inset: bool,
}

/// Semantic elevation shadow bundles for Craft / Apple Studio Paper depth hierarchy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ElevationTokens {
    /// Inset specular highlight for the Mangosteen plum emblem.
    pub brand_mark_rim: Vec<ShadowLayer>,
    /// Subtle card elevation (dark: top 1px specular rim; light: whisper drop shadow).
    pub card_subtle: Vec<ShadowLayer>,
    /// Joined Paper Card (`--elev-2`).
    pub paper_card: Vec<ShadowLayer>,
    /// Floating Composer card (`--elev-1`..`--elev-2`).
    pub composer_card: Vec<ShadowLayer>,
    /// Popovers, modals, QuickBar, GlobalSearch (`--elev-3`).
    pub floating: Vec<ShadowLayer>,
    /// Active pill inside recessed macOS segmented control.
    pub segment_pill: Vec<ShadowLayer>,
}

impl ElevationTokens {
    #[must_use]
    pub fn for_mode(mode: ResolvedThemeMode) -> Self {
        let brand_mark_rim = vec![ShadowLayer {
            color: RgbaColor::from_rgba(255, 255, 255, 0x24),
            offset_x: 0.0,
            offset_y: 1.0,
            blur_radius: 0.0,
            spread_radius: 0.0,
            inset: true,
        }];

        match mode {
            ResolvedThemeMode::Dark => Self {
                brand_mark_rim,
                card_subtle: vec![ShadowLayer {
                    color: RgbaColor::from_rgba(255, 255, 255, 0x10),
                    offset_x: 0.0,
                    offset_y: 1.0,
                    blur_radius: 0.0,
                    spread_radius: 0.0,
                    inset: true,
                }],
                paper_card: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(255, 255, 255, 0x10),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 0.0,
                        spread_radius: 0.0,
                        inset: true,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0, 0, 0, 0x80),
                        offset_x: 0.0,
                        offset_y: 8.0,
                        blur_radius: 24.0,
                        spread_radius: -6.0,
                        inset: false,
                    },
                ],
                composer_card: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(255, 255, 255, 0x12),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 0.0,
                        spread_radius: 0.0,
                        inset: true,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0, 0, 0, 0x75),
                        offset_x: 0.0,
                        offset_y: 8.0,
                        blur_radius: 22.0,
                        spread_radius: -6.0,
                        inset: false,
                    },
                ],
                floating: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(255, 255, 255, 0x17),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 0.0,
                        spread_radius: 0.0,
                        inset: true,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0, 0, 0, 0xb8),
                        offset_x: 0.0,
                        offset_y: 22.0,
                        blur_radius: 48.0,
                        spread_radius: -10.0,
                        inset: false,
                    },
                ],
                segment_pill: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(255, 255, 255, 0x12),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 0.0,
                        spread_radius: 0.0,
                        inset: true,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0, 0, 0, 0x44),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 2.0,
                        spread_radius: 0.0,
                        inset: false,
                    },
                ],
            },
            ResolvedThemeMode::Light => Self {
                brand_mark_rim,
                card_subtle: vec![ShadowLayer {
                    color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x08),
                    offset_x: 0.0,
                    offset_y: 1.0,
                    blur_radius: 2.0,
                    spread_radius: 0.0,
                    inset: false,
                }],
                paper_card: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x14),
                        offset_x: 0.0,
                        offset_y: 4.0,
                        blur_radius: 16.0,
                        spread_radius: -3.0,
                        inset: false,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x0a),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 3.0,
                        spread_radius: 0.0,
                        inset: false,
                    },
                ],
                composer_card: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x14),
                        offset_x: 0.0,
                        offset_y: 6.0,
                        blur_radius: 20.0,
                        spread_radius: -6.0,
                        inset: false,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x0a),
                        offset_x: 0.0,
                        offset_y: 1.0,
                        blur_radius: 2.5,
                        spread_radius: 0.0,
                        inset: false,
                    },
                ],
                floating: vec![
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x2b),
                        offset_x: 0.0,
                        offset_y: 18.0,
                        blur_radius: 40.0,
                        spread_radius: -8.0,
                        inset: false,
                    },
                    ShadowLayer {
                        color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x12),
                        offset_x: 0.0,
                        offset_y: 4.0,
                        blur_radius: 12.0,
                        spread_radius: -2.0,
                        inset: false,
                    },
                ],
                segment_pill: vec![ShadowLayer {
                    color: RgbaColor::from_rgba(0x18, 0x18, 0x1b, 0x14),
                    offset_x: 0.0,
                    offset_y: 1.0,
                    blur_radius: 2.5,
                    spread_radius: 0.0,
                    inset: false,
                }],
            },
        }
    }
}

/// 5-step UI typography scale + separate long-form reading measure (`docs/design/typography.md`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TypographyScale {
    pub xs_size: f32,
    pub xs_line_height: f32,
    pub sm_size: f32,
    pub sm_line_height: f32,
    pub base_size: f32,
    pub base_line_height: f32,
    pub lg_size: f32,
    pub lg_line_height: f32,
    pub xl_size: f32,
    pub xl_line_height: f32,
    /// Dedicated reading font size for conversation replies and plans (`--fs-reading: 15px`).
    pub reading_font_size: f32,
    /// Generous `1.6` line height for long-form conversation/plan prose (`24px`).
    pub reading_line_height: f32,
    /// Monospace font size for code blocks, diffs, and inline file references.
    pub mono_size: f32,
    /// Markdown heading sizes H1..H4 (`20 / 18 / 16 / 15px`).
    pub heading_h1: f32,
    pub heading_h2: f32,
    pub heading_h3: f32,
    pub heading_h4: f32,
}

impl Default for TypographyScale {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl TypographyScale {
    pub const MANGOSTEEN: Self = Self {
        xs_size: 12.0,
        xs_line_height: 16.0,
        sm_size: 13.0,
        sm_line_height: 20.0,
        base_size: 14.0,
        base_line_height: 24.0,
        lg_size: 16.0,
        lg_line_height: 24.0,
        xl_size: 20.0,
        xl_line_height: 28.0,
        reading_font_size: 15.0,
        reading_line_height: 24.0,
        mono_size: 13.0,
        heading_h1: 20.0,
        heading_h2: 18.0,
        heading_h3: 16.0,
        heading_h4: 15.0,
    };
}

/// Strict 7-step spacing scale (4px base, `docs/design/spacing.md`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SpacingScale {
    pub space_1: f32,
    pub space_2: f32,
    pub space_3: f32,
    /// One Content Edge (`16px` universal alignment axis).
    pub space_4: f32,
    pub space_6: f32,
    pub space_8: f32,
    /// Quiet Header height (`48px`).
    pub space_12: f32,
}

impl Default for SpacingScale {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl SpacingScale {
    pub const MANGOSTEEN: Self = Self {
        space_1: 4.0,
        space_2: 8.0,
        space_3: 12.0,
        space_4: 16.0,
        space_6: 24.0,
        space_8: 32.0,
        space_12: 48.0,
    };

    #[must_use]
    pub const fn one_content_edge(&self) -> f32 {
        self.space_4
    }
}

/// Compact task-list & tool-summary density vs generous conversation/plan reading measure.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct DensityTokens {
    /// Strict single-line compact `TaskRow` height (`32px`, zero subtitle line).
    pub task_row_height: f32,
    /// Compact horizontal padding aligned to One Content Edge (`16px`).
    pub task_row_padding_x: f32,
    /// Compact `WorkLog` / tool-call summary row height (`28px`).
    pub tool_summary_row_height: f32,
    /// Compact gap between consecutive tool-summary rows (`4px`).
    pub tool_summary_gap: f32,
    /// Generous maximum reading column width (`max-w-[768px]`) for conversation & plan prose.
    pub max_reading_width: f32,
    /// Aligned body + composer axis width (`720px`).
    pub reading_column_width: f32,
    /// Recommended CJK/Latin mixed prose measure (`40ic` / `40em`).
    pub reading_prose_max_chars: u16,
    /// Base vertical gap between reading blocks (`8px`).
    pub reading_block_gap: f32,
    /// Paragraph spacing in reading prose (`12px`).
    pub reading_paragraph_gap: f32,
    /// Whitespace before new section headings (`24px`).
    pub reading_heading_before_gap: f32,
    /// Whitespace between distinct conversation turns (`24px`).
    pub conversation_turn_gap: f32,
}

impl Default for DensityTokens {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl DensityTokens {
    pub const MANGOSTEEN: Self = Self {
        task_row_height: 32.0,
        task_row_padding_x: 16.0,
        tool_summary_row_height: 28.0,
        tool_summary_gap: 4.0,
        max_reading_width: 768.0,
        reading_column_width: 720.0,
        reading_prose_max_chars: 40,
        reading_block_gap: 8.0,
        reading_paragraph_gap: 12.0,
        reading_heading_before_gap: 24.0,
        conversation_turn_gap: 24.0,
    };
}

/// Shell geometry & responsive tier metrics (`docs/design/layout.md`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LayoutMetrics {
    pub sidebar_min_width: f32,
    pub sidebar_default_width: f32,
    pub sidebar_max_width: f32,
    pub right_panel_min_width: f32,
    pub center_stage_min_width: f32,
    pub quiet_header_height: f32,
    pub paper_card_radius: f32,
    pub control_radius: f32,
    pub expanded_breakpoint: f32,
    pub medium_breakpoint: f32,
    pub default_window_width: f32,
    pub default_window_height: f32,
    pub min_window_width: f32,
    pub min_window_height: f32,
}

impl Default for LayoutMetrics {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl LayoutMetrics {
    pub const MANGOSTEEN: Self = Self {
        sidebar_min_width: 220.0,
        sidebar_default_width: 268.0,
        sidebar_max_width: 420.0,
        right_panel_min_width: 360.0,
        center_stage_min_width: 420.0,
        quiet_header_height: 48.0,
        paper_card_radius: 12.0,
        control_radius: 8.0,
        expanded_breakpoint: 1200.0,
        medium_breakpoint: 768.0,
        default_window_width: 1360.0,
        default_window_height: 860.0,
        min_window_width: 920.0,
        min_window_height: 620.0,
    };

    #[must_use]
    pub fn clamp_sidebar_width(&self, width: f32) -> f32 {
        if !width.is_finite() {
            return self.sidebar_default_width;
        }
        width
            .clamp(self.sidebar_min_width, self.sidebar_max_width)
            .round()
    }
}

/// 9-tier semantic z-index ladder (`docs/design/tokens.md`, never >= 100 magic values).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZIndexLadder {
    pub base: i32,
    pub panel: i32,
    pub sticky: i32,
    pub rail: i32,
    pub drawer: i32,
    pub popover: i32,
    pub dialog: i32,
    pub fullscreen: i32,
    pub toast: i32,
}

impl Default for ZIndexLadder {
    fn default() -> Self {
        Self::MANGOSTEEN
    }
}

impl ZIndexLadder {
    pub const MANGOSTEEN: Self = Self {
        base: 0,
        panel: 10,
        sticky: 20,
        rail: 30,
        drawer: 40,
        popover: 50,
        dialog: 60,
        fullscreen: 70,
        toast: 80,
    };
}

/// Motion timings obeying `docs/design/motion.md` (0ms instant keyboard/switch, 220ms panel reveal,
/// zeroed completely when `MotionPreference::Reduced` is active).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MotionTimings {
    pub preference: MotionPreference,
    /// High-frequency / keyboard operations (`⌘B`, `⌘.`, `⌘K`, task switch): always 0ms.
    pub instant_ms: u64,
    /// Fast hover/fade micro-transitions (`120ms` full, `0ms` reduced).
    pub fast_ms: u64,
    /// Sidebar / Inspector panel reveal (`220ms` full, `0ms` reduced).
    pub panel_reveal_ms: u64,
    /// Toast entrance (`320ms` full, `0ms` reduced).
    pub toast_success_ms: u64,
    pub toast_error_ms: u64,
    /// Whether looping animations (stream cursor, skeletons, typing dots) may animate.
    pub allow_looping_animations: bool,
}

impl MotionTimings {
    #[must_use]
    pub const fn for_preference(preference: MotionPreference) -> Self {
        match preference {
            MotionPreference::Full => Self {
                preference,
                instant_ms: 0,
                fast_ms: 120,
                panel_reveal_ms: 220,
                toast_success_ms: 320,
                toast_error_ms: 280,
                allow_looping_animations: true,
            },
            MotionPreference::Reduced => Self {
                preference,
                instant_ms: 0,
                fast_ms: 0,
                panel_reveal_ms: 0,
                toast_success_ms: 0,
                toast_error_ms: 0,
                allow_looping_animations: false,
            },
        }
    }
}

/// Complete resolved Mangosteen design token bundle consumed by GPUI views and headless tests.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MangosteenThemeTokens {
    pub mode: ResolvedThemeMode,
    pub palette: MangosteenColorPalette,
    pub typography: TypographyScale,
    pub spacing: SpacingScale,
    pub radius: RadiusScale,
    pub elevation: ElevationTokens,
    pub density: DensityTokens,
    pub layout: LayoutMetrics,
    pub z_index: ZIndexLadder,
    pub motion: MotionTimings,
}

impl MangosteenThemeTokens {
    #[must_use]
    pub fn resolve(
        mode: MangosteenThemeMode,
        system_is_dark: bool,
        motion: MotionPreference,
    ) -> Self {
        let resolved = mode.resolve(system_is_dark);
        Self::for_resolved(resolved, motion)
    }

    #[must_use]
    pub fn for_resolved(mode: ResolvedThemeMode, motion: MotionPreference) -> Self {
        Self {
            mode,
            palette: MangosteenColorPalette::for_mode(mode),
            typography: TypographyScale::MANGOSTEEN,
            spacing: SpacingScale::MANGOSTEEN,
            radius: RadiusScale::MANGOSTEEN,
            elevation: ElevationTokens::for_mode(mode),
            density: DensityTokens::MANGOSTEEN,
            layout: LayoutMetrics::MANGOSTEEN,
            z_index: ZIndexLadder::MANGOSTEEN,
            motion: MotionTimings::for_preference(motion),
        }
    }

    #[must_use]
    pub fn light() -> Self {
        Self::for_resolved(ResolvedThemeMode::Light, MotionPreference::Full)
    }

    #[must_use]
    pub fn dark() -> Self {
        Self::for_resolved(ResolvedThemeMode::Dark, MotionPreference::Full)
    }
}
