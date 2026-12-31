//! Shared Mangosteen GPUI visual primitives crafted for Apple Studio Paper native feel.
//!
//! Centralizes:
//! - Native Mangosteen 6-aril Plum BrandMark SVG
//! - Strict 3-step optical icon scale (`IconSize`: 12 / 14 / 16px)
//! - Layered elevation & dark-mode top specular rim shadows
//! - Native macOS list rows & icon buttons (zero web `cursor_pointer`, full Hover + Active states)
//! - Recessed macOS segmented controls with concentric radii
//! - Apple System Settings Inset Grouped sections & preference rows
//! - Selectable approval/elicitation option cards with shortcut chips & recommended badges
//! - Compact relative timestamps (`刚刚`, `4m`, `2h`, `昨天`)

use std::time::{SystemTime, UNIX_EPOCH};

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::{ActiveTheme as _, Icon, h_flex, v_flex};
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

/// Strict 3-tier optical icon scale for crisp desktop uniformity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IconSize {
    /// 12px: capsule badges, chevrons, inline metadata glyphs.
    Xs,
    /// 14px: sidebar rows, dropdown menus, segmented tabs, worklog summaries.
    Sm,
    /// 16px: header toolbar icons, primary controls.
    Md,
}

impl IconSize {
    #[must_use]
    pub const fn px_val(self) -> f32 {
        match self {
            Self::Xs => 12.0,
            Self::Sm => 14.0,
            Self::Md => 16.0,
        }
    }
}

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

/// Resolves the navigator canvas background: translucent vibrancy tint on macOS (`Blurred` window),
/// opaque `--surface-navigator` on Windows/Linux.
#[must_use]
pub fn navigator_canvas_bg(tokens: &MangosteenThemeTokens) -> Hsla {
    if cfg!(target_os = "macos") {
        tokens
            .palette
            .surface_navigator_vibrant(tokens.mode.is_dark())
            .to_hsla()
    } else {
        tokens.palette.surface_navigator.to_hsla()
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

/// Renders a crisp Lucide vector icon at a strict optical `IconSize`.
#[must_use]
pub fn icon(name: LucideIcon, size: IconSize, color: Hsla) -> Icon {
    Icon::new(name).size(px(size.px_val())).text_color(color)
}

/// Renders a crisp Lucide vector icon from `gpui_kit::assets::IconName` with exact size & tint.
#[must_use]
pub fn lucide(name: LucideIcon, size_px: f32, color: Hsla) -> Icon {
    Icon::new(name).size(px(size_px)).text_color(color)
}

/// Top specular inner rim highlight for dark-mode raised/grouped cards (`1px` subtle overhead light).
#[must_use]
pub fn dark_specular_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![BoxShadow {
            color: Hsla::from(rgba(0xffffff10)),
            offset: point(px(0.0), px(1.0)),
            blur_radius: px(0.0),
            spread_radius: px(0.0),
            inset: true,
        }]
    } else {
        vec![BoxShadow {
            color: Hsla::from(rgba(0x18181b08)),
            offset: point(px(0.0), px(1.0)),
            blur_radius: px(2.0),
            spread_radius: px(0.0),
            inset: false,
        }]
    }
}

/// Subtle ambient elevation shadow for the Joined Paper Card (`--elev-2`),
/// including the dark-mode top specular highlight (`inset 0 1px 0 rgba(255,255,255,0.06)`).
#[must_use]
pub fn paper_card_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0xffffff10)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000080)),
                offset: point(px(0.0), px(8.0)),
                blur_radius: px(24.0),
                spread_radius: px(-6.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b14)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(-3.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b0a)),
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
                color: Hsla::from(rgba(0xffffff12)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000075)),
                offset: point(px(0.0), px(8.0)),
                blur_radius: px(22.0),
                spread_radius: px(-6.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b14)),
                offset: point(px(0.0), px(6.0)),
                blur_radius: px(20.0),
                spread_radius: px(-6.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b0a)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(2.5),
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
                color: Hsla::from(rgba(0xffffff17)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x000000b8)),
                offset: point(px(0.0), px(22.0)),
                blur_radius: px(48.0),
                spread_radius: px(-10.0),
                inset: false,
            },
        ]
    } else {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0x18181b2b)),
                offset: point(px(0.0), px(18.0)),
                blur_radius: px(40.0),
                spread_radius: px(-8.0),
                inset: false,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x18181b12)),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(12.0),
                spread_radius: px(-2.0),
                inset: false,
            },
        ]
    }
}

/// Subtle active-pill shadow inside a macOS recessed segmented control.
#[must_use]
pub fn segment_pill_shadows(is_dark: bool) -> Vec<BoxShadow> {
    if is_dark {
        vec![
            BoxShadow {
                color: Hsla::from(rgba(0xffffff12)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(0.0),
                spread_radius: px(0.0),
                inset: true,
            },
            BoxShadow {
                color: Hsla::from(rgba(0x00000044)),
                offset: point(px(0.0), px(1.0)),
                blur_radius: px(2.0),
                spread_radius: px(0.0),
                inset: false,
            },
        ]
    } else {
        vec![BoxShadow {
            color: Hsla::from(rgba(0x18181b14)),
            offset: point(px(0.0), px(1.0)),
            blur_radius: px(2.5),
            spread_radius: px(0.0),
            inset: false,
        }]
    }
}

/// Native macOS list row primitive (sidebar nav, task rows, command palette, menus):
/// - Obeys macOS native convention: default arrow cursor (NO `.cursor_pointer()`).
/// - Provides tactile Hover + Active(Pressed) states.
/// - Selected state uses neutral `--coss-accent` fill + `2.5px` Plum Brand left accent bar.
#[must_use]
pub fn native_list_row(
    id: impl Into<ElementId>,
    height_px: f32,
    selected: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let is_dark = tokens.mode.is_dark();
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint(is_dark).to_hsla();
    let brand = p.brand.to_hsla();

    h_flex()
        .id(id)
        .relative()
        .h(px(height_px))
        .w_full()
        .px_2p5()
        .gap_2()
        .rounded(px(8.0))
        .items_center()
        .bg(if selected {
            hover_bg
        } else {
            transparent_black()
        })
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .when(selected, |row| {
            row.child(
                div()
                    .absolute()
                    .left_0()
                    .top(px(6.0))
                    .bottom(px(6.0))
                    .w(px(2.5))
                    .rounded_full()
                    .bg(brand),
            )
        })
}

/// Native macOS toolbar icon button (zero web pointer cursor, crisp hover & pressed feedback).
#[must_use]
pub fn native_icon_button(
    id: impl Into<ElementId>,
    size_px: f32,
    active: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let is_dark = tokens.mode.is_dark();
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint(is_dark).to_hsla();

    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .size(px(size_px))
        .rounded(px(7.0))
        .flex_shrink_0()
        .bg(if active {
            hover_bg
        } else {
            transparent_black()
        })
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
}

/// Recessed macOS segmented control track (concentric `8px` outer radius, `2px` inset padding).
#[must_use]
pub fn recessed_segment_track(tokens: &MangosteenThemeTokens) -> Div {
    let p = tokens.palette;
    h_flex()
        .p(px(2.0))
        .gap(px(2.0))
        .rounded(px(8.0))
        .bg(p.accent.to_hsla())
        .items_center()
}

/// Individual tab pill inside [`recessed_segment_track`] (`6px` concentric inner radius).
#[must_use]
pub fn recessed_segment_item(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    active: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let is_dark = tokens.mode.is_dark();
    let active_bg = if is_dark {
        p.surface_raised.to_hsla()
    } else {
        p.surface_paper.to_hsla()
    };
    let hover_bg = p.accent.to_hsla();
    let active_tint = p.active_tint(is_dark).to_hsla();

    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .h(px(22.0))
        .px_2p5()
        .rounded(px(6.0))
        .text_xs()
        .font_weight(if active {
            FontWeight::MEDIUM
        } else {
            FontWeight::NORMAL
        })
        .bg(if active {
            active_bg
        } else {
            transparent_black()
        })
        .when(active, |d| d.shadow(segment_pill_shadows(is_dark)))
        .text_color(if active {
            p.text_primary.to_hsla()
        } else {
            p.text_tertiary.to_hsla()
        })
        .when(!active, move |d| {
            d.hover(move |s| s.bg(hover_bg))
                .active(move |s| s.bg(active_tint))
        })
        .child(label.into())
}

/// Apple macOS System Settings Inset Grouped section container:
/// - Quiet uppercase/semibold group caption above
/// - `--surface-raised` `12px` card with hairline border & dark-mode specular top edge
/// - `16px` left-inset hairline dividers between rows (never full-width heavy borders)
#[must_use]
pub fn settings_group(
    title: impl Into<SharedString>,
    tokens: &MangosteenThemeTokens,
    rows: Vec<AnyElement>,
) -> AnyElement {
    let p = tokens.palette;
    let is_dark = tokens.mode.is_dark();
    let border = p.border.to_hsla();

    let mut card = v_flex()
        .w_full()
        .rounded(px(12.0))
        .bg(p.surface_raised.to_hsla())
        .border_1()
        .border_color(border)
        .shadow(dark_specular_shadows(is_dark))
        .overflow_hidden();

    for (idx, row) in rows.into_iter().enumerate() {
        if idx > 0 {
            card = card.child(div().ml_4().h(px(1.0)).bg(border));
        }
        card = card.child(row);
    }

    v_flex()
        .w_full()
        .gap_1p5()
        .child(
            div()
                .px_1()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.text_tertiary.to_hsla())
                .child(title.into()),
        )
        .child(card)
        .into_any_element()
}

/// Single preference row inside [`settings_group`]: left title + optional hint, right-aligned control.
#[must_use]
pub fn settings_row(
    label: impl Into<SharedString>,
    description: Option<SharedString>,
    control: AnyElement,
    tokens: &MangosteenThemeTokens,
) -> AnyElement {
    let p = tokens.palette;
    h_flex()
        .w_full()
        .px_4()
        .py_3()
        .gap_4()
        .items_center()
        .justify_between()
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap_0p5()
                .child(
                    div()
                        .text_size(px(13.5))
                        .line_height(px(19.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(label.into()),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
                            .line_height(px(16.0))
                            .text_color(p.text_tertiary.to_hsla())
                            .child(desc),
                    )
                }),
        )
        .child(div().flex_shrink_0().child(control))
        .into_any_element()
}

/// Full-width stacked preference row (for labeled text inputs / textareas inside [`settings_group`]).
#[must_use]
pub fn settings_field_row(
    label: impl Into<SharedString>,
    description: Option<SharedString>,
    field: AnyElement,
    tokens: &MangosteenThemeTokens,
) -> AnyElement {
    let p = tokens.palette;
    v_flex()
        .w_full()
        .px_4()
        .py_3()
        .gap_2()
        .child(
            v_flex()
                .gap_0p5()
                .child(
                    div()
                        .text_size(px(13.5))
                        .line_height(px(19.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(label.into()),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
                            .line_height(px(16.0))
                            .text_color(p.text_tertiary.to_hsla())
                            .child(desc),
                    )
                }),
        )
        .child(field)
        .into_any_element()
}

/// Apple / Linear selectable option card for Elicitation / Approval flows:
/// - Radio circle (single select) or crisp rounded checkmark box (multi select)
/// - Title + optional `推荐` badge + optional description subtitle
/// - Right-aligned keyboard shortcut hint chip (`1`, `2`, `3`)
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn approval_option_row(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    description: Option<SharedString>,
    selected: bool,
    recommended: bool,
    shortcut_hint: Option<String>,
    is_multi: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let is_dark = tokens.mode.is_dark();
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint(is_dark).to_hsla();
    let brand = p.brand.to_hsla();
    let brand_soft = p.brand_soft.to_hsla();
    let brand_text = p.brand_text.to_hsla();

    let indicator: AnyElement = if is_multi {
        div()
            .mt(px(2.0))
            .size(px(15.0))
            .rounded(px(4.5))
            .flex()
            .items_center()
            .justify_center()
            .flex_shrink_0()
            .bg(if selected {
                brand
            } else {
                p.surface_paper.to_hsla()
            })
            .border_1()
            .border_color(if selected {
                brand
            } else {
                p.border_control.to_hsla()
            })
            .when(selected, |d| {
                d.child(lucide(
                    LucideIcon::Check,
                    10.5,
                    p.brand_foreground.to_hsla(),
                ))
            })
            .into_any_element()
    } else {
        div()
            .mt(px(2.0))
            .size(px(15.0))
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .flex_shrink_0()
            .bg(if selected {
                brand
            } else {
                p.surface_paper.to_hsla()
            })
            .border_1()
            .border_color(if selected {
                brand
            } else {
                p.border_control.to_hsla()
            })
            .when(selected, |d| {
                d.child(
                    div()
                        .size(px(5.5))
                        .rounded_full()
                        .bg(p.brand_foreground.to_hsla()),
                )
            })
            .into_any_element()
    };

    h_flex()
        .id(id)
        .w_full()
        .px_3()
        .py_2p5()
        .gap_2p5()
        .rounded(px(10.0))
        .items_start()
        .bg(if selected {
            brand_soft
        } else {
            p.surface_sunken.to_hsla()
        })
        .border_1()
        .border_color(if selected {
            brand
        } else {
            p.border.to_hsla()
        })
        .when(!selected, move |d| {
            d.hover(move |s| s.bg(hover_bg))
                .active(move |s| s.bg(active_bg))
        })
        .child(indicator)
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap_0p5()
                .child(
                    h_flex()
                        .items_center()
                        .gap_1p5()
                        .flex_wrap()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(if selected {
                                    FontWeight::SEMIBOLD
                                } else {
                                    FontWeight::MEDIUM
                                })
                                .text_color(p.text_primary.to_hsla())
                                .child(label.into()),
                        )
                        .when(recommended, |row| {
                            row.child(
                                div()
                                    .px_1p5()
                                    .py(px(1.0))
                                    .rounded_full()
                                    .bg(p.surface_paper.to_hsla())
                                    .border_1()
                                    .border_color(p.border.to_hsla())
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(brand_text)
                                    .child("推荐"),
                            )
                        }),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
                            .line_height(px(16.0))
                            .text_color(p.text_secondary.to_hsla())
                            .child(desc),
                    )
                }),
        )
        .when_some(shortcut_hint, |row, hint| {
            row.child(kbd_chip(hint, tokens))
        })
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
        .flex_shrink_0()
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
            .size(px(13.0))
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
            .size(px(13.0))
            .flex_shrink_0()
            .child(div().size(px(6.0)).rounded_full().bg(dot_color))
            .into_any_element()
    }
}

/// Formats a Unix timestamp (ms or s) as a compact Chinese relative timestamp (`刚刚`, `4m`, `2h`, `昨天`, `5d`).
#[must_use]
pub fn format_relative_time_zh(raw_ts: u64) -> String {
    if raw_ts == 0 {
        return String::new();
    }
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ts_secs = if raw_ts > 10_000_000_000 {
        raw_ts / 1000
    } else {
        raw_ts
    };
    let delta = now_secs.saturating_sub(ts_secs);
    if delta < 60 {
        "刚刚".to_string()
    } else if delta < 3600 {
        format!("{}m", delta / 60)
    } else if delta < 86_400 {
        format!("{}h", delta / 3600)
    } else if delta < 172_800 {
        "昨天".to_string()
    } else if delta < 2_592_000 {
        format!("{}d", delta / 86_400)
    } else {
        format!("{}mo", delta / 2_592_000)
    }
}
