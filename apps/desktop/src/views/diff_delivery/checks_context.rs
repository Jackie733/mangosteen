//! GPUI `ChecksTabView` and `ContextTabView` for the Right Inspector Panel.
//!
//! - `ChecksTabView`: project checks list, pass/fail/running badges, expandable bounded
//!   stdout/stderr log viewer, "Run Checks" trigger, and "Fix failing checks with Agent"
//!   (`mgs_core::prompts::format_check_fix_prompt`).
//! - `ContextTabView`: renders `plan.md` & living `handoff.md` via `TextView`, review report &
//!   finding disposition toggles (`Open` / `Waived`) + "Fix with Agent"
//!   (`mgs_core::prompts::format_review_fix_prompt`), touched files, and token/cost breakdown.

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::text::{TextView, TextViewState};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_protocol::{ReviewFindingDisposition, ReviewFindingSeverity, ReviewVerdict};
use serde_json::json;

use crate::state::{DesktopAppController, SendTurnRequest};
use crate::theme::ui_kit::{current_tokens, lucide, status_pill};

use super::model::{
    CheckBadgeStatus, ChecksTabViewModel, ContextTabViewModel, format_compact_tokens,
};

// ============================================================================
// ChecksTabView
// ============================================================================

pub struct ChecksTabView {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: Option<String>,
    task_id: Option<String>,
    model: ChecksTabViewModel,
    status_notice: Option<String>,
    _load_task: Option<Task<()>>,
    _action_task: Option<Task<()>>,
}

impl ChecksTabView {
    pub fn new(controller: Arc<DesktopAppController>, cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            controller,
            profile_id: None,
            project_id: None,
            task_id: None,
            model: ChecksTabViewModel::new(),
            status_notice: None,
            _load_task: None,
            _action_task: None,
        };
        view.sync_from_navigation(cx);
        view
    }

    pub fn sync_from_navigation(&mut self, cx: &mut Context<Self>) {
        let snap = self.controller.ui_snapshot();
        let next_profile = snap.navigation.selected_profile_id;
        let next_project = snap.navigation.selected_project_id;
        let next_task = snap.navigation.selected_task_id;

        if self.profile_id == next_profile
            && self.project_id == next_project
            && self.task_id == next_task
        {
            return;
        }
        self.profile_id = next_profile;
        self.project_id = next_project;
        self.task_id = next_task;
        self.model = ChecksTabViewModel::new();
        self.status_notice = None;
        self.refresh(cx);
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            cx.notify();
            return;
        };
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    let detail = ctrl.get_task_detail(pid.as_deref(), &proj, &tid).await;
                    let project = ctrl.get_project_config(pid.as_deref(), &proj).await.ok();
                    (detail, project)
                })
                .await;

            let _ = this.update(cx, |this, cx| {
                if this.project_id.as_deref() != Some(project_id.as_str())
                    || this.task_id.as_deref() != Some(task_id.as_str())
                {
                    return;
                }
                match res {
                    Ok((Ok(detail), project_opt)) => {
                        this.model.apply_task_detail(&detail);
                        if let Some(proj_cfg) = project_opt {
                            this.model.apply_project_config(&proj_cfg);
                        }
                        this.model.error = None;
                    }
                    Ok((Err(err), _)) | Err(err) => {
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._load_task = Some(task);
    }

    pub fn trigger_run_checks(&mut self, force_fresh: bool, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);

        self.model.is_running = true;
        self.model.busy_action = Some("run_checks".to_string());
        self.model.error = None;
        self.status_notice = Some("正在运行项目 Checks…".to_string());
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.run_checks(
                        pid.as_deref(),
                        &proj,
                        &tid,
                        Some(json!({
                            "postSystemMessage": false,
                            "forceFresh": force_fresh,
                        })),
                    )
                    .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.model.is_running = false;
                this.model.busy_action = None;
                match res {
                    Ok(val) => {
                        this.model.apply_run_checks_response(&val);
                        let (passed, failed, total) = this.model.summary_counts();
                        this.status_notice = Some(if failed == 0 {
                            format!("Checks 已完成：{passed}/{total} 通过")
                        } else {
                            format!("Checks 存在 {failed} 个失败项")
                        });
                    }
                    Err(err) => {
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._action_task = Some(task);
    }

    pub fn trigger_fix_failing_checks(
        &mut self,
        subset_ids: Option<Vec<String>>,
        cx: &mut Context<Self>,
    ) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        let subset_refs: Option<Vec<&str>> = subset_ids
            .as_ref()
            .map(|v| v.iter().map(String::as_str).collect());
        let Some(prompt) = self.model.build_check_fix_prompt(subset_refs.as_deref()) else {
            return;
        };

        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);
        self.model.busy_action = Some("fix_checks".to_string());
        self.status_notice = Some("正在将失败检查项发送给 Agent 修复…".to_string());
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.send_turn(
                        pid.as_deref(),
                        &proj,
                        &tid,
                        SendTurnRequest {
                            text: prompt,
                            mode: Some("auto".to_string()),
                            ..Default::default()
                        },
                    )
                    .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.model.busy_action = None;
                match res {
                    Ok(_) => {
                        this.status_notice = Some("已发送给主程修复失败的 Checks".to_string());
                    }
                    Err(err) => {
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._action_task = Some(task);
    }
}

impl Render for ChecksTabView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let raised = p.surface_raised.to_hsla();
        let accent = p.accent.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let fg = p.text_primary.to_hsla();
        let red = p.danger.text.to_hsla();
        let warning = p.warning.text.to_hsla();

        let rows = self.model.rows();
        let (passed, failed, total) = self.model.summary_counts();
        let busy = self.model.busy_action.is_some() || self.model.is_running;
        let expanded_id = self.model.expanded_check_id.clone();

        v_flex()
            .id("mgs-checks-tab-scroll")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .gap_3p5()
            // Top bar: summary + Run Checks + Fix Failing Checks
            .child(
                h_flex()
                    .w_full()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(fg)
                                    .child("项目检查"),
                            )
                            .when(total > 0, |row| {
                                row.child(status_pill(
                                    if failed > 0 {
                                        format!("{failed} 失败 · {passed}/{total}")
                                    } else {
                                        format!("{passed}/{total} 通过")
                                    },
                                    if failed > 0 {
                                        p.danger.soft.to_hsla()
                                    } else {
                                        p.success.soft.to_hsla()
                                    },
                                    if failed > 0 {
                                        p.danger.text.to_hsla()
                                    } else {
                                        p.success.text.to_hsla()
                                    },
                                    Some(if failed > 0 {
                                        p.danger.raw.to_hsla()
                                    } else {
                                        p.success.raw.to_hsla()
                                    }),
                                ))
                            }),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1p5()
                            .when(!self.model.is_task_closed && failed > 0, |row| {
                                row.child(
                                    Button::new("checks-fix-all-btn")
                                        .small()
                                        .outline()
                                        .disabled(busy)
                                        .label("让 Agent 修复")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.trigger_fix_failing_checks(None, cx);
                                        })),
                                )
                            })
                            .child(
                                Button::new("checks-run-btn")
                                    .small()
                                    .primary()
                                    .disabled(busy || self.task_id.is_none())
                                    .label(if self.model.is_running {
                                        "运行中…"
                                    } else {
                                        "运行检查"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.trigger_run_checks(true, cx);
                                    })),
                            ),
                    ),
            )
            // Stale / Base Drifted Banner
            .when(!self.model.is_task_closed && self.model.checks_stale, |col| {
                col.child(
                    h_flex()
                        .w_full()
                        .px_3()
                        .py_2()
                        .gap_2()
                        .items_center()
                        .rounded_xl()
                        .bg(p.warning.soft.to_hsla())
                        .child(lucide(LucideIcon::TriangleAlert, 13.5, warning))
                        .child(
                            div()
                                .text_xs()
                                .text_color(warning)
                                .child(if self.model.checks_base_drifted {
                                    "主干已推进，当前检查基于旧基线，建议同步后重跑"
                                } else {
                                    "代码已有新改动，当前检查结果已过期"
                                }),
                        ),
                )
            })
            // Notice / Error banner
            .when_some(self.status_notice.clone(), |col, msg| {
                col.child(div().text_xs().text_color(muted).child(msg))
            })
            .when_some(self.model.error.clone(), |col, err| {
                col.child(div().text_xs().text_color(red).child(err))
            })
            // Checks list with expandable bounded log viewer
            .child(if rows.is_empty() {
                v_flex()
                    .w_full()
                    .py_10()
                    .px_6()
                    .rounded_xl()
                    .bg(sunken)
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .child(lucide(LucideIcon::CircleCheck, 20.0, tertiary))
                    .child(div().text_xs().text_color(tertiary).child(
                        if self.task_id.is_none() {
                            "请选择任务以查看或运行项目检查"
                        } else {
                            "尚未配置或运行项目检查"
                        },
                    ))
                    .into_any_element()
            } else {
                v_flex()
                    .w_full()
                    .gap_2()
                    .children(rows.into_iter().enumerate().map(|(ix, item)| {
                        let is_open = expanded_id.as_deref() == Some(item.id.as_str());
                        let (pill_bg, pill_fg, pill_dot) = match item.status {
                            CheckBadgeStatus::Passed => (
                                p.success.soft.to_hsla(),
                                p.success.text.to_hsla(),
                                Some(p.success.raw.to_hsla()),
                            ),
                            CheckBadgeStatus::Failed | CheckBadgeStatus::TimedOut => (
                                p.danger.soft.to_hsla(),
                                p.danger.text.to_hsla(),
                                Some(p.danger.raw.to_hsla()),
                            ),
                            CheckBadgeStatus::Running => (
                                p.info.soft.to_hsla(),
                                p.info.text.to_hsla(),
                                Some(p.info.raw.to_hsla()),
                            ),
                            CheckBadgeStatus::Idle
                            | CheckBadgeStatus::Skipped
                            | CheckBadgeStatus::Cancelled => (sunken, tertiary, None),
                        };
                        let id_toggle = item.id.clone();
                        let id_fix = item.id.clone();
                        let log_copy = item.bounded_log.clone();
                        let is_failed = matches!(
                            item.status,
                            CheckBadgeStatus::Failed | CheckBadgeStatus::TimedOut
                        );
                        let duration_label = item
                            .duration_ms
                            .map(|ms| format!("{:.1}s", ms as f64 / 1000.0))
                            .unwrap_or_else(|| "—".to_string());

                        v_flex()
                            .w_full()
                            .rounded_xl()
                            .bg(raised)
                            .border_1()
                            .border_color(border)
                            .overflow_hidden()
                            .child(
                                h_flex()
                                    .id(("mgs-check-row", ix))
                                    .w_full()
                                    .px_3()
                                    .py_2p5()
                                    .justify_between()
                                    .items_center()
                                    .gap_2()
                                    .cursor_pointer()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.model.toggle_expanded(&id_toggle);
                                        cx.notify();
                                    }))
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_2()
                                            .min_w_0()
                                            .child(status_pill(
                                                item.status.label(),
                                                pill_bg,
                                                pill_fg,
                                                pill_dot,
                                            ))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(fg)
                                                    .child(item.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(tertiary)
                                                    .truncate()
                                                    .child(item.command.clone()),
                                            ),
                                    )
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_2()
                                            .flex_shrink_0()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(tertiary)
                                                    .child(duration_label),
                                            )
                                            .child(lucide(
                                                if is_open {
                                                    LucideIcon::ChevronDown
                                                } else {
                                                    LucideIcon::ChevronRight
                                                },
                                                12.5,
                                                tertiary,
                                            )),
                                    ),
                            )
                            .when(is_open, |card| {
                                card.child(
                                    v_flex()
                                        .w_full()
                                        .p_2()
                                        .gap_2()
                                        .border_t_1()
                                        .border_color(border)
                                        .child(
                                            h_flex()
                                                .justify_between()
                                                .items_center()
                                                .child(div().text_xs().text_color(muted).child(
                                                    if item.log_truncated {
                                                        "输出日志（已截取末尾窗口）"
                                                    } else {
                                                        "输出日志 (stdout/stderr)"
                                                    },
                                                ))
                                                .child(
                                                    h_flex()
                                                        .gap_1()
                                                        .when(
                                                            is_failed && !self.model.is_task_closed,
                                                            |bar| {
                                                                bar.child(
                                                                    Button::new((
                                                                        "check-item-fix",
                                                                        ix,
                                                                    ))
                                                                    .small()
                                                                    .outline()
                                                                    .disabled(busy)
                                                                    .label("让 Agent 修复此项")
                                                                    .on_click(cx.listener(
                                                                        move |this, _, _, cx| {
                                                                            this.trigger_fix_failing_checks(
                                                                                Some(vec![
                                                                                    id_fix.clone(),
                                                                                ]),
                                                                                cx,
                                                                            );
                                                                        },
                                                                    )),
                                                                )
                                                            },
                                                        )
                                                        .child(
                                                            Button::new(("check-log-copy", ix))
                                                                .small()
                                                                .ghost()
                                                                .label("复制日志")
                                                                .on_click(cx.listener(
                                                                    move |this, _, _, cx| {
                                                                        cx.write_to_clipboard(
                                                                            ClipboardItem::new_string(
                                                                                log_copy.clone(),
                                                                            ),
                                                                        );
                                                                        this.status_notice = Some(
                                                                            "已复制检查日志"
                                                                                .to_string(),
                                                                        );
                                                                        cx.notify();
                                                                    },
                                                                )),
                                                        ),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .id(("mgs-check-log-box", ix))
                                                .w_full()
                                                .max_h(px(220.0))
                                                .overflow_y_scroll()
                                                .p_2()
                                                .rounded_sm()
                                                .bg(sunken)
                                                .text_xs()
                                                .text_color(fg)
                                                .child(item.bounded_log),
                                        ),
                                )
                            })
                    }))
                    .into_any_element()
            })
    }
}

// ============================================================================
// ContextTabView
// ============================================================================

pub struct ContextTabView {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: Option<String>,
    task_id: Option<String>,
    model: ContextTabViewModel,
    plan_md_state: Entity<TextViewState>,
    handoff_md_state: Entity<TextViewState>,
    status_notice: Option<String>,
    sending_review_fix: bool,
    _load_task: Option<Task<()>>,
    _fix_task: Option<Task<()>>,
}

impl ContextTabView {
    pub fn new(controller: Arc<DesktopAppController>, cx: &mut Context<Self>) -> Self {
        let plan_md_state = cx.new(|cx| TextViewState::markdown("", cx));
        let handoff_md_state = cx.new(|cx| TextViewState::markdown("", cx));
        let mut view = Self {
            controller,
            profile_id: None,
            project_id: None,
            task_id: None,
            model: ContextTabViewModel::new(),
            plan_md_state,
            handoff_md_state,
            status_notice: None,
            sending_review_fix: false,
            _load_task: None,
            _fix_task: None,
        };
        view.sync_from_navigation(cx);
        view
    }

    pub fn sync_from_navigation(&mut self, cx: &mut Context<Self>) {
        let snap = self.controller.ui_snapshot();
        let next_profile = snap.navigation.selected_profile_id;
        let next_project = snap.navigation.selected_project_id;
        let next_task = snap.navigation.selected_task_id;

        if self.profile_id == next_profile
            && self.project_id == next_project
            && self.task_id == next_task
        {
            return;
        }
        self.profile_id = next_profile;
        self.project_id = next_project;
        self.task_id = next_task;
        self.model = ContextTabViewModel::new();
        self.status_notice = None;
        self.plan_md_state.update(cx, |s, cx| s.set_text("", cx));
        self.handoff_md_state.update(cx, |s, cx| s.set_text("", cx));
        self.refresh(cx);
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            cx.notify();
            return;
        };
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);
        self.model.loading = true;
        self.model.error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    let detail = ctrl.get_task_detail(pid.as_deref(), &proj, &tid).await;
                    let preview = ctrl.get_context_preview(pid.as_deref(), &proj, &tid).await;
                    let diff = ctrl.get_task_diff(pid.as_deref(), &proj, &tid).await.ok();
                    (detail, preview, diff)
                })
                .await;

            let _ = this.update(cx, |this, cx| {
                if this.project_id.as_deref() != Some(project_id.as_str())
                    || this.task_id.as_deref() != Some(task_id.as_str())
                {
                    return;
                }
                this.model.loading = false;
                match res {
                    Ok((detail_res, preview_res, diff_opt)) => {
                        if let Ok(detail) = detail_res {
                            this.model.apply_task_detail(&detail);
                        }
                        if let Ok(preview) = preview_res {
                            this.model.apply_context_preview(&preview);
                        } else if let Err(err) = preview_res {
                            this.model.error = Some(err);
                        }
                        if let Some(diff_val) = diff_opt
                            && let Some(obs) = diff_val.get("observation")
                            && let Some(files_val) = obs.get("files")
                            && let Ok(files) = serde_json::from_value(files_val.clone())
                        {
                            this.model.set_touched_files(files);
                        }
                        let plan_text = this.model.plan_markdown.clone().unwrap_or_default();
                        this.plan_md_state
                            .update(cx, |s, cx| s.set_text(&plan_text, cx));
                        let handoff_text = this.model.handoff_markdown.clone().unwrap_or_default();
                        this.handoff_md_state
                            .update(cx, |s, cx| s.set_text(&handoff_text, cx));
                    }
                    Err(err) => {
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._load_task = Some(task);
    }

    fn send_review_fix(&mut self, subset_ids: Option<Vec<String>>, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        let subset_refs: Option<Vec<&str>> = subset_ids
            .as_ref()
            .map(|v| v.iter().map(String::as_str).collect());
        let Some(prompt) = self.model.build_review_fix_prompt(subset_refs.as_deref()) else {
            return;
        };
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);
        self.sending_review_fix = true;
        self.status_notice = Some("正在将所选审查问题发送给 Agent 修复…".to_string());
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.send_turn(
                        pid.as_deref(),
                        &proj,
                        &tid,
                        SendTurnRequest {
                            text: prompt,
                            mode: Some("auto".to_string()),
                            ..Default::default()
                        },
                    )
                    .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.sending_review_fix = false;
                match res {
                    Ok(_) => {
                        this.status_notice = Some("已发送审查修复指令给 Agent".to_string());
                    }
                    Err(err) => {
                        this.status_notice = Some(format!("发送失败: {err}"));
                    }
                }
                cx.notify();
            });
        });
        self._fix_task = Some(task);
    }
}

impl Render for ContextTabView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let raised = p.surface_raised.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let fg = p.text_primary.to_hsla();
        let green = p.success.text.to_hsla();
        let warning = p.warning.text.to_hsla();
        let red = p.danger.text.to_hsla();

        let tc = &self.model.token_cost;
        let effective_verdict = self.model.effective_review_verdict();
        let selected_count = self.model.selected_finding_ids.len();

        v_flex()
            .id("mgs-context-tab-scroll")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .gap_4()
            // Header + Refresh
            .child(
                h_flex()
                    .w_full()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(fg)
                            .child("任务审计与上下文"),
                    )
                    .child(
                        div()
                            .id("ctx-refresh-btn")
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(26.0))
                            .rounded_md()
                            .hover(move |s| s.bg(p.accent.to_hsla()))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.refresh(cx);
                            }))
                            .child(lucide(LucideIcon::RefreshCw, 13.5, muted)),
                    ),
            )
            .when_some(self.status_notice.clone(), |col, msg| {
                col.child(div().text_xs().text_color(muted).child(msg))
            })
            .when_some(self.model.error.clone(), |col, err| {
                col.child(div().text_xs().text_color(red).child(err))
            })
            // 1. Token & Cost Breakdown Card
            .child(
                v_flex()
                    .w_full()
                    .p_3p5()
                    .gap_2p5()
                    .rounded_xl()
                    .bg(raised)
                    .border_1()
                    .border_color(border)
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(fg)
                                    .child("上下文与用量"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(tertiary)
                                    .child(format!("${:.4}", tc.estimated_cost_usd)),
                            ),
                    )
                    .child(
                        h_flex()
                            .flex_wrap()
                            .gap_2()
                            .text_xs()
                            .text_color(muted)
                            .child(
                                div()
                                    .px_2()
                                    .py_0p5()
                                    .rounded_md()
                                    .bg(sunken)
                                    .child(format!("输入 {}", format_compact_tokens(tc.input_tokens))),
                            )
                            .child(
                                div()
                                    .px_2()
                                    .py_0p5()
                                    .rounded_md()
                                    .bg(sunken)
                                    .child(format!("输出 {}", format_compact_tokens(tc.output_tokens))),
                            )
                            .child(
                                div()
                                    .px_2()
                                    .py_0p5()
                                    .rounded_md()
                                    .bg(sunken)
                                    .child(format!("缓存 {}", format_compact_tokens(tc.cached_tokens))),
                            )
                            .when_some(tc.context_percent(), |row, pct| {
                                let (pct_bg, pct_fg) = if pct >= 85 {
                                    (p.danger.soft.to_hsla(), red)
                                } else if pct >= 65 {
                                    (p.warning.soft.to_hsla(), warning)
                                } else {
                                    (p.success.soft.to_hsla(), green)
                                };
                                row.child(status_pill(format!("上下文 {pct}%"), pct_bg, pct_fg, None))
                            }),
                    )
                    .when_some(self.model.handoff_mode.clone(), |card, mode| {
                        card.child(div().text_xs().text_color(tertiary).child(format!(
                            "续聊策略：{mode}{}",
                            self.model
                                .handoff_reason
                                .as_deref()
                                .map(|r| format!(" · {r}"))
                                .unwrap_or_default()
                        )))
                    }),
            )
            // 2. Review Report & Finding Disposition Toggles
            .when_some(self.model.review_report.clone(), |col, report| {
                let (verdict_bg, verdict_fg, verdict_dot, verdict_label) = match effective_verdict {
                    Some(ReviewVerdict::Pass) => (
                        p.success.soft.to_hsla(),
                        green,
                        Some(p.success.raw.to_hsla()),
                        "通过",
                    ),
                    Some(ReviewVerdict::Concern) => (
                        p.warning.soft.to_hsla(),
                        warning,
                        Some(p.warning.raw.to_hsla()),
                        "审查建议",
                    ),
                    Some(ReviewVerdict::Block) => (
                        p.danger.soft.to_hsla(),
                        red,
                        Some(p.danger.raw.to_hsla()),
                        "建议修复",
                    ),
                    None => (sunken, tertiary, None, "未知"),
                };
                let findings = report.findings.unwrap_or_default();

                col.child(
                    v_flex()
                        .w_full()
                        .p_3p5()
                        .gap_2p5()
                        .rounded_xl()
                        .bg(raised)
                        .border_1()
                        .border_color(border)
                        .child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .flex_wrap()
                                .gap_2()
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(fg)
                                                .child("代码审查"),
                                        )
                                        .child(status_pill(
                                            verdict_label,
                                            verdict_bg,
                                            verdict_fg,
                                            verdict_dot,
                                        ))
                                        .child(div().text_xs().text_color(tertiary).child(format!(
                                            "{}/{}",
                                            report.reviewer_harness, report.reviewer_model
                                        ))),
                                )
                                .when(!findings.is_empty(), |row| {
                                    row.child(
                                        h_flex()
                                            .gap_1()
                                            .child(
                                                Button::new("ctx-review-select-all")
                                                    .small()
                                                    .ghost()
                                                    .label("全选待修")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.model.select_all_open_findings();
                                                        cx.notify();
                                                    })),
                                            )
                                            .child(
                                                Button::new("ctx-review-fix-selected")
                                                    .small()
                                                    .primary()
                                                    .disabled(
                                                        selected_count == 0
                                                            || self.sending_review_fix,
                                                    )
                                                    .label(format!(
                                                        "让 Agent 修复所选 ({selected_count})"
                                                    ))
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.send_review_fix(None, cx);
                                                    })),
                                            ),
                                    )
                                }),
                        )
                        .child(div().text_xs().text_color(fg).child(report.summary))
                        .children(findings.into_iter().enumerate().map(|(ix, f)| {
                            let is_waived = f.disposition == Some(ReviewFindingDisposition::Waived);
                            let is_selected =
                                !is_waived && self.model.selected_finding_ids.contains(&f.id);
                            let sev_color = match f.severity {
                                ReviewFindingSeverity::High => red,
                                ReviewFindingSeverity::Medium => warning,
                                ReviewFindingSeverity::Low => muted,
                            };
                            let sev_label = match f.severity {
                                ReviewFindingSeverity::High => "高",
                                ReviewFindingSeverity::Medium => "中",
                                ReviewFindingSeverity::Low => "低",
                            };
                            let id_sel = f.id.clone();
                            let id_waive = f.id.clone();
                            let id_fix = f.id.clone();

                            v_flex()
                                .w_full()
                                .p_2()
                                .gap_1()
                                .rounded_sm()
                                .bg(sunken)
                                .border_1()
                                .border_color(border)
                                .child(
                                    h_flex()
                                        .justify_between()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            h_flex()
                                                .items_center()
                                                .gap_1p5()
                                                .child(
                                                    Button::new(("ctx-finding-sel", ix))
                                                        .small()
                                                        .ghost()
                                                        .disabled(is_waived)
                                                        .label(if is_selected {
                                                            "[✓]"
                                                        } else {
                                                            "[ ]"
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                this.model.toggle_finding_selected(
                                                                    &id_sel,
                                                                );
                                                                cx.notify();
                                                            },
                                                        )),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(if is_waived {
                                                            muted
                                                        } else {
                                                            sev_color
                                                        })
                                                        .child(if is_waived {
                                                            "[已忽略]"
                                                        } else {
                                                            sev_label
                                                        }),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(if is_waived {
                                                            muted
                                                        } else {
                                                            fg
                                                        })
                                                        .child(f.title.clone()),
                                                ),
                                        )
                                        .child(
                                            h_flex()
                                                .gap_1()
                                                .child(
                                                    Button::new(("ctx-finding-waive", ix))
                                                        .small()
                                                        .ghost()
                                                        .label(if is_waived {
                                                            "恢复"
                                                        } else {
                                                            "忽略"
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                let next_disp = if is_waived {
                                                                    "open"
                                                                } else {
                                                                    "waived"
                                                                };
                                                                this.model
                                                                    .toggle_finding_disposition(
                                                                        &id_waive,
                                                                    );
                                                                let snap =
                                                                    this.controller.ui_snapshot();
                                                                if let (Some(proj), Some(tid)) = (
                                                                    snap.navigation
                                                                        .selected_project_id,
                                                                    snap.navigation
                                                                        .selected_task_id,
                                                                ) {
                                                                    let pid = snap
                                                                        .navigation
                                                                        .selected_profile_id;
                                                                    let ctrl =
                                                                        Arc::clone(&this.controller);
                                                                    let fid = id_waive.clone();
                                                                    let disp =
                                                                        next_disp.to_string();
                                                                    this.controller
                                                                        .local_hub()
                                                                        .spawn_on_hub(async move {
                                                                            let _ = ctrl
                                                                                .update_review_finding_disposition(
                                                                                    pid.as_deref(),
                                                                                    &proj,
                                                                                    &tid,
                                                                                    &fid,
                                                                                    &disp,
                                                                                )
                                                                                .await;
                                                                        });
                                                                }
                                                                cx.notify();
                                                            },
                                                        )),
                                                )
                                                .when(!is_waived, |bar| {
                                                    bar.child(
                                                        Button::new(("ctx-finding-fix", ix))
                                                            .small()
                                                            .outline()
                                                            .disabled(self.sending_review_fix)
                                                            .label("修复")
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.send_review_fix(
                                                                        Some(vec![id_fix.clone()]),
                                                                        cx,
                                                                    );
                                                                },
                                                            )),
                                                    )
                                                }),
                                        ),
                                )
                                .when_some(f.detail.filter(|d| !d.trim().is_empty()), |c, d| {
                                    c.child(div().text_xs().text_color(muted).child(d))
                                })
                                .when_some(f.suggestion.filter(|s| !s.trim().is_empty()), |c, s| {
                                    c.child(
                                        div().text_xs().text_color(fg).child(format!("建议：{s}")),
                                    )
                                })
                        })),
                )
            })
            // 3. plan.md
            .child(
                v_flex()
                    .w_full()
                    .p_3()
                    .gap_2()
                    .rounded_md()
                    .border_1()
                    .border_color(border)
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("plan.md"),
                    )
                    .child(if self.model.plan_markdown.is_some() {
                        TextView::new(&self.plan_md_state)
                            .selectable(true)
                            .into_any_element()
                    } else {
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("当前任务暂无 plan.md")
                            .into_any_element()
                    }),
            )
            // 4. Living handoff.md
            .child(
                v_flex()
                    .w_full()
                    .p_3()
                    .gap_2()
                    .rounded_md()
                    .border_1()
                    .border_color(border)
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("handoff.md（活体交接上下文）"),
                    )
                    .child(if self.model.handoff_markdown.is_some() {
                        TextView::new(&self.handoff_md_state)
                            .selectable(true)
                            .into_any_element()
                    } else {
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("当前任务暂无 handoff.md 快照")
                            .into_any_element()
                    }),
            )
            // 5. Runs History (newest first)
            .when(!self.model.runs.is_empty(), |col| {
                col.child(
                    v_flex()
                        .w_full()
                        .p_3()
                        .gap_2()
                        .rounded_md()
                        .border_1()
                        .border_color(border)
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(format!("运行记录 ({})", self.model.runs.len())),
                        )
                        .children(self.model.runs.iter().take(20).map(|r| {
                            let (badge_bg, badge_fg, badge_lbl) = match r.status.as_str() {
                                "completed" | "succeeded" | "done" => {
                                    (p.success.soft.to_hsla(), green, "完成")
                                }
                                "running" | "queued" => {
                                    (p.info.soft.to_hsla(), p.info.text.to_hsla(), "运行中")
                                }
                                "cancelled" => (p.warning.soft.to_hsla(), warning, "已取消"),
                                _ => (p.danger.soft.to_hsla(), red, "失败"),
                            };
                            let dur = r
                                .duration_ms
                                .map(|ms| {
                                    if ms >= 60_000 {
                                        format!("{}m{}s", ms / 60_000, (ms % 60_000) / 1000)
                                    } else if ms >= 1000 {
                                        format!("{:.1}s", ms as f64 / 1000.0)
                                    } else {
                                        format!("{ms}ms")
                                    }
                                })
                                .unwrap_or_else(|| "—".to_string());
                            let meta = format!(
                                "{}{}{} · {}",
                                r.harness,
                                if r.model.is_empty() { "" } else { " / " },
                                r.model,
                                dur
                            );
                            v_flex()
                                .w_full()
                                .p_2()
                                .gap_1()
                                .rounded_md()
                                .bg(sunken)
                                .child(
                                    h_flex()
                                        .w_full()
                                        .justify_between()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            h_flex()
                                                .min_w_0()
                                                .flex_1()
                                                .items_center()
                                                .gap_1p5()
                                                .child(status_pill(
                                                    badge_lbl, badge_bg, badge_fg, None,
                                                ))
                                                .child(
                                                    div()
                                                        .min_w_0()
                                                        .flex_1()
                                                        .text_xs()
                                                        .text_color(fg)
                                                        .truncate()
                                                        .child(meta),
                                                ),
                                        )
                                        .when(r.total_tokens > 0, |row| {
                                            row.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(tertiary)
                                                    .child(format!(
                                                        "{} tok",
                                                        format_compact_tokens(r.total_tokens)
                                                    )),
                                            )
                                        }),
                                )
                                .when_some(r.error.clone(), |item, err| {
                                    item.child(
                                        div()
                                            .text_xs()
                                            .text_color(red)
                                            .truncate()
                                            .child(err),
                                    )
                                })
                        })),
                )
            })
            // 6. Touched Files
            .when(!self.model.touched_files.is_empty(), |col| {
                col.child(
                    v_flex()
                        .w_full()
                        .p_3()
                        .gap_1p5()
                        .rounded_md()
                        .border_1()
                        .border_color(border)
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(format!("涉及文件 ({})", self.model.touched_files.len())),
                        )
                        .children(self.model.touched_files.iter().take(40).map(|f| {
                            h_flex()
                                .justify_between()
                                .text_xs()
                                .child(
                                    div()
                                        .text_color(fg)
                                        .child(format!("[{}] {}", f.status, f.path)),
                                )
                                .child(
                                    h_flex()
                                        .gap_1()
                                        .when_some(f.additions.filter(|&n| n > 0), |r, n| {
                                            r.child(div().text_color(green).child(format!("+{n}")))
                                        })
                                        .when_some(f.deletions.filter(|&n| n > 0), |r, n| {
                                            r.child(div().text_color(red).child(format!("-{n}")))
                                        }),
                                )
                        })),
                )
            })
    }
}
