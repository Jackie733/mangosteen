//! GPUI Action Modals:
//! - [`TaskDeliveryDialog`]: squash/merge, branch commit, push, PR create/sync, AI suggestion,
//!   worktree sync, clickable PR link, and localized cascade fast-forward results.
//! - [`TaskRewindDialog`]: rewind preview (files/commits/messages affected), mode selector,
//!   execute, and undo durable backup.
//! - [`TaskHandoffDialog`]: handoff (`base` / `current_branch` / `current_state`) to 0%-context task.
//! - [`TaskPromoteDialog`]: General-Workspace promote to target project.

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_protocol::{CascadeSyncStatus, TaskRewindMode};

use crate::state::DesktopAppController;
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, checkbox_row, current_tokens, format_display_path, icon,
    inline_banner, modal_dialog_shell_with_header_action, native_icon_button,
    recessed_segment_item, recessed_segment_track, status_pill,
};

use super::model::{
    DeliveryActionMode, DeliveryDialogForm, DeliveryMergeStrategy, HandoffDialogForm,
    HandoffOriginMode, PromoteDialogForm, PromoteProjectOption, RewindDialogForm,
};

pub type ModalCloseCallback = Arc<dyn Fn(&mut Window, &mut App) + Send + Sync>;

fn cascade_status_label(status: CascadeSyncStatus) -> &'static str {
    match status {
        CascadeSyncStatus::Synced => "已同步",
        CascadeSyncStatus::UpToDate => "已是最新",
        CascadeSyncStatus::Drifted => "存在偏移",
        CascadeSyncStatus::Conflict => "存在冲突",
        CascadeSyncStatus::Error => "同步失败",
    }
}

// ============================================================================
// TaskDeliveryDialog
// ============================================================================

pub struct TaskDeliveryDialog {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: String,
    task_id: String,
    form: DeliveryDialogForm,
    focus_handle: FocusHandle,
    subject_input: Entity<InputState>,
    body_input: Entity<TextareaState>,
    pr_body_input: Entity<TextareaState>,
    pr_base_input: Entity<InputState>,
    syncing_worktree: bool,
    on_close: Option<ModalCloseCallback>,
    _subs: Vec<Subscription>,
    _context_task: Option<Task<()>>,
    _suggest_task: Option<Task<()>>,
    _submit_task: Option<Task<()>>,
    _sync_task: Option<Task<()>>,
}

impl Focusable for TaskDeliveryDialog {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TaskDeliveryDialog {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile_id: Option<String>,
        project_id: String,
        task_id: String,
        mode: DeliveryActionMode,
        on_close: Option<ModalCloseCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let form = DeliveryDialogForm::new(mode);
        let focus_handle = cx.focus_handle();
        let subject_input = cx.new(|cx| InputState::new(window, cx).placeholder("提交 / PR 标题"));
        let body_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(4)
                .placeholder("提交正文（可选）")
        });
        let pr_body_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(5)
                .placeholder("PR 描述正文（可选）")
        });
        let pr_base_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("PR 目标分支，如 main");
            st.set_value("main", window, cx);
            st
        });

        let s1 = cx.subscribe_in(
            &subject_input,
            window,
            |this, st, ev: &InputEvent, _, cx| match ev {
                InputEvent::Change => {
                    this.form.subject = st.read(cx).value().to_string();
                }
                InputEvent::PressEnter { .. } => {
                    this.form.subject = st.read(cx).value().to_string();
                    if !this.form.submitting && !this.form.suggesting && !this.syncing_worktree {
                        this.submit(cx);
                    }
                }
                _ => {}
            },
        );
        let s2 = cx.subscribe_in(&body_input, window, |this, st, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::Change) {
                this.form.body = st.read(cx).value().to_string();
            }
        });
        let s3 = cx.subscribe_in(
            &pr_body_input,
            window,
            |this, st, ev: &InputEvent, _, cx| {
                if matches!(ev, InputEvent::Change) {
                    this.form.pr_body = st.read(cx).value().to_string();
                }
            },
        );
        let s4 = cx.subscribe_in(
            &pr_base_input,
            window,
            |this, st, ev: &InputEvent, _, cx| match ev {
                InputEvent::Change => {
                    this.form.pr_base_branch = st.read(cx).value().to_string();
                }
                InputEvent::PressEnter { .. } => {
                    this.form.pr_base_branch = st.read(cx).value().to_string();
                    if !this.form.submitting && !this.form.suggesting && !this.syncing_worktree {
                        this.submit(cx);
                    }
                }
                _ => {}
            },
        );

        if matches!(
            mode,
            DeliveryActionMode::Merge | DeliveryActionMode::Commit | DeliveryActionMode::Pr
        ) {
            let input_focus = subject_input.read(cx).focus_handle(cx);
            window.focus(&input_focus, cx);
        } else {
            window.focus(&focus_handle, cx);
        }

        let mut dlg = Self {
            controller,
            profile_id,
            project_id,
            task_id,
            form,
            focus_handle,
            subject_input,
            body_input,
            pr_body_input,
            pr_base_input,
            syncing_worktree: false,
            on_close,
            _subs: vec![s1, s2, s3, s4],
            _context_task: None,
            _suggest_task: None,
            _submit_task: None,
            _sync_task: None,
        };
        dlg.load_context(window, cx);
        dlg
    }

    fn load_context(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    let detail = ctrl.get_task_detail(pid.as_deref(), &proj, &tid).await;
                    let diff = ctrl.get_task_diff(pid.as_deref(), &proj, &tid).await.ok();
                    (detail, diff)
                })
                .await;

            let _ = this.update_in(cx, |this, window, cx| {
                if let Ok((Ok(detail), diff_opt)) = res {
                    this.form.apply_task_context(&detail, diff_opt.as_ref());
                    let subj = this.form.subject.clone();
                    let base = this.form.pr_base_branch.clone();
                    this.subject_input
                        .update(cx, |s, cx| s.set_value(subj, window, cx));
                    this.pr_base_input
                        .update(cx, |s, cx| s.set_value(base, window, cx));
                    cx.notify();
                }
            });
        });
        self._context_task = Some(task);
    }

    fn sync_worktree(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.syncing_worktree || self.form.submitting {
            return;
        }
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();

        self.syncing_worktree = true;
        self.form.submit_error = None;
        cx.notify();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move { ctrl.sync_worktree(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update_in(cx, |this, window, cx| {
                this.syncing_worktree = false;
                match res {
                    Ok(_) => {
                        this.form.success_notice = Some("已同步主干最新提交".to_string());
                        this.load_context(window, cx);
                    }
                    Err(err) => {
                        this.form.submit_error = Some(format!("同步主干失败: {err}"));
                    }
                }
                cx.notify();
            });
        });
        self._sync_task = Some(task);
    }

    fn run_ai_suggest(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();

        self.form.suggesting = true;
        self.form.submit_error = None;
        cx.notify();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move { ctrl.deliver_suggest(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update_in(cx, |this, window, cx| {
                this.form.suggesting = false;
                match res {
                    Ok(val) => {
                        this.form.apply_suggestion(&val);
                        let subj = this.form.subject.clone();
                        let body = this.form.body.clone();
                        let pr_body = this.form.pr_body.clone();
                        this.subject_input
                            .update(cx, |s, cx| s.set_value(subj, window, cx));
                        this.body_input
                            .update(cx, |s, cx| s.set_value(body, window, cx));
                        this.pr_body_input
                            .update(cx, |s, cx| s.set_value(pr_body, window, cx));
                    }
                    Err(err) => {
                        this.form.submit_error = Some(format!("AI 生成交付摘要失败: {err}"));
                    }
                }
                cx.notify();
            });
        });
        self._suggest_task = Some(task);
    }

    fn submit(&mut self, cx: &mut Context<Self>) {
        if let Err(err) = self.form.validate() {
            self.form.submit_error = Some(err);
            cx.notify();
            return;
        }
        let mode = self.form.mode;
        let payload = self.form.build_payload();
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();

        self.form.submitting = true;
        self.form.submit_error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    match mode {
                        DeliveryActionMode::Merge => {
                            ctrl.deliver_merge(pid.as_deref(), &proj, &tid, payload)
                                .await
                        }
                        DeliveryActionMode::Commit => {
                            ctrl.deliver_task(pid.as_deref(), &proj, &tid, "commit", payload)
                                .await
                        }
                        DeliveryActionMode::Pr => {
                            ctrl.deliver_pr(pid.as_deref(), &proj, &tid, payload).await
                        }
                        DeliveryActionMode::Push => {
                            ctrl.deliver_push(pid.as_deref(), &proj, &tid).await
                        }
                        DeliveryActionMode::SyncPr => {
                            ctrl.deliver_sync_pr(pid.as_deref(), &proj, &tid).await
                        }
                    }
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.form.submitting = false;
                match res {
                    Ok(val) => {
                        this.form.apply_delivery_response(&val);
                    }
                    Err(err) => {
                        this.form.submit_error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._submit_task = Some(task);
    }

    fn close(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.form.submitting {
            return;
        }
        if let Some(cb) = &self.on_close {
            cb(window, cx);
        }
    }
}

impl Render for TaskDeliveryDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let success_text = p.success.text.to_hsla();
        let warning_text = p.warning.text.to_hsla();
        let danger_text = p.danger.text.to_hsla();

        let mode = self.form.mode;
        let busy = self.form.submitting || self.form.suggesting || self.syncing_worktree;
        let source_branch = self
            .form
            .source_branch
            .as_deref()
            .unwrap_or("worktree")
            .to_string();
        let target_branch = self
            .form
            .target_branch
            .as_deref()
            .unwrap_or("main")
            .to_string();

        let header_close = native_icon_button("delivery-dlg-close", 28.0, false, &tokens)
            .when(!self.form.submitting, |btn| {
                btn.on_click(cx.listener(|this, _, window, cx| {
                    this.close(window, cx);
                }))
            })
            .when(self.form.submitting, |btn| btn.opacity(0.45))
            .child(icon(LucideIcon::X, IconSize::Sm, muted))
            .into_any_element();

        let mode_track = recessed_segment_track(&tokens)
            .w_full()
            .flex_wrap()
            .children(
                [
                    DeliveryActionMode::Merge,
                    DeliveryActionMode::Commit,
                    DeliveryActionMode::Pr,
                    DeliveryActionMode::Push,
                    DeliveryActionMode::SyncPr,
                ]
                .into_iter()
                .enumerate()
                .map(|(ix, m)| {
                    recessed_segment_item(("delivery-mode-tab", ix), m.label(), mode == m, &tokens)
                        .flex_1()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.form.mode = m;
                            this.form.submit_error = None;
                            cx.notify();
                        }))
                }),
            );

        let body = v_flex()
            .id("delivery-dlg-body")
            .w_full()
            .max_h(px(520.0))
            .overflow_y_scroll()
            .p_4()
            .gap_3()
            // Mode switcher track
            .child(mode_track)
            // Branch summary + Sync with main CTA
            .child(
                h_flex()
                    .px_3()
                    .py_2()
                    .gap_2()
                    .rounded(px(r.card))
                    .bg(sunken)
                    .border_1()
                    .border_color(border)
                    .items_center()
                    .justify_between()
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap_1p5()
                            .child(icon(LucideIcon::GitBranch, IconSize::Xs, tertiary))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(fg)
                                    .truncate()
                                    .child(format!("{source_branch} → {target_branch}")),
                            ),
                    )
                    .when(self.form.behind_commits > 0, |row| {
                        row.child(
                            h_flex()
                                .items_center()
                                .gap_1p5()
                                .flex_shrink_0()
                                .child(status_pill(
                                    format!("落后 {} 提交", self.form.behind_commits),
                                    p.warning.soft.to_hsla(),
                                    warning_text,
                                    None,
                                ))
                                .child(
                                    Button::new("delivery-sync-main")
                                        .small()
                                        .outline()
                                        .disabled(busy)
                                        .label(if self.syncing_worktree {
                                            "同步中…"
                                        } else {
                                            "同步主干"
                                        })
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.sync_worktree(window, cx);
                                        })),
                                ),
                        )
                    }),
            )
            // Clickable PR link when available
            .when_some(self.form.pr_url.clone(), |col, pr_url| {
                let open_url = pr_url.clone();
                let pr_label = match self.form.pr_number {
                    Some(num) => format!("关联 PR #{num}"),
                    None => "关联 PR 链接".to_string(),
                };
                col.child(
                    h_flex()
                        .px_3()
                        .py_2()
                        .gap_2()
                        .rounded(px(r.card))
                        .bg(p.info.soft.to_hsla())
                        .border_1()
                        .border_color(border)
                        .items_center()
                        .justify_between()
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(p.info.text.to_hsla())
                                        .child(pr_label),
                                )
                                .child(div().text_xs().text_color(muted).truncate().child(pr_url)),
                        )
                        .child(
                            Button::new("delivery-open-pr-url")
                                .small()
                                .outline()
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_1()
                                        .child(icon(LucideIcon::ExternalLink, IconSize::Xs, fg))
                                        .child("打开 PR"),
                                )
                                .on_click(move |_, _, cx| {
                                    cx.open_url(&open_url);
                                }),
                        ),
                )
            })
            // Dirty target warning
            .when(
                mode == DeliveryActionMode::Merge && self.form.target_worktree_dirty,
                |col| {
                    col.child(inline_banner(
                        InlineBannerTone::Warning,
                        format!(
                            "目标工作区存在 {} 个未提交改动，暂无法直接合入。",
                            self.form.target_worktree_dirty_files
                        ),
                        &tokens,
                    ))
                },
            )
            // Strategy switcher for Merge
            .when(mode == DeliveryActionMode::Merge, |col| {
                col.child(
                    h_flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(div().text_xs().text_color(muted).child("合入策略"))
                        .child(
                            recessed_segment_track(&tokens)
                                .child(
                                    recessed_segment_item(
                                        "delivery-strat-squash",
                                        "Squash Merge",
                                        self.form.strategy == DeliveryMergeStrategy::Squash,
                                        &tokens,
                                    )
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
                                            this.form.strategy = DeliveryMergeStrategy::Squash;
                                            cx.notify();
                                        },
                                    )),
                                )
                                .child(
                                    recessed_segment_item(
                                        "delivery-strat-merge",
                                        "Standard Merge",
                                        self.form.strategy == DeliveryMergeStrategy::Merge,
                                        &tokens,
                                    )
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
                                            this.form.strategy = DeliveryMergeStrategy::Merge;
                                            cx.notify();
                                        },
                                    )),
                                ),
                        ),
                )
            })
            // Inputs for Merge / Commit / PR
            .when(
                matches!(
                    mode,
                    DeliveryActionMode::Merge | DeliveryActionMode::Commit | DeliveryActionMode::Pr
                ),
                |col| {
                    col.child(
                        v_flex()
                            .gap_1()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .child(div().text_xs().text_color(muted).child("标题"))
                                    .child(
                                        Button::new("delivery-ai-suggest")
                                            .small()
                                            .outline()
                                            .disabled(busy)
                                            .label(if self.form.suggesting {
                                                "AI 生成中…"
                                            } else if self.form.suggest_done {
                                                "重新 AI 生成摘要"
                                            } else {
                                                "AI 生成交付摘要"
                                            })
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.run_ai_suggest(window, cx);
                                            })),
                                    ),
                            )
                            .child(Input::new(&self.subject_input)),
                    )
                    .child(
                        v_flex()
                            .gap_1()
                            .child(div().text_xs().text_color(muted).child("提交正文"))
                            .child(Textarea::new(&self.body_input)),
                    )
                },
            )
            .when(mode == DeliveryActionMode::Pr, |col| {
                col.child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child("PR 目标分支"))
                        .child(Input::new(&self.pr_base_input)),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child("PR 描述正文"))
                        .child(Textarea::new(&self.pr_body_input)),
                )
            })
            // Native vector checkboxes
            .when(
                matches!(mode, DeliveryActionMode::Merge | DeliveryActionMode::Commit)
                    && self.form.has_origin_remote,
                |col| {
                    col.child(
                        checkbox_row(
                            "delivery-toggle-push",
                            self.form.push_after_merge,
                            "完成后自动推送到 origin",
                            None,
                            &tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.form.push_after_merge = !this.form.push_after_merge;
                            cx.notify();
                        })),
                    )
                },
            )
            .when(mode == DeliveryActionMode::Commit, |col| {
                col.child(
                    checkbox_row(
                        "delivery-toggle-release-commit",
                        self.form.release_after_commit,
                        "提交后释放本地 Worktree",
                        None,
                        &tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.form.release_after_commit = !this.form.release_after_commit;
                        cx.notify();
                    })),
                )
            })
            .when(mode == DeliveryActionMode::Pr, |col| {
                col.child(
                    checkbox_row(
                        "delivery-toggle-release-pr",
                        self.form.release_after_pr,
                        "推送后释放本地 Worktree",
                        None,
                        &tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.form.release_after_pr = !this.form.release_after_pr;
                        cx.notify();
                    })),
                )
            })
            // Cascade Fast-Forward Results (localized, no Debug formatting)
            .when(!self.form.cascade_results.is_empty(), |col| {
                col.child(
                    v_flex()
                        .p_3()
                        .gap_1p5()
                        .rounded(px(r.card))
                        .bg(sunken)
                        .border_1()
                        .border_color(border)
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(fg)
                                .child("级联快进同步结果"),
                        )
                        .children(self.form.cascade_results.iter().map(|c| {
                            let (pill_bg, pill_fg) = match c.status {
                                CascadeSyncStatus::Synced | CascadeSyncStatus::UpToDate => {
                                    (p.success.soft.to_hsla(), success_text)
                                }
                                CascadeSyncStatus::Drifted => {
                                    (p.warning.soft.to_hsla(), warning_text)
                                }
                                CascadeSyncStatus::Conflict | CascadeSyncStatus::Error => {
                                    (p.danger.soft.to_hsla(), danger_text)
                                }
                            };
                            let status_text = if c.behind_count > 0 {
                                format!(
                                    "{}（落后 {} 提交）",
                                    cascade_status_label(c.status),
                                    c.behind_count
                                )
                            } else {
                                cascade_status_label(c.status).to_string()
                            };
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .text_xs()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_color(fg)
                                        .truncate()
                                        .child(c.task_id.clone()),
                                )
                                .child(status_pill(status_text, pill_bg, pill_fg, None))
                        })),
                )
            })
            .when_some(self.form.submit_error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .when_some(self.form.success_notice.clone(), |col, ok| {
                col.child(inline_banner(InlineBannerTone::Success, ok, &tokens))
            })
            .into_any_element();

        let footer = h_flex()
            .items_center()
            .justify_end()
            .gap_2()
            .child(
                Button::new("delivery-cancel")
                    .ghost()
                    .disabled(self.form.submitting)
                    .label("取消")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.close(window, cx);
                    })),
            )
            .child(
                Button::new("delivery-submit")
                    .primary()
                    .disabled(busy)
                    .label(if self.form.submitting {
                        "执行中…"
                    } else {
                        "确认执行"
                    })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.submit(cx);
                    })),
            )
            .into_any_element();

        modal_dialog_shell_with_header_action(
            "mgs-delivery-modal",
            580.0,
            format!("任务交付 · {}", mode.label()),
            Some(SharedString::from(format!(
                "{source_branch} → {target_branch}"
            ))),
            Some(header_close),
            body,
            Some(footer),
            &tokens,
        )
        .max_h(px(680.0))
        .track_focus(&self.focus_handle)
        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key.as_str() == "escape" {
                cx.stop_propagation();
                this.close(window, cx);
            }
        }))
    }
}

// ============================================================================
// TaskRewindDialog
// ============================================================================

pub struct TaskRewindDialog {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: String,
    task_id: String,
    form: RewindDialogForm,
    focus_handle: FocusHandle,
    on_close: Option<ModalCloseCallback>,
    _task: Option<Task<()>>,
}

impl Focusable for TaskRewindDialog {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TaskRewindDialog {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile_id: Option<String>,
        project_id: String,
        task_id: String,
        message_id: Option<String>,
        on_close: Option<ModalCloseCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let form = RewindDialogForm::for_message(message_id.unwrap_or_default(), "");
        let focus_handle = cx.focus_handle();
        window.focus(&focus_handle, cx);
        let mut dlg = Self {
            controller,
            profile_id,
            project_id,
            task_id,
            form,
            focus_handle,
            on_close,
            _task: None,
        };
        dlg.load_checkpoints_and_preview(cx);
        dlg
    }

    fn load_checkpoints_and_preview(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        self.form.loading = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move { ctrl.get_task_detail(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                match res {
                    Ok(detail) => {
                        this.form.apply_task_messages_json(&detail);
                        if this.form.has_target_message() {
                            this.load_preview(cx);
                            return;
                        }
                        this.form.loading = false;
                    }
                    Err(err) => {
                        this.form.loading = false;
                        if this.form.has_target_message() {
                            this.load_preview(cx);
                            return;
                        }
                        this.form.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn select_checkpoint(&mut self, message_id: &str, cx: &mut Context<Self>) {
        if self.form.select_checkpoint(message_id) {
            self.load_preview(cx);
        }
    }

    fn load_preview(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        let mid = self.form.message_id.clone();
        self.form.loading = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(
                    async move { ctrl.preview_rewind(pid.as_deref(), &proj, &tid, &mid).await },
                )
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.form.loading = false;
                match res {
                    Ok(val) => {
                        if let Err(err) = this.form.apply_preview_json(&val) {
                            this.form.error = Some(err);
                        }
                    }
                    Err(err) => {
                        this.form.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn execute(&mut self, cx: &mut Context<Self>) {
        let req = match self.form.validate_execute() {
            Ok(req) => req,
            Err(err) => {
                self.form.error = Some(err);
                cx.notify();
                return;
            }
        };
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        self.form.submitting = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(
                    async move { ctrl.execute_rewind(pid.as_deref(), &proj, &tid, req).await },
                )
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.form.submitting = false;
                match res {
                    Ok(val) => this.form.record_rewind_result(&val),
                    Err(err) => this.form.error = Some(err),
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn undo_backup(&mut self, cx: &mut Context<Self>) {
        let Some(backup_id) = self
            .form
            .last_backup_id
            .clone()
            .filter(|s| !s.trim().is_empty())
        else {
            self.form.error = Some("当前没有可撤销的回退备份 ID".to_string());
            cx.notify();
            return;
        };
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        self.form.undoing = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.undo_rewind(pid.as_deref(), &proj, &tid, &backup_id)
                        .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.form.undoing = false;
                match res {
                    Ok(_) => this.form.record_undo_complete(),
                    Err(err) => this.form.error = Some(err),
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn close(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.form.submitting || self.form.undoing {
            return;
        }
        if let Some(cb) = &self.on_close {
            cb(window, cx);
        }
    }
}

impl Render for TaskRewindDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let hover_bg = p.accent.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let brand = p.brand.to_hsla();
        let brand_soft = p.brand_soft.to_hsla();

        let mode = self.form.mode;
        let can_restore = self.form.can_restore_code_or_plan();
        let busy = self.form.submitting || self.form.undoing;

        let header_close = native_icon_button("rewind-close", 28.0, false, &tokens)
            .when(!busy, |btn| {
                btn.on_click(cx.listener(|this, _, window, cx| {
                    this.close(window, cx);
                }))
            })
            .when(busy, |btn| btn.opacity(0.45))
            .child(icon(LucideIcon::X, IconSize::Sm, muted))
            .into_any_element();

        let mode_track = recessed_segment_track(&tokens).w_full().children(
            [
                (TaskRewindMode::ConversationAndCode, "对话与代码", true),
                (TaskRewindMode::ConversationOnly, "仅回退对话", true),
                (TaskRewindMode::CodeOnly, "仅恢复代码", can_restore),
            ]
            .into_iter()
            .enumerate()
            .map(|(ix, (m, label, enabled))| {
                recessed_segment_item(("rewind-mode", ix), label, mode == m, &tokens)
                    .flex_1()
                    .when(!enabled, |el| el.opacity(0.45))
                    .when(enabled, |el| {
                        el.on_click(cx.listener(move |this, _, _, cx| {
                            this.form.mode = m;
                            cx.notify();
                        }))
                    })
            }),
        );

        let body = v_flex()
            .id("rewind-dlg-body")
            .w_full()
            .max_h(px(520.0))
            .overflow_y_scroll()
            .p_4()
            .gap_3()
            .when(!self.form.checkpoints.is_empty(), |col| {
                let selected_mid = self.form.message_id.clone();
                col.child(
                    v_flex()
                        .gap_1p5()
                        .child(
                            div()
                                .text_xs()
                                .text_color(muted)
                                .child("选择要回退到的对话节点（最新在前）"),
                        )
                        .child(
                            v_flex()
                                .id("rewind-checkpoint-list")
                                .max_h(px(160.0))
                                .overflow_y_scroll()
                                .gap_1()
                                .children(self.form.checkpoints.iter().enumerate().map(
                                    |(ix, cp)| {
                                        let active = selected_mid == cp.message_id;
                                        let mid = cp.message_id.clone();
                                        let (badge_label, badge_bg, badge_fg) =
                                            if cp.has_git_checkpoint {
                                                (
                                                    "代码+对话",
                                                    p.info.soft.to_hsla(),
                                                    p.info.text.to_hsla(),
                                                )
                                            } else {
                                                ("对话", sunken, muted)
                                            };
                                        h_flex()
                                            .id(("rewind-cp-opt", ix))
                                            .w_full()
                                            .px_2p5()
                                            .py_2()
                                            .gap_2()
                                            .rounded(px(r.card))
                                            .items_center()
                                            .bg(if active { brand_soft } else { sunken })
                                            .border_1()
                                            .border_color(if active { brand } else { border })
                                            .when(!active && !busy, move |el| {
                                                el.hover(move |s| s.bg(hover_bg))
                                            })
                                            .when(busy, |el| el.opacity(0.6))
                                            .when(!busy, |el| {
                                                el.on_click(cx.listener(move |this, _, _, cx| {
                                                    this.select_checkpoint(&mid, cx);
                                                }))
                                            })
                                            .child(status_pill(
                                                badge_label,
                                                badge_bg,
                                                badge_fg,
                                                None,
                                            ))
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .text_xs()
                                                    .font_weight(if active {
                                                        FontWeight::MEDIUM
                                                    } else {
                                                        FontWeight::NORMAL
                                                    })
                                                    .text_color(fg)
                                                    .truncate()
                                                    .child(cp.snippet.clone()),
                                            )
                                    },
                                )),
                        ),
                )
            })
            .when(
                self.form.checkpoints.is_empty()
                    && !self.form.loading
                    && !self.form.has_target_message(),
                |col| {
                    col.child(
                        div()
                            .p_3()
                            .rounded(px(r.card))
                            .bg(sunken)
                            .border_1()
                            .border_color(border)
                            .text_xs()
                            .text_color(muted)
                            .child("当前任务暂无可回退的用户消息节点。"),
                    )
                },
            )
            .when(
                self.form.checkpoints.is_empty() && !self.form.message_snippet.is_empty(),
                |col| {
                    col.child(
                        div()
                            .p_2p5()
                            .rounded(px(r.card))
                            .bg(sunken)
                            .border_1()
                            .border_color(border)
                            .text_xs()
                            .text_color(fg)
                            .child(self.form.message_snippet.clone()),
                    )
                },
            )
            // Mode selector
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("回退模式"))
                    .child(mode_track),
            )
            // Loading indicator
            .when(self.form.loading, |col| {
                col.child(inline_banner(
                    InlineBannerTone::Info,
                    "正在加载检查点与回退影响预览…",
                    &tokens,
                ))
            })
            // Preview box
            .when_some(self.form.preview.clone(), |col, preview| {
                let total_files = preview.affected_files.len();
                col.child(
                    v_flex()
                        .p_3()
                        .gap_2()
                        .rounded(px(r.card))
                        .bg(sunken)
                        .border_1()
                        .border_color(border)
                        .child(
                            h_flex()
                                .gap_3()
                                .flex_wrap()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(fg)
                                .child(format!("将撤回 {} 条消息", preview.messages_to_remove))
                                .child(format!(
                                    "影响 {} 个文件 (+{} -{})",
                                    preview.diff_stats.files_changed,
                                    preview.diff_stats.additions,
                                    preview.diff_stats.deletions
                                )),
                        )
                        .children(preview.affected_files.iter().take(6).map(|f| {
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .text_xs()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_color(fg)
                                        .truncate()
                                        .child(format!("[{}] {}", f.status, f.path)),
                                )
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .text_color(tertiary)
                                        .child(format!("+{} -{}", f.additions, f.deletions)),
                                )
                        }))
                        .when(total_files > 6, |box_| {
                            box_.child(
                                div()
                                    .text_xs()
                                    .text_color(tertiary)
                                    .child(format!("…等共 {total_files} 个文件")),
                            )
                        })
                        .when(preview.has_delivery || preview.has_open_pr, |box_| {
                            box_.child(inline_banner(
                                InlineBannerTone::Warning,
                                "提示：仅回退本地状态，不影响已合入提交或远端 PR",
                                &tokens,
                            ))
                        }),
                )
            })
            .when_some(self.form.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .when_some(self.form.success_notice.clone(), |col, ok| {
                col.child(inline_banner(InlineBannerTone::Success, ok, &tokens))
            })
            .into_any_element();

        let footer = h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap_2()
            .child(
                Button::new("rewind-undo-backup")
                    .outline()
                    .disabled(!self.form.can_undo() || self.form.undoing || self.form.submitting)
                    .label(if self.form.undoing {
                        "恢复备份中…"
                    } else {
                        "撤销上次回退 (恢复备份)"
                    })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.undo_backup(cx);
                    })),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("rewind-cancel")
                            .ghost()
                            .disabled(busy)
                            .label("取消")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.close(window, cx);
                            })),
                    )
                    .child(
                        Button::new("rewind-confirm")
                            .danger()
                            .disabled(
                                self.form.submitting
                                    || self.form.undoing
                                    || self.form.loading
                                    || !self.form.has_target_message()
                                    || self.form.is_task_busy,
                            )
                            .label(if self.form.submitting {
                                "回退中…"
                            } else {
                                "确认回退"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.execute(cx);
                            })),
                    ),
            )
            .into_any_element();

        modal_dialog_shell_with_header_action(
            "mgs-rewind-modal",
            560.0,
            "回退检查点",
            Some(SharedString::from(
                "回退前会自动创建可恢复备份，支持一键撤销",
            )),
            Some(header_close),
            body,
            Some(footer),
            &tokens,
        )
        .max_h(px(680.0))
        .track_focus(&self.focus_handle)
        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key.as_str() == "escape" {
                cx.stop_propagation();
                this.close(window, cx);
            }
        }))
    }
}

// ============================================================================
// TaskHandoffDialog
// ============================================================================

pub struct TaskHandoffDialog {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: String,
    task_id: String,
    form: HandoffDialogForm,
    focus_handle: FocusHandle,
    title_input: Entity<InputState>,
    goal_input: Entity<TextareaState>,
    brief_input: Entity<TextareaState>,
    on_close: Option<ModalCloseCallback>,
    _subs: Vec<Subscription>,
    _task: Option<Task<()>>,
}

impl Focusable for TaskHandoffDialog {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TaskHandoffDialog {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile_id: Option<String>,
        project_id: String,
        task_id: String,
        source_title: String,
        on_close: Option<ModalCloseCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let form = HandoffDialogForm::for_task(&task_id, &source_title);
        let focus_handle = cx.focus_handle();
        let initial_title = form.title.clone();
        let title_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("新任务标题");
            st.set_value(initial_title, window, cx);
            st
        });
        let goal_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(2)
                .placeholder("下一步目标（可选）")
        });
        let brief_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(6)
                .placeholder("交接简报 Markdown…")
        });

        let s1 = cx.subscribe_in(
            &title_input,
            window,
            |this, st, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    this.form.title = st.read(cx).value().to_string();
                }
                InputEvent::PressEnter { .. } => {
                    this.form.title = st.read(cx).value().to_string();
                    if !this.form.submitting && !this.form.loading {
                        this.submit(window, cx);
                    }
                }
                _ => {}
            },
        );
        let s2 = cx.subscribe_in(&goal_input, window, |this, st, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::Change) {
                this.form.goal = st.read(cx).value().to_string();
            }
        });
        let s3 = cx.subscribe_in(&brief_input, window, |this, st, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::Change) {
                this.form.brief_markdown = st.read(cx).value().to_string();
            }
        });

        let title_focus = title_input.read(cx).focus_handle(cx);
        window.focus(&title_focus, cx);

        let mut dlg = Self {
            controller,
            profile_id,
            project_id,
            task_id,
            form,
            focus_handle,
            title_input,
            goal_input,
            brief_input,
            on_close,
            _subs: vec![s1, s2, s3],
            _task: None,
        };
        dlg.load_preview(window, cx);
        dlg
    }

    fn load_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        self.form.loading = true;
        cx.notify();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move { ctrl.preview_handoff(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update_in(cx, |this, window, cx| {
                this.form.loading = false;
                match res {
                    Ok(val) => {
                        this.form.apply_preview_json(&val);
                        let t = this.form.title.clone();
                        let b = this.form.brief_markdown.clone();
                        this.title_input
                            .update(cx, |s, cx| s.set_value(t, window, cx));
                        this.brief_input
                            .update(cx, |s, cx| s.set_value(b, window, cx));
                    }
                    Err(err) => {
                        this.form.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let payload = match self.form.validate_and_build_payload() {
            Ok(p) => p,
            Err(err) => {
                self.form.error = Some(err);
                cx.notify();
                return;
            }
        };
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let proj = self.project_id.clone();
        let tid = self.task_id.clone();
        self.form.submitting = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.execute_handoff(pid.as_deref(), &proj, &tid, payload)
                        .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update_in(cx, |this, window, cx| {
                this.form.submitting = false;
                match res {
                    Ok(_) => {
                        if let Some(cb) = &this.on_close {
                            cb(window, cx);
                        }
                    }
                    Err(err) => {
                        this.form.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn close(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.form.submitting {
            return;
        }
        if let Some(cb) = &self.on_close {
            cb(window, cx);
        }
    }
}

impl Render for TaskHandoffDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let muted = p.text_secondary.to_hsla();

        let origin = self.form.origin_mode;

        let header_close = native_icon_button("handoff-close", 28.0, false, &tokens)
            .when(!self.form.submitting, |btn| {
                btn.on_click(cx.listener(|this, _, window, cx| {
                    this.close(window, cx);
                }))
            })
            .when(self.form.submitting, |btn| btn.opacity(0.45))
            .child(icon(LucideIcon::X, IconSize::Sm, muted))
            .into_any_element();

        let origin_track = recessed_segment_track(&tokens).w_full().children(
            [
                (HandoffOriginMode::Base, true),
                (
                    HandoffOriginMode::CurrentBranch,
                    self.form.is_git_repo && self.form.can_carry_current_branch,
                ),
                (
                    HandoffOriginMode::CurrentState,
                    self.form.is_git_repo && self.form.can_carry_current_state,
                ),
            ]
            .into_iter()
            .enumerate()
            .map(|(ix, (m, enabled))| {
                recessed_segment_item(("handoff-origin", ix), m.label(), origin == m, &tokens)
                    .flex_1()
                    .when(!enabled, |el| el.opacity(0.45))
                    .when(enabled, |el| {
                        el.on_click(cx.listener(move |this, _, _, cx| {
                            let _ = this.form.set_origin_mode(m);
                            cx.notify();
                        }))
                    })
            }),
        );

        let body = v_flex()
            .id("handoff-dlg-body")
            .w_full()
            .max_h(px(520.0))
            .overflow_y_scroll()
            .p_4()
            .gap_3()
            .when(self.form.loading, |col| {
                col.child(inline_banner(
                    InlineBannerTone::Info,
                    "正在生成交接简报与代码起点信息…",
                    &tokens,
                ))
            })
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("新任务标题"))
                    .child(Input::new(&self.title_input)),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("下一步目标"))
                    .child(Textarea::new(&self.goal_input)),
            )
            .child(
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().text_color(muted).child("代码起点"))
                    .child(origin_track),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("交接简报"))
                    .child(Textarea::new(&self.brief_input)),
            )
            .child(
                v_flex()
                    .gap_1()
                    .when(self.form.has_plan, |col| {
                        col.child(
                            checkbox_row(
                                "handoff-copy-plan",
                                self.form.copy_plan,
                                "携带 plan.md",
                                None,
                                &tokens,
                            )
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.form.copy_plan = !this.form.copy_plan;
                                cx.notify();
                            })),
                        )
                    })
                    .child(
                        checkbox_row(
                            "handoff-run-now",
                            self.form.run_immediately,
                            "创建后立即执行",
                            None,
                            &tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.form.run_immediately = !this.form.run_immediately;
                            cx.notify();
                        })),
                    ),
            )
            .when_some(self.form.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .into_any_element();

        let footer = h_flex()
            .items_center()
            .justify_end()
            .gap_2()
            .child(
                Button::new("handoff-cancel")
                    .ghost()
                    .disabled(self.form.submitting)
                    .label("取消")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.close(window, cx);
                    })),
            )
            .child(
                Button::new("handoff-submit")
                    .primary()
                    .disabled(self.form.submitting || self.form.loading)
                    .label(if self.form.submitting {
                        "创建中…"
                    } else {
                        "创建交接任务"
                    })
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.submit(window, cx);
                    })),
            )
            .into_any_element();

        modal_dialog_shell_with_header_action(
            "mgs-handoff-modal",
            580.0,
            "交接至新任务",
            Some(SharedString::from(
                "以全新 0% 上下文延续当前任务进度与交接简报",
            )),
            Some(header_close),
            body,
            Some(footer),
            &tokens,
        )
        .max_h(px(680.0))
        .track_focus(&self.focus_handle)
        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key.as_str() == "escape" {
                cx.stop_propagation();
                this.close(window, cx);
            }
        }))
    }
}

// ============================================================================
// TaskPromoteDialog (General Workspace -> Target Project)
// ============================================================================

pub struct TaskPromoteDialog {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    task_id: String,
    form: PromoteDialogForm,
    focus_handle: FocusHandle,
    title_input: Entity<InputState>,
    prompt_input: Entity<TextareaState>,
    on_close: Option<ModalCloseCallback>,
    _subs: Vec<Subscription>,
    _task: Option<Task<()>>,
}

impl Focusable for TaskPromoteDialog {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TaskPromoteDialog {
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile_id: Option<String>,
        task_id: String,
        source_title: String,
        on_close: Option<ModalCloseCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let workspace = controller.workspace_snapshot();
        let projects: Vec<PromoteProjectOption> = workspace
            .sources
            .iter()
            .filter(|s| s.status == mgs_client::registry::ConnectionStatus::Online && !s.stale)
            .flat_map(|s| s.projects.iter())
            .filter(|p| !p.is_general)
            .map(|p| PromoteProjectOption {
                id: p.id.clone(),
                name: p.name.clone(),
                root: p.root.clone(),
                is_git_repo: p.is_git_repo,
                node_id: Some(p.profile_id.clone()),
                node_name: Some(p.profile_name.clone()),
                online: p.online,
            })
            .collect();

        let form = PromoteDialogForm::for_task(&task_id, &source_title, projects);
        let focus_handle = cx.focus_handle();
        let initial_title = form.title.clone();
        let title_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("目标项目中的任务标题");
            st.set_value(initial_title, window, cx);
            st
        });
        let prompt_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(2)
                .placeholder("转入后的首条指令（可选）")
        });

        let s1 = cx.subscribe_in(
            &title_input,
            window,
            |this, st, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    this.form.title = st.read(cx).value().to_string();
                }
                InputEvent::PressEnter { .. } => {
                    this.form.title = st.read(cx).value().to_string();
                    if !this.form.submitting && this.form.selected_project().is_some() {
                        this.submit(window, cx);
                    }
                }
                _ => {}
            },
        );
        let s2 = cx.subscribe_in(&prompt_input, window, |this, st, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::Change) {
                this.form.initial_prompt = st.read(cx).value().to_string();
            }
        });

        let title_focus = title_input.read(cx).focus_handle(cx);
        window.focus(&title_focus, cx);

        Self {
            controller,
            profile_id,
            task_id,
            form,
            focus_handle,
            title_input,
            prompt_input,
            on_close,
            _subs: vec![s1, s2],
            _task: None,
        }
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let payload = match self.form.validate_and_build_payload() {
            Ok(p) => p,
            Err(err) => {
                self.form.error = Some(err);
                cx.notify();
                return;
            }
        };
        let target_project = self.form.selected_project().cloned();
        let target_profile_id = target_project
            .as_ref()
            .and_then(|p| p.node_id.clone())
            .or_else(|| self.profile_id.clone());
        let target_project_id = self.form.target_project_id.clone().unwrap_or_default();
        let target_project_name = target_project
            .as_ref()
            .map(|p| p.name.clone())
            .unwrap_or_else(|| target_project_id.clone());

        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        let tid = self.task_id.clone();
        self.form.submitting = true;
        self.form.error = None;
        cx.notify();

        let task = cx.spawn_in(window, async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let res = controller
                .local_hub()
                .run_on_hub(async move {
                    ctrl.promote_general_task_across_devices(
                        pid.as_deref(),
                        &tid,
                        target_profile_id.as_deref(),
                        &target_project_id,
                        &target_project_name,
                        payload,
                    )
                    .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update_in(cx, |this, window, cx| {
                this.form.submitting = false;
                match res {
                    Ok(_) => {
                        if let Some(cb) = &this.on_close {
                            cb(window, cx);
                        }
                    }
                    Err(err) => {
                        this.form.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._task = Some(task);
    }

    fn close(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.form.submitting {
            return;
        }
        if let Some(cb) = &self.on_close {
            cb(window, cx);
        }
    }
}

impl Render for TaskPromoteDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let hover_bg = p.accent.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let brand = p.brand.to_hsla();
        let brand_soft = p.brand_soft.to_hsla();

        let selected_id = self.form.target_project_id.clone();
        let close_source_blocked = self.form.close_source_blocked_reason();

        let header_close = native_icon_button("promote-close", 28.0, false, &tokens)
            .when(!self.form.submitting, |btn| {
                btn.on_click(cx.listener(|this, _, window, cx| {
                    this.close(window, cx);
                }))
            })
            .when(self.form.submitting, |btn| btn.opacity(0.45))
            .child(icon(LucideIcon::X, IconSize::Sm, muted))
            .into_any_element();

        let body = v_flex()
            .id("promote-dlg-body")
            .w_full()
            .max_h(px(520.0))
            .overflow_y_scroll()
            .p_4()
            .gap_3()
            .child(
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().text_color(muted).child("选择目标项目"))
                    .child(if self.form.projects.is_empty() {
                        div()
                            .p_3()
                            .rounded(px(r.card))
                            .bg(sunken)
                            .border_1()
                            .border_color(border)
                            .text_xs()
                            .text_color(muted)
                            .child("暂无可转入的项目，请先在侧边栏添加本地或远端项目。")
                            .into_any_element()
                    } else {
                        v_flex()
                            .id("promote-proj-list")
                            .max_h(px(180.0))
                            .overflow_y_scroll()
                            .gap_1p5()
                            .children(self.form.projects.iter().enumerate().map(|(ix, proj)| {
                                let active = selected_id.as_deref() == Some(proj.id.as_str());
                                let pid = proj.id.clone();
                                let display_path = format_display_path(&proj.root);
                                let node_label = proj
                                    .node_name
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(ToString::to_string);
                                v_flex()
                                    .id(("promote-proj-opt", ix))
                                    .w_full()
                                    .px_3()
                                    .py_2()
                                    .gap_0p5()
                                    .rounded(px(r.card))
                                    .bg(if active { brand_soft } else { sunken })
                                    .border_1()
                                    .border_color(if active { brand } else { border })
                                    .when(!proj.online, |el| el.opacity(0.5))
                                    .when(proj.online && !active, move |el| {
                                        el.hover(move |s| s.bg(hover_bg))
                                    })
                                    .when(proj.online, |el| {
                                        el.on_click(cx.listener(move |this, _, _, cx| {
                                            this.form.select_project(&pid);
                                            cx.notify();
                                        }))
                                    })
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .justify_between()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .text_xs()
                                                    .font_weight(if active {
                                                        FontWeight::SEMIBOLD
                                                    } else {
                                                        FontWeight::MEDIUM
                                                    })
                                                    .text_color(fg)
                                                    .truncate()
                                                    .child(proj.name.clone()),
                                            )
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap_1()
                                                    .flex_shrink_0()
                                                    .when_some(node_label, |row, node| {
                                                        row.child(status_pill(
                                                            node,
                                                            p.surface_paper.to_hsla(),
                                                            muted,
                                                            None,
                                                        ))
                                                    })
                                                    .when(!proj.online, |row| {
                                                        row.child(status_pill(
                                                            "离线",
                                                            p.warning.soft.to_hsla(),
                                                            p.warning.text.to_hsla(),
                                                            None,
                                                        ))
                                                    }),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(tertiary)
                                            .truncate()
                                            .child(display_path),
                                    )
                            }))
                            .into_any_element()
                    }),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("任务标题"))
                    .child(Input::new(&self.title_input)),
            )
            .child(
                v_flex()
                    .gap_1()
                    .when(
                        self.form.selected_project().is_some_and(|p| p.is_git_repo),
                        |col| {
                            col.child(
                                checkbox_row(
                                    "promote-wt-toggle",
                                    self.form.use_worktree,
                                    "独立 Git Worktree",
                                    None,
                                    &tokens,
                                )
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.form.use_worktree = !this.form.use_worktree;
                                        cx.notify();
                                    },
                                )),
                            )
                        },
                    )
                    .when(!self.form.source_closed, |col| {
                        let is_blocked = close_source_blocked.is_some();
                        col.child(
                            checkbox_row(
                                "promote-close-src-toggle",
                                self.form.effective_close_source(),
                                "转入后关闭原会话",
                                close_source_blocked.map(SharedString::from),
                                &tokens,
                            )
                            .when(is_blocked, |el| el.opacity(0.55))
                            .when(!is_blocked, |el| {
                                el.on_click(cx.listener(|this, _, _, cx| {
                                    this.form.close_source = !this.form.close_source;
                                    cx.notify();
                                }))
                            }),
                        )
                    }),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(div().text_xs().text_color(muted).child("首条指令（可选）"))
                    .child(Textarea::new(&self.prompt_input)),
            )
            .when_some(self.form.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .into_any_element();

        let footer = h_flex()
            .items_center()
            .justify_end()
            .gap_2()
            .child(
                Button::new("promote-cancel")
                    .ghost()
                    .disabled(self.form.submitting)
                    .label("取消")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.close(window, cx);
                    })),
            )
            .child(
                Button::new("promote-submit")
                    .primary()
                    .disabled(self.form.submitting || self.form.selected_project().is_none())
                    .label(if self.form.submitting {
                        "转入中…"
                    } else {
                        "确认转入项目"
                    })
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.submit(window, cx);
                    })),
            )
            .into_any_element();

        modal_dialog_shell_with_header_action(
            "mgs-promote-modal",
            560.0,
            "转入代码项目",
            Some(SharedString::from(
                "将通用工作区会话上下文迁移到指定代码仓库继续推进",
            )),
            Some(header_close),
            body,
            Some(footer),
            &tokens,
        )
        .max_h(px(680.0))
        .track_focus(&self.focus_handle)
        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key.as_str() == "escape" {
                cx.stop_propagation();
                this.close(window, cx);
            }
        }))
    }
}
