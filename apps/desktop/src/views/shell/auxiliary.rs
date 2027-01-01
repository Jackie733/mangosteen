//! Auxiliary floating GPUI windows:
//! - `QuickBarWindow`: global-hotkey (`Cmd/Ctrl+Shift+M`) cross-device quick task composer & task switcher
//! - `TrayPopoverWindow`: compact inbox attention list + quick device status + Open Main / Quit

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::platform::default_quickbar_spec;
use crate::state::{CreateTaskRequest, DesktopAppController};
use crate::theme::ui_kit::{
    IconSize, brand_mark, current_tokens, dark_specular_shadows, icon, native_icon_button,
    native_list_row, recessed_segment_item, recessed_segment_track, status_pill,
};

use super::viewmodel::{
    QuickBarMode, QuickBarViewModel, QuickDispatchRunMode, StatusTone, build_tray_popover_model,
};

/// Window options for the floating `QuickBarWindow`.
pub fn quickbar_window_options(cx: &App) -> WindowOptions {
    let spec = default_quickbar_spec();
    WindowOptions {
        window_bounds: Some(WindowBounds::centered(
            None,
            size(px(spec.width), px(spec.height)),
            cx,
        )),
        window_min_size: Some(size(px(spec.min_width), px(spec.min_height))),
        titlebar: None,
        focus: true,
        show: true,
        kind: WindowKind::PopUp,
        ..Default::default()
    }
}

/// Window options for the compact `TrayPopoverWindow`.
pub fn tray_popover_window_options(cx: &App) -> WindowOptions {
    WindowOptions {
        window_bounds: Some(WindowBounds::centered(None, size(px(360.0), px(460.0)), cx)),
        window_min_size: Some(size(px(320.0), px(340.0))),
        titlebar: None,
        focus: true,
        show: true,
        kind: WindowKind::PopUp,
        ..Default::default()
    }
}

// =============================================================================
// QuickBarWindow (`Cmd/Ctrl+Shift+M`)
// =============================================================================

pub struct QuickBarWindow {
    controller: Arc<DesktopAppController>,
    vm: QuickBarViewModel,
    prompt_input: Entity<TextareaState>,
    switch_input: Entity<InputState>,
    busy: bool,
    _switch_sub: Subscription,
    _watch_task: Task<()>,
}

impl QuickBarWindow {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut vm = QuickBarViewModel::default();
        vm.sync_from_snapshot(&controller.ui_snapshot());

        let prompt_input = cx.new(|cx| {
            let st = TextareaState::new(window, cx)
                .rows(4)
                .placeholder("输入要跨设备派发的任务指令…（⌘↵ / Ctrl+Enter 派发，Esc 关闭）");
            st.focus(window, cx);
            st
        });
        let switch_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("按标题、项目或设备筛选任务…"));

        let switch_sub = cx.subscribe_in(
            &switch_input,
            window,
            |this, state, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    let q = state.read(cx).value().to_string();
                    let snap = this.controller.ui_snapshot();
                    this.vm.set_task_query(q, &snap);
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => {
                    if let Some(row) = this.vm.filtered_tasks.get(this.vm.selected_task_index) {
                        this.controller.select_task(
                            Some(row.profile_id.clone()),
                            Some(row.project_id.clone()),
                            Some(row.task_id.clone()),
                        );
                        this.controller.set_quickbar_open(false);
                        window.remove_window();
                    }
                }
                _ => {}
            },
        );

        // Domain-isolated subscription: NEVER wake QuickBar on 60Hz stream text deltas!
        let mut watch_rx = controller.subscribe_workspace_changes();
        let watch_ctrl = Arc::clone(&controller);
        let watch_task = cx.spawn(async move |this, cx| {
            while watch_rx.changed().await.is_ok() {
                let snap = watch_ctrl.ui_snapshot();
                let alive = this
                    .update(cx, |this, cx| {
                        this.vm.sync_from_snapshot(&snap);
                        cx.notify();
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        Self {
            controller,
            vm,
            prompt_input,
            switch_input,
            busy: false,
            _switch_sub: switch_sub,
            _watch_task: watch_task,
        }
    }

    fn handle_capture_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let primary_mod = if cfg!(target_os = "macos") {
            ev.keystroke.modifiers.platform
        } else {
            ev.keystroke.modifiers.control
        };

        if ev.keystroke.key == "escape" {
            cx.stop_propagation();
            self.controller.set_quickbar_open(false);
            window.remove_window();
            return;
        }
        if primary_mod && ev.keystroke.key == "enter" && self.vm.mode == QuickBarMode::Dispatch {
            cx.stop_propagation();
            self.dispatch(window, cx);
            return;
        }
        if self.vm.mode == QuickBarMode::SwitchTask
            && !ev.keystroke.modifiers.platform
            && !ev.keystroke.modifiers.control
            && !ev.keystroke.modifiers.alt
        {
            match ev.keystroke.key.as_str() {
                "up" => {
                    self.vm.move_task_up();
                    cx.stop_propagation();
                    cx.notify();
                }
                "down" => {
                    self.vm.move_task_down();
                    cx.stop_propagation();
                    cx.notify();
                }
                _ => {}
            }
        }
    }

    fn dispatch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.vm.prompt = self.prompt_input.read(cx).value().to_string();
        let payload = match self.vm.validate_dispatch() {
            Ok(p) => p,
            Err(err) => {
                self.vm.status_banner = Some((err, StatusTone::Warning));
                cx.notify();
                return;
            }
        };

        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = controller
                .create_task(
                    Some(&payload.profile_id),
                    &payload.project_id,
                    CreateTaskRequest {
                        prompt: Some(payload.prompt),
                        mode: Some(payload.mode.as_api_str().to_string()),
                        ..CreateTaskRequest::default()
                    },
                )
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.controller.set_quickbar_open(false);
                        window.remove_window();
                    }
                    Err(err) => {
                        this.vm.status_banner = Some((err, StatusTone::Danger));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }
}

impl Render for QuickBarWindow {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let bg = p.surface_floating.to_hsla();
        let card_bg = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint(is_dark).to_hsla();

        v_flex()
            .size_full()
            .bg(bg)
            .border_1()
            .border_color(p.border_strong.to_hsla())
            .rounded(px(r.panel))
            .p_4()
            .gap_3()
            .capture_key_down(cx.listener(Self::handle_capture_key_down))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .gap_2p5()
                            .items_center()
                            .child(brand_mark(20.0, is_dark))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.text_primary.to_hsla())
                                    .child("快速派发"),
                            )
                            .child(div().text_xs().text_color(tertiary).child(format!(
                                "{}/{} 在线",
                                self.vm.online_source_count, self.vm.total_source_count
                            ))),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(
                                recessed_segment_track(&tokens)
                                    .child(
                                        recessed_segment_item(
                                            "qb-mode-dispatch",
                                            "派发任务",
                                            self.vm.mode == QuickBarMode::Dispatch,
                                            &tokens,
                                        )
                                        .on_click(
                                            cx.listener(|this, _, window, cx| {
                                                this.vm.mode = QuickBarMode::Dispatch;
                                                this.prompt_input
                                                    .update(cx, |s, cx| s.focus(window, cx));
                                                cx.notify();
                                            }),
                                        ),
                                    )
                                    .child(
                                        recessed_segment_item(
                                            "qb-mode-switch",
                                            "切换任务",
                                            self.vm.mode == QuickBarMode::SwitchTask,
                                            &tokens,
                                        )
                                        .on_click(
                                            cx.listener(|this, _, window, cx| {
                                                this.vm.mode = QuickBarMode::SwitchTask;
                                                this.switch_input
                                                    .update(cx, |s, cx| s.focus(window, cx));
                                                cx.notify();
                                            }),
                                        ),
                                    ),
                            )
                            .child(
                                native_icon_button("qb-close", 26.0, false, &tokens)
                                    .on_click(cx.listener(|this, _, window, _| {
                                        this.controller.set_quickbar_open(false);
                                        window.remove_window();
                                    }))
                                    .child(icon(LucideIcon::X, IconSize::Sm, muted)),
                            ),
                    ),
            )
            .when_some(self.vm.status_banner.clone(), |col, (msg, tone)| {
                let (b_bg, b_fg) = match tone {
                    StatusTone::Danger => (p.danger.soft.to_hsla(), p.danger.text.to_hsla()),
                    StatusTone::Warning => (p.warning.soft.to_hsla(), p.warning.text.to_hsla()),
                    StatusTone::Success => (p.success.soft.to_hsla(), p.success.text.to_hsla()),
                    _ => (p.info.soft.to_hsla(), p.info.text.to_hsla()),
                };
                col.child(
                    div()
                        .px_3()
                        .py_1p5()
                        .rounded(px(r.control))
                        .bg(b_bg)
                        .text_xs()
                        .text_color(b_fg)
                        .child(msg),
                )
            })
            .child(match self.vm.mode {
                QuickBarMode::Dispatch => v_flex()
                    .flex_1()
                    .gap_3()
                    .child(
                        v_flex()
                            .gap_1p5()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(tertiary)
                                    .child(format!("选择目标项目 ({})", self.vm.projects.len())),
                            )
                            .child(
                                div()
                                    .id("qb-proj-scroll")
                                    .max_h(px(108.0))
                                    .overflow_y_scroll()
                                    .child(h_flex().flex_wrap().gap_1p5().children(
                                        self.vm.projects.iter().map(|opt| {
                                            let selected = self.vm.selected_project_key.as_deref()
                                                == Some(opt.key.as_str());
                                            let key = opt.key.clone();
                                            let enabled = opt.is_dispatchable();
                                            let multi_device = self.vm.total_source_count > 1;
                                            let label = if multi_device {
                                                format!(
                                                    "{} · {}",
                                                    opt.project_name, opt.profile_name
                                                )
                                            } else {
                                                opt.project_name.clone()
                                            };
                                            h_flex()
                                                .id(SharedString::from(format!(
                                                    "qb-proj-{}",
                                                    opt.key
                                                )))
                                                .h(px(28.0))
                                                .max_w(px(240.0))
                                                .px_2p5()
                                                .gap_1p5()
                                                .rounded(px(r.control))
                                                .items_center()
                                                .bg(if selected {
                                                    p.brand_soft.to_hsla()
                                                } else {
                                                    card_bg
                                                })
                                                .border_1()
                                                .border_color(if selected {
                                                    p.brand.to_hsla()
                                                } else {
                                                    border
                                                })
                                                .when(enabled && !selected, move |d| {
                                                    d.hover(move |s| s.bg(accent))
                                                        .active(move |s| s.bg(active_tint))
                                                })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    if enabled
                                                        && let Err(err) =
                                                            this.vm.select_project(key.clone())
                                                    {
                                                        this.vm.status_banner =
                                                            Some((err, StatusTone::Warning));
                                                    }
                                                    cx.notify();
                                                }))
                                                .child(icon(
                                                    if opt.is_general {
                                                        LucideIcon::MessageSquare
                                                    } else {
                                                        LucideIcon::FolderGit2
                                                    },
                                                    IconSize::Xs,
                                                    if selected {
                                                        p.brand_text.to_hsla()
                                                    } else {
                                                        tertiary
                                                    },
                                                ))
                                                .child(
                                                    div()
                                                        .flex_1()
                                                        .min_w_0()
                                                        .text_xs()
                                                        .font_weight(if selected {
                                                            FontWeight::MEDIUM
                                                        } else {
                                                            FontWeight::NORMAL
                                                        })
                                                        .text_color(if selected {
                                                            p.brand_text.to_hsla()
                                                        } else if enabled {
                                                            p.text_primary.to_hsla()
                                                        } else {
                                                            tertiary
                                                        })
                                                        .truncate()
                                                        .child(label),
                                                )
                                        }),
                                    )),
                            ),
                    )
                    // Borderless Composer-style prompt well
                    .child(
                        div()
                            .flex_1()
                            .min_h(px(110.0))
                            .p_3()
                            .rounded(px(r.panel))
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .child(
                                Textarea::new(&self.prompt_input)
                                    .appearance(false)
                                    .bordered(false),
                            ),
                    )
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                recessed_segment_track(&tokens)
                                    .child(
                                        recessed_segment_item(
                                            "qb-run-auto",
                                            "自动执行",
                                            self.vm.dispatch_mode == QuickDispatchRunMode::Auto,
                                            &tokens,
                                        )
                                        .on_click(
                                            cx.listener(|this, _, _, cx| {
                                                this.vm.dispatch_mode = QuickDispatchRunMode::Auto;
                                                cx.notify();
                                            }),
                                        ),
                                    )
                                    .child(
                                        recessed_segment_item(
                                            "qb-run-plan",
                                            "Plan 规划",
                                            self.vm.dispatch_mode == QuickDispatchRunMode::Plan,
                                            &tokens,
                                        )
                                        .on_click(
                                            cx.listener(|this, _, _, cx| {
                                                this.vm.dispatch_mode = QuickDispatchRunMode::Plan;
                                                cx.notify();
                                            }),
                                        ),
                                    ),
                            )
                            .child(
                                Button::new("qb-submit-btn")
                                    .primary()
                                    .disabled(self.busy)
                                    .label(if self.busy {
                                        "派发中…"
                                    } else {
                                        "立即派发"
                                    })
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.dispatch(window, cx);
                                    })),
                            ),
                    )
                    .into_any_element(),
                QuickBarMode::SwitchTask => v_flex()
                    .flex_1()
                    .gap_2()
                    .child(Input::new(&self.switch_input))
                    .child(
                        v_flex()
                            .id("qb-task-list")
                            .flex_1()
                            .overflow_y_scroll()
                            .gap_1()
                            .when(self.vm.filtered_tasks.is_empty(), |col| {
                                col.child(
                                    div()
                                        .p_3()
                                        .text_xs()
                                        .text_color(tertiary)
                                        .child("未找到匹配任务"),
                                )
                            })
                            .children(self.vm.filtered_tasks.iter().enumerate().map(|(i, row)| {
                                let selected = i == self.vm.selected_task_index;
                                let pid = row.profile_id.clone();
                                let proj = row.project_id.clone();
                                let tid = row.task_id.clone();
                                native_list_row(
                                    SharedString::from(format!("qb-task-{i}")),
                                    34.0,
                                    selected,
                                    &tokens,
                                )
                                .justify_between()
                                .on_click(cx.listener(move |this, _, window, _| {
                                    this.controller.select_task(
                                        Some(pid.clone()),
                                        Some(proj.clone()),
                                        Some(tid.clone()),
                                    );
                                    this.controller.set_quickbar_open(false);
                                    window.remove_window();
                                }))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_size(px(tokens.typography.sm_size))
                                        .text_color(p.text_primary.to_hsla())
                                        .truncate()
                                        .child(row.title.clone()),
                                )
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .max_w(px(180.0))
                                        .text_xs()
                                        .text_color(muted)
                                        .truncate()
                                        .child(format!(
                                            "{} · {}",
                                            row.profile_name, row.project_name
                                        )),
                                )
                            })),
                    )
                    .into_any_element(),
            })
    }
}

// =============================================================================
// TrayPopoverWindow
// =============================================================================

pub struct TrayPopoverWindow {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,
    cached_vm: super::viewmodel::TrayPopoverViewModel,
    _watch_task: Task<()>,
}

impl TrayPopoverWindow {
    pub fn new(controller: Arc<DesktopAppController>, cx: &mut Context<Self>) -> Self {
        let initial_snap = controller.ui_snapshot();
        let cached_vm = build_tray_popover_model(&initial_snap);
        let focus_handle = cx.focus_handle();
        let watch_ctrl = Arc::clone(&controller);
        // Domain-isolated subscription: NEVER wake TrayPopover on 60Hz stream text deltas!
        let mut rx = controller.subscribe_workspace_changes();
        let watch_task = cx.spawn(async move |this, cx| {
            while rx.changed().await.is_ok() {
                let snap = watch_ctrl.ui_snapshot();
                let next_vm = build_tray_popover_model(&snap);
                let alive = this
                    .update(cx, |this, cx| {
                        this.cached_vm = next_vm;
                        cx.notify();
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
            cached_vm,
            _watch_task: watch_task,
        }
    }
}

impl Render for TrayPopoverWindow {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let bg = p.surface_floating.to_hsla();
        let card_bg = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let accent = p.accent.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();

        let vm = &self.cached_vm;

        v_flex()
            .size_full()
            .bg(bg)
            .border_1()
            .border_color(p.border_strong.to_hsla())
            .rounded(px(r.panel))
            .p_4()
            .gap_3()
            .track_focus(&self.focus_handle)
            .on_key_down(|ev, window, cx| {
                if ev.keystroke.key == "escape" {
                    cx.stop_propagation();
                    window.remove_window();
                }
            })
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(brand_mark(18.0, is_dark))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.text_primary.to_hsla())
                                    .child("Mangosteen"),
                            )
                            .when(vm.badge_count > 0, |row| {
                                row.child(status_pill(
                                    format!("{} 待处理", vm.badge_count),
                                    p.warning.soft.to_hsla(),
                                    p.warning.text.to_hsla(),
                                    Some(p.warning.raw.to_hsla()),
                                ))
                            }),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(tertiary)
                                    .child(vm.connection_pill.label.clone()),
                            )
                            .child(
                                native_icon_button("tray-pop-close", 24.0, false, &tokens)
                                    .on_click(|_, window, _| {
                                        window.remove_window();
                                    })
                                    .child(icon(LucideIcon::X, IconSize::Xs, tertiary)),
                            ),
                    ),
            )
            // Compact inbox attention & running list
            .child(
                v_flex()
                    .id("tray-inbox-scroll")
                    .flex_1()
                    .overflow_y_scroll()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tertiary)
                            .child(format!("待处理 ({})", vm.attention_items.len())),
                    )
                    .when(vm.attention_items.is_empty(), |col| {
                        col.child(
                            div()
                                .p_3()
                                .rounded(px(r.card))
                                .bg(card_bg)
                                .text_xs()
                                .text_color(muted)
                                .child("暂无待处理任务，所有设备运转平静。"),
                        )
                    })
                    .children(vm.attention_items.iter().cloned().map(|item| {
                        let pid = item.profile_id.clone();
                        let proj = item.project_id.clone();
                        let tid = item.task_id.clone();
                        let (pill_bg, pill_fg) = match item.tone {
                            StatusTone::Danger => {
                                (p.danger.soft.to_hsla(), p.danger.text.to_hsla())
                            }
                            StatusTone::Info => (p.info.soft.to_hsla(), p.info.text.to_hsla()),
                            StatusTone::Success => {
                                (p.success.soft.to_hsla(), p.success.text.to_hsla())
                            }
                            _ => (p.warning.soft.to_hsla(), p.warning.text.to_hsla()),
                        };
                        h_flex()
                            .id(SharedString::from(format!("tray-att-{}", item.task_id)))
                            .px_3()
                            .py_2p5()
                            .rounded(px(r.card))
                            .bg(p.surface_raised.to_hsla())
                            .border_1()
                            .border_color(border)
                            .shadow(dark_specular_shadows(is_dark))
                            .hover(move |s| s.bg(accent))
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .on_click(cx.listener(move |this, _, window, _| {
                                this.controller.select_task(
                                    Some(pid.clone()),
                                    Some(proj.clone()),
                                    Some(tid.clone()),
                                );
                                window.remove_window();
                            }))
                            .child(
                                v_flex()
                                    .min_w_0()
                                    .flex_1()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(p.text_primary.to_hsla())
                                            .truncate()
                                            .child(item.title),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(tertiary)
                                            .truncate()
                                            .child(item.subtitle),
                                    ),
                            )
                            .child(status_pill(item.badge_label, pill_bg, pill_fg, None))
                    }))
                    .when(!vm.running_items.is_empty(), |col| {
                        col.child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(tertiary)
                                .pt_1p5()
                                .child(format!("运行中 ({})", vm.running_items.len())),
                        )
                        .children(vm.running_items.iter().cloned().map(|item| {
                            let pid = item.profile_id.clone();
                            let proj = item.project_id.clone();
                            let tid = item.task_id.clone();
                            h_flex()
                                .id(SharedString::from(format!("tray-run-{}", item.task_id)))
                                .px_2p5()
                                .py_1p5()
                                .rounded(px(r.control))
                                .bg(card_bg)
                                .hover(move |s| s.bg(accent))
                                .justify_between()
                                .items_center()
                                .gap_2()
                                .on_click(cx.listener(move |this, _, window, _| {
                                    this.controller.select_task(
                                        Some(pid.clone()),
                                        Some(proj.clone()),
                                        Some(tid.clone()),
                                    );
                                    window.remove_window();
                                }))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_xs()
                                        .text_color(p.text_primary.to_hsla())
                                        .truncate()
                                        .child(item.title),
                                )
                                .child(status_pill(
                                    item.badge_label,
                                    p.info.soft.to_hsla(),
                                    p.info.text.to_hsla(),
                                    Some(p.info.raw.to_hsla()),
                                ))
                        }))
                    })
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tertiary)
                            .pt_1p5()
                            .child(format!("设备 ({})", vm.devices.len())),
                    )
                    .children(vm.devices.iter().cloned().map(|dev| {
                        let (s_bg, s_fg, s_dot) = match dev.tone {
                            StatusTone::Success => (
                                p.success.soft.to_hsla(),
                                p.success.text.to_hsla(),
                                Some(p.success.raw.to_hsla()),
                            ),
                            StatusTone::Danger => (
                                p.danger.soft.to_hsla(),
                                p.danger.text.to_hsla(),
                                Some(p.danger.raw.to_hsla()),
                            ),
                            StatusTone::Warning => (
                                p.warning.soft.to_hsla(),
                                p.warning.text.to_hsla(),
                                Some(p.warning.raw.to_hsla()),
                            ),
                            _ => (card_bg, tertiary, None),
                        };
                        h_flex()
                            .px_2p5()
                            .py_1p5()
                            .rounded(px(r.control))
                            .bg(card_bg)
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_xs()
                                    .text_color(p.text_primary.to_hsla())
                                    .truncate()
                                    .child(dev.name),
                            )
                            .child(status_pill(dev.status_label, s_bg, s_fg, s_dot))
                    })),
            )
            // Bottom quick action bar (Size::Medium per ui_kit.rs standard)
            .child(
                h_flex()
                    .pt_2p5()
                    .border_t_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .child(
                        Button::new("tray-open-main")
                            .primary()
                            .label("打开主窗口")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.controller.handle_tray_action(
                                    crate::platform::tray::TrayAction::ShowWindow,
                                );
                                cx.activate(true);
                                window.remove_window();
                            })),
                    )
                    .child(Button::new("tray-quit-app").ghost().label("退出").on_click(
                        |_, _, cx| {
                            cx.quit();
                        },
                    )),
            )
    }
}
