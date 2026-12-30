//! Native GPUI `ComposerDockView`:
//! - Multi-line `Textarea` with full Chinese IME support
//! - Persisted per-task SQLite draft sync (`DesktopAppController::{load_draft, save_draft, clear_draft}`)
//! - Cmd/Ctrl+Enter send (`InputEvent::PressEnter { secondary: true, .. }`)
//! - Live mid-turn Steer / Queue / Stop Run controls
//! - Slash command popup (`/plan`, `/review`, `/check`, `/ask`, `/compact`, `/clear` + `SKILL.md` skills)
//! - `@` code-root file mention autocomplete
//! - `BranchWorkspacePicker` (spawn / attach / main_dir + base branch selector)
//! - Model + reasoning effort picker & Plan / Execute interaction mode toggle
//! - Attachment chips, `@` mention chips, plan quote chips, and large paste-block indicators.

use std::path::PathBuf;
use std::sync::Arc;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_protocol::project::GENERAL_WORKSPACE_ID;
use mgs_protocol::task::{DiscoveredSkill, TaskBranchMode, TaskInteractionMode};
use serde_json::Value;

use crate::state::{
    ConsultTaskRequest, CreateTaskRequest, DesktopAppController, DesktopUiSnapshot, SendTurnRequest,
};
use crate::theme::{MangosteenThemeGlobal, MangosteenThemeTokens};

use super::branch_picker::{BranchSelectOutcome, BranchWorkspacePickerModel};
use super::draft::{ComposerDispatchMode, ComposerDockModel};
use super::mentions::{
    AtMentionTrigger, FileMentionCandidate, apply_at_mention, collect_code_root_files,
    detect_at_mention_trigger, match_file_mentions,
};
use super::model_picker::ModelEffortPickerState;
use super::slash::{
    ParsedSlashInvocation, SlashCommandEntry, SlashTrigger, apply_slash_selection,
    detect_slash_trigger, filter_slash_commands, parse_skills_json, parse_submitted_slash_command,
};

const NEW_TASK_DRAFT_SENTINEL: &str = "__new__";

/// Composer dock view exported to `desktop-shell-views`.
pub struct ComposerDockView {
    controller: Arc<DesktopAppController>,
    snapshot: DesktopUiSnapshot,
    textarea: Entity<TextareaState>,
    draft_key: Option<(Option<String>, String, String)>,
    loaded_project_meta_key: Option<(Option<String>, String)>,
    model: ComposerDockModel,
    last_synced_draft_text: String,
    pending_textarea_sync: Option<String>,
    suppress_textarea_change: bool,
    branch_picker: BranchWorkspacePickerModel,
    model_picker: ModelEffortPickerState,
    skills: Vec<DiscoveredSkill>,
    code_root_files: Vec<String>,
    active_slash: Option<(SlashTrigger, Vec<SlashCommandEntry>)>,
    active_mention: Option<(AtMentionTrigger, Vec<FileMentionCandidate>)>,
    is_running: bool,
    submitting: bool,
    notice: Option<String>,
    _ui_watch_task: Task<()>,
    _subscriptions: Vec<Subscription>,
}

impl ComposerDockView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let snapshot = controller.ui_snapshot();
        let textarea = cx.new(|cx| {
            TextareaState::new(window, cx).rows(3).placeholder(
                "Ask Mangosteen… (/ for commands & skills, @ for files, Cmd/Ctrl+Enter to send)",
            )
        });

        let sub_textarea = cx.subscribe_in(
            &textarea,
            window,
            |this, state, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    let text = state.read(cx).value().to_string();
                    this.on_textarea_changed(text, cx);
                }
                InputEvent::PressEnter {
                    secondary: true, ..
                } => {
                    let mode = if this.is_running {
                        ComposerDispatchMode::Steer
                    } else {
                        ComposerDispatchMode::Normal
                    };
                    this.submit(mode, window, cx);
                }
                _ => {}
            },
        );

        let (tx, rx) = smol::channel::bounded::<u64>(4);
        let mut watch_rx = controller.subscribe_ui_changes();
        controller.local_hub().spawn_on_hub(async move {
            while watch_rx.changed().await.is_ok() {
                let rev = *watch_rx.borrow();
                match tx.try_send(rev) {
                    Ok(()) | Err(smol::channel::TrySendError::Full(_)) => {}
                    Err(smol::channel::TrySendError::Closed(_)) => break,
                }
            }
        });

        let ui_watch_task = cx.spawn(async move |this, cx| {
            while rx.recv().await.is_ok() {
                let ok = this
                    .update(cx, |this, cx| {
                        this.sync_from_controller(None, cx);
                    })
                    .is_ok();
                if !ok {
                    break;
                }
            }
        });

        let mut view = Self {
            controller,
            snapshot,
            textarea,
            draft_key: None,
            loaded_project_meta_key: None,
            model: ComposerDockModel::new(),
            last_synced_draft_text: String::new(),
            pending_textarea_sync: None,
            suppress_textarea_change: false,
            branch_picker: BranchWorkspacePickerModel::new(),
            model_picker: ModelEffortPickerState::new(),
            skills: Vec::new(),
            code_root_files: Vec::new(),
            active_slash: None,
            active_mention: None,
            is_running: false,
            submitting: false,
            notice: None,
            _ui_watch_task: ui_watch_task,
            _subscriptions: vec![sub_textarea],
        };
        view.sync_from_controller(Some(window), cx);
        view
    }

    fn theme_tokens(&self, cx: &App) -> MangosteenThemeTokens {
        if let Some(global) = MangosteenThemeGlobal::try_global(cx) {
            return global.tokens.clone();
        }
        if cx.theme().is_dark() {
            MangosteenThemeTokens::dark()
        } else {
            MangosteenThemeTokens::light()
        }
    }

    fn current_draft_key(&self) -> Option<(Option<String>, String, String)> {
        let nav = &self.snapshot.navigation;
        let project_id = nav.selected_project_id.clone()?;
        let task_id = nav
            .selected_task_id
            .clone()
            .unwrap_or_else(|| NEW_TASK_DRAFT_SENTINEL.to_string());
        Some((nav.selected_profile_id.clone(), project_id, task_id))
    }

    fn is_general_project(&self) -> bool {
        self.snapshot.navigation.selected_project_id.as_deref() == Some(GENERAL_WORKSPACE_ID)
    }

    fn is_new_task_mode(&self) -> bool {
        self.snapshot.navigation.selected_task_id.is_none()
    }

    fn sync_from_controller(&mut self, window: Option<&mut Window>, cx: &mut Context<Self>) {
        self.snapshot = self.controller.ui_snapshot();

        // Update live running state from stream reducer
        self.is_running = match (
            self.snapshot.navigation.selected_project_id.as_deref(),
            self.snapshot.navigation.selected_task_id.as_deref(),
        ) {
            (Some(pid), Some(tid)) => self
                .controller
                .stream_reducer()
                .read()
                .map(|r| r.is_task_running(Some(pid), tid))
                .unwrap_or(false),
            _ => false,
        };

        // Load SQLite per-task draft when switching task or when an external quote/action updated it
        let next_key = self.current_draft_key();
        if next_key != self.draft_key {
            self.draft_key = next_key.clone();
            if let Some((profile_id, project_id, task_id)) = next_key {
                if let Ok(loaded) =
                    self.controller
                        .load_draft(profile_id.as_deref(), &project_id, &task_id)
                {
                    self.model.apply_persisted_draft(&loaded);
                    self.last_synced_draft_text = loaded.text;
                } else {
                    self.model.clear_after_send();
                    self.last_synced_draft_text.clear();
                }
            } else {
                self.model.clear_after_send();
                self.last_synced_draft_text.clear();
            }
            let next_text = self.model.text.clone();
            if let Some(win) = window {
                self.apply_textarea_value(next_text, win, cx);
            } else {
                self.pending_textarea_sync = Some(next_text);
            }
            self.refresh_popups();
        } else if let Some((profile_id, project_id, task_id)) = &self.draft_key
            && let Ok(persisted) =
                self.controller
                    .load_draft(profile_id.as_deref(), project_id, task_id)
        {
            // Merge any newly quoted plan excerpts, diff comments, or external draft text updates
            // (e.g., SelectionIsland follow-up or SandboxWidgetAction::FillComposer).
            if persisted.plan_quotes != self.model.plan_quotes {
                self.model.plan_quotes = persisted.plan_quotes;
            }
            if persisted.diff_comments != self.model.diff_comments {
                self.model.diff_comments = persisted.diff_comments;
            }
            if persisted.text != self.last_synced_draft_text
                && persisted.text != self.model.assemble_submission_text().0
            {
                self.model.text = persisted.text.clone();
                self.last_synced_draft_text = persisted.text.clone();
                if let Some(win) = window {
                    self.apply_textarea_value(persisted.text, win, cx);
                } else {
                    self.pending_textarea_sync = Some(persisted.text);
                }
                self.refresh_popups();
            }
        }

        // Load project metadata (skills, branches, models, code-root files) when project changes
        let next_proj_key = self
            .snapshot
            .navigation
            .selected_project_id
            .clone()
            .map(|pid| (self.snapshot.navigation.selected_profile_id.clone(), pid));
        if next_proj_key != self.loaded_project_meta_key {
            self.loaded_project_meta_key = next_proj_key.clone();
            if let Some((profile_id, project_id)) = next_proj_key {
                self.hydrate_project_metadata(profile_id, project_id, cx);
            }
        }

        cx.notify();
    }

    fn hydrate_project_metadata(
        &mut self,
        profile_id: Option<String>,
        project_id: String,
        cx: &mut Context<Self>,
    ) {
        let project_root: Option<PathBuf> = self
            .snapshot
            .workspace
            .sources
            .iter()
            .flat_map(|s| s.projects.iter())
            .find(|p| p.id == project_id)
            .map(|p| PathBuf::from(&p.root));

        let controller = Arc::clone(&self.controller);
        let remembered_model =
            controller.last_model_for_project(profile_id.as_deref(), &project_id);
        let remembered_branch =
            controller.last_branch_for_project(profile_id.as_deref(), &project_id);
        let is_general = project_id == GENERAL_WORKSPACE_ID;
        let selected_task_id = self.snapshot.navigation.selected_task_id.clone();
        let is_local_profile = profile_id
            .as_deref()
            .is_none_or(|pid| pid == self.controller.local_profile_id());
        let expected_key = (profile_id.clone(), project_id.clone());
        let (tx, rx) = smol::channel::bounded(1);

        self.controller.local_hub().spawn_on_hub(async move {
            let skills_res = controller
                .list_skills(profile_id.as_deref(), &project_id)
                .await
                .ok();
            let branches_res = if is_general {
                None
            } else {
                controller
                    .list_branches(profile_id.as_deref(), &project_id)
                    .await
                    .ok()
            };
            let models_res = controller.list_models(profile_id.as_deref()).await.ok();
            let mut files: Vec<String> = Vec::new();
            if let Some(ref tid) = selected_task_id
                && let Ok(val) = controller
                    .list_task_files(profile_id.as_deref(), &project_id, tid, None)
                    .await
                && let Some(arr) = val.get("files").and_then(Value::as_array)
            {
                files = arr
                    .iter()
                    .filter_map(|v| {
                        v.as_str()
                            .or_else(|| v.get("path").and_then(Value::as_str))
                            .map(ToString::to_string)
                    })
                    .collect();
            }
            if files.is_empty() && is_local_profile {
                files = project_root
                    .as_deref()
                    .map(|root| collect_code_root_files(root, 400))
                    .unwrap_or_default();
            }
            let _ = tx.send((skills_res, branches_res, models_res, files)).await;
        });

        cx.spawn(async move |this, cx| {
            let Ok((skills_res, branches_res, models_res, files)) = rx.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.loaded_project_meta_key.as_ref() != Some(&expected_key) {
                    return;
                }
                if let Some(val) = skills_res {
                    this.skills = parse_skills_json(&val);
                }
                if let Some(val) = branches_res {
                    this.branch_picker
                        .load_from_json(&val, remembered_branch.as_ref());
                }
                if let Some(val) = models_res {
                    this.model_picker
                        .load_from_json(&val, remembered_model.as_ref());
                }
                this.code_root_files = files;
                this.refresh_popups();
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_textarea_value(&mut self, value: String, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_textarea_sync = None;
        self.suppress_textarea_change = true;
        self.textarea
            .update(cx, |s, cx| s.set_value(value, window, cx));
        self.suppress_textarea_change = false;
    }

    fn on_textarea_changed(&mut self, next_text: String, cx: &mut Context<Self>) {
        if self.suppress_textarea_change || next_text == self.model.text {
            return;
        }
        // Fold large pastes exclusively into `paste_chips` and restore pre-paste text in textarea.
        if let Some(restored_text) = self.model.apply_text_edit(next_text) {
            self.pending_textarea_sync = Some(restored_text);
        }
        self.refresh_popups();
        self.persist_draft_now();
        cx.notify();
    }

    fn persist_draft_now(&mut self) {
        let Some((profile_id, project_id, task_id)) = &self.draft_key else {
            return;
        };
        let draft = self.model.to_persisted_draft();
        self.last_synced_draft_text = draft.text.clone();
        let _ = self
            .controller
            .save_draft(profile_id.as_deref(), project_id, task_id, &draft);
    }

    fn refresh_popups(&mut self) {
        let caret = self.model.text.len();
        if let Some(trigger) = detect_slash_trigger(&self.model.text, caret) {
            let items =
                filter_slash_commands(self.is_general_project(), &self.skills, &trigger.query);
            self.active_slash = (!items.is_empty()).then_some((trigger, items));
            self.active_mention = None;
            return;
        }
        self.active_slash = None;

        if let Some(trigger) = detect_at_mention_trigger(&self.model.text, caret) {
            let items = match_file_mentions(&self.code_root_files, &trigger.query, 8);
            self.active_mention = (!items.is_empty()).then_some((trigger, items));
        } else {
            self.active_mention = None;
        }
    }

    fn select_slash_entry(
        &mut self,
        entry: &SlashCommandEntry,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((trigger, _)) = self.active_slash.clone() else {
            return;
        };
        if entry.id == "clear" {
            self.clear_draft(window, cx);
            return;
        }
        let (next_text, skill_name) = apply_slash_selection(&self.model.text, &trigger, entry);
        self.model.text = next_text.clone();
        if let Some(sk) = skill_name {
            self.model.skill_name = Some(sk);
        }
        self.apply_textarea_value(next_text, window, cx);
        self.active_slash = None;
        self.persist_draft_now();
        cx.notify();
    }

    fn select_file_mention(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some((trigger, _)) = self.active_mention.clone() else {
            return;
        };
        let (next_text, mention) = apply_at_mention(&self.model.text, &trigger, path);
        self.model.text = next_text.clone();
        self.model.add_mention(mention);
        self.apply_textarea_value(next_text, window, cx);
        self.active_mention = None;
        self.persist_draft_now();
        cx.notify();
    }

    fn clear_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.model.clear_after_send();
        self.last_synced_draft_text.clear();
        self.active_slash = None;
        self.active_mention = None;
        self.apply_textarea_value(String::new(), window, cx);
        if let Some((profile_id, project_id, task_id)) = &self.draft_key {
            let _ = self
                .controller
                .clear_draft(profile_id.as_deref(), project_id, task_id);
        }
        cx.notify();
    }

    fn submit(
        &mut self,
        dispatch: ComposerDispatchMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.submitting {
            return;
        }
        let Some(project_id) = self.snapshot.navigation.selected_project_id.clone() else {
            self.notice = Some("Select a project before sending.".to_string());
            cx.notify();
            return;
        };
        let profile_id = self.snapshot.navigation.selected_profile_id.clone();
        let (assembled_text, paste_blocks) = self.model.assemble_submission_text();
        if assembled_text.trim().is_empty() && self.model.attachments.is_empty() {
            return;
        }
        let paste_block_hints: Option<Vec<Value>> = (!paste_blocks.is_empty()).then(|| {
            paste_blocks
                .iter()
                .filter_map(|b| serde_json::to_value(b).ok())
                .collect()
        });

        // Handle local `/clear` and skill parsing
        let parsed =
            parse_submitted_slash_command(&assembled_text, self.is_general_project(), &self.skills);
        let effective_skill = match &parsed {
            ParsedSlashInvocation::ClearDraft => {
                self.clear_draft(window, cx);
                return;
            }
            ParsedSlashInvocation::Skill { skill_name, .. } => Some(skill_name.clone()),
            _ => self.model.skill_name.clone(),
        };

        let target = self.model_picker.to_target_json();
        let mode_str = Some(self.model_picker.mode_api_str().to_string());
        let attachments = self.model.attachments_json();
        let mentions = self.model.mentions_json();
        let plan_quotes =
            (!self.model.plan_quotes.is_empty()).then(|| self.model.plan_quotes.clone());
        let diff_comments =
            (!self.model.diff_comments.is_empty()).then(|| self.model.diff_comments.clone());

        self.submitting = true;
        self.notice = None;
        let controller = Arc::clone(&self.controller);
        let (tx, rx) = smol::channel::bounded(1);

        if let Some(task_id) = self.snapshot.navigation.selected_task_id.clone() {
            if let ParsedSlashInvocation::Core {
                command: mgs_protocol::task::SlashCommandKind::Ask,
                remainder,
            } = &parsed
            {
                let question = remainder.trim().to_string();
                if question.is_empty() {
                    self.submitting = false;
                    self.notice = Some("请输入 /ask 跨模型会诊的问题内容".to_string());
                    cx.notify();
                    return;
                }
                let req = ConsultTaskRequest {
                    question,
                    target,
                    attachments,
                    mentions,
                };
                self.controller.local_hub().spawn_on_hub(async move {
                    let res = controller
                        .consult_task(profile_id.as_deref(), &project_id, &task_id, req)
                        .await;
                    let _ = tx.send(res).await;
                });
            } else {
                let dispatch_mode = match dispatch {
                    ComposerDispatchMode::Normal => None,
                    ComposerDispatchMode::Steer => Some("steer".to_string()),
                    ComposerDispatchMode::Queue => Some("queue".to_string()),
                };
                let req = SendTurnRequest {
                    text: assembled_text,
                    mode: mode_str,
                    dispatch_mode,
                    target,
                    skill_name: effective_skill,
                    attachments,
                    mentions,
                    paste_block_hints,
                    plan_quotes,
                    diff_comments,
                };
                self.controller.local_hub().spawn_on_hub(async move {
                    let res = controller
                        .send_turn(profile_id.as_deref(), &project_id, &task_id, req)
                        .await;
                    let _ = tx.send(res).await;
                });
            }
        } else {
            let sel = self.branch_picker.selection.clone();
            let req = CreateTaskRequest {
                title: None,
                prompt: Some(assembled_text),
                use_worktree: sel.as_ref().map(|s| s.use_worktree()).or(Some(true)),
                branch_mode: sel.as_ref().map(|s| s.mode_api_str().to_string()),
                base_branch: sel.as_ref().map(|s| s.branch.clone()),
                branch: None,
                mode: mode_str,
                target,
                skill_name: effective_skill,
                attachments,
                mentions,
                paste_block_hints,
            };
            self.controller.local_hub().spawn_on_hub(async move {
                let res = controller
                    .create_task(profile_id.as_deref(), &project_id, req)
                    .await;
                let _ = tx.send(res).await;
            });
        }

        // Optimistically clear textarea and SQLite draft; restore text, paste chips & textarea on failure.
        let prev_text = self.model.text.clone();
        let prev_paste_chips = self.model.paste_chips.clone();
        let expected_draft_key = self.draft_key.clone();
        self.clear_draft(window, cx);

        cx.spawn(async move |this, cx| {
            let Ok(res) = rx.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                this.submitting = false;
                if let Err(err) = res {
                    this.notice = Some(err);
                    if this.draft_key == expected_draft_key && this.model.is_empty() {
                        this.model.text = prev_text.clone();
                        this.model.paste_chips = prev_paste_chips;
                        this.pending_textarea_sync = Some(prev_text);
                        this.persist_draft_now();
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn stop_active_run(&mut self, cx: &mut Context<Self>) {
        let Some(project_id) = self.snapshot.navigation.selected_project_id.clone() else {
            return;
        };
        let Some(task_id) = self.snapshot.navigation.selected_task_id.clone() else {
            return;
        };
        let profile_id = self.snapshot.navigation.selected_profile_id.clone();
        let controller = Arc::clone(&self.controller);
        self.controller.local_hub().spawn_on_hub(async move {
            let _ = controller
                .cancel_run(profile_id.as_deref(), &project_id, &task_id)
                .await;
        });
        self.notice = Some("Stopping active run…".to_string());
        cx.notify();
    }
}

impl Render for ComposerDockView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(pending) = self.pending_textarea_sync.take() {
            self.apply_textarea_value(pending, window, cx);
        }
        let tokens = self.theme_tokens(cx);
        let p = tokens.palette;
        let reading_col_w = tokens.density.reading_column_width;
        let is_general = self.is_general_project();
        let is_new_task = self.is_new_task_mode();
        let can_send = !self.submitting && !self.model.is_empty();

        v_flex()
            .id("mgs-composer-dock")
            .w_full()
            .px_4()
            .pb_3()
            .pt_2()
            .bg(p.surface_paper.to_hsla())
            .border_t_1()
            .border_color(p.border.to_hsla())
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(reading_col_w))
                    .mx_auto()
                    .gap_2()
                    // 1. Slash command popup
                    .when_some(self.active_slash.clone(), |col, (_, entries)| {
                        let mut popup = v_flex()
                            .w_full()
                            .p_1p5()
                            .gap_1()
                            .rounded_lg()
                            .bg(p.surface_floating.to_hsla())
                            .border_1()
                            .border_color(p.border_strong.to_hsla());
                        for (i, entry) in entries.iter().take(8).enumerate() {
                            let e_clone = entry.clone();
                            popup = popup.child(
                                h_flex()
                                    .w_full()
                                    .px_2()
                                    .py_1()
                                    .rounded_md()
                                    .justify_between()
                                    .items_center()
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(p.brand_text.to_hsla())
                                                    .child(entry.label.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(p.text_secondary.to_hsla())
                                                    .child(entry.description.clone()),
                                            ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!("slash-item-{i}")))
                                            .xsmall()
                                            .ghost()
                                            .label(
                                                entry.badge.clone().unwrap_or_else(|| "Use".into()),
                                            )
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.select_slash_entry(&e_clone, window, cx);
                                            })),
                                    ),
                            );
                        }
                        col.child(popup)
                    })
                    // 2. `@` file mention popup
                    .when_some(self.active_mention.clone(), |col, (_, candidates)| {
                        let mut popup = v_flex()
                            .w_full()
                            .p_1p5()
                            .gap_1()
                            .rounded_lg()
                            .bg(p.surface_floating.to_hsla())
                            .border_1()
                            .border_color(p.border_strong.to_hsla());
                        for (i, cand) in candidates.iter().enumerate() {
                            let path_clone = cand.path.clone();
                            popup =
                                popup.child(
                                    h_flex()
                                        .w_full()
                                        .px_2()
                                        .py_1()
                                        .rounded_md()
                                        .justify_between()
                                        .items_center()
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(p.text_primary.to_hsla())
                                                .child(format!("@{}", cand.path)),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "mention-item-{i}"
                                            )))
                                            .xsmall()
                                            .ghost()
                                            .label("Insert")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.select_file_mention(&path_clone, window, cx);
                                            })),
                                        ),
                                );
                        }
                        col.child(popup)
                    })
                    // 3. BranchWorkspacePicker inline drawer (when open)
                    .when(
                        self.branch_picker.open && is_new_task && !is_general,
                        |col| {
                            let buckets = self.branch_picker.filtered_buckets();
                            let active_mode = self.branch_picker.active_mode;
                            let mut picker_panel = v_flex()
                                .w_full()
                                .p_2p5()
                                .gap_2()
                                .rounded_lg()
                                .bg(p.surface_floating.to_hsla())
                                .border_1()
                                .border_color(p.border_strong.to_hsla())
                                .child(
                                    h_flex()
                                        .gap_1()
                                        .child(
                                            Button::new("branch-mode-spawn")
                                                .xsmall()
                                                .label("Worktree (Spawn)")
                                                .when(active_mode == TaskBranchMode::Spawn, |b| {
                                                    b.primary()
                                                })
                                                .when(active_mode != TaskBranchMode::Spawn, |b| {
                                                    b.outline()
                                                })
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    if let Some(sel) = this
                                                        .branch_picker
                                                        .switch_mode(TaskBranchMode::Spawn)
                                                        && let Some(pid) = this
                                                            .snapshot
                                                            .navigation
                                                            .selected_project_id
                                                            .as_deref()
                                                    {
                                                        this.controller.remember_last_branch(
                                                            this.snapshot
                                                                .navigation
                                                                .selected_profile_id
                                                                .as_deref(),
                                                            pid,
                                                            sel.to_last_branch_choice(),
                                                        );
                                                    }
                                                    cx.notify();
                                                })),
                                        )
                                        .child(
                                            Button::new("branch-mode-attach")
                                                .xsmall()
                                                .label("Attach Branch")
                                                .when(active_mode == TaskBranchMode::Attach, |b| {
                                                    b.primary()
                                                })
                                                .when(active_mode != TaskBranchMode::Attach, |b| {
                                                    b.outline()
                                                })
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    let _ = this
                                                        .branch_picker
                                                        .switch_mode(TaskBranchMode::Attach);
                                                    cx.notify();
                                                })),
                                        )
                                        .child(
                                            Button::new("branch-mode-maindir")
                                                .xsmall()
                                                .label("Main Dir")
                                                .when(active_mode == TaskBranchMode::MainDir, |b| {
                                                    b.primary()
                                                })
                                                .when(active_mode != TaskBranchMode::MainDir, |b| {
                                                    b.outline()
                                                })
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    let _ = this
                                                        .branch_picker
                                                        .switch_mode(TaskBranchMode::MainDir);
                                                    cx.notify();
                                                })),
                                        ),
                                );

                            let mut branch_list = v_flex().gap_1();
                            for (idx, item) in buckets
                                .pinned_local
                                .iter()
                                .chain(buckets.other_local.iter())
                                .chain(buckets.remote.iter())
                                .take(10)
                                .enumerate()
                            {
                                let opt = item.clone();
                                let label =
                                    if opt.source == mgs_protocol::task::BranchRefSource::Remote {
                                        format!("origin/{}", opt.name)
                                    } else {
                                        opt.name.clone()
                                    };
                                branch_list = branch_list.child(
                                    Button::new(SharedString::from(format!("branch-opt-{idx}")))
                                        .xsmall()
                                        .ghost()
                                        .label(label)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            match this.branch_picker.select_branch(&opt) {
                                                BranchSelectOutcome::Selected {
                                                    selection,
                                                    notice,
                                                } => {
                                                    this.notice = notice;
                                                    if let Some(pid) = this
                                                        .snapshot
                                                        .navigation
                                                        .selected_project_id
                                                        .as_deref()
                                                    {
                                                        this.controller.remember_last_branch(
                                                            this.snapshot
                                                                .navigation
                                                                .selected_profile_id
                                                                .as_deref(),
                                                            pid,
                                                            selection.to_last_branch_choice(),
                                                        );
                                                    }
                                                }
                                                BranchSelectOutcome::Blocked { reason } => {
                                                    this.notice = Some(reason);
                                                }
                                            }
                                            cx.notify();
                                        })),
                                );
                            }
                            picker_panel = picker_panel.child(branch_list);
                            col.child(picker_panel)
                        },
                    )
                    // 4. Model picker drawer (when open)
                    .when(
                        self.model_picker.open && !self.model_picker.options.is_empty(),
                        |col| {
                            let mut model_panel = v_flex()
                                .w_full()
                                .p_2()
                                .gap_1()
                                .rounded_lg()
                                .bg(p.surface_floating.to_hsla())
                                .border_1()
                                .border_color(p.border_strong.to_hsla());
                            for (idx, opt) in self.model_picker.options.iter().take(12).enumerate()
                            {
                                let opt_clone = opt.clone();
                                model_panel = model_panel.child(
                                    Button::new(SharedString::from(format!("model-opt-{idx}")))
                                        .xsmall()
                                        .ghost()
                                        .label(format!("{} · {}", opt.harness, opt.display_name))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let choice =
                                                this.model_picker.select_option(&opt_clone);
                                            if let Some(pid) = this
                                                .snapshot
                                                .navigation
                                                .selected_project_id
                                                .as_deref()
                                            {
                                                this.controller.remember_last_model(
                                                    this.snapshot
                                                        .navigation
                                                        .selected_profile_id
                                                        .as_deref(),
                                                    pid,
                                                    choice,
                                                );
                                            }
                                            cx.notify();
                                        })),
                                );
                            }
                            col.child(model_panel)
                        },
                    )
                    // 5. Attachment, Mention, Quote & Paste-block chips strip
                    .when(
                        self.model.skill_name.is_some()
                            || !self.model.mentions.is_empty()
                            || !self.model.attachments.is_empty()
                            || !self.model.paste_chips.is_empty()
                            || !self.model.plan_quotes.is_empty(),
                        |col| {
                            let mut chips = h_flex().gap_1p5().flex_wrap().items_center();
                            if let Some(sk) = self.model.skill_name.clone() {
                                chips = chips.child(
                                    Button::new("chip-skill")
                                        .xsmall()
                                        .outline()
                                        .label(format!("Skill: /{sk} ×"))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.model.skill_name = None;
                                            this.persist_draft_now();
                                            cx.notify();
                                        })),
                                );
                            }
                            for (i, m) in self.model.mentions.iter().enumerate() {
                                let path = m.path.clone();
                                chips = chips.child(
                                    Button::new(SharedString::from(format!("chip-mention-{i}")))
                                        .xsmall()
                                        .outline()
                                        .label(format!("@{} ×", m.path))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_mention(&path);
                                            this.persist_draft_now();
                                            cx.notify();
                                        })),
                                );
                            }
                            for (i, att) in self.model.attachments.iter().enumerate() {
                                let aid = att.id.clone();
                                chips = chips.child(
                                    Button::new(SharedString::from(format!("chip-att-{i}")))
                                        .xsmall()
                                        .outline()
                                        .label(format!("📎 {} ×", att.name))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_attachment(&aid);
                                            this.persist_draft_now();
                                            cx.notify();
                                        })),
                                );
                            }
                            for (i, paste) in self.model.paste_chips.iter().enumerate() {
                                let pid = paste.id.clone();
                                chips = chips.child(
                                    Button::new(SharedString::from(format!("chip-paste-{i}")))
                                        .xsmall()
                                        .outline()
                                        .label(format!("{} ×", paste.label()))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_paste_chip(&pid);
                                            cx.notify();
                                        })),
                                );
                            }
                            for (i, q) in self.model.plan_quotes.iter().enumerate() {
                                let qid = q.id.clone();
                                let preview = crate::views::chat::collapse_one_line(&q.text, 36);
                                chips = chips.child(
                                    Button::new(SharedString::from(format!("chip-quote-{i}")))
                                        .xsmall()
                                        .outline()
                                        .label(format!("Quote: {preview} ×"))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_plan_quote(&qid);
                                            this.persist_draft_now();
                                            cx.notify();
                                        })),
                                );
                            }
                            col.child(chips)
                        },
                    )
                    // 6. Main Composer surface: IME-ready multi-line Textarea + toolbar
                    .child(
                        v_flex()
                            .w_full()
                            .p_2()
                            .gap_2()
                            .rounded_lg()
                            .bg(p.surface_sunken.to_hsla())
                            .border_1()
                            .border_color(p.input_border.to_hsla())
                            .child(Textarea::new(&self.textarea))
                            .child(
                                h_flex()
                                    .w_full()
                                    .justify_between()
                                    .items_center()
                                    .flex_wrap()
                                    .gap_2()
                                    // Left controls: BranchWorkspacePicker, Model + Effort, Plan/Execute toggle
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_1()
                                            .flex_wrap()
                                            .when(is_new_task && !is_general, |row| {
                                                row.child(
                                                    Button::new("composer-branch-picker")
                                                        .xsmall()
                                                        .outline()
                                                        .label(self.branch_picker.trigger_label())
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.branch_picker.open =
                                                                !this.branch_picker.open;
                                                            this.model_picker.open = false;
                                                            cx.notify();
                                                        })),
                                                )
                                            })
                                            .child(
                                                Button::new("composer-model-picker")
                                                    .xsmall()
                                                    .outline()
                                                    .label(self.model_picker.model_button_label())
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.model_picker.open =
                                                            !this.model_picker.open;
                                                        this.branch_picker.open = false;
                                                        cx.notify();
                                                    })),
                                            )
                                            .when_some(
                                                self.model_picker.effort_button_label(),
                                                |row, effort| {
                                                    row.child(
                                                        Button::new("composer-effort-cycle")
                                                            .xsmall()
                                                            .ghost()
                                                            .label(format!("Effort: {effort}"))
                                                            .on_click(cx.listener(
                                                                |this, _, _, cx| {
                                                                    if let Some(choice) = this
                                                                        .model_picker
                                                                        .cycle_effort()
                                                                        && let Some(pid) = this
                                                                            .snapshot
                                                                            .navigation
                                                                            .selected_project_id
                                                                            .as_deref()
                                                                    {
                                                                        this.controller
                                                                            .remember_last_model(
                                                                            this.snapshot
                                                                                .navigation
                                                                                .selected_profile_id
                                                                                .as_deref(),
                                                                            pid,
                                                                            choice,
                                                                        );
                                                                    }
                                                                    cx.notify();
                                                                },
                                                            )),
                                                    )
                                                },
                                            )
                                            .child(
                                                Button::new("composer-mode-toggle")
                                                    .xsmall()
                                                    .label(self.model_picker.mode_label())
                                                    .when(
                                                        self.model_picker.interaction_mode
                                                            == TaskInteractionMode::Plan,
                                                        |b| b.primary(),
                                                    )
                                                    .when(
                                                        self.model_picker.interaction_mode
                                                            == TaskInteractionMode::Auto,
                                                        |b| b.outline(),
                                                    )
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.model_picker.toggle_interaction_mode();
                                                        cx.notify();
                                                    })),
                                            ),
                                    )
                                    // Right controls: Live Steer / Queue / Stop Run or Send
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_1()
                                            .when(self.is_running, |row| {
                                                row.child(
                                                    Button::new("composer-stop-run")
                                                        .xsmall()
                                                        .danger()
                                                        .label("Stop Run")
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.stop_active_run(cx);
                                                        })),
                                                )
                                                .child(
                                                    Button::new("composer-queue-turn")
                                                        .xsmall()
                                                        .outline()
                                                        .label("Queue")
                                                        .disabled(!can_send)
                                                        .on_click(cx.listener(
                                                            |this, _, window, cx| {
                                                                this.submit(
                                                                    ComposerDispatchMode::Queue,
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        )),
                                                )
                                                .child(
                                                    Button::new("composer-steer-turn")
                                                        .xsmall()
                                                        .primary()
                                                        .label("Steer")
                                                        .disabled(!can_send)
                                                        .on_click(cx.listener(
                                                            |this, _, window, cx| {
                                                                this.submit(
                                                                    ComposerDispatchMode::Steer,
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        )),
                                                )
                                            })
                                            .when(!self.is_running, |row| {
                                                row.child(
                                                    Button::new("composer-send")
                                                        .small()
                                                        .primary()
                                                        .label(if self.submitting {
                                                            "Sending…"
                                                        } else {
                                                            "Send"
                                                        })
                                                        .disabled(!can_send)
                                                        .on_click(cx.listener(
                                                            |this, _, window, cx| {
                                                                this.submit(
                                                                    ComposerDispatchMode::Normal,
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        )),
                                                )
                                            }),
                                    ),
                            ),
                    )
                    // Optional error/notice footer line
                    .when_some(self.notice.clone(), |col, msg| {
                        col.child(
                            div()
                                .text_xs()
                                .text_color(p.warning.text.to_hsla())
                                .child(msg),
                        )
                    }),
            )
    }
}
