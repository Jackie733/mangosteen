//! Independent `SidebarView` GPUI Entity isolated from 60Hz streaming output.
//!
//! - Subscribes ONLY to `controller.subscribe_workspace_changes()` and
//!   `controller.subscribe_nav_changes()` (zero repaints during 60Hz token streaming).
//! - Caches `SidebarViewModel` and flattened `Vec<FlatSidebarRow>` outside `render()`.
//! - Renders tasks via GPUI `uniform_list` with strict `32px` uniform rows (One Content Edge).
//! - Supports keyboard `↑`/`↓`/`↵` navigation across visible tasks.

use std::collections::HashSet;
use std::ops::Range;
use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::state::{
    ActiveView, DesktopAppController, DesktopUiSnapshot, SettingsSection, TaskFilter,
};
use crate::theme::MangosteenThemeTokens;
use crate::theme::ui_kit::{
    IconSize, current_tokens, format_relative_time_zh, icon, native_icon_button, native_list_row,
    navigator_canvas_bg, recessed_segment_item, recessed_segment_track, status_dot, status_pill,
};

use super::viewmodel::{
    FlatSidebarRow, SidebarMode, SidebarViewModel, StatusTone, build_sidebar_model,
    flatten_sidebar_rows,
};

/// Events emitted by [`SidebarView`] up to [`super::MangosteenDesktopApp`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidebarEvent {
    OpenGlobalSearch,
    OpenAddDevice,
    CollapseSidebar,
    ToggleTheme,
    NavigationChanged,
}

/// Independent virtualized desktop sidebar view.
pub struct SidebarView {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,
    snapshot: DesktopUiSnapshot,
    sidebar_mode: SidebarMode,
    collapsed_devices: HashSet<String>,
    collapsed_projects: HashSet<(String, String)>,
    cached_vm: SidebarViewModel,
    cached_rows: Vec<FlatSidebarRow>,
    list_scroll_handle: UniformListScrollHandle,
    _nav_watch_task: Task<()>,
    _ws_watch_task: Task<()>,
}

impl EventEmitter<SidebarEvent> for SidebarView {}

impl Focusable for SidebarView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SidebarView {
    pub fn new(controller: Arc<DesktopAppController>, cx: &mut Context<Self>) -> Self {
        let snapshot = controller.ui_snapshot();
        let focus_handle = cx.focus_handle();
        let collapsed_devices = HashSet::new();
        let collapsed_projects = HashSet::new();
        let sidebar_mode = SidebarMode::Projects;
        let cached_vm = build_sidebar_model(
            &snapshot,
            "",
            sidebar_mode,
            &collapsed_devices,
            &collapsed_projects,
        );
        let cached_rows = flatten_sidebar_rows(&cached_vm, controller.local_profile_id());

        let mut nav_rx = controller.subscribe_nav_changes();
        let nav_watch_task = cx.spawn(async move |this, cx| {
            while nav_rx.changed().await.is_ok() {
                let alive = this
                    .update(cx, |this, cx| {
                        this.rebuild_from_controller(cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        let mut ws_rx = controller.subscribe_workspace_changes();
        let ws_watch_task = cx.spawn(async move |this, cx| {
            while ws_rx.changed().await.is_ok() {
                let alive = this
                    .update(cx, |this, cx| {
                        this.rebuild_from_controller(cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        Self {
            controller,
            focus_handle,
            snapshot,
            sidebar_mode,
            collapsed_devices,
            collapsed_projects,
            cached_vm,
            cached_rows,
            list_scroll_handle: UniformListScrollHandle::new(),
            _nav_watch_task: nav_watch_task,
            _ws_watch_task: ws_watch_task,
        }
    }

    /// Rebuilds the cached viewmodel and flat row array from the controller (never called in `render`).
    pub fn rebuild_from_controller(&mut self, cx: &mut Context<Self>) {
        self.snapshot = self.controller.ui_snapshot();
        self.rebuild_cached_rows();
        cx.notify();
    }

    fn rebuild_cached_rows(&mut self) {
        self.cached_vm = build_sidebar_model(
            &self.snapshot,
            "",
            self.sidebar_mode,
            &self.collapsed_devices,
            &self.collapsed_projects,
        );
        self.cached_rows =
            flatten_sidebar_rows(&self.cached_vm, self.controller.local_profile_id());
    }

    fn tone_dot_and_halo(tone: StatusTone, tokens: &MangosteenThemeTokens) -> (Hsla, Option<Hsla>) {
        let p = tokens.palette;
        match tone {
            StatusTone::Info => (p.info.raw.to_hsla(), Some(p.info.soft.to_hsla())),
            StatusTone::Success => (p.success.raw.to_hsla(), None),
            StatusTone::Warning => (p.warning.raw.to_hsla(), Some(p.warning.soft.to_hsla())),
            StatusTone::Danger => (p.danger.raw.to_hsla(), Some(p.danger.soft.to_hsla())),
            StatusTone::Neutral => (
                p.text_tertiary
                    .mix_srgb(p.surface_navigator, 45.0)
                    .to_hsla(),
                None,
            ),
        }
    }

    /// Steps selection forward (`delta = 1`) or backward (`delta = -1`) across visible task rows.
    fn step_task_selection(&mut self, delta: isize, cx: &mut Context<Self>) {
        let task_indices: Vec<usize> = self
            .cached_rows
            .iter()
            .enumerate()
            .filter_map(|(i, r)| matches!(r, FlatSidebarRow::Task(_)).then_some(i))
            .collect();
        if task_indices.is_empty() {
            return;
        }
        let current_pos = task_indices
            .iter()
            .position(|&row_ix| {
                matches!(
                    self.cached_rows.get(row_ix),
                    Some(FlatSidebarRow::Task(t)) if t.selected
                )
            })
            .unwrap_or(0);
        let len = task_indices.len() as isize;
        let next_pos = (current_pos as isize + delta).rem_euclid(len) as usize;
        let row_ix = task_indices[next_pos];
        if let Some(FlatSidebarRow::Task(task)) = self.cached_rows.get(row_ix).cloned() {
            self.controller.select_task(
                Some(task.profile_id),
                Some(task.project_id),
                Some(task.task_id),
            );
            self.list_scroll_handle
                .scroll_to_item(row_ix, ScrollStrategy::Nearest);
            self.rebuild_from_controller(cx);
            cx.emit(SidebarEvent::NavigationChanged);
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        if ev.keystroke.modifiers.platform
            || ev.keystroke.modifiers.control
            || ev.keystroke.modifiers.alt
        {
            return;
        }
        match ev.keystroke.key.as_str() {
            "down" => {
                self.step_task_selection(1, cx);
                cx.stop_propagation();
            }
            "up" => {
                self.step_task_selection(-1, cx);
                cx.stop_propagation();
            }
            "enter" => {
                self.step_task_selection(0, cx);
                cx.stop_propagation();
            }
            _ => {}
        }
    }

    fn render_flat_rows(
        &mut self,
        range: Range<usize>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        use gpui_kit::component::tooltip::Tooltip;

        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let row_h = tokens.density.task_row_height;
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let brand_text = p.brand_text.to_hsla();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint.to_hsla();
        let is_timeline = self.sidebar_mode == SidebarMode::Timeline;

        let mut out = Vec::with_capacity(range.len());
        for ix in range {
            let Some(row) = self.cached_rows.get(ix) else {
                continue;
            };
            let el: AnyElement = match row {
                FlatSidebarRow::DeviceHeader {
                    profile_id,
                    name,
                    status_tone,
                    collapsed,
                    attention_count,
                    is_local,
                } => {
                    let dev_pid = profile_id.clone();
                    let (dev_dot, _) = Self::tone_dot_and_halo(*status_tone, &tokens);
                    h_flex()
                        .id(("sb-dev-row", ix))
                        .h(px(row_h))
                        .w_full()
                        .px_2p5()
                        .gap_1p5()
                        .rounded(px(r.sm))
                        .justify_between()
                        .items_center()
                        .hover(move |s| s.bg(accent))
                        .active(move |s| s.bg(active_tint))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if !this.collapsed_devices.remove(&dev_pid) {
                                this.collapsed_devices.insert(dev_pid.clone());
                            }
                            this.rebuild_cached_rows();
                            cx.notify();
                        }))
                        .child(
                            h_flex()
                                .flex_1()
                                .gap_1p5()
                                .items_center()
                                .min_w_0()
                                .child(icon(
                                    if *collapsed {
                                        LucideIcon::ChevronRight
                                    } else {
                                        LucideIcon::ChevronDown
                                    },
                                    IconSize::Xs,
                                    text_tertiary,
                                ))
                                .child(icon(
                                    if *is_local {
                                        LucideIcon::Laptop
                                    } else {
                                        LucideIcon::Server
                                    },
                                    IconSize::Xs,
                                    text_tertiary,
                                ))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(text_tertiary)
                                        .truncate()
                                        .child(name.clone()),
                                )
                                .child(
                                    div()
                                        .size(px(6.0))
                                        .rounded_full()
                                        .flex_shrink_0()
                                        .bg(dev_dot),
                                ),
                        )
                        .when(*attention_count > 0, |hdr| {
                            hdr.child(status_pill(
                                format!("{attention_count}"),
                                p.danger.soft.to_hsla(),
                                p.danger.text.to_hsla(),
                                None,
                            ))
                        })
                        .into_any_element()
                }
                FlatSidebarRow::ProjectHeader {
                    profile_id,
                    project_id,
                    name,
                    is_general,
                    selected,
                    collapsed,
                    ..
                } => {
                    let p_key = (profile_id.clone(), project_id.clone());
                    let p_new_prof = profile_id.clone();
                    let p_new_id = project_id.clone();
                    let tip_label = if *is_general {
                        "在通用对话新建任务".to_string()
                    } else {
                        format!("在「{name}」新建任务")
                    };
                    h_flex()
                        .id(("sb-proj-row", ix))
                        .h(px(row_h))
                        .w_full()
                        .px_2p5()
                        .gap_1()
                        .rounded(px(r.control))
                        .justify_between()
                        .items_center()
                        .bg(if *selected {
                            accent
                        } else {
                            transparent_black()
                        })
                        .hover(move |s| s.bg(accent))
                        .active(move |s| s.bg(active_tint))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if !this.collapsed_projects.remove(&p_key) {
                                this.collapsed_projects.insert(p_key.clone());
                            }
                            this.rebuild_cached_rows();
                            cx.notify();
                        }))
                        .child(
                            h_flex()
                                .gap_1p5()
                                .items_center()
                                .min_w_0()
                                .flex_1()
                                .child(icon(
                                    if *collapsed {
                                        LucideIcon::ChevronRight
                                    } else {
                                        LucideIcon::ChevronDown
                                    },
                                    IconSize::Xs,
                                    text_tertiary,
                                ))
                                .child(icon(
                                    if *is_general {
                                        LucideIcon::MessageSquare
                                    } else {
                                        LucideIcon::FolderGit2
                                    },
                                    IconSize::Xs,
                                    if *is_general {
                                        brand_text
                                    } else {
                                        text_tertiary
                                    },
                                ))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(text_tertiary)
                                        .truncate()
                                        .child(if *is_general {
                                            "通用对话".to_string()
                                        } else {
                                            name.clone()
                                        }),
                                ),
                        )
                        .child(
                            native_icon_button(("sb-proj-new", ix), 24.0, false, &tokens)
                                .tooltip(move |window, cx| {
                                    Tooltip::new(tip_label.clone()).build(window, cx)
                                })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.controller.select_task(
                                        Some(p_new_prof.clone()),
                                        Some(p_new_id.clone()),
                                        None,
                                    );
                                    this.rebuild_from_controller(cx);
                                    cx.emit(SidebarEvent::NavigationChanged);
                                }))
                                .child(icon(LucideIcon::Plus, IconSize::Xs, text_tertiary)),
                        )
                        .into_any_element()
                }
                FlatSidebarRow::Task(row) => {
                    let pid = row.profile_id.clone();
                    let proj_id = row.project_id.clone();
                    let tid = row.task_id.clone();
                    let (dot_color, halo_color) = Self::tone_dot_and_halo(row.tone, &tokens);
                    let rel_time = format_relative_time_zh(row.updated_at);
                    let trailing = if is_timeline {
                        match (!row.project_name.is_empty(), !rel_time.is_empty()) {
                            (true, true) => format!("{} · {}", row.project_name, rel_time),
                            (true, false) => row.project_name.clone(),
                            (false, true) => rel_time,
                            (false, false) => String::new(),
                        }
                    } else {
                        rel_time
                    };
                    let tip_title = if row.project_name.is_empty() {
                        row.title.clone()
                    } else {
                        format!("{} — {}", row.title, row.project_name)
                    };
                    let is_urgent = row.needs_attention || row.waiting_elicitation_count > 0;

                    native_list_row(("sb-task-row", ix), row_h, row.selected, &tokens)
                        .tooltip(move |window, cx| {
                            Tooltip::new(tip_title.clone()).build(window, cx)
                        })
                        .on_click(cx.listener(move |this, _, window, cx| {
                            window.focus(&this.focus_handle, cx);
                            this.controller.select_task(
                                Some(pid.clone()),
                                Some(proj_id.clone()),
                                Some(tid.clone()),
                            );
                            this.rebuild_from_controller(cx);
                            cx.emit(SidebarEvent::NavigationChanged);
                        }))
                        .child(status_dot(dot_color, halo_color))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(tokens.typography.sm_size))
                                .font_weight(if is_urgent {
                                    FontWeight::SEMIBOLD
                                } else if row.selected {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(if row.selected || is_urgent {
                                    text_primary
                                } else {
                                    text_secondary
                                })
                                .truncate()
                                .child(row.title.clone()),
                        )
                        .when(!trailing.is_empty(), |r| {
                            r.child(
                                div()
                                    .max_w(px(110.0))
                                    .text_xs()
                                    .text_color(text_tertiary)
                                    .flex_shrink_0()
                                    .truncate()
                                    .child(trailing),
                            )
                        })
                        .into_any_element()
                }
            };
            out.push(el);
        }
        out
    }
}

impl Render for SidebarView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        use gpui_kit::component::tooltip::Tooltip;

        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let sidebar_bg = navigator_canvas_bg(&tokens);
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let brand_soft = p.brand_soft.to_hsla();
        let brand_text = p.brand_text.to_hsla();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint.to_hsla();
        let row_h = tokens.density.task_row_height;
        let active_view = self.snapshot.navigation.active_view;
        let is_new_task_canvas = active_view == ActiveView::TaskWorkspace
            && self.snapshot.navigation.selected_task_id.is_none();
        let is_closed_filter = self.cached_vm.task_filter == TaskFilter::Closed;
        let conn_tone = self.cached_vm.connection_pill.tone;
        let (conn_dot, _) = Self::tone_dot_and_halo(conn_tone, &tokens);
        let conn_degraded = matches!(conn_tone, StatusTone::Warning | StatusTone::Danger);
        let (conn_bg, conn_fg) = match conn_tone {
            StatusTone::Danger => (p.danger.soft.to_hsla(), p.danger.text.to_hsla()),
            StatusTone::Warning => (p.warning.soft.to_hsla(), p.warning.text.to_hsla()),
            _ => (transparent_black(), text_tertiary),
        };
        let conn_label = if conn_degraded || self.snapshot.profiles.len() > 1 {
            self.cached_vm.connection_pill.label.clone()
        } else {
            "本机 Hub".to_string()
        };
        let show_macos_unified_top = cfg!(target_os = "macos");
        let row_count = self.cached_rows.len();

        v_flex()
            .size_full()
            .min_w(px(tokens.layout.sidebar_min_width))
            .bg(sidebar_bg)
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            // Apple HIG Unified Split Sidebar Top (`40px` macOS traffic-light clearance)
            .when(show_macos_unified_top, |col| {
                col.child(
                    h_flex()
                        .h(px(40.0))
                        .w_full()
                        .pl(px(80.0))
                        .pr_2()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex_1()
                                .h_full()
                                .window_control_area(WindowControlArea::Drag),
                        )
                        .child(
                            h_flex()
                                .gap_0p5()
                                .items_center()
                                .child(
                                    native_icon_button("sb-top-search", 28.0, false, &tokens)
                                        .tooltip(|window, cx| {
                                            Tooltip::new("全局搜索与快捷命令 (⌘K)")
                                                .build(window, cx)
                                        })
                                        .on_click(cx.listener(|_, _, _, cx| {
                                            cx.emit(SidebarEvent::OpenGlobalSearch);
                                        }))
                                        .child(icon(
                                            LucideIcon::Search,
                                            IconSize::Sm,
                                            text_secondary,
                                        )),
                                )
                                .child(
                                    native_icon_button("sb-top-collapse", 28.0, false, &tokens)
                                        .tooltip(|window, cx| {
                                            Tooltip::new("收起侧边栏 (⌘B)").build(window, cx)
                                        })
                                        .on_click(cx.listener(|_, _, _, cx| {
                                            cx.emit(SidebarEvent::CollapseSidebar);
                                        }))
                                        .child(icon(
                                            LucideIcon::PanelLeftClose,
                                            IconSize::Sm,
                                            text_secondary,
                                        )),
                                ),
                        ),
                )
            })
            // Primary navigation stack aligned to One Content Edge (`px_2` + row `px_2p5`)
            .child(
                v_flex()
                    .px_2()
                    .pt_1()
                    .pb_2()
                    .gap_1()
                    .child(
                        native_list_row("sb-new-task", row_h, is_new_task_canvas, &tokens)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_new_task();
                                this.rebuild_from_controller(cx);
                                cx.emit(SidebarEvent::NavigationChanged);
                            }))
                            .child(icon(
                                LucideIcon::SquarePen,
                                IconSize::Sm,
                                if is_new_task_canvas {
                                    brand_text
                                } else {
                                    text_secondary
                                },
                            ))
                            .child(
                                div()
                                    .flex_1()
                                    .text_size(px(tokens.typography.sm_size))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(text_primary)
                                    .child("新建任务"),
                            ),
                    )
                    .child(
                        native_list_row(
                            "sb-nav-automations",
                            row_h,
                            active_view == ActiveView::Automations,
                            &tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controller.open_automations();
                            this.rebuild_from_controller(cx);
                            cx.emit(SidebarEvent::NavigationChanged);
                        }))
                        .child(icon(
                            LucideIcon::Clock,
                            IconSize::Sm,
                            if active_view == ActiveView::Automations {
                                brand_text
                            } else {
                                text_secondary
                            },
                        ))
                        .child(
                            div()
                                .flex_1()
                                .text_size(px(tokens.typography.sm_size))
                                .font_weight(if active_view == ActiveView::Automations {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(text_primary)
                                .child("自动化"),
                        ),
                    )
                    .when(is_closed_filter, |col| {
                        col.child(
                            h_flex()
                                .mt_1()
                                .px_2p5()
                                .py_1()
                                .rounded(px(r.control))
                                .bg(brand_soft)
                                .justify_between()
                                .items_center()
                                .child(
                                    h_flex()
                                        .gap_1p5()
                                        .items_center()
                                        .child(icon(LucideIcon::Archive, IconSize::Xs, brand_text))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(brand_text)
                                                .child("已关闭任务"),
                                        ),
                                )
                                .child(
                                    div()
                                        .id("sb-filter-return-open")
                                        .px_1p5()
                                        .py_0p5()
                                        .rounded(px(r.xs))
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(brand_text)
                                        .hover(move |s| s.bg(accent))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.set_task_filter(TaskFilter::Open);
                                            this.rebuild_from_controller(cx);
                                            cx.emit(SidebarEvent::NavigationChanged);
                                        }))
                                        .child("返回活跃"),
                                ),
                        )
                    }),
            )
            // Recessed Segmented Mode Bar (Projects / Timeline) + Add Device
            .child(
                h_flex()
                    .px_2()
                    .py_2()
                    .gap_2()
                    .justify_between()
                    .items_center()
                    .child(
                        recessed_segment_track(&tokens)
                            .flex_1()
                            .child(
                                recessed_segment_item(
                                    "sb-mode-projects",
                                    "项目",
                                    self.sidebar_mode == SidebarMode::Projects,
                                    &tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        if this.sidebar_mode != SidebarMode::Projects {
                                            this.sidebar_mode = SidebarMode::Projects;
                                            this.rebuild_cached_rows();
                                            cx.notify();
                                        }
                                    },
                                )),
                            )
                            .child(
                                recessed_segment_item(
                                    "sb-mode-timeline",
                                    "时间线",
                                    self.sidebar_mode == SidebarMode::Timeline,
                                    &tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        if this.sidebar_mode != SidebarMode::Timeline {
                                            this.sidebar_mode = SidebarMode::Timeline;
                                            this.rebuild_cached_rows();
                                            cx.notify();
                                        }
                                    },
                                )),
                            ),
                    )
                    .child(
                        native_icon_button("sb-add-device", 26.0, false, &tokens)
                            .tooltip(|window, cx| {
                                Tooltip::new("添加设备 / 连接远程 Hub").build(window, cx)
                            })
                            .on_click(cx.listener(|_, _, _, cx| {
                                cx.emit(SidebarEvent::OpenAddDevice);
                            }))
                            .child(icon(LucideIcon::Plus, IconSize::Sm, text_secondary)),
                    ),
            )
            // Virtualized uniform_list (32px fixed rows, O(visible) rendering) or quiet empty state
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .px_2()
                    .pb_2()
                    .child(if row_count == 0 {
                        v_flex()
                            .size_full()
                            .items_center()
                            .justify_center()
                            .px_4()
                            .gap_2()
                            .child(icon(
                                if is_closed_filter {
                                    LucideIcon::Archive
                                } else {
                                    LucideIcon::Inbox
                                },
                                IconSize::Md,
                                text_tertiary,
                            ))
                            .child(div().text_xs().text_color(text_tertiary).child(
                                if is_closed_filter {
                                    "暂无已关闭任务"
                                } else {
                                    "暂无活跃任务"
                                },
                            ))
                            .into_any_element()
                    } else {
                        uniform_list(
                            "mgs-sidebar-uniform-list",
                            row_count,
                            cx.processor(Self::render_flat_rows),
                        )
                        .size_full()
                        .track_scroll(&self.list_scroll_handle)
                        .into_any_element()
                    }),
            )
            // Quiet Native Sidebar Footer
            .child(
                h_flex()
                    .h(px(40.0))
                    .px_2()
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .gap_0p5()
                            .items_center()
                            .child(
                                native_icon_button(
                                    "sb-nav-settings",
                                    28.0,
                                    active_view == ActiveView::Settings,
                                    &tokens,
                                )
                                .tooltip(|window, cx| {
                                    Tooltip::new(if cfg!(target_os = "macos") {
                                        "设置 (⌘,)"
                                    } else {
                                        "设置 (Ctrl+,)"
                                    })
                                    .build(window, cx)
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.open_settings(SettingsSection::General);
                                    this.rebuild_from_controller(cx);
                                    cx.emit(SidebarEvent::NavigationChanged);
                                }))
                                .child(icon(
                                    LucideIcon::Settings,
                                    IconSize::Sm,
                                    if active_view == ActiveView::Settings {
                                        brand_text
                                    } else {
                                        text_secondary
                                    },
                                )),
                            )
                            .child(
                                native_icon_button(
                                    "sb-filter-toggle",
                                    28.0,
                                    is_closed_filter,
                                    &tokens,
                                )
                                .tooltip(move |window, cx| {
                                    Tooltip::new(if is_closed_filter {
                                        "切换回活跃任务"
                                    } else {
                                        "查看已关闭归档任务"
                                    })
                                    .build(window, cx)
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let next = match this.snapshot.navigation.task_filter {
                                        TaskFilter::Open => TaskFilter::Closed,
                                        TaskFilter::Closed => TaskFilter::Open,
                                    };
                                    this.controller.set_task_filter(next);
                                    this.rebuild_from_controller(cx);
                                    cx.emit(SidebarEvent::NavigationChanged);
                                }))
                                .child(icon(
                                    LucideIcon::Archive,
                                    IconSize::Sm,
                                    if is_closed_filter {
                                        brand_text
                                    } else {
                                        text_secondary
                                    },
                                )),
                            )
                            .child(
                                native_icon_button("sb-theme-toggle", 28.0, false, &tokens)
                                    .tooltip(move |window, cx| {
                                        Tooltip::new(if is_dark {
                                            "切换为浅色主题"
                                        } else {
                                            "切换为深色主题"
                                        })
                                        .build(window, cx)
                                    })
                                    .on_click(cx.listener(|_, _, _, cx| {
                                        cx.emit(SidebarEvent::ToggleTheme);
                                    }))
                                    .child(icon(
                                        if is_dark {
                                            LucideIcon::Sun
                                        } else {
                                            LucideIcon::Moon
                                        },
                                        IconSize::Sm,
                                        text_secondary,
                                    )),
                            ),
                    )
                    .child(
                        h_flex()
                            .id("sb-footer-connections")
                            .h(px(26.0))
                            .px_2()
                            .gap_1p5()
                            .rounded(px(r.sm))
                            .items_center()
                            .bg(conn_bg)
                            .tooltip(|window, cx| {
                                Tooltip::new("查看与管理设备连接").build(window, cx)
                            })
                            .hover(move |s| s.bg(accent))
                            .active(move |s| s.bg(active_tint))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_settings(SettingsSection::Connections);
                                this.rebuild_from_controller(cx);
                                cx.emit(SidebarEvent::NavigationChanged);
                            }))
                            .child(div().size(px(6.0)).rounded_full().bg(conn_dot))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(conn_fg)
                                    .child(conn_label),
                            ),
                    ),
            )
    }
}
