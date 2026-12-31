//! Shared Mangosteen GPUI visual primitives for a calm, modern, airy desktop experience.
//!
//! Centralizes the native Mangosteen SVG BrandMark, Lucide icon helpers, layered elevation
//! shadows, status pills, keyboard shortcut chips, and theme token lookup so every surface
//! shares identical proportions, contrast, and breathing room.

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::{ActiveTheme as _, Icon, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{MangosteenThemeGlobal, MangosteenThemeTokens};

/// Embedded Mangosteen 6-aril Plum Light BrandMark SVG (`#7a2264`).
const BRAND_MARK_LIGHT_SVG: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <circle cx="256" cy="256" r="234" fill="#7a2264"/>
  <g fill="#ffffff">
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(60 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(120 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(180 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(240 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(300 256 256)"/>
  </g>
</svg>"##;

/// Embedded Mangosteen 6-aril Plum Dark BrandMark SVG (`#df86cc` with `#141418` arils).
const BRAND_MARK_DARK_SVG: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <circle cx="256" cy="256" r="234" fill="#df86cc"/>
  <g fill="#141418">
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(60 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(120 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(180 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(240 256 256)"/>
    <path d="M 256 228 C 249.74 228 248.16 219.42 242.96 210.41 Q 216.16 172.99 197.15 131.07 C 186.61 112.82 192.84 94.63 213.26 89.39 A 172 172 0 0 1 298.74 89.39 C 319.16 94.63 325.39 112.82 314.85 131.07 Q 295.84 172.99 269.04 210.41 C 263.84 219.42 262.26 228 256 228 Z" transform="rotate(300 256 256)"/>
  </g>
</svg>"##;

/// Resolves the active `MangosteenThemeTokens` from GPUI globals with fallback.
#[must_use]
pub fn current_tokens(cx: &App) -> MangosteenThemeTokens {
    if let Some(global) = MangosteenThemeGlobal::try_global(cx) {
        return global.tokens.clone();
    }
    if cx.theme().is_dark() {
        MangosteenThemeTokens::dark()
    } else {
        MangosteenThemeTokens::light()
    }
}

/// Renders the signature Mangosteen 6-aril plum emblem at `size_px`.
#[must_use]
pub fn brand_mark(size_px: f32, is_dark: bool) -> AnyElement {
    let data = if is_dark {
        BRAND_MARK_DARK_SVG
    } else {
        BRAND_MARK_LIGHT_SVG
    };
    Icon::default()
        .data(data)
        .size(px(size_px))
        .into_any_element()
}

/// Renders a crisp Lucide vector icon from `gpui_kit::assets::IconName` with exact size & tint.
#[must_use]
pub fn lucide(name: LucideIcon, size_px: f32, color: Hsla) -> Icon {
    Icon::new(name).size(px(size_px)).text_color(color)
}

/// Subtle ambient elevation shadow for the Joined Paper Card (`--elev-2`),
/// including the dark-mode top specular highlight (`inset 0 1px 0 rgba(255,255,255,0.05)`).
#[must_use]
pub fn paper_card_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0xffffff0d)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000066)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(-2.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b0f)),
                offset: point(px(0.0), px(3.0)),
                blur_radius: px(12.0),
                spread_radius: px(-2.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b08)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(3.0),
                spread_radius: px(0.0),
                inset: false,
            },
        ]
    }
}

/// Refined elevated shadow for the floating Composer card (`--elev-1`..`--elev-2`).
#[must_use]
pub fn composer_card_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0xffffff0d)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000055)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(14.0),
                spread_radius: px(-2.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b0d)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(-4.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b07)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(3.0),
                spread_radius: px(0.0),
                inset: false,
            },
        ]
    }
}

/// Deep elevation shadow for floating modals, popovers, QuickBar, and GlobalSearch (`--elev-3`).
#[must_use]
pub fn floating_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0xffffff0d)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000099)),
                offset: point(px(0.0), px(16.0)),
                blur_radius: px(36.0),
                spread_radius: px(-6.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b1f)),
                offset: point(px(0.0), px(14.0)),
                blur_radius: px(32.0),
                spread_radius: px(-6.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b0c)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(10.0),
                spread_radius: px(-2.0),
                inset: false,
            },
        ]
    }
}

/// Minimalist keyboard shortcut badge (`⌘K`, `⌘↵`, `Esc`).
#[must_use]
pub fn kbd_chip(label: impl Into<SharedString>, tokens: &MangosteenThemeTokens) -> AnyElement {
    let p = tokens.palette;
    div()
        .px_1p5()
        .py_0p5()
        .rounded(px(5.0))
        .bg(p.surface_sunken.to_hsla())
        .border_1()
        .border_color(p.border.to_hsla())
        .text_size(px(11.0))
        .line_height(px(14.0))
        .text_color(p.text_tertiary.to_hsla())
        .child(label.into())
        .into_any_element()
}

/// Compact semantic status capsule with an optional leading dot.
#[must_use]
pub fn status_pill(
    label: impl Into<SharedString>,
    bg: Hsla,
    fg: Hsla,
    dot: Option<Hsla>,
) -> AnyElement {
    h_flex()
        .items_center()
        .gap_1p5()
        .px_2()
        .py_0p5()
        .rounded_full()
        .bg(bg)
        .when_some(dot, |row, d| {
            row.child(div().size(px(6.0)).rounded_full().bg(d))
        })
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .child(label.into()),
        )
        .into_any_element()
}

/// Status indicator dot with an optional soft outer halo for high-priority attention/error states.
#[must_use]
pub fn status_dot(dot_color: Hsla, halo_color: Option<Hsla>) -> AnyElement {
    if let Some(halo) = halo_color {
        div()
            .flex()
            .items_center()
            .justify_center()
            .size(px(12.0))
            .rounded_full()
            .bg(halo)
            .flex_shrink_0()
            .child(div().size(px(6.5)).rounded_full().bg(dot_color))
            .into_any_element()
    } else {
        div()
            .flex()
            .items_center()
            .justify_center()
            .size(px(12.0))
            .flex_shrink_0()
            .child(div().size(px(6.0)).rounded_full().bg(dot_color))
            .into_any_element()
    }
}
