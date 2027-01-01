//! Shared Mangosteen GPUI visual primitives crafted for Apple Studio Paper native feel.
//!
//! ## Unified Control Sizing Standard (enforced across all views & dialogs)
//! - **Form Inputs (`Input` / `Textarea`)**: ALWAYS default `Size::Medium` (`32px`). Never `.small()`.
//! - **Page / Modal Primary & Footer Buttons**: ALWAYS default `Size::Medium` (`32px`).
//! - **Mode / Option Switchers**: ALWAYS `recessed_segment_track` + `recessed_segment_item` (`26px` pill).
//! - **Inline Row & Narrow Inspector Toolbar Buttons**: `.small()` (`26–28px`) or `native_icon_button`.
//! - **Banned**: `.xsmall()` (`20px`) is prohibited codebase-wide.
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

use super::{
    ElevationShadows, ElevationTokens, HslaPalette, MangosteenThemeGlobal, MangosteenThemeTokens,
    ResolvedThemeMode, ShadowLayer,
};

/// Embedded Mangosteen 6-aril petals-only SVG mask (rendered inside a Plum circle so both
/// the outer Plum disk and the 6 contrasting arils stay 100% razor-sharp in GPUI's monochrome
/// SVG icon rasterizer).
const BRAND_MARK_ARILS_SVG: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <g fill="#ffffff">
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

/// Resolves the precomputed `HslaPalette` from GPUI globals (zero per-frame color conversion).
#[must_use]
pub fn current_palette(cx: &App) -> HslaPalette {
    if let Some(global) = MangosteenThemeGlobal::try_global(cx) {
        return global.hsla;
    }
    let tokens = current_tokens(cx);
    HslaPalette::from_palette(&tokens.palette, tokens.mode.is_dark())
}

/// Resolves the precomputed `ElevationShadows` from GPUI globals (zero per-frame shadow construction).
#[must_use]
pub fn current_shadows(cx: &App) -> ElevationShadows {
    if let Some(global) = MangosteenThemeGlobal::try_global(cx) {
        return global.shadows.clone();
    }
    let tokens = current_tokens(cx);
    ElevationShadows::from_elevation(&tokens.elevation)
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

fn shadow_layers_to_gpui(layers: &[ShadowLayer]) -> Vec<BoxShadow> {
    layers
        .iter()
        .copied()
        .map(ShadowLayer::to_box_shadow)
        .collect()
}

/// Renders the signature two-tone Mangosteen 6-aril plum emblem at `size_px` using semantic tokens.
#[must_use]
pub fn brand_mark_themed(size_px: f32, tokens: &MangosteenThemeTokens) -> AnyElement {
    let p = tokens.palette;
    div()
        .flex()
        .items_center()
        .justify_center()
        .size(px(size_px))
        .rounded_full()
        .flex_shrink_0()
        .bg(p.brand.to_hsla())
        .shadow(shadow_layers_to_gpui(&tokens.elevation.brand_mark_rim))
        .child(
            Icon::default()
                .data(BRAND_MARK_ARILS_SVG)
                .size(px(size_px * 0.92))
                .text_color(p.brand_foreground.to_hsla()),
        )
        .into_any_element()
}

/// Renders the signature two-tone Mangosteen 6-aril plum emblem at `size_px`.
#[must_use]
pub fn brand_mark(size_px: f32, is_dark: bool) -> AnyElement {
    let tokens = if is_dark {
        MangosteenThemeTokens::dark()
    } else {
        MangosteenThemeTokens::light()
    };
    brand_mark_themed(size_px, &tokens)
}

/// Formats a filesystem path cleanly for human reading (e.g. `…/parent/project` instead of raw
/// `/private/var/folders/...` noise).
#[must_use]
pub fn format_display_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() <= 2 {
        return trimmed.to_string();
    }
    format!("…/{}/{}", parts[parts.len() - 2], parts[parts.len() - 1])
}

/// Renders a crisp Lucide vector icon at a strict optical `IconSize` (12 / 14 / 16px).
#[must_use]
pub fn icon(name: LucideIcon, size: IconSize, color: Hsla) -> Icon {
    Icon::new(name).size(px(size.px_val())).text_color(color)
}

/// Top specular inner rim highlight for dark-mode raised/grouped cards (`1px` subtle overhead light).
#[must_use]
pub fn dark_specular_shadows(is_dark: bool) -> Vec<BoxShadow> {
    let mode = if is_dark {
        ResolvedThemeMode::Dark
    } else {
        ResolvedThemeMode::Light
    };
    shadow_layers_to_gpui(&ElevationTokens::for_mode(mode).card_subtle)
}

/// Subtle ambient elevation shadow for the Joined Paper Card (`--elev-2`),
/// including the dark-mode top specular highlight (`inset 0 1px 0 rgba(255,255,255,0.06)`).
#[must_use]
pub fn paper_card_shadows(is_dark: bool) -> Vec<BoxShadow> {
    let mode = if is_dark {
        ResolvedThemeMode::Dark
    } else {
        ResolvedThemeMode::Light
    };
    shadow_layers_to_gpui(&ElevationTokens::for_mode(mode).paper_card)
}

/// Refined elevated shadow for the floating Composer card (`--elev-1`..`--elev-2`).
#[must_use]
pub fn composer_card_shadows(is_dark: bool) -> Vec<BoxShadow> {
    let mode = if is_dark {
        ResolvedThemeMode::Dark
    } else {
        ResolvedThemeMode::Light
    };
    shadow_layers_to_gpui(&ElevationTokens::for_mode(mode).composer_card)
}

/// Deep elevation shadow for floating modals, popovers, QuickBar, and GlobalSearch (`--elev-3`).
#[must_use]
pub fn floating_shadows(is_dark: bool) -> Vec<BoxShadow> {
    let mode = if is_dark {
        ResolvedThemeMode::Dark
    } else {
        ResolvedThemeMode::Light
    };
    shadow_layers_to_gpui(&ElevationTokens::for_mode(mode).floating)
}

/// Subtle active-pill shadow inside a macOS recessed segmented control.
#[must_use]
pub fn segment_pill_shadows(is_dark: bool) -> Vec<BoxShadow> {
    let mode = if is_dark {
        ResolvedThemeMode::Dark
    } else {
        ResolvedThemeMode::Light
    };
    shadow_layers_to_gpui(&ElevationTokens::for_mode(mode).segment_pill)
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
    let r = tokens.radius;
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint.to_hsla();
    let brand = p.brand.to_hsla();
    let ring = p.ring.to_hsla();

    h_flex()
        .id(id)
        .relative()
        .h(px(height_px))
        .w_full()
        .px_2p5()
        .gap_2()
        .rounded(px(r.control))
        .items_center()
        .bg(if selected {
            hover_bg
        } else {
            transparent_black()
        })
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .focus_visible(move |s| s.border_1().border_color(ring))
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
    let r = tokens.radius;
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint.to_hsla();
    let ring = p.ring.to_hsla();

    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .size(px(size_px))
        .rounded(px(r.sm))
        .flex_shrink_0()
        .bg(if active {
            hover_bg
        } else {
            transparent_black()
        })
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .focus_visible(move |s| s.border_1().border_color(ring))
}

/// Recessed macOS segmented control track (concentric `8px` outer radius, `2.5px` inset padding).
#[must_use]
pub fn recessed_segment_track(tokens: &MangosteenThemeTokens) -> Div {
    let p = tokens.palette;
    let r = tokens.radius;
    h_flex()
        .p(px(2.5))
        .gap(px(2.0))
        .rounded(px(r.control))
        .bg(p.accent.to_hsla())
        .items_center()
}

/// Individual tab pill inside [`recessed_segment_track`] (`6px` concentric inner radius, `26px` height).
#[must_use]
pub fn recessed_segment_item(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    active: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let is_dark = tokens.mode.is_dark();
    let active_bg = if is_dark {
        p.surface_raised.to_hsla()
    } else {
        p.surface_paper.to_hsla()
    };
    let hover_bg = p.accent.to_hsla();
    let active_tint = p.active_tint(is_dark).to_hsla();
    let ring = p.ring.to_hsla();

    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .h(px(26.0))
        .px_3()
        .rounded(px(r.sm))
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
        .when(active, |d| {
            d.border_1()
                .border_color(p.border.to_hsla())
                .shadow(shadow_layers_to_gpui(&tokens.elevation.segment_pill))
        })
        .text_color(if active {
            p.text_primary.to_hsla()
        } else {
            p.text_tertiary.to_hsla()
        })
        .focus_visible(move |s| s.border_1().border_color(ring))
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
    let r = tokens.radius;
    let border = p.border.to_hsla();

    let mut card = v_flex()
        .w_full()
        .rounded(px(r.panel))
        .bg(p.surface_raised.to_hsla())
        .border_1()
        .border_color(border)
        .shadow(shadow_layers_to_gpui(&tokens.elevation.card_subtle))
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
                        .text_sm()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(label.into()),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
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
                        .text_sm()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(label.into()),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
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
    let r = tokens.radius;
    let is_dark = tokens.mode.is_dark();
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint(is_dark).to_hsla();
    let brand = p.brand.to_hsla();
    let brand_soft = p.brand_soft.to_hsla();
    let brand_text = p.brand_text.to_hsla();
    let ring = p.ring.to_hsla();

    let indicator: AnyElement = if is_multi {
        div()
            .mt(px(2.0))
            .size(px(15.0))
            .rounded(px(r.xs))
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
                d.child(icon(
                    LucideIcon::Check,
                    IconSize::Xs,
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
        .rounded(px(r.card))
        .items_start()
        .bg(if selected {
            brand_soft
        } else {
            p.surface_sunken.to_hsla()
        })
        .border_1()
        .border_color(if selected { brand } else { p.border.to_hsla() })
        .focus_visible(move |s| s.border_1().border_color(ring))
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
                                    .text_xs()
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
                            .text_color(p.text_secondary.to_hsla())
                            .child(desc),
                    )
                }),
        )
        .when_some(shortcut_hint, |row, hint| row.child(kbd_chip(hint, tokens)))
}

/// Minimalist keyboard shortcut badge (`⌘K`, `⌘↵`, `Esc`) on strict `text-xs` (12px) scale.
#[must_use]
pub fn kbd_chip(label: impl Into<SharedString>, tokens: &MangosteenThemeTokens) -> AnyElement {
    let p = tokens.palette;
    let r = tokens.radius;
    div()
        .px_1p5()
        .py_0p5()
        .rounded(px(r.xs))
        .bg(p.surface_sunken.to_hsla())
        .border_1()
        .border_color(p.border.to_hsla())
        .text_xs()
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

/// Semantic tone for MAX-1 conditional recovery / alert banners beneath the 48px Quiet Header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BannerTone {
    Info,
    Warning,
    Danger,
}

/// Quiet `48px` header bar aligned to One Content Edge (`16px` horizontal padding) with a single
/// `1px` bottom hairline divider.
#[must_use]
pub fn quiet_header_bar(tokens: &MangosteenThemeTokens) -> Div {
    let p = tokens.palette;
    h_flex()
        .h(px(tokens.layout.quiet_header_height))
        .w_full()
        .px_4()
        .gap_2()
        .bg(p.surface_paper.to_hsla())
        .border_b_1()
        .border_color(p.border.to_hsla())
        .items_center()
        .justify_between()
}

/// Borderless Apple-style Inspector tab pill inside [`quiet_header_bar`] (`28px` height, zero
/// nested borders, neutral hover/active, subtle Plum icon tint when active).
#[must_use]
pub fn inspector_tab_item(
    id: impl Into<ElementId>,
    icon_name: LucideIcon,
    label: impl Into<SharedString>,
    active: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint.to_hsla();
    let ring = p.ring.to_hsla();

    h_flex()
        .id(id)
        .h(px(28.0))
        .px_2p5()
        .gap_1p5()
        .rounded(px(r.sm))
        .items_center()
        .flex_shrink_0()
        .bg(if active {
            hover_bg
        } else {
            transparent_black()
        })
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .focus_visible(move |s| s.border_1().border_color(ring))
        .child(icon(
            icon_name,
            IconSize::Xs,
            if active {
                p.brand_text.to_hsla()
            } else {
                p.text_tertiary.to_hsla()
            },
        ))
        .child(
            div()
                .text_xs()
                .font_weight(if active {
                    FontWeight::MEDIUM
                } else {
                    FontWeight::NORMAL
                })
                .text_color(if active {
                    p.text_primary.to_hsla()
                } else {
                    p.text_secondary.to_hsla()
                })
                .child(label.into()),
        )
}

/// Compact `30px` popover / context menu action item (zero `cursor_pointer`, neutral hover).
#[must_use]
pub fn action_menu_item(
    id: impl Into<ElementId>,
    icon_name: LucideIcon,
    label: impl Into<SharedString>,
    shortcut: Option<SharedString>,
    danger: bool,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let hover_bg = if danger {
        p.danger.soft.to_hsla()
    } else {
        p.accent.to_hsla()
    };
    let active_bg = p.active_tint.to_hsla();
    let fg = if danger {
        p.danger.text.to_hsla()
    } else {
        p.text_primary.to_hsla()
    };
    let ic = if danger {
        p.danger.text.to_hsla()
    } else {
        p.text_secondary.to_hsla()
    };

    h_flex()
        .id(id)
        .h(px(30.0))
        .w_full()
        .px_2p5()
        .gap_2()
        .rounded(px(r.sm))
        .items_center()
        .justify_between()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .child(
            h_flex()
                .flex_1()
                .min_w_0()
                .gap_2()
                .items_center()
                .child(icon(icon_name, IconSize::Sm, ic))
                .child(
                    div()
                        .text_xs()
                        .text_color(fg)
                        .truncate()
                        .child(label.into()),
                ),
        )
        .when_some(shortcut, |row, kbd| row.child(kbd_chip(kbd, tokens)))
}

/// MAX-1 conditional recovery/alert bar directly beneath the `48px` Quiet Header.
#[must_use]
pub fn conditional_banner(
    tone: BannerTone,
    message: impl Into<SharedString>,
    actions: Vec<AnyElement>,
    tokens: &MangosteenThemeTokens,
) -> AnyElement {
    let p = tokens.palette;
    let (bg, fg, ic) = match tone {
        BannerTone::Info => (
            p.info.soft.to_hsla(),
            p.info.text.to_hsla(),
            LucideIcon::Info,
        ),
        BannerTone::Warning => (
            p.warning.soft.to_hsla(),
            p.warning.text.to_hsla(),
            LucideIcon::TriangleAlert,
        ),
        BannerTone::Danger => (
            p.danger.soft.to_hsla(),
            p.danger.text.to_hsla(),
            LucideIcon::CircleAlert,
        ),
    };

    h_flex()
        .w_full()
        .min_h(px(36.0))
        .px_4()
        .py_1p5()
        .gap_3()
        .bg(bg)
        .border_b_1()
        .border_color(p.border.to_hsla())
        .items_center()
        .justify_between()
        .child(
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap_2()
                .child(icon(ic, IconSize::Sm, fg))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_xs()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(fg)
                        .truncate()
                        .child(message.into()),
                ),
        )
        .when(!actions.is_empty(), |row| {
            row.child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .flex_shrink_0()
                    .children(actions),
            )
        })
        .into_any_element()
}

/// Quiet `28px` single-line WorkLog summary trigger row (zero height animation, neutral hover).
#[must_use]
pub fn worklog_summary_row(
    id: impl Into<ElementId>,
    expanded: bool,
    running: bool,
    summary: impl Into<SharedString>,
    meta_right: Option<SharedString>,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint.to_hsla();
    let chevron = if expanded {
        LucideIcon::ChevronDown
    } else {
        LucideIcon::ChevronRight
    };

    h_flex()
        .id(id)
        .h(px(tokens.density.tool_summary_row_height))
        .w_full()
        .px_2()
        .gap_1p5()
        .rounded(px(r.sm))
        .items_center()
        .justify_between()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .child(
            h_flex()
                .flex_1()
                .min_w_0()
                .gap_1p5()
                .items_center()
                .child(icon(chevron, IconSize::Xs, p.text_tertiary.to_hsla()))
                .when(running, |r| {
                    r.child(status_dot(
                        p.info.raw.to_hsla(),
                        Some(p.info.soft.to_hsla()),
                    ))
                })
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_sm()
                        .text_color(if running {
                            p.text_primary.to_hsla()
                        } else {
                            p.text_secondary.to_hsla()
                        })
                        .truncate()
                        .child(summary.into()),
                ),
        )
        .when_some(meta_right, |row, meta| {
            row.child(
                div()
                    .flex_shrink_0()
                    .text_xs()
                    .text_color(p.text_tertiary.to_hsla())
                    .child(meta),
            )
        })
}

/// Quiet centered empty state without marketing subtitles or decorative pills.
#[must_use]
pub fn empty_state(
    lead: AnyElement,
    title: impl Into<SharedString>,
    action: Option<AnyElement>,
    tokens: &MangosteenThemeTokens,
) -> AnyElement {
    let p = tokens.palette;
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .px_6()
        .py_8()
        .gap_3()
        .child(lead)
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::MEDIUM)
                .text_color(p.text_secondary.to_hsla())
                .child(title.into()),
        )
        .when_some(action, |col, act| col.child(act))
        .into_any_element()
}

/// Lightweight loading placeholder line on `--surface-sunken`.
#[must_use]
pub fn skeleton_line(width_px: f32, height_px: f32, tokens: &MangosteenThemeTokens) -> AnyElement {
    let p = tokens.palette;
    let r = tokens.radius;
    div()
        .w(px(width_px))
        .h(px(height_px))
        .rounded(px(r.xs))
        .bg(p.surface_sunken.to_hsla())
        .into_any_element()
}

/// Single `1px` hairline divider with optional left inset (`16px` for Apple Inset Grouped lists).
#[must_use]
pub fn hairline_divider(inset_left_px: f32, tokens: &MangosteenThemeTokens) -> AnyElement {
    div()
        .ml(px(inset_left_px))
        .h(px(1.0))
        .bg(tokens.palette.border.to_hsla())
        .into_any_element()
}

/// Floating popover container (`--surface-floating`, single hairline border, `--elev-3`).
#[must_use]
pub fn floating_popover_shell(
    id: impl Into<ElementId>,
    width_px: f32,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    v_flex()
        .id(id)
        .w(px(width_px))
        .p_1p5()
        .gap_0p5()
        .rounded(px(r.panel))
        .bg(p.surface_floating.to_hsla())
        .border_1()
        .border_color(p.border.to_hsla())
        .shadow(shadow_layers_to_gpui(&tokens.elevation.floating))
}

/// Unified floating modal shell (`--surface-floating`, single hairline border, `--elev-3`,
/// `16px` One Content Edge padding, right-aligned `32px` footer slot).
#[must_use]
pub fn modal_dialog_shell(
    id: impl Into<ElementId>,
    width_px: f32,
    title: impl Into<SharedString>,
    subtitle: Option<SharedString>,
    body: AnyElement,
    footer: Option<AnyElement>,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    modal_dialog_shell_with_header_action(id, width_px, title, subtitle, None, body, footer, tokens)
}

/// Unified floating modal shell with an optional top-right header action (such as an `X` close button).
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn modal_dialog_shell_with_header_action(
    id: impl Into<ElementId>,
    width_px: f32,
    title: impl Into<SharedString>,
    subtitle: Option<SharedString>,
    header_action: Option<AnyElement>,
    body: AnyElement,
    footer: Option<AnyElement>,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let border = p.border.to_hsla();

    v_flex()
        .id(id)
        .w(px(width_px))
        .max_w(px(width_px))
        .rounded(px(r.panel))
        .bg(p.surface_floating.to_hsla())
        .border_1()
        .border_color(border)
        .shadow(shadow_layers_to_gpui(&tokens.elevation.floating))
        .overflow_hidden()
        .child(
            h_flex()
                .w_full()
                .px_4()
                .py_3p5()
                .gap_3()
                .border_b_1()
                .border_color(border)
                .items_start()
                .justify_between()
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .gap_0p5()
                        .child(
                            div()
                                .text_size(px(tokens.typography.lg_size))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(p.text_primary.to_hsla())
                                .truncate()
                                .child(title.into()),
                        )
                        .when_some(subtitle, |col, sub| {
                            col.child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_tertiary.to_hsla())
                                    .child(sub),
                            )
                        }),
                )
                .when_some(header_action, |row, act| {
                    row.child(div().flex_shrink_0().child(act))
                }),
        )
        .child(div().w_full().flex_1().min_h_0().child(body))
        .when_some(footer, |modal, foot| {
            modal.child(
                h_flex()
                    .w_full()
                    .px_4()
                    .py_3()
                    .gap_2()
                    .border_t_1()
                    .border_color(border)
                    .items_center()
                    .justify_end()
                    .child(foot),
            )
        })
}

/// Native vector checkbox row replacing raw ASCII `"[✓]"` / `"[ ]"` toggles.
#[must_use]
pub fn checkbox_row(
    id: impl Into<ElementId>,
    checked: bool,
    label: impl Into<SharedString>,
    description: Option<SharedString>,
    tokens: &MangosteenThemeTokens,
) -> Stateful<Div> {
    let p = tokens.palette;
    let r = tokens.radius;
    let hover_bg = p.accent.to_hsla();
    let active_bg = p.active_tint.to_hsla();
    let brand = p.brand.to_hsla();
    let ring = p.ring.to_hsla();

    h_flex()
        .id(id)
        .w_full()
        .px_2p5()
        .py_1p5()
        .gap_2()
        .rounded(px(r.sm))
        .items_start()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .focus_visible(move |s| s.border_1().border_color(ring))
        .child(
            div()
                .mt(px(1.5))
                .size(px(15.0))
                .rounded(px(r.xs))
                .flex()
                .items_center()
                .justify_center()
                .flex_shrink_0()
                .bg(if checked {
                    brand
                } else {
                    p.surface_paper.to_hsla()
                })
                .border_1()
                .border_color(if checked {
                    brand
                } else {
                    p.border_control.to_hsla()
                })
                .when(checked, |d| {
                    d.child(icon(
                        LucideIcon::Check,
                        IconSize::Xs,
                        p.brand_foreground.to_hsla(),
                    ))
                }),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap_0p5()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(label.into()),
                )
                .when_some(description, |col, desc| {
                    col.child(
                        div()
                            .text_xs()
                            .text_color(p.text_tertiary.to_hsla())
                            .child(desc),
                    )
                }),
        )
}

/// Semantic inline status/error banner guaranteed to pass WCAG AA contrast in Plum Light & Dark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InlineBannerTone {
    Info,
    Success,
    Warning,
    Danger,
}

#[must_use]
pub fn inline_banner(
    tone: InlineBannerTone,
    message: impl Into<SharedString>,
    tokens: &MangosteenThemeTokens,
) -> AnyElement {
    let p = tokens.palette;
    let r = tokens.radius;
    let (bg, fg, border, ic) = match tone {
        InlineBannerTone::Info => (
            p.info.soft.to_hsla(),
            p.info.text.to_hsla(),
            p.info.raw.mix_srgb(p.surface_paper, 35.0).to_hsla(),
            LucideIcon::Info,
        ),
        InlineBannerTone::Success => (
            p.success.soft.to_hsla(),
            p.success.text.to_hsla(),
            p.success.raw.mix_srgb(p.surface_paper, 35.0).to_hsla(),
            LucideIcon::CircleCheck,
        ),
        InlineBannerTone::Warning => (
            p.warning.soft.to_hsla(),
            p.warning.text.to_hsla(),
            p.warning.raw.mix_srgb(p.surface_paper, 35.0).to_hsla(),
            LucideIcon::TriangleAlert,
        ),
        InlineBannerTone::Danger => (
            p.danger.soft.to_hsla(),
            p.danger.text.to_hsla(),
            p.danger.raw.mix_srgb(p.surface_paper, 35.0).to_hsla(),
            LucideIcon::CircleAlert,
        ),
    };
    h_flex()
        .w_full()
        .px_3()
        .py_2()
        .gap_2()
        .rounded(px(r.card))
        .bg(bg)
        .border_1()
        .border_color(border)
        .items_start()
        .child(
            div()
                .mt(px(1.0))
                .flex_shrink_0()
                .child(icon(ic, IconSize::Sm, fg)),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .text_xs()
                .font_weight(FontWeight::MEDIUM)
                .text_color(fg)
                .child(message.into()),
        )
        .into_any_element()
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
