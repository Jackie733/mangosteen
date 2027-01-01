//! GPUI `AutomationView`: schedule list, create/edit cron/daily/weekdays/interval/Gitee/`/ask`
//! automations, preview trial, manual run, and run history.

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use crate::state::DesktopAppController;
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, current_tokens, dark_specular_shadows, empty_state, icon,
    inline_banner, recessed_segment_item, recessed_segment_track, settings_field_row,
    settings_group, settings_row, status_pill,
};

use super::viewmodel::{
    AutomationActionKind, AutomationFormState, AutomationRuleSummary, AutomationScheduleKind,
    AutomationViewState, format_automation_status_zh, format_automation_timestamp_zh,
    format_automation_trigger_zh, parse_automation_history_json, parse_automations_json,
};

pub struct AutomationView {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,
    state: AutomationViewState,
    name_input: Entity<InputState>,
    time_input: Entity<InputState>,
    interval_input: Entity<InputState>,
    cron_input: Entity<InputState>,
    repos_input: Entity<InputState>,
    gitee_token_input: Entity<InputState>,
    ask_project_input: Entity<InputState>,
    ask_task_input: Entity<InputState>,
    ask_prompt_input: Entity<TextareaState>,
    history_loading: bool,
    history_error: Option<String>,
    confirm_delete_rule_id: Option<String>,
    busy: bool,
    feedback: Option<(String, bool)>,
}

impl Focusable for AutomationView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl AutomationView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus_handle = cx.focus_handle();
        let name_input = cx.new(|cx| InputState::new(window, cx).placeholder("自动化任务名称"));
        let time_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("HH:MM (如 09:00)");
            s.set_value("09:00", window, cx);
            s
        });
        let interval_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("间隔小时数 (1-168)");
            s.set_value("4", window, cx);
            s
        });
        let cron_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("5 段 Cron，如 0 9 * * 1-5");
            s.set_value("0 9 * * 1-5", window, cx);
            s
        });
        let repos_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Gitee 仓库列表，如 org/repo1, org/repo2")
        });
        let gitee_token_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("新建 Gitee 规则必填；编辑时留空保持现有令牌不变")
                .masked(true)
        });
        let ask_project_input = cx.new(|cx| InputState::new(window, cx).placeholder("目标项目 ID"));
        let ask_task_input = cx.new(|cx| InputState::new(window, cx).placeholder("目标任务 ID"));
        let ask_prompt_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(3)
                .placeholder("只读 /ask 提问内容（不调用 MCP，结果写回原对话）")
        });

        let mut this = Self {
            controller,
            focus_handle,
            state: AutomationViewState::default(),
            name_input,
            time_input,
            interval_input,
            cron_input,
            repos_input,
            gitee_token_input,
            ask_project_input,
            ask_task_input,
            ask_prompt_input,
            history_loading: false,
            history_error: None,
            confirm_delete_rule_id: None,
            busy: false,
            feedback: None,
        };
        this.refresh_rules(cx);
        this
    }

    pub fn refresh_rules(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        self.state.loading = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.list_automations(profile_id.as_deref()).await;
            let _ = this.update(cx, |this, cx| {
                this.state.loading = false;
                match res {
                    Ok(v) => {
                        this.state.rules = parse_automations_json(&v);
                        this.state.error = None;
                    }
                    Err(err) => {
                        this.state.error = Some(err);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn sync_form_from_inputs(&mut self, cx: &App) {
        self.state.form.name = self.name_input.read(cx).value().to_string();
        self.state.form.time_hhmm = self.time_input.read(cx).value().to_string();
        self.state.form.interval_hours = self.interval_input.read(cx).value().to_string();
        self.state.form.cron_expr = self.cron_input.read(cx).value().to_string();
        self.state.form.gitee_repos = self.repos_input.read(cx).value().to_string();
        self.state.form.gitee_token = self.gitee_token_input.read(cx).value().to_string();
        self.state.form.ask_project_id = self.ask_project_input.read(cx).value().to_string();
        self.state.form.ask_task_id = self.ask_task_input.read(cx).value().to_string();
        self.state.form.ask_prompt = self.ask_prompt_input.read(cx).value().to_string();
    }

    fn hydrate_inputs_from_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = self.state.form.name.clone();
        let time_hhmm = self.state.form.time_hhmm.clone();
        let interval_hours = self.state.form.interval_hours.clone();
        let cron_expr = self.state.form.cron_expr.clone();
        let repos = self.state.form.gitee_repos.clone();
        let proj = self.state.form.ask_project_id.clone();
        let tid = self.state.form.ask_task_id.clone();
        let prompt = self.state.form.ask_prompt.clone();

        self.name_input
            .update(cx, |s, cx| s.set_value(name, window, cx));
        self.time_input
            .update(cx, |s, cx| s.set_value(time_hhmm, window, cx));
        self.interval_input
            .update(cx, |s, cx| s.set_value(interval_hours, window, cx));
        self.cron_input
            .update(cx, |s, cx| s.set_value(cron_expr, window, cx));
        self.repos_input
            .update(cx, |s, cx| s.set_value(repos, window, cx));
        // Always clear write-only token input so a prior rule's token never leaks.
        self.gitee_token_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.ask_project_input
            .update(cx, |s, cx| s.set_value(proj, window, cx));
        self.ask_task_input
            .update(cx, |s, cx| s.set_value(tid, window, cx));
        self.ask_prompt_input
            .update(cx, |s, cx| s.set_value(prompt, window, cx));
    }

    fn reset_editor_inputs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.form = AutomationFormState::default();
        self.state.preview_summary = None;
        self.hydrate_inputs_from_form(window, cx);
    }

    fn load_rule_into_editor(
        &mut self,
        rule: &AutomationRuleSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.form = AutomationFormState::from_rule(rule);
        self.hydrate_inputs_from_form(window, cx);
        self.state.editor_open = true;
        self.state.preview_summary = None;
        self.confirm_delete_rule_id = None;
        cx.notify();
    }

    fn preview_current_form(&mut self, cx: &mut Context<Self>) {
        self.sync_form_from_inputs(cx);
        if self.state.form.action_kind != AutomationActionKind::Ask
            && self.state.form.editing_id.is_none()
            && self.state.form.gitee_token.trim().is_empty()
        {
            self.feedback = Some(("请填写 Gitee 私人令牌".to_string(), true));
            cx.notify();
            return;
        }
        let payload = match self.state.form.validate_and_build_payload() {
            Ok(p) => p,
            Err(err) => {
                self.feedback = Some((err, true));
                cx.notify();
                return;
            }
        };
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .preview_automation(profile_id.as_deref(), payload)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(val) => {
                        let summary = val
                            .get("report")
                            .and_then(|r| r.get("summary"))
                            .or_else(|| val.get("summary"))
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| val.to_string());
                        this.state.preview_summary = Some(summary);
                        this.feedback = Some(("试运行预览完成".to_string(), false));
                    }
                    Err(err) => {
                        this.feedback = Some((format!("预览失败：{err}"), true));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn submit_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.sync_form_from_inputs(cx);
        if self.state.form.action_kind != AutomationActionKind::Ask
            && self.state.form.editing_id.is_none()
            && self.state.form.gitee_token.trim().is_empty()
        {
            self.feedback = Some(("请填写 Gitee 私人令牌".to_string(), true));
            cx.notify();
            return;
        }
        let payload = match self.state.form.validate_and_build_payload() {
            Ok(p) => p,
            Err(err) => {
                self.feedback = Some((err, true));
                cx.notify();
                return;
            }
        };
        let editing_id = self.state.form.editing_id.clone();
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = if let Some(rule_id) = editing_id {
                controller
                    .update_automation(profile_id.as_deref(), &rule_id, payload)
                    .await
            } else {
                controller
                    .create_automation(profile_id.as_deref(), payload)
                    .await
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.state.editor_open = false;
                        this.reset_editor_inputs(window, cx);
                        this.feedback = Some(("自动化规则已保存".to_string(), false));
                        this.refresh_rules(cx);
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn run_rule_now(&mut self, rule_id: String, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .run_automation_now(profile_id.as_deref(), &rule_id)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.feedback = Some(("已触发立即运行".to_string(), false));
                        this.refresh_rules(cx);
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn toggle_rule_history(&mut self, rule_id: String, cx: &mut Context<Self>) {
        if self.state.history_rule_id.as_deref() == Some(rule_id.as_str()) {
            self.state.history_rule_id = None;
            self.state.history_runs.clear();
            self.history_loading = false;
            self.history_error = None;
            cx.notify();
            return;
        }
        self.state.history_rule_id = Some(rule_id.clone());
        self.state.history_runs.clear();
        self.history_loading = true;
        self.history_error = None;
        cx.notify();

        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        let target_id = rule_id.clone();
        cx.spawn(async move |this, cx| {
            let res = controller
                .get_automation_history(profile_id.as_deref(), &rule_id)
                .await;
            let _ = this.update(cx, |this, cx| {
                if this.state.history_rule_id.as_deref() != Some(target_id.as_str()) {
                    return;
                }
                this.history_loading = false;
                match res {
                    Ok(val) => {
                        this.state.history_runs = parse_automation_history_json(&val);
                        this.history_error = None;
                    }
                    Err(err) => {
                        this.history_error = Some(err);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn toggle_rule_enabled(&mut self, rule_id: String, next_enabled: bool, cx: &mut Context<Self>) {
        let Some(rule) = self.state.rules.iter().find(|r| r.id == rule_id).cloned() else {
            self.feedback = Some((format!("未找到自动化规则：{rule_id}"), true));
            cx.notify();
            return;
        };
        let payload = json!({
            "name": rule.name,
            "enabled": next_enabled,
            "notify": rule.notify,
            "schedule": rule.schedule_raw,
            "action": rule.action_raw,
        });
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        cx.spawn(async move |this, cx| {
            let res = controller
                .update_automation(profile_id.as_deref(), &rule_id, payload)
                .await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(_) => this.refresh_rules(cx),
                Err(err) => {
                    this.feedback = Some((err, true));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn delete_rule(&mut self, rule_id: String, cx: &mut Context<Self>) {
        self.confirm_delete_rule_id = None;
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        cx.spawn(async move |this, cx| {
            let res = controller
                .delete_automation(profile_id.as_deref(), &rule_id)
                .await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(_) => {
                    if this.state.history_rule_id.as_deref() == Some(rule_id.as_str()) {
                        this.state.history_rule_id = None;
                        this.state.history_runs.clear();
                    }
                    this.feedback = Some(("已删除自动化规则".to_string(), false));
                    this.refresh_rules(cx);
                }
                Err(err) => {
                    this.feedback = Some((err, true));
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

impl Render for AutomationView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let bg = p.surface_paper.to_hsla();
        let card_bg = p.surface_raised.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();

        let sched = self.state.form.schedule_kind;
        let action = self.state.form.action_kind;
        let is_editing = self.state.form.editing_id.is_some();

        v_flex()
            .id("automations-scroll")
            .size_full()
            .bg(bg)
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _window, _cx| {
                if ev.keystroke.key == "escape" {
                    this.controller.return_to_workspace();
                }
            }))
            .overflow_y_scroll()
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(860.0))
                    .mx_auto()
                    .px_8()
                    .py_7()
                    .gap_5()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_3()
                            .child(
                                v_flex()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_xl()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(fg)
                                            .child("自动化"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(tertiary)
                                            .child("定时巡检 Gitee 仓库或向原对话发起只读 /ask 问答，异常集中汇总而不打扰任务流。"),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .child(
                                        Button::new("auto-back-btn")
                                            .ghost()
                                            .label("返回工作区")
                                            .on_click(cx.listener(|this, _, _, _| {
                                                this.controller.return_to_workspace();
                                            })),
                                    )
                                    .child(
                                        Button::new("auto-refresh-btn")
                                            .outline()
                                            .label("刷新")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.refresh_rules(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("auto-new-btn")
                                            .primary()
                                            .label(if self.state.editor_open {
                                                "收起编辑器"
                                            } else {
                                                "新建自动化"
                                            })
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.state.editor_open = !this.state.editor_open;
                                                if this.state.editor_open {
                                                    this.reset_editor_inputs(window, cx);
                                                }
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    )
                    .when_some(self.feedback.clone(), |col, (msg, is_err)| {
                        col.child(inline_banner(
                            if is_err {
                                InlineBannerTone::Danger
                            } else {
                                InlineBannerTone::Success
                            },
                            msg,
                            &tokens,
                        ))
                    })
                    .when_some(self.state.error.clone(), |col, err| {
                        col.child(inline_banner(
                            InlineBannerTone::Danger,
                            format!("加载自动化规则失败：{err}"),
                            &tokens,
                        ))
                    })
                    .when(self.state.editor_open, |col| {
                        let action_segment = recessed_segment_track(&tokens)
                            .children(AutomationActionKind::ALL.iter().copied().map(|kind| {
                                recessed_segment_item(
                                    SharedString::from(format!("auto-act-{kind:?}")),
                                    kind.label(),
                                    action == kind,
                                    &tokens,
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.form.action_kind = kind;
                                    cx.notify();
                                }))
                            }))
                            .into_any_element();

                        let schedule_segment = recessed_segment_track(&tokens)
                            .children(AutomationScheduleKind::ALL.iter().copied().map(|kind| {
                                recessed_segment_item(
                                    SharedString::from(format!("auto-sch-{kind:?}")),
                                    kind.label(),
                                    sched == kind,
                                    &tokens,
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.form.schedule_kind = kind;
                                    cx.notify();
                                }))
                            }))
                            .into_any_element();

                        let mut rows: Vec<AnyElement> = vec![
                            settings_field_row(
                                "规则名称",
                                None,
                                Input::new(&self.name_input).into_any_element(),
                                &tokens,
                            ),
                            settings_row(
                                "执行类型",
                                Some("选择 Gitee 仓库巡检或定时 /ask 问答".into()),
                                action_segment,
                                &tokens,
                            ),
                            settings_row(
                                "触发频率",
                                Some("配置规则的运行计划".into()),
                                schedule_segment,
                                &tokens,
                            ),
                        ];

                        if matches!(
                            sched,
                            AutomationScheduleKind::Daily | AutomationScheduleKind::Weekdays
                        ) {
                            rows.push(settings_field_row(
                                "执行时间",
                                Some("24 小时制 HH:MM，例如 09:00".into()),
                                Input::new(&self.time_input).into_any_element(),
                                &tokens,
                            ));
                        } else if sched == AutomationScheduleKind::Interval {
                            rows.push(settings_field_row(
                                "间隔小时数",
                                Some("每 N 小时自动执行一次".into()),
                                Input::new(&self.interval_input).into_any_element(),
                                &tokens,
                            ));
                        } else if sched == AutomationScheduleKind::Cron {
                            rows.push(settings_field_row(
                                "Cron 表达式",
                                Some("标准 5 段 Cron，例如 0 9 * * 1-5".into()),
                                Input::new(&self.cron_input).into_any_element(),
                                &tokens,
                            ));
                        }

                        if action != AutomationActionKind::Ask {
                            rows.push(settings_field_row(
                                "Gitee 仓库列表",
                                Some("多个仓库使用逗号分隔，如 org/repo1, org/repo2".into()),
                                Input::new(&self.repos_input).into_any_element(),
                                &tokens,
                            ));
                            rows.push(settings_field_row(
                                "Gitee 私人令牌 (Personal Access Token)",
                                Some(if is_editing {
                                    "编辑时留空保持已存令牌不变，填写则覆盖（保存后绝不回显）"
                                        .into()
                                } else {
                                    "新建 Gitee 规则必填，用于调用 Gitee API（保存后绝不回显）"
                                        .into()
                                }),
                                Input::new(&self.gitee_token_input)
                                    .mask_toggle()
                                    .into_any_element(),
                                &tokens,
                            ));
                        } else {
                            rows.push(settings_field_row(
                                "目标项目 ID",
                                None,
                                Input::new(&self.ask_project_input).into_any_element(),
                                &tokens,
                            ));
                            rows.push(settings_field_row(
                                "目标任务 ID",
                                None,
                                Input::new(&self.ask_task_input).into_any_element(),
                                &tokens,
                            ));
                            rows.push(settings_field_row(
                                "只读 /ask 提示词",
                                None,
                                Textarea::new(&self.ask_prompt_input).into_any_element(),
                                &tokens,
                            ));
                        }

                        let group_title = if is_editing {
                            "编辑自动化规则"
                        } else {
                            "新建自动化规则"
                        };

                        col.child(
                            v_flex()
                                .gap_3()
                                .child(settings_group(group_title, &tokens, rows))
                                .when_some(self.state.preview_summary.clone(), |f, preview| {
                                    f.child(
                                        div()
                                            .p_3()
                                            .rounded(px(r.card))
                                            .bg(sunken)
                                            .border_1()
                                            .border_color(border)
                                            .text_xs()
                                            .text_color(muted)
                                            .child(format!("预览结果：{preview}")),
                                    )
                                })
                                .child(
                                    h_flex()
                                        .justify_end()
                                        .gap_2p5()
                                        .child(
                                            Button::new("auto-preview-btn")
                                                .outline()
                                                .disabled(self.busy)
                                                .label("试运行预览")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.preview_current_form(cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("auto-save-btn")
                                                .primary()
                                                .disabled(self.busy)
                                                .label("保存规则")
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.submit_form(window, cx);
                                                })),
                                        ),
                                ),
                        )
                    })
                    .when(
                        self.state.rules.is_empty()
                            && !self.state.loading
                            && self.state.error.is_none(),
                        |col| {
                            col.child(empty_state(
                                icon(LucideIcon::Clock, IconSize::Md, tertiary).into_any_element(),
                                "暂无自动化规则",
                                None,
                                &tokens,
                            ))
                        },
                    )
                    .children(self.state.rules.iter().map(|rule| {
                        let rule_clone = rule.clone();
                        let id_run = rule.id.clone();
                        let id_hist = rule.id.clone();
                        let id_toggle = rule.id.clone();
                        let id_del = rule.id.clone();
                        let id_confirm = rule.id.clone();
                        let next_enabled = !rule.enabled;
                        let is_history_open =
                            self.state.history_rule_id.as_deref() == Some(rule.id.as_str());
                        let is_confirming_del =
                            self.confirm_delete_rule_id.as_deref() == Some(rule.id.as_str());
                        let next_run_str = rule
                            .next_at
                            .map(format_automation_timestamp_zh)
                            .filter(|s| !s.is_empty());

                        v_flex()
                            .p_4()
                            .rounded(px(r.panel))
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .shadow(dark_specular_shadows(is_dark))
                            .gap_2()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        h_flex()
                                            .gap_2()
                                            .items_center()
                                            .flex_wrap()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(fg)
                                                    .child(rule.name.clone()),
                                            )
                                            .child(status_pill(
                                                if rule.enabled { "已启用" } else { "已暂停" },
                                                if rule.enabled {
                                                    p.success.soft.to_hsla()
                                                } else {
                                                    sunken
                                                },
                                                if rule.enabled {
                                                    p.success.text.to_hsla()
                                                } else {
                                                    tertiary
                                                },
                                                if rule.enabled {
                                                    Some(p.success.raw.to_hsla())
                                                } else {
                                                    None
                                                },
                                            ))
                                            .when(rule.running, |row| {
                                                row.child(status_pill(
                                                    "运行中",
                                                    p.info.soft.to_hsla(),
                                                    p.info.text.to_hsla(),
                                                    Some(p.info.raw.to_hsla()),
                                                ))
                                            })
                                            .when_some(next_run_str, |row, next_str| {
                                                row.child(status_pill(
                                                    format!("下次 {next_str}"),
                                                    sunken,
                                                    muted,
                                                    None,
                                                ))
                                            }),
                                    )
                                    .child(
                                        h_flex()
                                            .gap_1()
                                            .items_center()
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-run-{}",
                                                    rule.id
                                                )))
                                                .small()
                                                .outline()
                                                .disabled(self.busy || rule.running)
                                                .label("立即运行")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.run_rule_now(id_run.clone(), cx);
                                                })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-hist-{}",
                                                    rule.id
                                                )))
                                                .small()
                                                .when(is_history_open, |b| b.outline())
                                                .when(!is_history_open, |b| b.ghost())
                                                .label("历史")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.toggle_rule_history(id_hist.clone(), cx);
                                                })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-edit-{}",
                                                    rule.id
                                                )))
                                                .small()
                                                .ghost()
                                                .label("编辑")
                                                .on_click(cx.listener(
                                                    move |this, _, window, cx| {
                                                        this.load_rule_into_editor(
                                                            &rule_clone,
                                                            window,
                                                            cx,
                                                        );
                                                    },
                                                )),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-tog-{}",
                                                    rule.id
                                                )))
                                                .small()
                                                .ghost()
                                                .label(if rule.enabled { "暂停" } else { "启用" })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.toggle_rule_enabled(
                                                        id_toggle.clone(),
                                                        next_enabled,
                                                        cx,
                                                    );
                                                })),
                                            )
                                            .when(!is_confirming_del, |row| {
                                                row.child(
                                                    Button::new(SharedString::from(format!(
                                                        "auto-del-{}",
                                                        rule.id
                                                    )))
                                                    .small()
                                                    .ghost()
                                                    .label("删除")
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.confirm_delete_rule_id =
                                                            Some(id_confirm.clone());
                                                        cx.notify();
                                                    })),
                                                )
                                            })
                                            .when(is_confirming_del, |row| {
                                                row.child(
                                                    Button::new(SharedString::from(format!(
                                                        "auto-del-ok-{}",
                                                        rule.id
                                                    )))
                                                    .small()
                                                    .danger()
                                                    .label("确认删除？")
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.delete_rule(id_del.clone(), cx);
                                                    })),
                                                )
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "auto-del-cancel-{}",
                                                        rule.id
                                                    )))
                                                    .small()
                                                    .ghost()
                                                    .label("取消")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.confirm_delete_rule_id = None;
                                                        cx.notify();
                                                    })),
                                                )
                                            }),
                                    ),
                            )
                            .child(div().text_xs().text_color(muted).child(format!(
                                "{} · {}",
                                rule.action_kind.label(),
                                rule.schedule_summary
                            )))
                            .when_some(rule.attention.clone(), |card, attn| {
                                card.child(inline_banner(InlineBannerTone::Warning, attn, &tokens))
                            })
                            .when_some(rule.last_run.clone(), |card, run| {
                                let trig_zh = format_automation_trigger_zh(&run.trigger);
                                let status_zh = format_automation_status_zh(&run.status);
                                let ts = format_automation_timestamp_zh(run.at);
                                let meta = if ts.is_empty() {
                                    format!("上次运行 [{trig_zh} / {status_zh}]：{}", run.summary)
                                } else {
                                    format!(
                                        "上次运行 [{trig_zh} / {status_zh} · {ts}]：{}",
                                        run.summary
                                    )
                                };
                                card.child(div().text_xs().text_color(tertiary).child(meta))
                            })
                            .when(is_history_open, |card| {
                                card.child(
                                    v_flex()
                                        .mt_1()
                                        .p_3()
                                        .rounded(px(r.card))
                                        .bg(sunken)
                                        .border_1()
                                        .border_color(border)
                                        .gap_2()
                                        .child(
                                            h_flex()
                                                .justify_between()
                                                .items_center()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(fg)
                                                        .child("运行历史"),
                                                )
                                                .child(
                                                    div().text_xs().text_color(tertiary).child(
                                                        format!(
                                                            "{} 条记录",
                                                            self.state.history_runs.len()
                                                        ),
                                                    ),
                                                ),
                                        )
                                        .when(self.history_loading, |box_| {
                                            box_.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(tertiary)
                                                    .child("正在加载运行历史…"),
                                            )
                                        })
                                        .when_some(self.history_error.clone(), |box_, err| {
                                            box_.child(inline_banner(
                                                InlineBannerTone::Danger,
                                                format!("加载历史失败：{err}"),
                                                &tokens,
                                            ))
                                        })
                                        .when(
                                            !self.history_loading
                                                && self.history_error.is_none()
                                                && self.state.history_runs.is_empty(),
                                            |box_| {
                                                box_.child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(tertiary)
                                                        .child("暂无运行记录"),
                                                )
                                            },
                                        )
                                        .children(self.state.history_runs.iter().map(|run| {
                                            let trig_zh =
                                                format_automation_trigger_zh(&run.trigger);
                                            let status_zh =
                                                format_automation_status_zh(&run.status);
                                            let is_failed = matches!(
                                                run.status.trim().to_ascii_lowercase().as_str(),
                                                "error" | "failed" | "failure"
                                            );
                                            let ts = format_automation_timestamp_zh(run.at);
                                            v_flex()
                                                .pt_2()
                                                .border_t_1()
                                                .border_color(border)
                                                .gap_1()
                                                .child(
                                                    h_flex()
                                                        .gap_2()
                                                        .items_center()
                                                        .flex_wrap()
                                                        .child(status_pill(
                                                            status_zh.to_string(),
                                                            if is_failed {
                                                                p.danger.soft.to_hsla()
                                                            } else {
                                                                p.success.soft.to_hsla()
                                                            },
                                                            if is_failed {
                                                                p.danger.text.to_hsla()
                                                            } else {
                                                                p.success.text.to_hsla()
                                                            },
                                                            None,
                                                        ))
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(tertiary)
                                                                .child(if ts.is_empty() {
                                                                    trig_zh.to_string()
                                                                } else {
                                                                    format!("{trig_zh} · {ts}")
                                                                }),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(fg)
                                                                .child(run.summary.clone()),
                                                        ),
                                                )
                                                .when_some(
                                                    run.text
                                                        .as_deref()
                                                        .map(str::trim)
                                                        .filter(|t| !t.is_empty())
                                                        .map(ToString::to_string),
                                                    |row, text| {
                                                        row.child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(muted)
                                                                .child(text),
                                                        )
                                                    },
                                                )
                                        })),
                                )
                            })
                    })),
            )
    }
}
