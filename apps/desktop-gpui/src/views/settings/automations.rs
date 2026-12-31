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
use crate::theme::ui_kit::{current_tokens, lucide, status_pill};

use super::viewmodel::{
    AutomationActionKind, AutomationFormState, AutomationRuleSummary, AutomationScheduleKind,
    AutomationViewState, parse_automations_json,
};

pub struct AutomationView {
    controller: Arc<DesktopAppController>,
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
    busy: bool,
    feedback: Option<(String, bool)>,
}

impl AutomationView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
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
                .placeholder("Gitee Access Token（可选，私有仓库填写，只写不回显）")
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

    fn load_rule_into_editor(
        &mut self,
        rule: &AutomationRuleSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.form = AutomationFormState {
            editing_id: Some(rule.id.clone()),
            name: rule.name.clone(),
            enabled: rule.enabled,
            notify: rule.notify,
            action_kind: rule.action_kind,
            schedule_kind: rule.schedule_kind,
            gitee_repos: rule.repos.join(", "),
            ask_project_id: rule.ask_project_id.clone().unwrap_or_default(),
            ask_task_id: rule.ask_task_id.clone().unwrap_or_default(),
            ask_prompt: rule.ask_prompt.clone().unwrap_or_default(),
            ..AutomationFormState::default()
        };
        let name = rule.name.clone();
        let repos = self.state.form.gitee_repos.clone();
        let proj = self.state.form.ask_project_id.clone();
        let tid = self.state.form.ask_task_id.clone();
        let prompt = self.state.form.ask_prompt.clone();
        self.name_input
            .update(cx, |s, cx| s.set_value(name, window, cx));
        self.repos_input
            .update(cx, |s, cx| s.set_value(repos, window, cx));
        self.ask_project_input
            .update(cx, |s, cx| s.set_value(proj, window, cx));
        self.ask_task_input
            .update(cx, |s, cx| s.set_value(tid, window, cx));
        self.ask_prompt_input
            .update(cx, |s, cx| s.set_value(prompt, window, cx));
        self.state.editor_open = true;
        self.state.preview_summary = None;
        cx.notify();
    }

    fn preview_current_form(&mut self, cx: &mut Context<Self>) {
        self.sync_form_from_inputs(cx);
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

    fn submit_form(&mut self, cx: &mut Context<Self>) {
        self.sync_form_from_inputs(cx);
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
        cx.spawn(async move |this, cx| {
            let res = if let Some(rule_id) = editing_id {
                controller
                    .update_automation(profile_id.as_deref(), &rule_id, payload)
                    .await
            } else {
                controller
                    .create_automation(profile_id.as_deref(), payload)
                    .await
            };
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.state.editor_open = false;
                        this.state.form = AutomationFormState::default();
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
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.selected_profile_id.clone();
        cx.spawn(async move |this, cx| {
            let res = controller
                .delete_automation(profile_id.as_deref(), &rule_id)
                .await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(_) => {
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
        let bg = p.surface_paper.to_hsla();
        let card_bg = p.surface_raised.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();

        let sched = self.state.form.schedule_kind;
        let action = self.state.form.action_kind;

        v_flex()
            .id("automations-scroll")
            .size_full()
            .bg(bg)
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
                                    .child(
                                        Button::new("auto-refresh-btn")
                                            .small()
                                            .outline()
                                            .label("刷新")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.refresh_rules(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("auto-new-btn")
                                            .small()
                                            .primary()
                                            .label(if self.state.editor_open {
                                                "收起编辑器"
                                            } else {
                                                "新建自动化"
                                            })
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.editor_open = !this.state.editor_open;
                                                if this.state.editor_open {
                                                    this.state.form =
                                                        AutomationFormState::default();
                                                }
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    )
                    .when_some(self.feedback.clone(), |col, (msg, is_err)| {
                        col.child(
                            div()
                                .px_3p5()
                                .py_2()
                                .rounded_xl()
                                .bg(if is_err {
                                    p.danger.soft.to_hsla()
                                } else {
                                    p.success.soft.to_hsla()
                                })
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(if is_err {
                                    p.danger.text.to_hsla()
                                } else {
                                    p.success.text.to_hsla()
                                })
                                .child(msg),
                        )
                    })
                    .when(self.state.editor_open, |col| {
                        col.child(
                            v_flex()
                                .p_5()
                                .rounded_2xl()
                                .bg(card_bg)
                                .border_1()
                                .border_color(border)
                                .gap_3()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(fg)
                                        .child(if self.state.form.editing_id.is_some() {
                                            "编辑自动化规则"
                                        } else {
                                            "新建自动化规则"
                                        }),
                                )
                                .child(Input::new(&self.name_input).small())
                                .child(h_flex().gap_1().children(
                                    AutomationActionKind::ALL.iter().copied().map(|kind| {
                                        let selected = action == kind;
                                        Button::new(SharedString::from(format!("auto-act-{kind:?}")))
                                            .xsmall()
                                            .when(selected, |b| b.primary())
                                            .when(!selected, |b| b.outline())
                                            .label(kind.label())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.state.form.action_kind = kind;
                                                cx.notify();
                                            }))
                                    }),
                                ))
                                .child(h_flex().gap_1().children(
                                    AutomationScheduleKind::ALL.iter().copied().map(|kind| {
                                        let selected = sched == kind;
                                        Button::new(SharedString::from(format!("auto-sch-{kind:?}")))
                                            .xsmall()
                                            .when(selected, |b| b.primary())
                                            .when(!selected, |b| b.outline())
                                            .label(kind.label())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.state.form.schedule_kind = kind;
                                                cx.notify();
                                            }))
                                    }),
                                ))
                                .when(
                                    matches!(
                                        sched,
                                        AutomationScheduleKind::Daily
                                            | AutomationScheduleKind::Weekdays
                                    ),
                                    |f| f.child(Input::new(&self.time_input).small()),
                                )
                                .when(sched == AutomationScheduleKind::Interval, |f| {
                                    f.child(Input::new(&self.interval_input).small())
                                })
                                .when(sched == AutomationScheduleKind::Cron, |f| {
                                    f.child(Input::new(&self.cron_input).small())
                                })
                                .when(action != AutomationActionKind::Ask, |f| {
                                    f.child(Input::new(&self.repos_input).small())
                                        .child(Input::new(&self.gitee_token_input).small())
                                })
                                .when(action == AutomationActionKind::Ask, |f| {
                                    f.child(Input::new(&self.ask_project_input).small())
                                        .child(Input::new(&self.ask_task_input).small())
                                        .child(Textarea::new(&self.ask_prompt_input))
                                })
                                .when_some(self.state.preview_summary.clone(), |f, preview| {
                                    f.child(
                                        div()
                                            .p_3()
                                            .rounded_xl()
                                            .bg(sunken)
                                            .text_xs()
                                            .text_color(muted)
                                            .child(format!("预览结果：{preview}")),
                                    )
                                })
                                .child(
                                    h_flex()
                                        .justify_end()
                                        .gap_2()
                                        .child(
                                            Button::new("auto-preview-btn")
                                                .small()
                                                .outline()
                                                .disabled(self.busy)
                                                .label("试运行预览")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.preview_current_form(cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("auto-save-btn")
                                                .small()
                                                .primary()
                                                .disabled(self.busy)
                                                .label("保存规则")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.submit_form(cx);
                                                })),
                                        ),
                                ),
                        )
                    })
                    .when(self.state.rules.is_empty() && !self.state.loading, |col| {
                        col.child(
                            v_flex()
                                .py_12()
                                .px_6()
                                .rounded_2xl()
                                .bg(sunken)
                                .items_center()
                                .justify_center()
                                .gap_2()
                                .child(lucide(LucideIcon::Clock, 22.0, tertiary))
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(muted)
                                        .child("暂无自动化规则"),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(tertiary)
                                        .child("点击右上角「新建自动化」创建 Gitee 晨报或定时 /ask 巡检。"),
                                ),
                        )
                    })
                    .children(self.state.rules.iter().map(|rule| {
                        let rule_clone = rule.clone();
                        let id_run = rule.id.clone();
                        let id_toggle = rule.id.clone();
                        let id_del = rule.id.clone();
                        let next_enabled = !rule.enabled;

                        v_flex()
                            .p_4()
                            .rounded_xl()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .gap_2()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .child(
                                        h_flex()
                                            .gap_2()
                                            .items_center()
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
                                            )),
                                    )
                                    .child(
                                        h_flex()
                                            .gap_1()
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-run-{}",
                                                    rule.id
                                                )))
                                                .xsmall()
                                                .outline()
                                                .disabled(self.busy || rule.running)
                                                .label("立即运行")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.run_rule_now(id_run.clone(), cx);
                                                })),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-edit-{}",
                                                    rule.id
                                                )))
                                                .xsmall()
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
                                                .xsmall()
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
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "auto-del-{}",
                                                    rule.id
                                                )))
                                                .xsmall()
                                                .ghost()
                                                .label("删除")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.delete_rule(id_del.clone(), cx);
                                                })),
                                            ),
                                    ),
                            )
                            .child(div().text_xs().text_color(muted).child(format!(
                                "{} · {}",
                                rule.action_kind.label(),
                                rule.schedule_summary
                            )))
                            .when_some(rule.last_run.clone(), |card, run| {
                                card.child(div().text_xs().text_color(tertiary).child(format!(
                                    "上次运行 [{} / {}]：{}",
                                    run.trigger, run.status, run.summary
                                )))
                            })
                    })),
            )
    }
}
