//! Auxiliary floating GPUI windows:
//! - `QuickBarWindow`: global-hotkey (`Cmd/Ctrl+Shift+M`) cross-device quick task composer & task switcher
//! - `TrayPopoverWindow`: compact inbox attention list + quick device status + Open Main / Quit

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::platform::default_quickbar_spec;
use crate::state::{CreateTaskRequest, DesktopAppController};
use crate::theme::ui_kit::{brand_mark, current_tokens, lucide, status_pill};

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
            TextareaState::new(window, cx)
                .rows(4)
                .placeholder("输入要跨设备派发的任务指令…（需先明确选择目标项目）")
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

        let mut watch_rx = controller.subscribe_ui_changes();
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
        let is_dark = tokens.mode.is_dark();
        let bg = p.surface_floating.to_hsla();
        let card_bg = p.surface_sunken.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let primary = p.brand.to_hsla();
        let accent = p.accent.to_hsla();

        v_flex()
            .size_full()
            .bg(bg)
            .border_1()
            .border_color(p.border_strong.to_hsla())
            .rounded_2xl()
            .p_4()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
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
                                    .child("快速派发"),
                            )
                            .child(div().text_xs().text_color(tertiary).child(format!(
                                "{}/{} 在线",
                                self.vm.online_source_count, self.vm.total_source_count
                            ))),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .items_center()
                            .child(
                                Button::new("qb-mode-dispatch")
                                    .xsmall()
                                    .when(self.vm.mode == QuickBarMode::Dispatch, |b| b.primary())
                                    .when(self.vm.mode != QuickBarMode::Dispatch, |b| b.ghost())
                                    .label("派发任务")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.vm.mode = QuickBarMode::Dispatch;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("qb-mode-switch")
                                    .xsmall()
                                    .when(self.vm.mode == QuickBarMode::SwitchTask, |b| b.primary())
                                    .when(self.vm.mode != QuickBarMode::SwitchTask, |b| b.ghost())
                                    .label("切换任务")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.vm.mode = QuickBarMode::SwitchTask;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                div()
                                    .id("qb-close")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(24.0))
                                    .rounded_md()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, window, _| {
                                        this.controller.set_quickbar_open(false);
                                        window.remove_window();
                                    }))
                                    .child(lucide(LucideIcon::X, 13.5, muted)),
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
                        .rounded_lg()
                        .bg(b_bg)
                        .text_xs()
                        .text_color(b_fg)
                        .child(msg),
                )
            })
            .child(match self.vm.mode {
                QuickBarMode::Dispatch => v_flex()
                    .flex_1()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("明确选择目标设备与项目（不自动默认上一次项目）："),
                    )
                    .child(h_flex().flex_wrap().gap_1().children(
                        self.vm.projects.iter().take(12).map(|opt| {
                            let selected =
                                self.vm.selected_project_key.as_deref() == Some(opt.key.as_str());
                            let key = opt.key.clone();
                            let enabled = opt.is_dispatchable();
                            Button::new(SharedString::from(format!("qb-proj-{}", opt.key)))
                                .xsmall()
                                .disabled(!enabled)
                                .when(selected, |b| b.primary())
                                .when(!selected, |b| b.outline())
                                .label(format!("[{}] {}", opt.profile_name, opt.project_name))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Err(err) = this.vm.select_project(key.clone()) {
                                        this.vm.status_banner = Some((err, StatusTone::Warning));
                                    }
                                    cx.notify();
                                }))
                        }),
                    ))
                    .child(div().flex_1().child(Textarea::new(&self.prompt_input)))
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new("qb-run-auto")
                                            .xsmall()
                                            .when(
                                                self.vm.dispatch_mode == QuickDispatchRunMode::Auto,
                                                |b| b.primary(),
                                            )
                                            .when(
                                                self.vm.dispatch_mode != QuickDispatchRunMode::Auto,
                                                |b| b.outline(),
                                            )
                                            .label("自动执行")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.vm.dispatch_mode = QuickDispatchRunMode::Auto;
                                                cx.notify();
                                            })),
                                    )
                                    .child(
                                        Button::new("qb-run-plan")
                                            .xsmall()
                                            .when(
                                                self.vm.dispatch_mode == QuickDispatchRunMode::Plan,
                                                |b| b.primary(),
                                            )
                                            .when(
                                                self.vm.dispatch_mode != QuickDispatchRunMode::Plan,
                                                |b| b.outline(),
                                            )
                                            .label("先规划 Plan")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.vm.dispatch_mode = QuickDispatchRunMode::Plan;
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .child(
                                Button::new("qb-submit-btn")
                                    .small()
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
                    .child(Input::new(&self.switch_input).small())
                    .child(
                        v_flex()
                            .id("qb-task-list")
                            .flex_1()
                            .overflow_y_scroll()
                            .gap_1()
                            .children(self.vm.filtered_tasks.iter().enumerate().map(|(i, row)| {
                                let selected = i == self.vm.selected_task_index;
                                let pid = row.profile_id.clone();
                                let proj = row.project_id.clone();
                                let tid = row.task_id.clone();
                                h_flex()
                                    .id(SharedString::from(format!("qb-task-{i}")))
                                    .cursor_pointer()
                                    .h(px(32.0))
                                    .px_2()
                                    .rounded_md()
                                    .justify_between()
                                    .items_center()
                                    .bg(if selected { accent } else { card_bg })
                                    .border_l_2()
                                    .border_color(if selected {
                                        primary
                                    } else {
                                        gpui_kit::transparent_black()
                                    })
                                    .on_click(cx.listener(move |this, _, window, _| {
                                        this.controller.select_task(
                                            Some(pid.clone()),
                                            Some(proj.clone()),
                                            Some(tid.clone()),
                                        );
                                        this.controller.set_quickbar_open(false);
                                        window.remove_window();
                                    }))
                                    .child(div().text_sm().truncate().child(row.title.clone()))
                                    .child(div().text_xs().text_color(muted).child(format!(
                                        "{} · {}",
                                        row.profile_name, row.project_name
                                    )))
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
    _watch_task: Task<()>,
}

impl TrayPopoverWindow {
    pub fn new(controller: Arc<DesktopAppController>, cx: &mut Context<Self>) -> Self {
        let mut rx = controller.subscribe_ui_changes();
        let watch_task = cx.spawn(async move |this, cx| {
            while rx.changed().await.is_ok() {
                let alive = this.update(cx, |_, cx| cx.notify()).is_ok();
                if !alive {
                    break;
                }
            }
        });
        Self {
            controller,
            _watch_task: watch_task,
        }
    }
}

impl Render for TrayPopoverWindow {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let bg = p.surface_floating.to_hsla();
        let card_bg = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let accent = p.accent.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();

        let snap = self.controller.ui_snapshot();
        let vm = build_tray_popover_model(&snap);

        v_flex()
            .size_full()
            .bg(bg)
            .border_1()
            .border_color(p.border_strong.to_hsla())
            .rounded_2xl()
            .p_4()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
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
                            .when(vm.badge_count > 0, |r| {
                                r.child(status_pill(
                                    format!("{} 待处理", vm.badge_count),
                                    p.warning.soft.to_hsla(),
                                    p.warning.text.to_hsla(),
                                    Some(p.warning.raw.to_hsla()),
                                ))
                            }),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(tertiary)
                            .child(vm.connection_pill.label.clone()),
                    ),
            )
            // Compact inbox attention list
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
                                .rounded_xl()
                                .bg(card_bg)
                                .text_xs()
                                .text_color(muted)
                                .child("暂无待处理任务，所有设备运转平静。"),
                        )
                    })
                    .children(vm.attention_items.into_iter().map(|item| {
                        let pid = item.profile_id.clone();
                        let proj = item.project_id.clone();
                        let tid = item.task_id.clone();
                        h_flex()
                            .id(SharedString::from(format!("tray-att-{}", item.task_id)))
                            .cursor_pointer()
                            .p_2p5()
                            .rounded_xl()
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
                            .child(status_pill(
                                item.badge_label,
                                p.warning.soft.to_hsla(),
                                p.warning.text.to_hsla(),
                                None,
                            ))
                    }))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(tertiary)
                            .pt_1p5()
                            .child(format!("设备 ({})", vm.devices.len())),
                    )
                    .children(vm.devices.into_iter().map(|dev| {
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
                            .rounded_lg()
                            .bg(card_bg)
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_primary.to_hsla())
                                    .child(dev.name),
                            )
                            .child(status_pill(dev.status_label, s_bg, s_fg, s_dot))
                    })),
            )
            // Bottom quick action bar
            .child(
                h_flex()
                    .pt_2p5()
                    .border_t_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .child(
                        Button::new("tray-open-main")
                            .xsmall()
                            .primary()
                            .label("打开主窗口")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.controller.open_workspace_home();
                                cx.activate(true);
                                window.remove_window();
                            })),
                    )
                    .child(
                        Button::new("tray-quit-app")
                            .xsmall()
                            .ghost()
                            .label("退出")
                            .on_click(|_, _, cx| {
                                cx.quit();
                            }),
                    ),
            )
    }
}
