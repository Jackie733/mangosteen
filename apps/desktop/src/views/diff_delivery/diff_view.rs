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
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::state::{DesktopAppController, SendTurnRequest};
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, current_tokens, format_display_path, icon, inline_banner,
    native_icon_button, recessed_segment_item, recessed_segment_track, status_pill,
};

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
    draft_subs: HashMap<String, Subscription>,
    cached_annotations: Vec<DiffAnnotation>,
    cached_annotations_sig: u64,
    next_draft_seq: usize,
    parse_error: Option<String>,
    status_notice: Option<String>,
    syncing_worktree: bool,
    _filter_sub: Subscription,
    _load_task: Option<Task<()>>,
    _send_task: Option<Task<()>>,
    _sync_task: Option<Task<()>>,
}

impl TaskDiffView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let diff_state =
            cx.new(|cx| DiffState::new(Vec::<DiffFile>::new(), cx).with_mode(DiffMode::Unified));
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

        let mut model = TaskDiffViewModel::new();
        model.view_mode = DiffViewMode::Unified;
        let mut view = Self {
            controller,
            profile_id: None,
            project_id: None,
            task_id: None,
            model,
            diff_state,
            file_filter_input,
            file_tree_open: false,
            drafts: HashMap::new(),
            draft_subs: HashMap::new(),
            cached_annotations: Vec::new(),
            cached_annotations_sig: 0,
            next_draft_seq: 1,
            parse_error: None,
            status_notice: None,
            syncing_worktree: false,
            _filter_sub: filter_sub,
            _load_task: None,
            _send_task: None,
            _sync_task: None,
        };
        view.sync_from_navigation(cx);
        view
    }

    /// Synchronizes target `(profile_id, project_id, task_id)` from `DesktopAppController`
    /// and triggers a fresh diff load whenever the selected task changes.
    pub fn sync_from_navigation(&mut self, cx: &mut Context<Self>) {
        let nav = self.controller.navigation_snapshot();
        let next_profile = nav.selected_profile_id;
        let next_project = nav.selected_project_id;
        let next_task = nav.selected_task_id;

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
        self.draft_subs.clear();
        self.model = TaskDiffViewModel::new();
        self.model.view_mode = DiffViewMode::Unified;
        self.parse_error = None;
        self.status_notice = None;
        self.syncing_worktree = false;
        self._sync_task = None;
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

    /// Triggers an asynchronous scoped diff + sibling worktree overlap fetch for the selected task.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);
        let (scope_str, commit_str) = match &self.model.scope {
            DiffScope::BaselineRelative => (Some("baseline".to_string()), None),
            DiffScope::WorkingTree => (Some("working_tree".to_string()), None),
            DiffScope::Commit { hash, .. } => (Some("commit".to_string()), Some(hash.clone())),
        };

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
                    let diff = ctrl
                        .get_task_diff_scoped(
                            pid.as_deref(),
                            &proj,
                            &tid,
                            scope_str.as_deref(),
                            commit_str.as_deref(),
                        )
                        .await;
                    let overlaps = ctrl.get_worktree_overlaps(pid.as_deref(), &proj).await.ok();
                    (diff, overlaps)
                })
                .await;

            let _ = this.update(cx, |this, cx| {
                if this.project_id.as_deref() != Some(project_id.as_str())
                    || this.task_id.as_deref() != Some(task_id.as_str())
                {
                    return;
                }
                match res {
                    Ok((Ok(val), overlaps_opt)) => {
                        this.model.apply_diff_response(&val);
                        if let Some(ov) = overlaps_opt {
                            this.model.apply_overlaps_response(&ov, Some(&task_id));
                        }
                        this.rebuild_diff_files(cx);
                    }
                    Ok((Err(err), _)) | Err(err) => {
                        this.model.loading = false;
                        this.model.error = Some(err);
                    }
                }
                cx.notify();
            });
        });
        self._load_task = Some(task);
    }

    fn trigger_sync_worktree(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) = (self.project_id.clone(), self.task_id.clone())
        else {
            return;
        };
        if self.syncing_worktree {
            return;
        }
        let profile_id = self.profile_id.clone();
        let controller = Arc::clone(&self.controller);
        self.syncing_worktree = true;
        self.status_notice = Some("正在与主干同步…".to_string());
        cx.notify();

        let task = cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&controller);
            let pid = profile_id.clone();
            let proj = project_id.clone();
            let tid = task_id.clone();
            let res = controller
                .local_hub()
                .run_on_hub(async move { ctrl.sync_worktree(pid.as_deref(), &proj, &tid).await })
                .await
                .and_then(|inner| inner);

            let _ = this.update(cx, |this, cx| {
                if this.project_id.as_deref() != Some(project_id.as_str())
                    || this.task_id.as_deref() != Some(task_id.as_str())
                {
                    return;
                }
                this.syncing_worktree = false;
                match res {
                    Ok(_) => {
                        this.status_notice = Some("已完成主干同步".to_string());
                        this.refresh(cx);
                    }
                    Err(err) => {
                        this.status_notice = Some(format!("同步主干失败: {err}"));
                        cx.notify();
                    }
                }
            });
        });
        self._sync_task = Some(task);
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
            InputState::new(window, cx)
                .placeholder(format!("在 {path}:{line} 添加行内审查批注… (Enter 保存)"))
        });
        let fh = input.read(cx).focus_handle(cx);
        window.focus(&fh, cx);

        let draft_id_enter = id.clone();
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, _state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    this.save_draft(&draft_id_enter, cx);
                }
            },
        );
        self.draft_subs.insert(id.clone(), sub);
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
            let mut st = InputState::new(window, cx).placeholder("编辑行内审查批注… (Enter 保存)");
            st.set_value(initial_body, window, cx);
            st
        });
        let fh = input.read(cx).focus_handle(cx);
        window.focus(&fh, cx);

        let draft_id_enter = existing.id.clone();
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, _state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    this.save_draft(&draft_id_enter, cx);
                }
            },
        );
        let existing_line = existing.effective_line();
        let existing_is_old = existing.is_old_side();
        self.model.editing_comment_id = Some(existing.id.clone());
        self.draft_subs.insert(existing.id.clone(), sub);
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
            let snippet =
                self.model
                    .extract_code_snippet(&draft.file_path, draft.line, draft.is_old_side);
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
                snippet,
                body,
                now_ms,
            );
        }

        self.drafts.remove(draft_id);
        self.draft_subs.remove(draft_id);
        cx.notify();
    }

    fn cancel_draft(&mut self, draft_id: &str, cx: &mut Context<Self>) {
        self.drafts.remove(draft_id);
        self.draft_subs.remove(draft_id);
        if self.model.editing_comment_id.as_deref() == Some(draft_id) {
            self.model.editing_comment_id = None;
        }
        cx.notify();
    }

    fn delete_comment(&mut self, comment_id: &str, cx: &mut Context<Self>) {
        self.drafts.remove(comment_id);
        self.draft_subs.remove(comment_id);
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
        self.draft_subs.clear();
        self.model.clear_comments();
        if let (Some(project_id), Some(task_id)) = (&self.project_id, &self.task_id) {
            self.controller
                .clear_diff_comments(self.profile_id.as_deref(), project_id, task_id);
        }
        cx.notify();
    }

    fn insert_comments_to_composer(&mut self, cx: &mut Context<Self>) {
        let (Some(project_id), Some(task_id)) =
            (self.project_id.as_deref(), self.task_id.as_deref())
        else {
            return;
        };
        let prompt = format_diff_comments_prompt(&self.model.comments);
        if prompt.is_empty() {
            return;
        }
        let pid = self.profile_id.as_deref();
        match self.controller.load_draft(pid, project_id, task_id) {
            Ok(mut draft) => {
                draft.text = if draft.text.trim().is_empty() {
                    prompt
                } else {
                    format!("{}\n\n{prompt}", draft.text.trim_end())
                };
                if let Err(err) = self.controller.save_draft(pid, project_id, task_id, &draft) {
                    self.status_notice = Some(format!("插入输入栏失败: {err}"));
                } else {
                    self.status_notice = Some("已将审查批注插入输入栏".to_string());
                }
            }
            Err(err) => {
                self.status_notice = Some(format!("读取草稿失败: {err}"));
            }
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
    fn ensure_annotations_cache(&mut self) -> Vec<DiffAnnotation> {
        use std::hash::{Hash as _, Hasher as _};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.model.comments.len().hash(&mut hasher);
        for c in &self.model.comments {
            c.id.hash(&mut hasher);
            c.file_path.hash(&mut hasher);
            c.effective_line().hash(&mut hasher);
            c.is_old_side().hash(&mut hasher);
        }
        self.drafts.len().hash(&mut hasher);
        let mut draft_keys: Vec<&String> = self.drafts.keys().collect();
        draft_keys.sort();
        for k in draft_keys {
            if let Some(d) = self.drafts.get(k) {
                d.id.hash(&mut hasher);
                d.file_path.hash(&mut hasher);
                d.line.hash(&mut hasher);
                d.is_old_side.hash(&mut hasher);
                d.editing_existing.hash(&mut hasher);
            }
        }
        let sig = hasher.finish();
        if sig != self.cached_annotations_sig {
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
                        DiffLinePosition::new(
                            c.file_path.clone(),
                            side,
                            c.effective_line() as usize,
                        ),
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
            self.cached_annotations = annotations;
            self.cached_annotations_sig = sig;
        }
        self.cached_annotations.clone()
    }
}

impl Render for TaskDiffView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let border = p.border.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let paper = p.surface_paper.to_hsla();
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

        // Reuse cached DiffAnnotations unless comments or active inline drafts changed.
        let annotations = self.ensure_annotations_cache();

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
        let behind_commits = self.model.behind_commits;
        let binary_count = self.model.binary_files.len();
        let overlap_banner = if self.model.overlaps.is_empty() {
            None
        } else {
            let summary: Vec<String> = self
                .model
                .overlaps
                .iter()
                .take(3)
                .map(|ov| {
                    let title = if ov.task_title.trim().is_empty() {
                        ov.task_id.as_str()
                    } else {
                        ov.task_title.as_str()
                    };
                    format!("「{title}」({} 文件)", ov.files.len())
                })
                .collect();
            let extra = if self.model.overlaps.len() > 3 {
                format!(" 等 {} 个并行任务", self.model.overlaps.len())
            } else {
                String::new()
            };
            Some(format!(
                "并行冲突雷达：与 {}{extra} 修改了相同文件，合入前建议先同步或协调。",
                summary.join("、")
            ))
        };

        v_flex()
            .size_full()
            .min_h_0()
            .bg(paper)
            // Slim 36px Sunken Diff Sub-Toolbar (visually subordinate to the 48px Inspector Header)
            .child(
                h_flex()
                    .w_full()
                    .min_h(px(36.0))
                    .px_3()
                    .py_1()
                    .bg(sunken)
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
                                recessed_segment_track(&tokens)
                                    .child(
                                        recessed_segment_item(
                                            "diff-scope-baseline",
                                            "基线",
                                            matches!(current_scope, DiffScope::BaselineRelative),
                                            &tokens,
                                        )
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.model.set_scope(DiffScope::BaselineRelative);
                                            this.refresh(cx);
                                        })),
                                    )
                                    .child(
                                        recessed_segment_item(
                                            "diff-scope-working-tree",
                                            "工作区",
                                            matches!(current_scope, DiffScope::WorkingTree),
                                            &tokens,
                                        )
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.model.set_scope(DiffScope::WorkingTree);
                                            this.refresh(cx);
                                        })),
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
                                            recessed_segment_item(
                                                ("diff-scope-commit", idx),
                                                short_hash,
                                                active,
                                                &tokens,
                                            )
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.model.set_scope(DiffScope::Commit {
                                                    hash: h_click.clone(),
                                                    short_hash: sh_click.clone(),
                                                    subject: subj_click.clone(),
                                                });
                                                this.refresh(cx);
                                            }))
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
                                    })
                                    .when(binary_count > 0, |r| {
                                        r.child(status_pill(
                                            format!("{binary_count} 二进制"),
                                            p.surface_raised.to_hsla(),
                                            muted,
                                            None,
                                        ))
                                    }),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .when(behind_commits > 0, |row| {
                                row.child(
                                    Button::new("diff-sync-main")
                                        .small()
                                        .outline()
                                        .disabled(self.syncing_worktree)
                                        .label(if self.syncing_worktree {
                                            "同步中…".to_string()
                                        } else {
                                            format!("同步主干 (落后 {behind_commits})")
                                        })
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.trigger_sync_worktree(cx);
                                        })),
                                )
                            })
                            .child(
                                native_icon_button(
                                    "diff-toggle-tree",
                                    26.0,
                                    self.file_tree_open,
                                    &tokens,
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.file_tree_open = !this.file_tree_open;
                                    cx.notify();
                                }))
                                .child(icon(
                                    LucideIcon::PanelLeft,
                                    IconSize::Sm,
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
                                    .h(px(26.0))
                                    .px_2()
                                    .gap_1()
                                    .rounded_md()
                                    .items_center()
                                    .hover(move |s| s.bg(accent))
                                    .active(move |s| s.bg(p.active_tint.to_hsla()))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_mode(cx);
                                    }))
                                    .child(icon(LucideIcon::Columns2, IconSize::Sm, muted))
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
                                native_icon_button("diff-collapse-all", 26.0, false, &tokens)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.model.collapse_all();
                                        this.diff_state.update(cx, |s, cx| {
                                            s.set_all_files_collapsed(true, cx);
                                        });
                                        cx.notify();
                                    }))
                                    .child(icon(LucideIcon::ChevronsDownUp, IconSize::Sm, muted)),
                            )
                            .child(
                                native_icon_button("diff-expand-all", 26.0, false, &tokens)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.model.expand_all();
                                        this.diff_state.update(cx, |s, cx| {
                                            s.set_all_files_collapsed(false, cx);
                                        });
                                        cx.notify();
                                    }))
                                    .child(icon(LucideIcon::ChevronsUpDown, IconSize::Sm, muted)),
                            )
                            .child(
                                native_icon_button("diff-add-top-comment", 26.0, false, &tokens)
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
                                    .child(icon(
                                        LucideIcon::MessageSquarePlus,
                                        IconSize::Sm,
                                        muted,
                                    )),
                            )
                            .child(
                                native_icon_button("diff-live-refresh", 26.0, false, &tokens)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.refresh(cx);
                                    }))
                                    .child(icon(LucideIcon::RefreshCw, IconSize::Sm, muted)),
                            ),
                    ),
            )
            // Conflict Radar Banner (Sibling Worktree File Overlaps)
            .when_some(overlap_banner, |col, msg| {
                col.child(
                    div()
                        .w_full()
                        .px_3()
                        .py_1p5()
                        .border_b_1()
                        .border_color(border)
                        .child(inline_banner(InlineBannerTone::Warning, msg, &tokens)),
                )
            })
            // Diff Truncation Warning Banner
            .when(self.model.diff_truncated, |col| {
                col.child(
                    div()
                        .w_full()
                        .px_3()
                        .py_1p5()
                        .border_b_1()
                        .border_color(border)
                        .child(inline_banner(
                            InlineBannerTone::Warning,
                            "当前 Diff 体积较大，仅展示了截断后的部分内容，可按文件或单次 Commit 范围查看。",
                            &tokens,
                        )),
                )
            })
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
                        .flex_wrap()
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
                                            .small()
                                            .ghost()
                                            .label("清空")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.clear_all_comments(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("diff-comments-insert")
                                            .small()
                                            .outline()
                                            .disabled(self.model.sending_comments)
                                            .label("插入输入栏")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.insert_comments_to_composer(cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("diff-comments-send")
                                            .small()
                                            .primary()
                                            .disabled(self.model.sending_comments)
                                            .label(if self.model.sending_comments {
                                                "发送中…"
                                            } else {
                                                "一键修复"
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
                            .py_1p5()
                            .border_b_1()
                            .border_color(border)
                            .child(inline_banner(InlineBannerTone::Danger, err, &tokens)),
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
                                .w(px(220.0))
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
                                        .px_1p5()
                                        .pb_2()
                                        .gap_0p5()
                                        .children(filtered_files.into_iter().enumerate().map(
                                            |(ix, (path, status, adds, dels, collapsed))| {
                                                let is_sel = self.model.selected_file.as_deref()
                                                    == Some(path.as_str());
                                                let (parent_dir, file_name) =
                                                    match path.rsplit_once('/') {
                                                        Some((dir, name)) => (
                                                            Some(format_display_path(dir)),
                                                            name.to_string(),
                                                        ),
                                                        None => (None, path.clone()),
                                                    };
                                                let jump_path = path.clone();
                                                let fold_path = path.clone();

                                                h_flex()
                                                    .id(("diff-tree-row", ix))
                                                    .w_full()
                                                    .items_center()
                                                    .justify_between()
                                                    .gap_1()
                                                    .px_2()
                                                    .py_1()
                                                    .rounded(px(tokens.radius.sm))
                                                    .bg(if is_sel {
                                                        accent
                                                    } else {
                                                        transparent_black()
                                                    })
                                                    .border_1()
                                                    .border_color(if is_sel {
                                                        primary
                                                    } else {
                                                        transparent_black()
                                                    })
                                                    .hover(move |s| s.bg(accent))
                                                    .on_click(cx.listener(
                                                        move |this, _, _, cx| {
                                                            this.model.selected_file =
                                                                Some(jump_path.clone());
                                                            this.diff_state.update(
                                                                cx,
                                                                |s, cx| {
                                                                    s.set_file_collapsed(
                                                                        &jump_path, false, cx,
                                                                    );
                                                                    s.scroll_to_file(
                                                                        &jump_path, cx,
                                                                    );
                                                                },
                                                            );
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child(
                                                        v_flex()
                                                            .flex_1()
                                                            .min_w_0()
                                                            .child(
                                                                div()
                                                                    .text_xs()
                                                                    .font_weight(if is_sel {
                                                                        FontWeight::SEMIBOLD
                                                                    } else {
                                                                        FontWeight::MEDIUM
                                                                    })
                                                                    .text_color(fg)
                                                                    .truncate()
                                                                    .child(format!(
                                                                        "[{status}] {file_name}"
                                                                    )),
                                                            )
                                                            .when_some(parent_dir, |col, dir| {
                                                                col.child(
                                                                    div()
                                                                        .text_xs()
                                                                        .text_color(tertiary)
                                                                        .truncate()
                                                                        .child(dir),
                                                                )
                                                            }),
                                                    )
                                                    .child(
                                                        h_flex()
                                                            .items_center()
                                                            .gap_1()
                                                            .flex_shrink_0()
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
                                                                native_icon_button(
                                                                    ("diff-tree-fold", ix),
                                                                    20.0,
                                                                    false,
                                                                    &tokens,
                                                                )
                                                                .on_click(cx.listener(
                                                                    move |this, _, _, cx| {
                                                                        cx.stop_propagation();
                                                                        let next = this
                                                                            .model
                                                                            .toggle_file_collapsed(
                                                                                &fold_path,
                                                                            );
                                                                        this.diff_state.update(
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
                                                                ))
                                                                .child(icon(
                                                                    if collapsed {
                                                                        LucideIcon::ChevronRight
                                                                    } else {
                                                                        LucideIcon::ChevronDown
                                                                    },
                                                                    IconSize::Xs,
                                                                    tertiary,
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
                                let ann_tokens = current_tokens(cx);
                                let ap = ann_tokens.palette;
                                let ann_bg = ap.surface_raised.to_hsla();
                                let ann_border = ap.border.to_hsla();
                                let ann_brand = ap.brand.to_hsla();
                                let ann_fg = ap.text_primary.to_hsla();
                                let ann_muted = ap.text_secondary.to_hsla();
                                let ann_id = annotation.id();

                                // 1. Active draft (new or editing an existing comment)
                                if let Some(draft) = drafts_snapshot.values().find(|d| {
                                    ann_id == &ElementId::Name(SharedString::from(d.id.clone()))
                                }) {
                                    let save_id = draft.id.clone();
                                    let cancel_id = draft.id.clone();
                                    let esc_cancel_id = draft.id.clone();
                                    let ent_save = entity_for_render.clone();
                                    let ent_cancel = entity_for_render.clone();
                                    let ent_esc = entity_for_render.clone();
                                    let location = format!(
                                        "{}:{} ({})",
                                        draft.file_path,
                                        draft.line,
                                        if draft.is_old_side { "旧行" } else { "新行" }
                                    );
                                    return v_flex()
                                        .w_full()
                                        .p_2p5()
                                        .gap_2()
                                        .bg(ann_bg)
                                        .border_t_1()
                                        .border_b_1()
                                        .border_l_2()
                                        .border_color(ann_border)
                                        .on_key_down(move |ev: &KeyDownEvent, _window, cx| {
                                            if ev.keystroke.key.eq_ignore_ascii_case("escape") {
                                                let id = esc_cancel_id.clone();
                                                ent_esc.update(cx, |this, cx| {
                                                    this.cancel_draft(&id, cx);
                                                });
                                                cx.stop_propagation();
                                            }
                                        })
                                        .child(
                                            h_flex()
                                                .items_center()
                                                .gap_1p5()
                                                .child(
                                                    div()
                                                        .w(px(3.0))
                                                        .h(px(12.0))
                                                        .rounded_full()
                                                        .bg(ann_brand),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(ann_muted)
                                                        .child(format!("行内批注 · {location}")),
                                                ),
                                        )
                                        .child(
                                            h_flex()
                                                .gap_2()
                                                .items_center()
                                                .child(div().flex_1().child(Input::new(&draft.input)))
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "diff-ann-save-{}",
                                                        draft.id
                                                    )))
                                                    .primary()
                                                    .small()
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
                                                    .small()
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
                                    .p_2p5()
                                    .gap_1p5()
                                    .bg(ann_bg)
                                    .border_t_1()
                                    .border_b_1()
                                    .border_color(ann_border)
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap_1p5()
                                                    .child(
                                                        div()
                                                            .w(px(3.0))
                                                            .h(px(12.0))
                                                            .rounded_full()
                                                            .bg(ann_brand),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(ann_muted)
                                                            .child(comment.format_location()),
                                                    ),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_1()
                                                    .child(
                                                        Button::new(SharedString::from(format!(
                                                            "diff-ann-edit-{}",
                                                            comment.id
                                                        )))
                                                        .small()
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
                                                        .small()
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
                                            .text_color(ann_fg)
                                            .child(comment.body.clone()),
                                    )
                                    .into_any_element()
                            })
                            .into_any_element()
                    })),
            )
    }
}
