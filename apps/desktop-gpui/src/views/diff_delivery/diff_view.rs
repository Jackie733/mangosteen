//! GPUI `TaskDiffView` powered by `gpui-kit` `Diff` + `DiffState` + `DiffAnnotation`.
//!
//! Features:
//! - Split / Unified toggle (`DiffMode::Split` / `DiffMode::Unified`)
//! - Filterable file tree with collapse/expand per file + Collapse All / Expand All
//! - Scope switcher (`BaselineRelative`, `WorkingTree`, or individual commit)
//! - Live refresh backed by `DesktopAppController::get_task_diff`
//! - Interactive inline review comment threads (add / edit / delete per file:line)
//! - "Send review comments to agent" compiling comments into a prompt via `DesktopAppController`

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{
    Diff, DiffAnnotation, DiffFile, DiffHoverHighlight, DiffHunkSeparator, DiffLinePosition,
    DiffMode, DiffSide, DiffState,
};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::state::{DesktopAppController, SendTurnRequest};
use crate::theme::ui_kit::{current_tokens, lucide};

use super::model::{
    DiffLineKind, DiffScope, DiffViewMode, TaskDiffViewModel, format_diff_comments_prompt,
};

#[derive(Clone)]
struct ActiveCommentDraft {
    id: String,
    file_path: String,
    line: u32,
    is_old_side: bool,
    editing_existing: bool,
    input: Entity<InputState>,
}

pub struct TaskDiffView {
    controller: Arc<DesktopAppController>,
    profile_id: Option<String>,
    project_id: Option<String>,
    task_id: Option<String>,
    model: TaskDiffViewModel,
    diff_state: Entity<DiffState>,
    file_filter_input: Entity<InputState>,
    file_tree_open: bool,
    drafts: HashMap<String, ActiveCommentDraft>,
    next_draft_seq: usize,
    parse_error: Option<String>,
    status_notice: Option<String>,
    _filter_sub: Subscription,
    _load_task: Option<Task<()>>,
    _send_task: Option<Task<()>>,
}

impl TaskDiffView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let diff_state =
            cx.new(|cx| DiffState::new(Vec::<DiffFile>::new(), cx).with_mode(DiffMode::Split));
        let file_filter_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("过滤变更文件…"));

        let filter_sub = cx.subscribe_in(
            &file_filter_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    this.model.file_filter = state.read(cx).value().to_string();
                    cx.notify();
                }
            },
        );

        let mut view = Self {
            controller,
            profile_id: None,
            project_id: None,
            task_id: None,
            model: TaskDiffViewModel::new(),
            diff_state,
            file_filter_input,
            file_tree_open: true,
            drafts: HashMap::new(),
            next_draft_seq: 1,
            parse_error: None,
            status_notice: None,
            _filter_sub: filter_sub,
            _load_task: None,
            _send_task: None,
        };
        view.sync_from_navigation(cx);
        view
    }

    /// Synchronizes target `(profile_id, project_id, task_id)` from `DesktopAppController`
    /// and triggers a fresh diff load whenever the selected task changes.
    pub fn sync_from_navigation(&mut self, cx: &mut Context<Self>) {
        let snap = self.controller.ui_snapshot();
        let next_profile = snap.navigation.selected_profile_id;
        let next_project = snap.navigation.selected_project_id;
        let next_task = snap.navigation.selected_task_id;

        if self.profile_id == next_profile
            && self.project_id == next_project
            && self.task_id == next_task
        {
            if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
                let remote = self.controller.list_diff_comments(
                    self.profile_id.as_deref(),
                    project_id,
                    task_id,
                );
                self.model.sync_comments_from_controller(&remote);
            }
            return;
        }

        self.profile_id = next_profile;
        self.project_id = next_project;
        self.task_id = next_task;
        self.drafts.clear();
        self.model = TaskDiffViewModel::new();
        self.parse_error = None;
        self.status_notice = None;
        self.diff_state
            .update(cx, |state, cx| state.set_files(Vec::<DiffFile>::new(), cx));

        if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
            let remote =
                self.controller
                    .list_diff_comments(self.profile_id.as_deref(), project_id, task_id);
            self.model.sync_comments_from_controller(&remote);
            self.refresh(cx);
        } else {
            cx.notify();
        }
    }

    #[must_use]
    pub fn model(&self) -> &TaskDiffViewModel {
        &self.model
    }

    /// Triggers an asynchronous diff fetch for the currently selected task.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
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
                .run_on_hub(async move { ctrl.get_task_diff(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                if this.project_id.as_deref() != Some(project_id.as_str())
                    || this.task_id.as_deref() != Some(task_id.as_str())
                {
                    return;
                }
                match res {
                    Ok(val) => {
                        this.model.apply_diff_response(&val);
                        this.rebuild_diff_files(cx);
                    }
                    Err(err) => {
                        this.model.loading = false;
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._load_task = Some(task);
    }

    fn rebuild_diff_files(&mut self, cx: &mut Context<Self>) {
        let raw_patch = self.model.active_patch_text();
        if raw_patch.trim().is_empty() {
            self.parse_error = None;
            self.diff_state
                .update(cx, |state, cx| state.set_files(Vec::<DiffFile>::new(), cx));
            return;
        }
        match DiffFile::parse(raw_patch) {
            Ok(files) => {
                self.parse_error = None;
                self.diff_state
                    .update(cx, |state, cx| state.set_files(files, cx));
            }
            Err(err) => {
                self.parse_error = Some(format!("Diff 解析失败: {err}"));
                self.diff_state
                    .update(cx, |state, cx| state.set_files(Vec::<DiffFile>::new(), cx));
            }
        }
    }

    fn toggle_mode(&mut self, cx: &mut Context<Self>) {
        let next = self.model.toggle_view_mode();
        let gpui_mode = match next {
            DiffViewMode::Split => DiffMode::Split,
            DiffViewMode::Unified => DiffMode::Unified,
        };
        self.diff_state
            .update(cx, |state, cx| state.set_mode(gpui_mode, cx));
        cx.notify();
    }

    fn open_new_comment_draft(
        &mut self,
        position: DiffLinePosition,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = format!("draft-{}", self.next_draft_seq);
        self.next_draft_seq += 1;
        let path = position.path().to_string();
        let line = position.line() as u32;
        let is_old_side = matches!(position.side(), DiffSide::Original);
        let input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(format!("在 {path}:{line} 添加行内审查批注…"))
        });
        self.drafts.insert(
            id.clone(),
            ActiveCommentDraft {
                id,
                file_path: path,
                line,
                is_old_side,
                editing_existing: false,
                input,
            },
        );
        cx.notify();
    }

    fn start_edit_comment(
        &mut self,
        comment_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(existing) = self
            .model
            .comments
            .iter()
            .find(|c| c.id == comment_id)
            .cloned()
        else {
            return;
        };
        let initial_body = existing.body.clone();
        let input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("编辑行内审查批注…");
            st.set_value(initial_body, window, cx);
            st
        });
        let existing_line = existing.effective_line();
        let existing_is_old = existing.is_old_side();
        self.model.editing_comment_id = Some(existing.id.clone());
        self.drafts.insert(
            existing.id.clone(),
            ActiveCommentDraft {
                id: existing.id,
                file_path: existing.file_path,
                line: existing_line,
                is_old_side: existing_is_old,
                editing_existing: true,
                input,
            },
        );
        cx.notify();
    }

    fn save_draft(&mut self, draft_id: &str, cx: &mut Context<Self>) {
        let Some(draft) = self.drafts.get(draft_id).cloned() else {
            return;
        };
        let body = draft.input.read(cx).value().trim().to_string();
        if body.is_empty() {
            return;
        }
        let side_str = if draft.is_old_side { "old" } else { "new" };
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        if draft.editing_existing {
            let _ = self.model.edit_comment(&draft.id, &body);
            if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
                self.controller.remove_diff_comment(
                    self.profile_id.as_deref(),
                    project_id,
                    task_id,
                    &draft.id,
                );
                let saved = self.controller.add_diff_comment(
                    self.profile_id.as_deref(),
                    project_id,
                    task_id,
                    draft.file_path.clone(),
                    draft.line,
                    side_str,
                    body,
                );
                if let Some(item) = self.model.comments.iter_mut().find(|c| c.id == draft.id) {
                    item.id = saved.id;
                    item.created_at = saved.created_at;
                }
            }
        } else {
            let controller_id =
                if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
                    let added = self.controller.add_diff_comment(
                        self.profile_id.as_deref(),
                        project_id,
                        task_id,
                        draft.file_path.clone(),
                        draft.line,
                        side_str,
                        body.clone(),
                    );
                    Some(added.id)
                } else {
                    None
                };

            let (line, old_line, kind) = if draft.is_old_side {
                (None, Some(draft.line), DiffLineKind::Delete)
            } else {
                (Some(draft.line), None, DiffLineKind::Add)
            };
            let _ = self.model.add_comment(
                controller_id,
                draft.file_path,
                line,
                old_line,
                kind,
                String::new(),
                body,
                now_ms,
            );
        }

        self.drafts.remove(draft_id);
        cx.notify();
    }

    fn cancel_draft(&mut self, draft_id: &str, cx: &mut Context<Self>) {
        self.drafts.remove(draft_id);
        if self.model.editing_comment_id.as_deref() == Some(draft_id) {
            self.model.editing_comment_id = None;
        }
        cx.notify();
    }

    fn delete_comment(&mut self, comment_id: &str, cx: &mut Context<Self>) {
        self.drafts.remove(comment_id);
        self.model.delete_comment(comment_id);
        if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
            self.controller.remove_diff_comment(
                self.profile_id.as_deref(),
                project_id,
                task_id,
                comment_id,
            );
        }
        cx.notify();
    }

    fn clear_all_comments(&mut self, cx: &mut Context<Self>) {
        self.drafts.clear();
        self.model.clear_comments();
        if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
            self.controller
                .clear_diff_comments(self.profile_id.as_deref(), project_id, task_id);
        }
        cx.notify();
    }

    fn send_comments_to_agent(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        let prompt = format_diff_comments_prompt(&self.model.comments);
        if prompt.is_empty() {
            return;
        }
        let comments_wire = self
            .model
            .comments
            .iter()
            .map(|c| c.to_controller_comment())
            .collect();
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);

        self.model.sending_comments = true;
        self.status_notice = Some("正在将审查批注发送给 Agent…".to_string());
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
                            diff_comments: Some(comments_wire),
                            ..Default::default()
                        },
                    )
                    .await
                })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                this.model.sending_comments = false;
                match res {
                    Ok(_) => {
                        this.clear_all_comments(cx);
                        this.status_notice = Some("已发送审查批注给 Agent 处理".to_string());
                    }
                    Err(err) => {
                        this.status_notice = Some(format!("发送失败: {err}"));
                    }
                }
                cx.notify();
            });
        });
        self._send_task = Some(task);
    }
}

impl Render for TaskDiffView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let paper = p.surface_paper.to_hsla();
        let pill_active_bg = if is_dark {
            p.surface_raised.to_hsla()
        } else {
            p.surface_paper.to_hsla()
        };
        let accent = p.accent.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let fg = p.text_primary.to_hsla();
        let green = p.success.text.to_hsla();
        let red = p.danger.text.to_hsla();
        let primary = p.brand.to_hsla();

        let entity = cx.entity().clone();
        let entity_for_add = entity.clone();
        let entity_for_render = entity.clone();

        // Build DiffAnnotations from both saved comments and active inline drafts.
        let mut annotations: Vec<DiffAnnotation> = Vec::new();
        for c in &self.model.comments {
            let side = if c.is_old_side() {
                DiffSide::Original
            } else {
                DiffSide::Modified
            };
            annotations.push(
                DiffAnnotation::line(
                    SharedString::from(c.id.clone()),
                    DiffLinePosition::new(c.file_path.clone(), side, c.effective_line() as usize),
                )
                .full_width(),
            );
        }
        for draft in self.drafts.values() {
            if draft.editing_existing {
                continue;
            }
            let side = if draft.is_old_side {
                DiffSide::Original
            } else {
                DiffSide::Modified
            };
            annotations.push(
                DiffAnnotation::line(
                    SharedString::from(draft.id.clone()),
                    DiffLinePosition::new(draft.file_path.clone(), side, draft.line as usize),
                )
                .full_width(),
            );
        }

        let comments_snapshot = self.model.comments.clone();
        let drafts_snapshot = self.drafts.clone();
        let filtered_files: Vec<(String, String, u64, u64, bool)> = self
            .model
            .filtered_files()
            .into_iter()
            .map(|f| {
                (
                    f.path.clone(),
                    f.status.clone(),
                    f.additions.unwrap_or(0),
                    f.deletions.unwrap_or(0),
                    self.diff_state.read(cx).is_file_collapsed(&f.path),
                )
            })
            .collect();
        let commits_preview: Vec<(String, String, String)> = self
            .model
            .commits
            .iter()
            .take(4)
            .map(|c| (c.hash.clone(), c.short_hash.clone(), c.subject.clone()))
            .collect();

        let current_scope = self.model.scope.clone();
        let comment_count = self.model.comments.len();
        let has_files = !self.model.files.is_empty();

        v_flex()
            .size_full()
            .min_h_0()
            .bg(paper)
            // Calm Single-Row Diff Toolbar: Recessed Scope Pills + Stats + Icon Utilities
            .child(
                h_flex()
                    .w_full()
                    .min_h(px(40.0))
                    .px_3()
                    .py_1p5()
                    .bg(paper)
                    .border_b_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .flex_wrap()
                            .child(
                                h_flex()
                                    .p_0p5()
                                    .gap_0p5()
                                    .rounded_md()
                                    .bg(sunken)
                                    .items_center()
                                    .child(
                                        div()
                                            .id("diff-scope-baseline")
                                            .cursor_pointer()
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(5.0))
                                            .text_xs()
                                            .font_weight(if matches!(
                                                current_scope,
                                                DiffScope::BaselineRelative
                                            ) {
                                                FontWeight::MEDIUM
                                            } else {
                                                FontWeight::NORMAL
                                            })
                                            .bg(if matches!(
                                                current_scope,
                                                DiffScope::BaselineRelative
                                            ) {
                                                pill_active_bg
                                            } else {
                                                gpui_kit::transparent_black()
                                            })
                                            .text_color(if matches!(
                                                current_scope,
                                                DiffScope::BaselineRelative
                                            ) {
                                                fg
                                            } else {
                                                tertiary
                                            })
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.model.set_scope(DiffScope::BaselineRelative);
                                                this.refresh(cx);
                                            }))
                                            .child("基线"),
                                    )
                                    .child(
                                        div()
                                            .id("diff-scope-working-tree")
                                            .cursor_pointer()
                                            .px_2()
                                            .py_0p5()
                                            .rounded(px(5.0))
                                            .text_xs()
                                            .font_weight(if matches!(
                                                current_scope,
                                                DiffScope::WorkingTree
                                            ) {
                                                FontWeight::MEDIUM
                                            } else {
                                                FontWeight::NORMAL
                                            })
                                            .bg(if matches!(
                                                current_scope,
                                                DiffScope::WorkingTree
                                            ) {
                                                pill_active_bg
                                            } else {
                                                gpui_kit::transparent_black()
                                            })
                                            .text_color(if matches!(
                                                current_scope,
                                                DiffScope::WorkingTree
                                            ) {
                                                fg
                                            } else {
                                                tertiary
                                            })
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.model.set_scope(DiffScope::WorkingTree);
                                                this.refresh(cx);
                                            }))
                                            .child("工作区"),
                                    )
                                    .children(commits_preview.into_iter().enumerate().map(
                                        |(idx, (hash, short_hash, subject))| {
                                            let active = matches!(
                                                &current_scope,
                                                DiffScope::Commit { hash: h, .. } if h == &hash
                                            );
                                            let h_click = hash.clone();
                                            let sh_click = short_hash.clone();
                                            let subj_click = subject.clone();
                                            div()
                                                .id(("diff-scope-commit", idx))
                                                .cursor_pointer()
                                                .px_1p5()
                                                .py_0p5()
                                                .rounded(px(5.0))
                                                .text_xs()
                                                .bg(if active {
                                                    pill_active_bg
                                                } else {
                                                    gpui_kit::transparent_black()
                                                })
                                                .text_color(if active { fg } else { tertiary })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.model.set_scope(DiffScope::Commit {
                                                        hash: h_click.clone(),
                                                        short_hash: sh_click.clone(),
                                                        subject: subj_click.clone(),
                                                    });
                                                    this.refresh(cx);
                                                }))
                                                .child(short_hash)
                                        },
                                    )),
                            )
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .text_xs()
                                    .text_color(tertiary)
                                    .child(format!("{} 文件", self.model.stats.files_changed))
                                    .when(self.model.stats.additions > 0, |r| {
                                        r.child(
                                            div()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(green)
                                                .child(format!("+{}", self.model.stats.additions)),
                                        )
                                    })
                                    .when(self.model.stats.deletions > 0, |r| {
                                        r.child(
                                            div()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(red)
                                                .child(format!("−{}", self.model.stats.deletions)),
                                        )
                                    }),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_0p5()
                            .child(
                                div()
                                    .id("diff-toggle-tree")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(26.0))
                                    .rounded_md()
                                    .bg(if self.file_tree_open {
                                        accent
                                    } else {
                                        gpui_kit::transparent_black()
                                    })
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.file_tree_open = !this.file_tree_open;
                                        cx.notify();
                                    }))
                                    .child(lucide(
                                        LucideIcon::PanelLeft,
                                        14.0,
                                        if self.file_tree_open {
                                            p.brand_text.to_hsla()
                                        } else {
                                            muted
                                        },
                                    )),
                            )
                            .child(
                                h_flex()
                                    .id("diff-toggle-mode")
                                    .cursor_pointer()
                                    .h(px(26.0))
                                    .px_2()
                                    .gap_1()
                                    .rounded_md()
                                    .items_center()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_mode(cx);
                                    }))
                                    .child(lucide(LucideIcon::Columns2, 13.5, muted))
                                    .child(
                                        div().text_xs().text_color(muted).child(
                                            match self.model.view_mode {
                                                DiffViewMode::Split => "分栏",
                                                DiffViewMode::Unified => "统一",
                                            },
                                        ),
                                    ),
                            )
                            .child(
                                div()
                                    .id("diff-collapse-all")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(26.0))
                                    .rounded_md()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.model.collapse_all();
                                        this.diff_state.update(cx, |s, cx| {
                                            s.set_all_files_collapsed(true, cx);
                                        });
                                        cx.notify();
                                    }))
                                    .child(lucide(LucideIcon::ChevronsDownUp, 13.5, muted)),
                            )
                            .child(
                                div()
                                    .id("diff-expand-all")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(26.0))
                                    .rounded_md()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.model.expand_all();
                                        this.diff_state.update(cx, |s, cx| {
                                            s.set_all_files_collapsed(false, cx);
                                        });
                                        cx.notify();
                                    }))
                                    .child(lucide(LucideIcon::ChevronsUpDown, 13.5, muted)),
                            )
                            .child(
                                div()
                                    .id("diff-add-top-comment")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(26.0))
                                    .rounded_md()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let pos = this
                                            .diff_state
                                            .read(cx)
                                            .top_visible_line(DiffSide::Modified)
                                            .or_else(|| {
                                                this.model.files.first().map(|f| {
                                                    DiffLinePosition::new(
                                                        f.path.clone(),
                                                        DiffSide::Modified,
                                                        1,
                                                    )
                                                })
                                            });
                                        if let Some(pos) = pos {
                                            this.open_new_comment_draft(pos, window, cx);
                                        }
                                    }))
                                    .child(lucide(LucideIcon::MessageSquarePlus, 13.5, muted)),
                            )
                            .child(
                                div()
                                    .id("diff-live-refresh")
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .size(px(26.0))
                                    .rounded_md()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.refresh(cx);
                                    }))
                                    .child(lucide(LucideIcon::RefreshCw, 13.5, muted)),
                            ),
                    ),
            )
            // Inline Review Comments Batch Action Bar
            .when(comment_count > 0 || self.status_notice.is_some(), |col| {
                col.child(
                    h_flex()
                        .w_full()
                        .px_3()
                        .py_1p5()
                        .bg(sunken)
                        .border_b_1()
                        .border_color(border)
                        .justify_between()
                        .items_center()
                        .gap_2()
                        .child(
                            div().text_xs().text_color(fg).child(
                                self.status_notice.clone().unwrap_or_else(|| {
                                    format!("已添加 {comment_count} 条行内 Diff 审查批注")
                                }),
                            ),
                        )
                        .when(comment_count > 0, |row| {
                            row.child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .child(
                                        Button::new("diff-comments-clear")
                                            .xsmall()
                                            .ghost()
                                            .label("清空")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.clear_all_comments(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("diff-comments-send")
                                            .xsmall()
                                            .primary()
                                            .disabled(self.model.sending_comments)
                                            .label(if self.model.sending_comments {
                                                "发送中…"
                                            } else {
                                                "发送审查批注给 Agent"
                                            })
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.send_comments_to_agent(cx);
                                            })),
                                    ),
                            )
                        }),
                )
            })
            // Error Banner (network or diff parse)
            .when_some(
                self.model
                    .error
                    .clone()
                    .or_else(|| self.parse_error.clone()),
                |col, err| {
                    col.child(
                        div()
                            .w_full()
                            .px_3()
                            .py_2()
                            .bg(sunken)
                            .border_b_1()
                            .border_color(border)
                            .text_xs()
                            .text_color(red)
                            .child(err),
                    )
                },
            )
            // Body: Collapsible File Tree + Virtualized GPUI Diff Surface
            .child(
                h_flex()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .when(self.file_tree_open && has_files, |row| {
                        row.child(
                            v_flex()
                                .w(px(210.0))
                                .h_full()
                                .border_r_1()
                                .border_color(border)
                                .bg(sunken)
                                .child(div().p_2().child(Input::new(&self.file_filter_input)))
                                .child(
                                    v_flex()
                                        .id("mgs-diff-file-tree")
                                        .flex_1()
                                        .overflow_y_scroll()
                                        .px_1()
                                        .pb_2()
                                        .gap_0p5()
                                        .children(filtered_files.into_iter().enumerate().map(
                                            |(ix, (path, status, adds, dels, collapsed))| {
                                                let is_sel = self.model.selected_file.as_deref()
                                                    == Some(path.as_str());
                                                let short_name = path
                                                    .rsplit('/')
                                                    .next()
                                                    .unwrap_or(&path)
                                                    .to_string();
                                                let jump_path = path.clone();
                                                let fold_path = path.clone();

                                                h_flex()
                                                    .w_full()
                                                    .items_center()
                                                    .justify_between()
                                                    .gap_1()
                                                    .px_1p5()
                                                    .py_1()
                                                    .rounded_sm()
                                                    .border_1()
                                                    .border_color(if is_sel {
                                                        primary
                                                    } else {
                                                        transparent_black()
                                                    })
                                                    .child(
                                                        Button::new(("diff-tree-jump", ix))
                                                            .xsmall()
                                                            .ghost()
                                                            .label(format!(
                                                                "[{status}] {short_name}"
                                                            ))
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.model.selected_file =
                                                                        Some(jump_path.clone());
                                                                    this.diff_state.update(
                                                                        cx,
                                                                        |s, cx| {
                                                                            s.set_file_collapsed(
                                                                                &jump_path,
                                                                                false,
                                                                                cx,
                                                                            );
                                                                            s.scroll_to_file(
                                                                                &jump_path,
                                                                                cx,
                                                                            );
                                                                        },
                                                                    );
                                                                    cx.notify();
                                                                },
                                                            )),
                                                    )
                                                    .child(
                                                        h_flex()
                                                            .items_center()
                                                            .gap_1()
                                                            .text_xs()
                                                            .when(adds > 0, |r| {
                                                                r.child(
                                                                    div()
                                                                        .text_color(green)
                                                                        .child(format!("+{adds}")),
                                                                )
                                                            })
                                                            .when(dels > 0, |r| {
                                                                r.child(
                                                                    div()
                                                                        .text_color(red)
                                                                        .child(format!("-{dels}")),
                                                                )
                                                            })
                                                            .child(
                                                                Button::new(("diff-tree-fold", ix))
                                                                    .xsmall()
                                                                    .ghost()
                                                                    .label(if collapsed {
                                                                        "▸"
                                                                    } else {
                                                                        "▾"
                                                                    })
                                                                    .on_click(cx.listener(
                                                                        move |this, _, _, cx| {
                                                                            let next = this
                                                                                .model
                                                                                .toggle_file_collapsed(
                                                                                    &fold_path,
                                                                                );
                                                                            this.diff_state
                                                                                .update(
                                                                                    cx,
                                                                                    |s, cx| {
                                                                                        s.set_file_collapsed(
                                                                                            &fold_path,
                                                                                            next,
                                                                                            cx,
                                                                                        );
                                                                                    },
                                                                                );
                                                                            cx.notify();
                                                                        },
                                                                    )),
                                                            ),
                                                    )
                                            },
                                        )),
                                ),
                        )
                    })
                    .child(div().flex_1().h_full().min_w_0().child(if !has_files {
                        v_flex()
                            .size_full()
                            .items_center()
                            .justify_center()
                            .gap_2()
                            .p_6()
                            .child(div().text_sm().text_color(fg).child(if self.model.loading {
                                "正在加载 Diff…"
                            } else if self.task_id.is_none() {
                                "请先选择一个任务查看代码差异"
                            } else {
                                "当前范围内暂无代码变更"
                            }))
                            .into_any_element()
                    } else {
                        Diff::new(&self.diff_state)
                            .size_full()
                            .line_number(true)
                            .syntax_highlight(true)
                            .sticky_header(true)
                            .hover_highlight(DiffHoverHighlight::Both)
                            .hunk_separator(DiffHunkSeparator::Metadata)
                            .annotations(annotations)
                            .on_add_annotation(move |range, window, cx| {
                                let pos = DiffLinePosition::new(
                                    range.path().clone(),
                                    range.end_side(),
                                    range.end(),
                                );
                                entity_for_add.update(cx, |this, cx| {
                                    this.open_new_comment_draft(pos, window, cx);
                                });
                            })
                            .render_annotation(move |annotation, _window, cx| {
                                let theme = cx.theme();
                                let ann_id = annotation.id();

                                // 1. Active draft (new or editing an existing comment)
                                if let Some(draft) = drafts_snapshot.values().find(|d| {
                                    ann_id == &ElementId::Name(SharedString::from(d.id.clone()))
                                }) {
                                    let save_id = draft.id.clone();
                                    let cancel_id = draft.id.clone();
                                    let ent_save = entity_for_render.clone();
                                    let ent_cancel = entity_for_render.clone();
                                    let location = format!(
                                        "{}:{} ({})",
                                        draft.file_path,
                                        draft.line,
                                        if draft.is_old_side { "旧行" } else { "新行" }
                                    );
                                    return v_flex()
                                        .w_full()
                                        .p_2()
                                        .gap_2()
                                        .bg(theme.secondary)
                                        .border_t_1()
                                        .border_b_1()
                                        .border_color(theme.border)
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .child(format!("行内批注 · {location}")),
                                        )
                                        .child(
                                            h_flex()
                                                .gap_2()
                                                .child(div().flex_1().child(Input::new(&draft.input)))
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "diff-ann-save-{}",
                                                        draft.id
                                                    )))
                                                    .primary()
                                                    .xsmall()
                                                    .label("保存")
                                                    .on_click(move |_, _, cx| {
                                                        ent_save.update(cx, |this, cx| {
                                                            this.save_draft(&save_id, cx);
                                                        });
                                                    }),
                                                )
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "diff-ann-cancel-{}",
                                                        draft.id
                                                    )))
                                                    .ghost()
                                                    .xsmall()
                                                    .label("取消")
                                                    .on_click(move |_, _, cx| {
                                                        ent_cancel.update(cx, |this, cx| {
                                                            this.cancel_draft(&cancel_id, cx);
                                                        });
                                                    }),
                                                ),
                                        )
                                        .into_any_element();
                                }

                                // 2. Saved review comment card (with Edit & Delete)
                                let Some(comment) = comments_snapshot.iter().find(|c| {
                                    ann_id == &ElementId::Name(SharedString::from(c.id.clone()))
                                }) else {
                                    return div().into_any_element();
                                };

                                let edit_id = comment.id.clone();
                                let del_id = comment.id.clone();
                                let ent_edit = entity_for_render.clone();
                                let ent_del = entity_for_render.clone();

                                v_flex()
                                    .w_full()
                                    .p_2()
                                    .gap_1p5()
                                    .bg(theme.secondary)
                                    .border_t_1()
                                    .border_b_1()
                                    .border_color(theme.border)
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(theme.muted_foreground)
                                                    .child(comment.format_location()),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_1()
                                                    .child(
                                                        Button::new(SharedString::from(format!(
                                                            "diff-ann-edit-{}",
                                                            comment.id
                                                        )))
                                                        .xsmall()
                                                        .ghost()
                                                        .label("编辑")
                                                        .on_click(move |_, window, cx| {
                                                            ent_edit.update(cx, |this, cx| {
                                                                this.start_edit_comment(
                                                                    &edit_id, window, cx,
                                                                );
                                                            });
                                                        }),
                                                    )
                                                    .child(
                                                        Button::new(SharedString::from(format!(
                                                            "diff-ann-del-{}",
                                                            comment.id
                                                        )))
                                                        .xsmall()
                                                        .ghost()
                                                        .label("删除")
                                                        .on_click(move |_, _, cx| {
                                                            ent_del.update(cx, |this, cx| {
                                                                this.delete_comment(&del_id, cx);
                                                            });
                                                        }),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(theme.foreground)
                                            .child(comment.body.clone()),
                                    )
                                    .into_any_element()
                            })
                            .into_any_element()
                    })),
            )
    }
}
