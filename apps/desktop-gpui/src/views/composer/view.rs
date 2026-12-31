//! Native GPUI `ComposerDockView`:
//! - Multi-line `Textarea` with full Chinese IME support
//! - Persisted per-task SQLite draft sync (`DesktopAppController::{load_draft, save_draft, clear_draft}`)
//! - Cmd/Ctrl+Enter send (`InputEvent::PressEnter { secondary: true, .. }`)
//! - Live mid-turn Steer / Queue / Stop Run controls
//! - Slash command popup (`/plan`, `/review`, `/check`, `/ask`, `/compact`, `/clear` + `SKILL.md` skills)
//! - `@` code-root file mention autocomplete
//! - BranchWorkspacePicker (spawn / attach / main_dir + base branch selector)
//! - Native file attachment upload (local zero-hop staging & remote Hub multipart upload)
//! - Antigravity-style Model Picker (with multicolor vendor product logos & search) and
//!   Thinking Depth selector (Plan mode is triggered per-turn via `/plan`, matching Tauri React)
//! - Attachment chips, `@` mention chips, plan quote chips, and large paste-block indicators.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_protocol::project::GENERAL_WORKSPACE_ID;
use mgs_protocol::task::{DiscoveredSkill, TaskBranchMode};
use serde_json::Value;

use crate::state::{
    ConsultTaskRequest, CreateTaskRequest, DesktopAppController, DesktopUiSnapshot, SendTurnRequest,
};
use crate::theme::ui_kit::{
    IconSize, composer_card_shadows, floating_shadows, icon, lucide, native_icon_button,
    native_list_row, recessed_segment_item, recessed_segment_track,
};
use crate::theme::{MangosteenThemeGlobal, MangosteenThemeTokens, model_vendor_icon};

use super::branch_picker::{BranchSelectOutcome, BranchWorkspacePickerModel};
use super::draft::{ComposerAttachmentChip, ComposerDispatchMode, ComposerDockModel};
use super::mentions::{
    AtMentionTrigger, FileMentionCandidate, apply_at_mention, collect_code_root_files,
    detect_at_mention_trigger, match_file_mentions,
};
use super::model_picker::{
    ModelEffortPickerState, effort_description_zh, effort_label_zh, is_high_effort,
};
use super::slash::{
    ParsedSlashInvocation, SlashCommandEntry, SlashTrigger, apply_slash_selection,
    detect_slash_trigger, filter_slash_commands, parse_skills_json, parse_submitted_slash_command,
};

const NEW_TASK_DRAFT_SENTINEL: &str = "__new__";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ComposerPopupKind {
    Branch,
    Model,
}

/// Composer dock view exported to `desktop-shell-views`.
pub struct ComposerDockView {
    controller: Arc<DesktopAppController>,
    snapshot: DesktopUiSnapshot,
    textarea: Entity<TextareaState>,
    model_search_input: Entity<InputState>,
    draft_key: Option<(Option<String>, String, String)>,
    loaded_project_meta_key: Option<(Option<String>, String)>,
    model: ComposerDockModel,
    last_synced_draft_text: String,
    pending_textarea_sync: Option<String>,
    suppress_textarea_change: bool,
    branch_picker: BranchWorkspacePickerModel,
    model_picker: ModelEffortPickerState,
    dismissed_popup_guard: Option<(ComposerPopupKind, Instant)>,
    skills: Vec<DiscoveredSkill>,
    code_root_files: Vec<String>,
    active_slash: Option<(SlashTrigger, Vec<SlashCommandEntry>)>,
    slash_selected_idx: usize,
    active_mention: Option<(AtMentionTrigger, Vec<FileMentionCandidate>)>,
    mention_selected_idx: usize,
    is_running: bool,
    submitting: bool,
    uploading_attachments: bool,
    notice: Option<String>,
    _ui_watch_task: Task<()>,
    _subscriptions: Vec<Subscription>,
}

fn format_attachment_size_short(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{} KB", (bytes + 512) / 1024)
    } else {
        format!("{bytes} B")
    }
}

impl ComposerDockView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let snapshot = controller.ui_snapshot();
        let textarea = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(2)
                .placeholder("输入指令… (/ 命令与技能，@ 引用文件，⌘↵ 发送)")
        });
        let model_search_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("搜索模型、厂商或引擎…")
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

        let sub_model_search = cx.subscribe_in(
            &model_search_input,
            window,
            |_this, _state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    cx.notify();
                }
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
            model_search_input,
            draft_key: None,
            loaded_project_meta_key: None,
            model: ComposerDockModel::new(),
            last_synced_draft_text: String::new(),
            pending_textarea_sync: None,
            suppress_textarea_change: false,
            branch_picker: BranchWorkspacePickerModel::new(),
            model_picker: ModelEffortPickerState::new(),
            dismissed_popup_guard: None,
            skills: Vec::new(),
            code_root_files: Vec::new(),
            active_slash: None,
            slash_selected_idx: 0,
            active_mention: None,
            mention_selected_idx: 0,
            is_running: false,
            submitting: false,
            uploading_attachments: false,
            notice: None,
            _ui_watch_task: ui_watch_task,
            _subscriptions: vec![sub_textarea, sub_model_search],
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
            let persisted_atts: Vec<ComposerAttachmentChip> = persisted
                .attachments
                .iter()
                .filter_map(|v| serde_json::from_value(v.clone()).ok())
                .collect();
            if persisted_atts != self.model.attachments {
                self.model.attachments = persisted_atts;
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
            let max_visible = items.len().min(8);
            if max_visible == 0 {
                self.active_slash = None;
                self.slash_selected_idx = 0;
            } else {
                if self.slash_selected_idx >= max_visible {
                    self.slash_selected_idx = 0;
                }
                self.active_slash = Some((trigger, items));
            }
            self.active_mention = None;
            self.mention_selected_idx = 0;
            return;
        }
        self.active_slash = None;
        self.slash_selected_idx = 0;

        if let Some(trigger) = detect_at_mention_trigger(&self.model.text, caret) {
            let items = match_file_mentions(&self.code_root_files, &trigger.query, 8);
            if items.is_empty() {
                self.active_mention = None;
                self.mention_selected_idx = 0;
            } else {
                if self.mention_selected_idx >= items.len() {
                    self.mention_selected_idx = 0;
                }
                self.active_mention = Some((trigger, items));
            }
        } else {
            self.active_mention = None;
            self.mention_selected_idx = 0;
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
        // Match Tauri React (`Composer.tsx`): normal turns execute autonomously (`auto`);
        // Plan mode is entered per-turn via `/plan`.
        let mode_str = Some(
            if matches!(
                parsed,
                ParsedSlashInvocation::Core {
                    command: mgs_protocol::task::SlashCommandKind::Plan,
                    ..
                }
            ) {
                "plan".to_string()
            } else {
                "auto".to_string()
            },
        );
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

    fn has_any_open_popup(&self) -> bool {
        self.branch_picker.open
            || self.model_picker.open
            || self.active_slash.is_some()
            || self.active_mention.is_some()
    }

    fn handle_capture_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = ev.keystroke.key.as_str();
        let mods = &ev.keystroke.modifiers;
        let plain = !mods.shift && !mods.platform && !mods.control && !mods.alt;

        if let Some((_, entries)) = self.active_slash.clone() {
            let count = entries.len().min(8);
            if count > 0 {
                match key {
                    "down" => {
                        self.slash_selected_idx = (self.slash_selected_idx + 1) % count;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    "up" => {
                        self.slash_selected_idx = (self.slash_selected_idx + count - 1) % count;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    "tab" => {
                        let chosen = entries[self.slash_selected_idx.min(count - 1)].clone();
                        self.select_slash_entry(&chosen, window, cx);
                        cx.stop_propagation();
                        return;
                    }
                    "enter" if plain => {
                        let chosen = entries[self.slash_selected_idx.min(count - 1)].clone();
                        self.select_slash_entry(&chosen, window, cx);
                        cx.stop_propagation();
                        return;
                    }
                    "escape" => {
                        self.active_slash = None;
                        self.slash_selected_idx = 0;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    _ => {}
                }
            }
        }

        if let Some((_, candidates)) = self.active_mention.clone() {
            let count = candidates.len();
            if count > 0 {
                match key {
                    "down" => {
                        self.mention_selected_idx = (self.mention_selected_idx + 1) % count;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    "up" => {
                        self.mention_selected_idx =
                            (self.mention_selected_idx + count - 1) % count;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    "tab" => {
                        let chosen = candidates[self.mention_selected_idx.min(count - 1)]
                            .path
                            .clone();
                        self.select_file_mention(&chosen, window, cx);
                        cx.stop_propagation();
                        return;
                    }
                    "enter" if plain => {
                        let chosen = candidates[self.mention_selected_idx.min(count - 1)]
                            .path
                            .clone();
                        self.select_file_mention(&chosen, window, cx);
                        cx.stop_propagation();
                        return;
                    }
                    "escape" => {
                        self.active_mention = None;
                        self.mention_selected_idx = 0;
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    _ => {}
                }
            }
        }

        if key == "escape" && self.has_any_open_popup() {
            self.close_all_popups(cx);
            cx.stop_propagation();
        }
    }

    fn close_all_popups(&mut self, cx: &mut Context<Self>) {
        if !self.has_any_open_popup() {
            return;
        }
        self.branch_picker.open = false;
        self.model_picker.open = false;
        self.active_slash = None;
        self.active_mention = None;
        cx.notify();
    }

    fn was_just_dismissed_by_mouse_down(&mut self, kind: ComposerPopupKind) -> bool {
        if let Some((prev, at)) = self.dismissed_popup_guard
            && prev == kind
            && at.elapsed() < Duration::from_millis(250)
        {
            self.dismissed_popup_guard = None;
            return true;
        }
        self.dismissed_popup_guard = None;
        false
    }

    /// Opens the native OS file picker and stages chosen files into the current draft as attachments.
    fn open_attachment_picker(&mut self, cx: &mut Context<Self>) {
        if self.uploading_attachments {
            return;
        }
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("选择要上传的附件".into()),
        });
        let controller = Arc::clone(&self.controller);
        let profile_id = self.snapshot.navigation.selected_profile_id.clone();
        let expected_draft_key = self.draft_key.clone();

        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(paths))) = receiver.await else {
                return;
            };
            if paths.is_empty() {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                this.uploading_attachments = true;
                this.notice = None;
                cx.notify();
            });
            let (tx, rx) = smol::channel::bounded(1);
            let ctrl_upload = Arc::clone(&controller);
            controller.local_hub().spawn_on_hub(async move {
                let res = ctrl_upload
                    .upload_attachments(profile_id.as_deref(), &paths)
                    .await;
                let _ = tx.send(res).await;
            });
            let Ok(result) = rx.recv().await else {
                let _ = this.update(cx, |this, cx| {
                    this.uploading_attachments = false;
                    cx.notify();
                });
                return;
            };
            let _ = this.update(cx, |this, cx| {
                this.uploading_attachments = false;
                match result {
                    Ok(metas) => {
                        if this.draft_key == expected_draft_key {
                            for meta in metas {
                                this.model.add_attachment(ComposerAttachmentChip {
                                    id: meta.id,
                                    name: meta.name,
                                    mime_type: Some(meta.mime_type),
                                    size_bytes: Some(meta.size),
                                    path: None,
                                });
                            }
                            this.persist_draft_now();
                        }
                    }
                    Err(err) => {
                        this.notice = Some(format!("附件上传失败：{err}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
}

impl Render for ComposerDockView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(pending) = self.pending_textarea_sync.take() {
            self.apply_textarea_value(pending, window, cx);
        }
        let tokens = self.theme_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let reading_col_w = tokens.density.reading_column_width;
        let is_general = self.is_general_project();
        let is_new_task = self.is_new_task_mode();
        let can_send = !self.submitting && !self.model.is_empty();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint(is_dark).to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();

        // Build optional zero-layout-shift floating overlay popup (rendered via `deferred` +
        // `anchored(Anchor::BottomLeft)` so opening ANY popover never shifts ChatStageView!).
        let floating_overlay: Option<AnyElement> =
            if let Some((_, entries)) = self.active_slash.clone() {
                let selected_idx = self.slash_selected_idx.min(entries.len().saturating_sub(1));
                let mut popup = v_flex()
                    .id("composer-slash-popup")
                    .w(px(440.0))
                    .max_w(px(reading_col_w))
                    .p_1p5()
                    .gap_0p5()
                    .rounded(px(14.0))
                    .bg(p.surface_floating.to_hsla())
                    .border_1()
                    .border_color(p.border_strong.to_hsla())
                    .shadow(floating_shadows(is_dark))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                        cx.stop_propagation();
                    })
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.active_slash.is_some() {
                            this.active_slash = None;
                            this.slash_selected_idx = 0;
                            cx.notify();
                        }
                    }));
                for (i, entry) in entries.iter().take(8).enumerate() {
                    let e_clone = entry.clone();
                    let is_sel = i == selected_idx;
                    popup = popup.child(
                        native_list_row(
                            SharedString::from(format!("slash-item-{i}")),
                            32.0,
                            is_sel,
                            &tokens,
                        )
                        .justify_between()
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            if *hovered && this.slash_selected_idx != i {
                                this.slash_selected_idx = i;
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.select_slash_entry(&e_clone, window, cx);
                        }))
                        .child(
                            h_flex()
                                .items_center()
                                .gap_2()
                                .min_w_0()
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
                                        .text_color(if is_sel {
                                            text_primary
                                        } else {
                                            text_secondary
                                        })
                                        .truncate()
                                        .child(entry.description.clone()),
                                ),
                        )
                        .when_some(entry.badge.clone(), |row, badge| {
                            row.child(
                                div()
                                    .px_1p5()
                                    .py_0p5()
                                    .rounded_md()
                                    .bg(p.surface_sunken.to_hsla())
                                    .text_xs()
                                    .text_color(text_tertiary)
                                    .child(badge),
                            )
                        }),
                    );
                }
                popup = popup.child(
                    h_flex()
                        .px_2p5()
                        .pt_1()
                        .pb_0p5()
                        .justify_between()
                        .items_center()
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(text_tertiary)
                                .child("↑↓ 选择 · ↵ / Tab 确认 · Esc 关闭"),
                        ),
                );
                Some(popup.into_any_element())
            } else if let Some((_, candidates)) = self.active_mention.clone() {
                let selected_idx = self
                    .mention_selected_idx
                    .min(candidates.len().saturating_sub(1));
                let mut popup = v_flex()
                    .id("composer-mention-popup")
                    .w(px(440.0))
                    .max_w(px(reading_col_w))
                    .p_1p5()
                    .gap_0p5()
                    .rounded(px(14.0))
                    .bg(p.surface_floating.to_hsla())
                    .border_1()
                    .border_color(p.border_strong.to_hsla())
                    .shadow(floating_shadows(is_dark))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                        cx.stop_propagation();
                    })
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.active_mention.is_some() {
                            this.active_mention = None;
                            this.mention_selected_idx = 0;
                            cx.notify();
                        }
                    }));
                for (i, cand) in candidates.iter().enumerate() {
                    let path_clone = cand.path.clone();
                    let is_sel = i == selected_idx;
                    popup = popup.child(
                        native_list_row(
                            SharedString::from(format!("mention-item-{i}")),
                            30.0,
                            is_sel,
                            &tokens,
                        )
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            if *hovered && this.mention_selected_idx != i {
                                this.mention_selected_idx = i;
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.select_file_mention(&path_clone, window, cx);
                        }))
                        .child(icon(LucideIcon::FileCode, IconSize::Sm, text_tertiary))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_xs()
                                .text_color(text_primary)
                                .child(cand.path.clone()),
                        ),
                    );
                }
                popup = popup.child(
                    h_flex().px_2p5().pt_1().pb_0p5().child(
                        div()
                            .text_size(px(11.0))
                            .text_color(text_tertiary)
                            .child("↑↓ 选择 · ↵ / Tab 引用 · Esc 关闭"),
                    ),
                );
                Some(popup.into_any_element())
            } else if self.branch_picker.open && is_new_task && !is_general {
                let buckets = self.branch_picker.filtered_buckets();
                let active_mode = self.branch_picker.active_mode;
                let mut picker_panel = v_flex()
                    .id("composer-branch-popup")
                    .w(px(360.0))
                    .max_w(px(reading_col_w))
                    .p_3()
                    .gap_2p5()
                    .rounded(px(14.0))
                    .bg(p.surface_floating.to_hsla())
                    .border_1()
                    .border_color(p.border_strong.to_hsla())
                    .shadow(floating_shadows(is_dark))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                        cx.stop_propagation();
                    })
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.branch_picker.open {
                            this.branch_picker.open = false;
                            this.dismissed_popup_guard =
                                Some((ComposerPopupKind::Branch, Instant::now()));
                            cx.notify();
                        }
                    }))
                    .child(
                        recessed_segment_track(&tokens)
                            .w_full()
                            .child(
                                recessed_segment_item(
                                    "branch-mode-spawn",
                                    "独立工作区",
                                    active_mode == TaskBranchMode::Spawn,
                                    &tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    if let Some(sel) =
                                        this.branch_picker.switch_mode(TaskBranchMode::Spawn)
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
                                recessed_segment_item(
                                    "branch-mode-attach",
                                    "续写分支",
                                    active_mode == TaskBranchMode::Attach,
                                    &tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let _ =
                                        this.branch_picker.switch_mode(TaskBranchMode::Attach);
                                    cx.notify();
                                })),
                            )
                            .child(
                                recessed_segment_item(
                                    "branch-mode-maindir",
                                    "主目录直跑",
                                    active_mode == TaskBranchMode::MainDir,
                                    &tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let _ =
                                        this.branch_picker.switch_mode(TaskBranchMode::MainDir);
                                    cx.notify();
                                })),
                            ),
                    );

                let mut branch_list = v_flex().gap_0p5();
                for (idx, item) in buckets
                    .pinned_local
                    .iter()
                    .chain(buckets.other_local.iter())
                    .chain(buckets.remote.iter())
                    .take(10)
                    .enumerate()
                {
                    let opt = item.clone();
                    let label = if opt.source == mgs_protocol::task::BranchRefSource::Remote {
                        format!("origin/{}", opt.name)
                    } else {
                        opt.name.clone()
                    };
                    branch_list = branch_list.child(
                        native_list_row(
                            SharedString::from(format!("branch-opt-{idx}")),
                            28.0,
                            false,
                            &tokens,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            match this.branch_picker.select_branch(&opt) {
                                BranchSelectOutcome::Selected { selection, notice } => {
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
                        }))
                        .child(lucide(LucideIcon::GitBranch, 12.5, text_tertiary))
                        .child(div().text_xs().text_color(text_primary).child(label)),
                    );
                }
                picker_panel = picker_panel.child(branch_list);
                Some(picker_panel.into_any_element())
            } else if self.model_picker.open && !self.model_picker.options.is_empty() {
                let query = self.model_search_input.read(cx).value().to_string();
                let groups = self.model_picker.grouped_filtered_options(&query);
                let selected_pair = self
                    .model_picker
                    .selected
                    .as_ref()
                    .map(|s| (s.harness.as_str(), s.model.as_str()));
                let supported_efforts = self.model_picker.selected_supported_efforts();
                let cur_effort = self
                    .model_picker
                    .selected
                    .as_ref()
                    .and_then(|s| s.reasoning_effort.as_deref());
                let show_search = self.model_picker.options.len() > 4;

                let mut model_list = v_flex()
                    .id("composer-model-list-scroll")
                    .w_full()
                    .max_h(px(280.0))
                    .overflow_y_scroll()
                    .p_1p5()
                    .gap_2();

                if groups.is_empty() {
                    model_list = model_list.child(
                        div()
                            .py_6()
                            .text_center()
                            .text_xs()
                            .text_color(text_tertiary)
                            .child("未找到匹配的模型"),
                    );
                } else {
                    let mut row_idx = 0usize;
                    for (hid, hlabel, items) in groups {
                        let mut group_col = v_flex().gap_0p5().child(
                            div()
                                .px_2p5()
                                .pt_1()
                                .pb_0p5()
                                .text_size(px(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(text_tertiary)
                                .child(format!("{hlabel} ({hid})")),
                        );
                        for opt in items {
                            let idx = row_idx;
                            row_idx += 1;
                            let is_selected =
                                selected_pair == Some((opt.harness.as_str(), opt.model.as_str()));
                            let vendor = opt.vendor();
                            let opt_clone = opt.clone();
                            let show_id_sub = opt.display_name != opt.model;
                            group_col = group_col.child(
                                native_list_row(
                                    SharedString::from(format!("model-opt-{idx}")),
                                    34.0,
                                    is_selected,
                                    &tokens,
                                )
                                .justify_between()
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    let choice = this.model_picker.select_option(&opt_clone);
                                    this.model_search_input.update(cx, |s, cx| {
                                        s.set_value("", window, cx);
                                    });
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
                                }))
                                .child(
                                    h_flex()
                                        .gap_2p5()
                                        .items_center()
                                        .min_w_0()
                                        .flex_1()
                                        .child(model_vendor_icon(
                                            vendor,
                                            16.0,
                                            is_dark,
                                            text_tertiary,
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(if is_selected {
                                                    FontWeight::SEMIBOLD
                                                } else {
                                                    FontWeight::MEDIUM
                                                })
                                                .text_color(if is_selected {
                                                    p.brand_text.to_hsla()
                                                } else {
                                                    text_primary
                                                })
                                                .truncate()
                                                .child(opt.display_name.clone()),
                                        )
                                        .when(show_id_sub, |r| {
                                            r.child(
                                                div()
                                                    .text_size(px(11.0))
                                                    .text_color(text_tertiary)
                                                    .truncate()
                                                    .child(opt.model.clone()),
                                            )
                                        }),
                                )
                                .child(
                                    h_flex()
                                        .gap_1p5()
                                        .items_center()
                                        .flex_shrink_0()
                                        .child(
                                            div()
                                                .text_size(px(11.0))
                                                .text_color(text_tertiary)
                                                .child(vendor.label()),
                                        )
                                        .when(is_selected, |r| {
                                            r.child(icon(
                                                LucideIcon::Check,
                                                IconSize::Sm,
                                                p.brand_text.to_hsla(),
                                            ))
                                        }),
                                ),
                            );
                        }
                        model_list = model_list.child(group_col);
                    }
                }

                let model_panel = v_flex()
                    .id("composer-model-popup")
                    .w(px(400.0))
                    .max_w(px(reading_col_w))
                    .rounded(px(14.0))
                    .bg(p.surface_floating.to_hsla())
                    .border_1()
                    .border_color(p.border_strong.to_hsla())
                    .shadow(floating_shadows(is_dark))
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| {
                        cx.stop_propagation();
                    })
                    .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                        if this.model_picker.open {
                            this.model_picker.open = false;
                            this.dismissed_popup_guard =
                                Some((ComposerPopupKind::Model, Instant::now()));
                            cx.notify();
                        }
                    }))
                    .when(show_search, |card| {
                        card.child(
                            h_flex()
                                .px_3()
                                .py_2()
                                .gap_2()
                                .items_center()
                                .border_b_1()
                                .border_color(p.border.to_hsla())
                                .child(icon(LucideIcon::Search, IconSize::Sm, text_tertiary))
                                .child(
                                    div().flex_1().child(
                                        Input::new(&self.model_search_input)
                                            .appearance(false)
                                            .bordered(false),
                                    ),
                                ),
                        )
                    })
                    .child(model_list)
                    .when(!supported_efforts.is_empty(), |card| {
                        let hint = cur_effort
                            .map(|e| {
                                format!(
                                    "{} · {}",
                                    effort_label_zh(e),
                                    effort_description_zh(e)
                                )
                            })
                            .unwrap_or_else(|| "跟随模型默认".to_string());
                        card.child(
                            v_flex()
                                .px_3()
                                .py_2p5()
                                .gap_1p5()
                                .bg(p.surface_sunken.to_hsla())
                                .border_t_1()
                                .border_color(p.border.to_hsla())
                                .child(
                                    h_flex()
                                        .justify_between()
                                        .items_center()
                                        .child(
                                            h_flex()
                                                .gap_1p5()
                                                .items_center()
                                                .child(icon(
                                                    LucideIcon::Brain,
                                                    IconSize::Xs,
                                                    text_secondary,
                                                ))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(text_primary)
                                                        .child("思考深度"),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(11.0))
                                                .text_color(text_tertiary)
                                                .child(hint),
                                        ),
                                )
                                .child(recessed_segment_track(&tokens).w_full().children(
                                    supported_efforts.iter().enumerate().map(|(ix, eff)| {
                                        let eff_val = eff.clone();
                                        let is_sel = cur_effort == Some(eff.as_str());
                                        recessed_segment_item(
                                            SharedString::from(format!("model-pop-eff-{ix}")),
                                            effort_label_zh(eff),
                                            is_sel,
                                            &tokens,
                                        )
                                        .flex_1()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if let Some(choice) = this
                                                .model_picker
                                                .select_effort(Some(eff_val.clone()))
                                                && let Some(pid) = this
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
                                        }))
                                    }),
                                )),
                        )
                    });

                Some(model_panel.into_any_element())
            } else {
                None
            };

        v_flex()
            .id("mgs-composer-dock")
            .w_full()
            .px_6()
            .pb_4()
            .pt_2()
            .bg(p.surface_paper.to_hsla())
            .capture_key_down(cx.listener(Self::handle_capture_key_down))
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(reading_col_w))
                    .mx_auto()
                    .gap_2()
                    // Zero-height overlay anchor: renders popovers ABOVE the composer via `deferred`
                    // without shifting ChatStageView or background text by even 1px!
                    .when_some(floating_overlay, |col, overlay| {
                        col.child(
                            div().w_full().h(px(0.0)).child(
                                deferred(
                                    anchored()
                                        .anchor(Anchor::BottomLeft)
                                        .offset(point(px(0.0), px(-8.0)))
                                        .snap_to_window()
                                        .child(overlay),
                                )
                                .with_priority(10),
                            ),
                        )
                    })
                    // 5. Attachment, Mention, Quote & Paste-block chips strip
                    .when(
                        self.model.skill_name.is_some()
                            || !self.model.mentions.is_empty()
                            || !self.model.attachments.is_empty()
                            || !self.model.paste_chips.is_empty()
                            || !self.model.plan_quotes.is_empty(),
                        |col| {
                            let mut chips = h_flex().gap_1p5().flex_wrap().items_center().px_1();
                            if let Some(sk) = self.model.skill_name.clone() {
                                chips = chips.child(
                                    h_flex()
                                        .id("chip-skill")
                                        .cursor_pointer()
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(p.brand_soft.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.model.skill_name = None;
                                            this.persist_draft_now();
                                            cx.notify();
                                        }))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.brand_text.to_hsla())
                                                .child(format!("/{sk}")),
                                        )
                                        .child(lucide(LucideIcon::X, 11.0, p.brand_text.to_hsla())),
                                );
                            }
                            for (i, m) in self.model.mentions.iter().enumerate() {
                                let path = m.path.clone();
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-mention-{i}")))
                                        .cursor_pointer()
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(p.surface_sunken.to_hsla())
                                        .border_1()
                                        .border_color(p.border.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_mention(&path);
                                            this.persist_draft_now();
                                            cx.notify();
                                        }))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_secondary)
                                                .child(format!("@{}", m.path)),
                                        )
                                        .child(lucide(LucideIcon::X, 11.0, text_tertiary)),
                                );
                            }
                            for (i, att) in self.model.attachments.iter().enumerate() {
                                let aid = att.id.clone();
                                let is_img = att
                                    .mime_type
                                    .as_deref()
                                    .is_some_and(|m| m.starts_with("image/"));
                                let size_label = att.size_bytes.map(format_attachment_size_short);
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-att-{i}")))
                                        .h(px(26.0))
                                        .px_2p5()
                                        .gap_1p5()
                                        .rounded_full()
                                        .bg(p.surface_sunken.to_hsla())
                                        .border_1()
                                        .border_color(p.border.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_attachment(&aid);
                                            this.persist_draft_now();
                                            cx.notify();
                                        }))
                                        .child(lucide(
                                            if is_img {
                                                LucideIcon::Image
                                            } else {
                                                LucideIcon::Paperclip
                                            },
                                            12.0,
                                            text_secondary,
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_primary)
                                                .child(att.name.clone()),
                                        )
                                        .when_some(size_label, |row, sz| {
                                            row.child(
                                                div()
                                                    .text_size(px(11.0))
                                                    .text_color(text_tertiary)
                                                    .child(sz),
                                            )
                                        })
                                        .child(lucide(LucideIcon::X, 11.0, text_tertiary)),
                                );
                            }
                            for (i, paste) in self.model.paste_chips.iter().enumerate() {
                                let pid = paste.id.clone();
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-paste-{i}")))
                                        .cursor_pointer()
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(p.surface_sunken.to_hsla())
                                        .border_1()
                                        .border_color(p.border.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_paste_chip(&pid);
                                            cx.notify();
                                        }))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_secondary)
                                                .child(paste.label()),
                                        )
                                        .child(lucide(LucideIcon::X, 11.0, text_tertiary)),
                                );
                            }
                            for (i, q) in self.model.plan_quotes.iter().enumerate() {
                                let qid = q.id.clone();
                                let preview = crate::views::chat::collapse_one_line(&q.text, 36);
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-quote-{i}")))
                                        .cursor_pointer()
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(p.brand_soft.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_plan_quote(&qid);
                                            this.persist_draft_now();
                                            cx.notify();
                                        }))
                                        .child(lucide(LucideIcon::Quote, 11.0, p.brand_text.to_hsla()))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(p.brand_text.to_hsla())
                                                .child(preview),
                                        )
                                        .child(lucide(LucideIcon::X, 11.0, p.brand_text.to_hsla())),
                                );
                            }
                            col.child(chips)
                        },
                    )
                    // 6. Elevated Floating Composer Card (`--surface-raised`, 16px concentric outer radius,
                    //    zero inner Textarea border/box-in-box, crisp ambient+specular shadow)
                    .child(
                        v_flex()
                            .w_full()
                            .px_3p5()
                            .pt_3()
                            .pb_2p5()
                            .gap_1p5()
                            .rounded(px(16.0))
                            .bg(p.surface_raised.to_hsla())
                            .border_1()
                            .border_color(p.input_border.to_hsla())
                            .shadow(composer_card_shadows(is_dark))
                            .child(
                                div().w_full().px_1().child(
                                    Textarea::new(&self.textarea)
                                        .appearance(false)
                                        .bordered(false),
                                ),
                            )
                            .child(
                                h_flex()
                                    .w_full()
                                    .justify_between()
                                    .items_center()
                                    .flex_wrap()
                                    .gap_2()
                                    // Left quiet control chips: Attach + Branch + Unified Model & Thinking Depth Picker
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_1()
                                            .flex_wrap()
                                            .child(
                                                native_icon_button(
                                                    "composer-attach-btn",
                                                    28.0,
                                                    self.uploading_attachments,
                                                    &tokens,
                                                )
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.close_all_popups(cx);
                                                    this.open_attachment_picker(cx);
                                                }))
                                                .child(icon(
                                                    if self.uploading_attachments {
                                                        LucideIcon::LoaderCircle
                                                    } else {
                                                        LucideIcon::Paperclip
                                                    },
                                                    IconSize::Sm,
                                                    if self.uploading_attachments {
                                                        p.brand_text.to_hsla()
                                                    } else {
                                                        text_secondary
                                                    },
                                                )),
                                            )
                                            .when(is_new_task && !is_general, |row| {
                                                row.child(
                                                    h_flex()
                                                        .id("composer-branch-picker")
                                                        .h(px(28.0))
                                                        .px_2()
                                                        .gap_1p5()
                                                        .rounded(px(9.0))
                                                        .items_center()
                                                        .bg(if self.branch_picker.open {
                                                            accent
                                                        } else {
                                                            gpui_kit::transparent_black()
                                                        })
                                                        .hover(move |s| s.bg(accent))
                                                        .active(move |s| s.bg(active_tint))
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            if this
                                                                .was_just_dismissed_by_mouse_down(
                                                                    ComposerPopupKind::Branch,
                                                                )
                                                            {
                                                                cx.notify();
                                                                return;
                                                            }
                                                            this.branch_picker.open =
                                                                !this.branch_picker.open;
                                                            this.model_picker.open = false;
                                                            cx.notify();
                                                        }))
                                                        .child(icon(
                                                            LucideIcon::GitBranch,
                                                            IconSize::Sm,
                                                            text_tertiary,
                                                        ))
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(text_secondary)
                                                                .child(
                                                                    self.branch_picker
                                                                        .trigger_label(),
                                                                ),
                                                        ),
                                                )
                                            })
                                            .child({
                                                let vendor = self.model_picker.selected_vendor();
                                                let model_name =
                                                    self.model_picker.selected_display_name();
                                                let has_efforts = !self
                                                    .model_picker
                                                    .selected_supported_efforts()
                                                    .is_empty();
                                                let cur_effort =
                                                    self.model_picker.effort_button_label();
                                                let effort_label = has_efforts.then(|| {
                                                    cur_effort
                                                        .as_deref()
                                                        .map(effort_label_zh)
                                                        .unwrap_or("默认")
                                                });
                                                let elevated = cur_effort
                                                    .as_deref()
                                                    .is_some_and(is_high_effort);
                                                h_flex()
                                                    .id("composer-model-picker")
                                                    .h(px(28.0))
                                                    .px_2()
                                                    .gap_1p5()
                                                    .rounded(px(9.0))
                                                    .items_center()
                                                    .bg(if self.model_picker.open {
                                                        accent
                                                    } else {
                                                        gpui_kit::transparent_black()
                                                    })
                                                    .hover(move |s| s.bg(accent))
                                                    .active(move |s| s.bg(active_tint))
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        if this.was_just_dismissed_by_mouse_down(
                                                            ComposerPopupKind::Model,
                                                        ) {
                                                            cx.notify();
                                                            return;
                                                        }
                                                        this.model_picker.open =
                                                            !this.model_picker.open;
                                                        this.branch_picker.open = false;
                                                        cx.notify();
                                                    }))
                                                    .child(model_vendor_icon(
                                                        vendor,
                                                        15.0,
                                                        is_dark,
                                                        text_tertiary,
                                                    ))
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::MEDIUM)
                                                            .text_color(text_primary)
                                                            .child(model_name),
                                                    )
                                                    .when_some(effort_label, |btn, eff_text| {
                                                        btn.child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(text_tertiary)
                                                                .child("·"),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(if elevated {
                                                                    FontWeight::SEMIBOLD
                                                                } else {
                                                                    FontWeight::NORMAL
                                                                })
                                                                .text_color(if elevated {
                                                                    p.brand_text.to_hsla()
                                                                } else {
                                                                    text_secondary
                                                                })
                                                                .child(eff_text),
                                                        )
                                                    })
                                                    .child(icon(
                                                        if self.model_picker.open {
                                                            LucideIcon::ChevronUp
                                                        } else {
                                                            LucideIcon::ChevronDown
                                                        },
                                                        IconSize::Xs,
                                                        text_tertiary,
                                                    ))
                                            }),
                                    )
                                    // Right action cluster: circular monochrome Send OR Stop/Steer/Queue
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_1p5()
                                            .when(self.is_running, |row| {
                                                row.when(can_send, |r| {
                                                    r.child(
                                                        h_flex()
                                                            .id("composer-queue-turn")
                                                            .cursor_pointer()
                                                            .h(px(28.0))
                                                            .px_2p5()
                                                            .gap_1()
                                                            .rounded_full()
                                                            .border_1()
                                                            .border_color(p.border_strong.to_hsla())
                                                            .items_center()
                                                            .hover(move |s| s.bg(accent))
                                                            .on_click(cx.listener(
                                                                |this, _, window, cx| {
                                                                    this.submit(
                                                                        ComposerDispatchMode::Queue,
                                                                        window,
                                                                        cx,
                                                                    );
                                                                },
                                                            ))
                                                            .child(lucide(
                                                                LucideIcon::ListPlus,
                                                                13.0,
                                                                text_secondary,
                                                            ))
                                                            .child(
                                                                div()
                                                                    .text_xs()
                                                                    .text_color(text_primary)
                                                                    .child("排队"),
                                                            ),
                                                    )
                                                    .child(
                                                        h_flex()
                                                            .id("composer-steer-turn")
                                                            .cursor_pointer()
                                                            .h(px(28.0))
                                                            .px_2p5()
                                                            .gap_1()
                                                            .rounded_full()
                                                            .bg(p.primary.to_hsla())
                                                            .items_center()
                                                            .on_click(cx.listener(
                                                                |this, _, window, cx| {
                                                                    this.submit(
                                                                        ComposerDispatchMode::Steer,
                                                                        window,
                                                                        cx,
                                                                    );
                                                                },
                                                            ))
                                                            .child(lucide(
                                                                LucideIcon::CornerDownRight,
                                                                13.0,
                                                                p.primary_foreground.to_hsla(),
                                                            ))
                                                            .child(
                                                                div()
                                                                    .text_xs()
                                                                    .font_weight(
                                                                        FontWeight::MEDIUM,
                                                                    )
                                                                    .text_color(
                                                                        p.primary_foreground
                                                                            .to_hsla(),
                                                                    )
                                                                    .child("插话"),
                                                            ),
                                                    )
                                                })
                                                .child(
                                                    div()
                                                        .id("composer-stop-run")
                                                        .cursor_pointer()
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .size(px(30.0))
                                                        .rounded_full()
                                                        .bg(p.danger.solid.to_hsla())
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.stop_active_run(cx);
                                                        }))
                                                        .child(lucide(
                                                            LucideIcon::Square,
                                                            11.5,
                                                            p.danger.on_solid.to_hsla(),
                                                        )),
                                                )
                                            })
                                            .when(!self.is_running, |row| {
                                                row.child(
                                                    div()
                                                        .id("composer-send")
                                                        .when(can_send, |d| d.cursor_pointer())
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .size(px(30.0))
                                                        .rounded_full()
                                                        .bg(if can_send {
                                                            p.primary.to_hsla()
                                                        } else {
                                                            p.surface_sunken.to_hsla()
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _, window, cx| {
                                                                if can_send {
                                                                    this.submit(
                                                                        ComposerDispatchMode::Normal,
                                                                        window,
                                                                        cx,
                                                                    );
                                                                }
                                                            },
                                                        ))
                                                        .child(lucide(
                                                            LucideIcon::ArrowUp,
                                                            15.0,
                                                            if can_send {
                                                                p.primary_foreground.to_hsla()
                                                            } else {
                                                                text_tertiary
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
                                .px_1()
                                .text_xs()
                                .text_color(p.warning.text.to_hsla())
                                .child(msg),
                        )
                    }),
            )
    }
}
