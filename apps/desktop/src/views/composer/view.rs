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

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_protocol::project::GENERAL_WORKSPACE_ID;
use mgs_protocol::runs::{ElicitationAction, ElicitationFieldKind, PendingElicitationItem};
use mgs_protocol::task::{DiscoveredSkill, TaskBranchMode, TaskInteractionMode};
use serde_json::Value;

use crate::state::{
    ConsultTaskRequest, CreateTaskRequest, DesktopAppController, DesktopUiSnapshot, SendTurnRequest,
};
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, approval_option_row, composer_card_shadows, floating_shadows, icon,
    inline_banner, native_icon_button, native_list_row, recessed_segment_item,
    recessed_segment_track, status_pill,
};
use crate::theme::{MangosteenThemeGlobal, MangosteenThemeTokens, model_vendor_icon};
use crate::views::chat::{ApprovalRiskTone, ElicitationCardModel, SECRET_MASK_DISPLAY};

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
    branch_search_input: Entity<InputState>,
    draft_key: Option<(Option<String>, String, String)>,
    loaded_project_meta_key: Option<(Option<String>, String)>,
    model: ComposerDockModel,
    last_synced_draft_text: String,
    pending_textarea_sync: Option<String>,
    suppress_textarea_change: bool,
    _draft_save_task: Option<Task<()>>,
    branch_picker: BranchWorkspacePickerModel,
    branch_selected_idx: usize,
    model_picker: ModelEffortPickerState,
    model_selected_idx: usize,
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
    /// Double-Esc guard preventing accidental run cancellation while streaming.
    last_escape_at: Option<Instant>,
    /// In-place desktop approval morphing state (lossless Steer override preserves user draft).
    elicitation_cards: Vec<ElicitationCardModel>,
    active_elicitation_idx: usize,
    steer_override: bool,
    elicitation_attempted_submit: HashSet<String>,
    elicitation_opened_urls: HashSet<String>,
    copied_url_card_id: Option<String>,
    _copied_url_task: Option<Task<()>>,
    elicitation_inputs: HashMap<String, Entity<InputState>>,
    elicitation_custom_inputs: HashMap<String, Entity<InputState>>,
    _nav_watch_task: Task<()>,
    _ws_watch_task: Task<()>,
    _elicit_watch_task: Task<()>,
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
                .auto_grow(2, 8)
                .placeholder("输入指令…")
        });
        let model_search_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("搜索模型、厂商或引擎…"));
        let branch_search_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("搜索本地或远程分支…"));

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
            |this, _state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    this.model_selected_idx = 0;
                    cx.notify();
                }
            },
        );

        let sub_branch_search = cx.subscribe_in(
            &branch_search_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    this.branch_picker.query = state.read(cx).value().to_string();
                    this.branch_selected_idx = 0;
                    cx.notify();
                }
            },
        );

        // Domain-isolated subscriptions: ZERO 60Hz stream delta wakeups on ComposerDockView!
        let (nav_tx, nav_rx) = smol::channel::bounded::<u64>(4);
        let mut nav_watch = controller.subscribe_nav_changes();
        controller.local_hub().spawn_on_hub(async move {
            while nav_watch.changed().await.is_ok() {
                let rev = *nav_watch.borrow();
                match nav_tx.try_send(rev) {
                    Ok(()) | Err(smol::channel::TrySendError::Full(_)) => {}
                    Err(smol::channel::TrySendError::Closed(_)) => break,
                }
            }
        });
        let nav_watch_task = cx.spawn(async move |this, cx| {
            while nav_rx.recv().await.is_ok() {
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

        let (ws_tx, ws_rx) = smol::channel::bounded::<u64>(4);
        let mut ws_watch = controller.subscribe_workspace_changes();
        controller.local_hub().spawn_on_hub(async move {
            while ws_watch.changed().await.is_ok() {
                let rev = *ws_watch.borrow();
                match ws_tx.try_send(rev) {
                    Ok(()) | Err(smol::channel::TrySendError::Full(_)) => {}
                    Err(smol::channel::TrySendError::Closed(_)) => break,
                }
            }
        });
        let ws_watch_task = cx.spawn(async move |this, cx| {
            while ws_rx.recv().await.is_ok() {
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

        let (elicit_tx, elicit_rx) = smol::channel::bounded::<u64>(4);
        let mut elicit_watch = controller.subscribe_elicitation_changes();
        controller.local_hub().spawn_on_hub(async move {
            while elicit_watch.changed().await.is_ok() {
                let rev = *elicit_watch.borrow();
                match elicit_tx.try_send(rev) {
                    Ok(()) | Err(smol::channel::TrySendError::Full(_)) => {}
                    Err(smol::channel::TrySendError::Closed(_)) => break,
                }
            }
        });
        let elicit_watch_task = cx.spawn(async move |this, cx| {
            while elicit_rx.recv().await.is_ok() {
                let ok = this
                    .update(cx, |this, cx| {
                        this.sync_elicitations();
                        cx.notify();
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
            branch_search_input,
            draft_key: None,
            loaded_project_meta_key: None,
            model: ComposerDockModel::new(),
            last_synced_draft_text: String::new(),
            pending_textarea_sync: None,
            suppress_textarea_change: false,
            _draft_save_task: None,
            branch_picker: BranchWorkspacePickerModel::new(),
            branch_selected_idx: 0,
            model_picker: ModelEffortPickerState::new(),
            model_selected_idx: 0,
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
            last_escape_at: None,
            elicitation_cards: Vec::new(),
            active_elicitation_idx: 0,
            steer_override: false,
            elicitation_attempted_submit: HashSet::new(),
            elicitation_opened_urls: HashSet::new(),
            copied_url_card_id: None,
            _copied_url_task: None,
            elicitation_inputs: HashMap::new(),
            elicitation_custom_inputs: HashMap::new(),
            _nav_watch_task: nav_watch_task,
            _ws_watch_task: ws_watch_task,
            _elicit_watch_task: elicit_watch_task,
            _subscriptions: vec![sub_textarea, sub_model_search, sub_branch_search],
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
            // Flush any pending debounced draft edit for the previous task before switching!
            if self._draft_save_task.take().is_some() {
                self.persist_draft_now();
            }
            self.steer_override = false;
            self.last_escape_at = None;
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
            self.refresh_popups(cx);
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
            if self._draft_save_task.is_none()
                && persisted.text != self.last_synced_draft_text
                && persisted.text != self.model.assemble_submission_text().0
            {
                self.model.text = persisted.text.clone();
                self.last_synced_draft_text = persisted.text.clone();
                if let Some(win) = window {
                    self.apply_textarea_value(persisted.text, win, cx);
                } else {
                    self.pending_textarea_sync = Some(persisted.text);
                }
                self.refresh_popups(cx);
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

        self.sync_elicitations();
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
                this.refresh_popups(cx);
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

    fn focus_textarea(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.textarea.update(cx, |s, cx| s.focus(window, cx));
    }

    fn on_textarea_changed(&mut self, next_text: String, cx: &mut Context<Self>) {
        if self.suppress_textarea_change || next_text == self.model.text {
            return;
        }
        // Fold large pastes exclusively into `paste_chips` and restore pre-paste text in textarea.
        if let Some(restored_text) = self.model.apply_text_edit(next_text) {
            self.pending_textarea_sync = Some(restored_text);
        }
        self.refresh_popups(cx);
        self.schedule_debounced_draft_persist(cx);
        self.sync_elicitations();
        cx.notify();
    }

    fn schedule_debounced_draft_persist(&mut self, cx: &mut Context<Self>) {
        self._draft_save_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(300))
                .await;
            let _ = this.update(cx, |this, _cx| {
                this._draft_save_task = None;
                this.persist_draft_now();
            });
        }));
    }

    fn persist_draft_now(&mut self) {
        self._draft_save_task = None;
        let Some((profile_id, project_id, task_id)) = &self.draft_key else {
            return;
        };
        let draft = self.model.to_persisted_draft();
        self.last_synced_draft_text = draft.text.clone();
        let _ = self
            .controller
            .save_draft(profile_id.as_deref(), project_id, task_id, &draft);
    }

    fn refresh_popups(&mut self, cx: &App) {
        let caret = if self.pending_textarea_sync.is_some() {
            self.model.text.len()
        } else {
            let raw = self.textarea.read(cx).cursor();
            if raw <= self.model.text.len() && self.model.text.is_char_boundary(raw) {
                raw
            } else {
                self.model.text.len()
            }
        };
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
            self.focus_textarea(window, cx);
            return;
        }
        let (next_text, skill_name) = apply_slash_selection(&self.model.text, &trigger, entry);
        self.model.text = next_text.clone();
        if let Some(sk) = skill_name {
            self.model.skill_name = Some(sk);
        }
        self.apply_textarea_value(next_text, window, cx);
        self.active_slash = None;
        self.slash_selected_idx = 0;
        self.persist_draft_now();
        self.focus_textarea(window, cx);
        self.sync_elicitations();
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
        self.mention_selected_idx = 0;
        self.persist_draft_now();
        self.focus_textarea(window, cx);
        self.sync_elicitations();
        cx.notify();
    }

    fn clear_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self._draft_save_task = None;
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
        self.sync_elicitations();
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
            self.notice = Some("请先选择项目".to_string());
            cx.notify();
            return;
        };
        let has_preview_contexts = self
            .snapshot
            .navigation
            .selected_task_id
            .as_deref()
            .is_some_and(|tid| {
                !self
                    .controller
                    .list_preview_contexts(
                        self.snapshot.navigation.selected_profile_id.as_deref(),
                        &project_id,
                        tid,
                    )
                    .is_empty()
            });
        if !self.model.has_sendable_content() && !has_preview_contexts {
            return;
        }
        let profile_id = self.snapshot.navigation.selected_profile_id.clone();
        let (assembled_text, paste_blocks) = self.model.assemble_submission_text();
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
                self.focus_textarea(window, cx);
                return;
            }
            ParsedSlashInvocation::Skill { skill_name, .. } => Some(skill_name.clone()),
            _ => self.model.skill_name.clone(),
        };

        let target = self.model_picker.to_target_json();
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
                self.model_picker.mode_api_str().to_string()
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

        // Optimistically clear textarea and SQLite draft; restore ALL draft fields on failure.
        let prev_text = self.model.text.clone();
        let prev_paste_chips = self.model.paste_chips.clone();
        let prev_attachments = self.model.attachments.clone();
        let prev_mentions = self.model.mentions.clone();
        let prev_skill_name = self.model.skill_name.clone();
        let prev_plan_quotes = self.model.plan_quotes.clone();
        let prev_diff_comments = self.model.diff_comments.clone();
        let expected_draft_key = self.draft_key.clone();
        self.clear_draft(window, cx);
        self.focus_textarea(window, cx);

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
                        this.model.attachments = prev_attachments;
                        this.model.mentions = prev_mentions;
                        this.model.skill_name = prev_skill_name;
                        this.model.plan_quotes = prev_plan_quotes;
                        this.model.diff_comments = prev_diff_comments;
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
        self.last_escape_at = None;
        self.notice = None;
        self.sync_elicitations();
        cx.notify();
    }

    /// Synchronizes pending elicitations for the active task so Composer morphs in place.
    fn sync_elicitations(&mut self) {
        let Some(project_id) = self.snapshot.navigation.selected_project_id.as_deref() else {
            self.elicitation_cards.clear();
            self.active_elicitation_idx = 0;
            self.steer_override = false;
            return;
        };
        let Some(task_id) = self.snapshot.navigation.selected_task_id.as_deref() else {
            self.elicitation_cards.clear();
            self.active_elicitation_idx = 0;
            self.steer_override = false;
            return;
        };

        let mut items: Vec<PendingElicitationItem> = Vec::new();
        let mut seen_ids = HashSet::new();

        if let Ok(reducer) = self.controller.stream_reducer().read() {
            for item in &reducer.pending_elicitations {
                if item.task_id == task_id
                    && item
                        .project_id
                        .as_deref()
                        .is_none_or(|pid| pid == project_id)
                    && seen_ids.insert(item.elicitation_id.clone())
                {
                    items.push(item.clone());
                }
            }
        }
        for ws_item in &self.snapshot.workspace.elicitations {
            if ws_item.task_id.as_deref() == Some(task_id)
                && ws_item
                    .project_id
                    .as_deref()
                    .is_none_or(|pid| pid == project_id)
                && seen_ids.insert(ws_item.elicitation_id.clone())
                && let Ok(parsed) =
                    serde_json::from_value::<PendingElicitationItem>(ws_item.raw.clone())
            {
                items.push(parsed);
            }
        }

        let mut existing_by_id: HashMap<String, ElicitationCardModel> = self
            .elicitation_cards
            .drain(..)
            .map(|c| (c.item.elicitation_id.clone(), c))
            .collect();
        let mut next_cards = Vec::with_capacity(items.len());
        for item in items {
            if let Some(prev) = existing_by_id.remove(&item.elicitation_id) {
                next_cards.push(prev);
            } else {
                next_cards.push(ElicitationCardModel::new(item));
            }
        }
        let live_ids: HashSet<String> = next_cards
            .iter()
            .map(|c| c.item.elicitation_id.clone())
            .collect();
        self.elicitation_attempted_submit
            .retain(|id| live_ids.contains(id));
        self.elicitation_opened_urls
            .retain(|id| live_ids.contains(id));

        let live_keys: HashSet<String> = next_cards
            .iter()
            .flat_map(|c| {
                let eid = c.item.elicitation_id.clone();
                c.item
                    .fields
                    .iter()
                    .map(move |f| format!("{eid}::{}", f.key))
            })
            .collect();
        self.elicitation_inputs.retain(|k, _| live_keys.contains(k));
        self.elicitation_custom_inputs
            .retain(|k, _| live_keys.contains(k));

        if next_cards.is_empty() {
            self.steer_override = false;
        }
        self.elicitation_cards = next_cards;
        if self.active_elicitation_idx >= self.elicitation_cards.len() {
            self.active_elicitation_idx = 0;
        }
    }

    fn is_in_approval_mode(&self) -> bool {
        !self.elicitation_cards.is_empty() && !self.steer_override
    }

    fn has_focused_elicitation_input(&self, window: &Window, cx: &App) -> bool {
        self.elicitation_inputs
            .values()
            .chain(self.elicitation_custom_inputs.values())
            .any(|input| input.read(cx).focus_handle(cx).is_focused(window))
    }

    fn has_composing_elicitation_input(&self, cx: &App) -> bool {
        self.elicitation_inputs
            .values()
            .chain(self.elicitation_custom_inputs.values())
            .any(|input| input.read(cx).is_composing())
    }

    fn clear_elicitation_custom_input_widget(
        &mut self,
        card_id: &str,
        field_key: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let map_key = format!("{card_id}::{field_key}");
        if let Some(custom_entity) = self.elicitation_custom_inputs.get(&map_key).cloned() {
            custom_entity.update(cx, |s, cx| s.set_value("", window, cx));
        }
    }

    fn copy_elicitation_url_with_feedback(
        &mut self,
        card_id: String,
        url: String,
        cx: &mut Context<Self>,
    ) {
        cx.write_to_clipboard(ClipboardItem::new_string(url));
        self.copied_url_card_id = Some(card_id.clone());
        cx.notify();
        self._copied_url_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(1600))
                .await;
            let _ = this.update(cx, |this, cx| {
                if this.copied_url_card_id.as_deref() == Some(card_id.as_str()) {
                    this.copied_url_card_id = None;
                    cx.notify();
                }
            });
        }));
    }

    fn ensure_elicitation_input(
        &mut self,
        card_id: &str,
        field_key: &str,
        is_secret: bool,
        placeholder: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        let map_key = format!("{card_id}::{field_key}");
        if let Some(existing) = self.elicitation_inputs.get(&map_key) {
            return existing.clone();
        }
        let initial = self
            .elicitation_cards
            .iter()
            .find(|c| c.item.elicitation_id == card_id)
            .map(|c| c.initial_input_text(field_key))
            .unwrap_or_default();
        let ph = placeholder.to_string();
        let entity = cx.new(|cx| {
            let state = InputState::new(window, cx).placeholder(ph);
            if is_secret { state.masked(true) } else { state }
        });
        if !initial.is_empty() {
            entity.update(cx, |s, cx| s.set_value(initial, window, cx));
        }
        let cid = card_id.to_string();
        let fkey = field_key.to_string();
        let sub = cx.subscribe_in(
            &entity,
            window,
            move |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    if let Some(card) = this
                        .elicitation_cards
                        .iter_mut()
                        .find(|c| c.item.elicitation_id == cid)
                    {
                        let is_num = card
                            .item
                            .fields
                            .iter()
                            .find(|f| f.key == fkey)
                            .is_some_and(|f| f.kind == ElicitationFieldKind::Number);
                        if is_num {
                            card.set_number_from_str(&fkey, &val);
                        } else {
                            card.set_text(&fkey, val);
                        }
                        cx.notify();
                    }
                }
            },
        );
        self._subscriptions.push(sub);
        self.elicitation_inputs.insert(map_key, entity.clone());
        entity
    }

    fn ensure_elicitation_custom_input(
        &mut self,
        card_id: &str,
        field_key: &str,
        is_secret: bool,
        placeholder: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        let map_key = format!("{card_id}::{field_key}");
        if let Some(existing) = self.elicitation_custom_inputs.get(&map_key) {
            return existing.clone();
        }
        let initial = self
            .elicitation_cards
            .iter()
            .find(|c| c.item.elicitation_id == card_id)
            .and_then(|c| c.drafts.get(field_key))
            .map(|d| d.custom_text.clone())
            .unwrap_or_default();
        let ph = placeholder.to_string();
        let entity = cx.new(|cx| {
            let state = InputState::new(window, cx).placeholder(ph);
            if is_secret { state.masked(true) } else { state }
        });
        if !initial.is_empty() {
            entity.update(cx, |s, cx| s.set_value(initial, window, cx));
        }
        let cid = card_id.to_string();
        let fkey = field_key.to_string();
        let sub = cx.subscribe_in(
            &entity,
            window,
            move |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::Change) {
                    let val = state.read(cx).value().to_string();
                    if let Some(card) = this
                        .elicitation_cards
                        .iter_mut()
                        .find(|c| c.item.elicitation_id == cid)
                    {
                        card.set_custom_text(&fkey, val);
                        cx.notify();
                    }
                }
            },
        );
        self._subscriptions.push(sub);
        self.elicitation_custom_inputs
            .insert(map_key, entity.clone());
        entity
    }

    fn submit_elicitation(
        &mut self,
        card_index: usize,
        action: ElicitationAction,
        apply_recommended: bool,
        cx: &mut Context<Self>,
    ) {
        let profile_id = self.snapshot.navigation.selected_profile_id.clone();
        let Some(card) = self.elicitation_cards.get_mut(card_index) else {
            return;
        };
        if card.submitting {
            return;
        }
        if apply_recommended {
            let _ = card.apply_all_recommended();
        }
        let eid = card.item.elicitation_id.clone();
        if action == ElicitationAction::Accept {
            self.elicitation_attempted_submit.insert(eid.clone());
        }
        let url_to_open = if action == ElicitationAction::Accept
            && card.is_url_mode()
            && !self.elicitation_opened_urls.contains(&eid)
        {
            card.safe_url()
        } else {
            None
        };
        let req = match card.to_answer_request(profile_id, action) {
            Ok(req) => req,
            Err(validation) => {
                card.last_submit_error = validation.error;
                cx.notify();
                return;
            }
        };
        if let Some(safe_url) = url_to_open {
            cx.open_url(&safe_url);
            self.elicitation_opened_urls.insert(eid.clone());
        }
        card.submitting = true;
        card.last_submit_error = None;
        let controller = Arc::clone(&self.controller);
        let (tx, rx) = smol::channel::bounded(1);

        self.controller.local_hub().spawn_on_hub(async move {
            let res = controller.answer_elicitation(req).await;
            let _ = tx.send(res).await;
        });

        cx.spawn(async move |this, cx| {
            let Ok(res) = rx.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if let Some(card) = this
                    .elicitation_cards
                    .iter_mut()
                    .find(|c| c.item.elicitation_id == eid)
                {
                    card.submitting = false;
                    if let Err(err) = res {
                        card.last_submit_error = Some(err);
                    }
                }
                this.sync_elicitations();
                cx.notify();
            });
        })
        .detach();

        self.sync_elicitations();
        cx.notify();
    }

    fn has_any_open_popup(&self) -> bool {
        self.branch_picker.open
            || self.model_picker.open
            || self.active_slash.is_some()
            || self.active_mention.is_some()
    }

    fn close_model_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.model_picker.open = false;
        self.model_selected_idx = 0;
        self.model_search_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.focus_textarea(window, cx);
    }

    fn close_branch_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.branch_picker.open = false;
        self.branch_picker.query.clear();
        self.branch_selected_idx = 0;
        self.branch_search_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.focus_textarea(window, cx);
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

        // Model Picker keyboard navigation (Up/Down/Enter/Esc) when search input is not IME-composing
        if self.model_picker.open && !self.model_search_input.read(cx).is_composing() {
            let query = self.model_search_input.read(cx).value().to_string();
            let flat = self.model_picker.flat_filtered_options(&query);
            let count = flat.len();
            match key {
                "down" if count > 0 => {
                    self.model_selected_idx = (self.model_selected_idx + 1) % count;
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "up" if count > 0 => {
                    self.model_selected_idx = (self.model_selected_idx + count - 1) % count;
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "enter" if plain && count > 0 => {
                    let chosen = flat[self.model_selected_idx.min(count - 1)].clone();
                    let choice = self.model_picker.select_option(&chosen);
                    if let Some(pid) = self.snapshot.navigation.selected_project_id.as_deref() {
                        self.controller.remember_last_model(
                            self.snapshot.navigation.selected_profile_id.as_deref(),
                            pid,
                            choice,
                        );
                    }
                    self.close_model_picker(window, cx);
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "escape" => {
                    self.close_model_picker(window, cx);
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                _ => {}
            }
        }

        // Branch Picker keyboard navigation (Up/Down/Enter/Esc) when search input is not IME-composing
        if self.branch_picker.open && !self.branch_search_input.read(cx).is_composing() {
            let flat = self.branch_picker.flat_filtered_options();
            let count = flat.len();
            match key {
                "down" if count > 0 => {
                    self.branch_selected_idx = (self.branch_selected_idx + 1) % count;
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "up" if count > 0 => {
                    self.branch_selected_idx = (self.branch_selected_idx + count - 1) % count;
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "enter" if plain && count > 0 => {
                    let opt = flat[self.branch_selected_idx.min(count - 1)].clone();
                    match self.branch_picker.select_branch(&opt) {
                        BranchSelectOutcome::Selected { selection, notice } => {
                            self.notice = notice;
                            if let Some(pid) =
                                self.snapshot.navigation.selected_project_id.as_deref()
                            {
                                self.controller.remember_last_branch(
                                    self.snapshot.navigation.selected_profile_id.as_deref(),
                                    pid,
                                    selection.to_last_branch_choice(),
                                );
                            }
                            self.close_branch_picker(window, cx);
                        }
                        BranchSelectOutcome::Blocked { reason } => {
                            self.notice = Some(reason);
                        }
                    }
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                "escape" => {
                    self.close_branch_picker(window, cx);
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                _ => {}
            }
        }

        let textarea_composing = self.textarea.read(cx).is_composing();

        if !textarea_composing && let Some((_, entries)) = self.active_slash.clone() {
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
                        self.focus_textarea(window, cx);
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    _ => {}
                }
            }
        }

        if !textarea_composing && let Some((_, candidates)) = self.active_mention.clone() {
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
                        self.mention_selected_idx = (self.mention_selected_idx + count - 1) % count;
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
                        self.focus_textarea(window, cx);
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    _ => {}
                }
            }
        }

        if key == "escape" && self.has_any_open_popup() {
            self.close_all_popups(window, cx);
            cx.stop_propagation();
            return;
        }

        // Shift+Tab toggles Auto / Plan mode when in normal composer mode and not composing IME
        if !self.is_in_approval_mode()
            && !textarea_composing
            && key == "tab"
            && mods.shift
            && !mods.platform
            && !mods.control
            && !mods.alt
        {
            self.model_picker.toggle_interaction_mode();
            cx.stop_propagation();
            cx.notify();
            return;
        }

        // In-place approval mode shortcuts:
        // - Cmd/Ctrl+Enter submits active approval (unless IME composing)
        // - Esc declines active approval (unless IME composing)
        // - 1-9 quick-select option ONLY when no elicitation text/custom input is focused
        if self.is_in_approval_mode() {
            let composing = self.has_composing_elicitation_input(cx);
            let idx = self
                .active_elicitation_idx
                .min(self.elicitation_cards.len().saturating_sub(1));

            if !composing && key == "enter" && (mods.platform || mods.control) {
                self.submit_elicitation(idx, ElicitationAction::Accept, false, cx);
                cx.stop_propagation();
                return;
            }
            if !composing && key == "escape" {
                self.submit_elicitation(idx, ElicitationAction::Decline, false, cx);
                cx.stop_propagation();
                return;
            }

            if plain
                && !self.has_focused_elicitation_input(window, cx)
                && key.len() == 1
                && let Some(digit) = key.chars().next().and_then(|c| c.to_digit(10))
                && (1..=9).contains(&digit)
            {
                let opt_idx = (digit - 1) as usize;
                let mut clear_custom: Option<(String, String)> = None;
                let mut handled = false;
                if let Some(card) = self.elicitation_cards.get_mut(idx)
                    && let Some(field) = card.active_field().cloned()
                {
                    match field.kind {
                        ElicitationFieldKind::SingleSelect => {
                            if let Some(opt) = field.options.as_ref().and_then(|o| o.get(opt_idx)) {
                                card.set_single_select(&field.key, opt.value.clone());
                                if card
                                    .drafts
                                    .get(&field.key)
                                    .is_some_and(|d| d.custom_text.is_empty())
                                {
                                    clear_custom =
                                        Some((card.item.elicitation_id.clone(), field.key.clone()));
                                }
                                if let Some(next_i) = card.next_unanswered_field_index() {
                                    card.select_field_index(next_i);
                                }
                                handled = true;
                            }
                        }
                        ElicitationFieldKind::MultiSelect => {
                            if let Some(opt) = field.options.as_ref().and_then(|o| o.get(opt_idx)) {
                                card.toggle_multi_select(&field.key, &opt.value);
                                handled = true;
                            }
                        }
                        ElicitationFieldKind::Boolean if opt_idx <= 1 => {
                            card.set_boolean(&field.key, opt_idx == 0);
                            handled = true;
                        }
                        _ => {}
                    }
                }
                if let Some((cid, fk)) = clear_custom {
                    self.clear_elicitation_custom_input_widget(&cid, &fk, window, cx);
                }
                if handled {
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
            }
        }

        // Double-Esc safety guard while running: arm within 1500ms window before stopping run.
        if key == "escape" && self.is_running && !self.is_in_approval_mode() {
            let now = Instant::now();
            if let Some(prev) = self.last_escape_at
                && now.duration_since(prev) <= Duration::from_millis(1500)
            {
                self.stop_active_run(cx);
            } else {
                self.last_escape_at = Some(now);
                self.notice = Some("再按一次 Esc 停止当前运行".to_string());
                cx.notify();
            }
            cx.stop_propagation();
        }
    }

    fn close_all_popups(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.has_any_open_popup() {
            return;
        }
        if self.branch_picker.open {
            self.branch_picker.open = false;
            self.branch_picker.query.clear();
            self.branch_selected_idx = 0;
            self.branch_search_input
                .update(cx, |s, cx| s.set_value("", window, cx));
        }
        if self.model_picker.open {
            self.model_picker.open = false;
            self.model_selected_idx = 0;
            self.model_search_input
                .update(cx, |s, cx| s.set_value("", window, cx));
        }
        self.active_slash = None;
        self.slash_selected_idx = 0;
        self.active_mention = None;
        self.mention_selected_idx = 0;
        self.focus_textarea(window, cx);
        self.sync_elicitations();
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
    /// In-place approval morphing inside the Composer card slot (`docs/design/components.md`),
    /// with a lossless `"自由介入"` (Steer) toggle that preserves both text drafts and approval answers.
    fn render_in_place_approval_card(
        &mut self,
        tokens: &MangosteenThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let total = self.elicitation_cards.len();
        let idx = self.active_elicitation_idx.min(total.saturating_sub(1));
        let card = self.elicitation_cards[idx].clone();
        let card_id = card.item.elicitation_id.clone();
        let validation = card.validate();
        let show_validation = self.elicitation_attempted_submit.contains(&card_id);
        let can_recommended = card.can_apply_recommended();
        let p = tokens.palette;
        let r = tokens.radius;
        let reading_col_w = tokens.density.reading_column_width;
        let is_danger = card.risk_tone == ApprovalRiskTone::Danger;
        let active_field = card.active_field().cloned();

        let active_input = active_field.as_ref().and_then(|f| {
            if matches!(
                f.kind,
                ElicitationFieldKind::Text | ElicitationFieldKind::Number
            ) {
                let is_secret = f.secret == Some(true);
                let ph = if is_secret {
                    "输入密钥内容…"
                } else if f.kind == ElicitationFieldKind::Number {
                    "输入数值…"
                } else {
                    "输入回复…"
                };
                Some(self.ensure_elicitation_input(&card_id, &f.key, is_secret, ph, window, cx))
            } else {
                None
            }
        });
        let active_custom_input =
            active_field.as_ref().and_then(|f| {
                if matches!(
                    f.kind,
                    ElicitationFieldKind::SingleSelect | ElicitationFieldKind::MultiSelect
                ) && f.custom_field_key.is_some()
                {
                    let is_secret = f.secret == Some(true);
                    let ph = f
                        .custom_placeholder
                        .as_deref()
                        .unwrap_or("其他（自定义输入）…");
                    Some(self.ensure_elicitation_custom_input(
                        &card_id, &f.key, is_secret, ph, window, cx,
                    ))
                } else {
                    None
                }
            });

        let (badge_bg, badge_fg, badge_dot) = if is_danger {
            (
                p.danger.soft.to_hsla(),
                p.danger.text.to_hsla(),
                p.danger.raw.to_hsla(),
            )
        } else {
            (
                p.brand_soft.to_hsla(),
                p.brand_text.to_hsla(),
                p.brand.to_hsla(),
            )
        };
        let badge_label = if card.is_url_mode() {
            if total > 1 {
                format!("授权确认 · {}/{total}", idx + 1)
            } else {
                "授权确认".to_string()
            }
        } else if total > 1 {
            format!("待确认 · {}/{total}", idx + 1)
        } else {
            "待确认".to_string()
        };

        let mut body_col = v_flex()
            .id("elicit-body-scroll")
            .w_full()
            .max_h(px(360.0))
            .overflow_y_scroll()
            .gap_3()
            .child(
                div()
                    .text_sm()
                    .text_color(p.text_primary.to_hsla())
                    .child(card.item.message.clone()),
            );

        if card.is_url_mode() {
            if let Some(safe) = card.safe_url() {
                let open_url = safe.clone();
                let open_btn_url = safe.clone();
                let copy_url = safe.clone();
                let tip_url = safe.clone();
                let cid_link = card_id.clone();
                let cid_btn = card_id.clone();
                let cid_copy = card_id.clone();
                let url_copied = self.copied_url_card_id.as_deref() == Some(card_id.as_str());
                let hover_bg = p.accent.to_hsla();
                body_col = body_col.child(
                    h_flex()
                        .w_full()
                        .px_2p5()
                        .py_2()
                        .gap_2()
                        .items_center()
                        .justify_between()
                        .rounded(px(r.control))
                        .bg(p.surface_sunken.to_hsla())
                        .border_1()
                        .border_color(p.border.to_hsla())
                        .child(
                            h_flex()
                                .id(SharedString::from(format!("elicit-url-link-{card_id}")))
                                .flex_1()
                                .min_w_0()
                                .gap_1p5()
                                .px_1p5()
                                .py_0p5()
                                .rounded(px(r.sm))
                                .items_center()
                                .hover(move |s| s.bg(hover_bg))
                                .tooltip(move |window, cx| {
                                    Tooltip::new(tip_url.clone()).build(window, cx)
                                })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.open_url(&open_url);
                                    this.elicitation_opened_urls.insert(cid_link.clone());
                                    cx.notify();
                                }))
                                .child(icon(
                                    LucideIcon::ExternalLink,
                                    IconSize::Xs,
                                    p.brand_text.to_hsla(),
                                ))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(p.brand_text.to_hsla())
                                        .child(safe),
                                ),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_1()
                                .flex_shrink_0()
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "elicit-url-copy-{card_id}"
                                    )))
                                    .small()
                                    .ghost()
                                    .label(if url_copied { "已复制" } else { "复制" })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.copy_elicitation_url_with_feedback(
                                            cid_copy.clone(),
                                            copy_url.clone(),
                                            cx,
                                        );
                                    })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "elicit-url-open-{card_id}"
                                    )))
                                    .small()
                                    .outline()
                                    .label("打开链接")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.open_url(&open_btn_url);
                                        this.elicitation_opened_urls.insert(cid_btn.clone());
                                        cx.notify();
                                    })),
                                ),
                        ),
                );
            } else {
                let err_msg = validation
                    .error
                    .clone()
                    .unwrap_or_else(|| "无效或不安全的授权链接（仅支持 http/https）".to_string());
                body_col = body_col.child(inline_banner(InlineBannerTone::Danger, err_msg, tokens));
            }
        } else {
            if card.is_multi_question() {
                let mut tab_row = h_flex().gap_1().flex_wrap();
                for (f_idx, f) in card.item.fields.iter().enumerate() {
                    let label = f
                        .header
                        .clone()
                        .unwrap_or_else(|| format!("问题 {}", f_idx + 1));
                    let is_active = f_idx == card.active_field_index;
                    let answered = card.is_field_answered(f);
                    let has_err = show_validation
                        && validation
                            .field_errors
                            .as_ref()
                            .is_some_and(|errs| errs.contains_key(&f.key));
                    let tab_label = if has_err {
                        format!("{label} !")
                    } else if answered {
                        format!("{label} ✓")
                    } else {
                        label
                    };
                    tab_row = tab_row.child(
                        Button::new(SharedString::from(format!("elicit-tab-{card_id}-{f_idx}")))
                            .small()
                            .label(tab_label)
                            .when(is_active, |b| b.primary())
                            .when(!is_active, |b| b.outline())
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if let Some(c) = this.elicitation_cards.get_mut(idx) {
                                    c.select_field_index(f_idx);
                                    cx.notify();
                                }
                            })),
                    );
                }
                body_col = body_col.child(tab_row);
            }

            if let Some(field) = active_field {
                let fkey = field.key.clone();
                let draft = card.drafts.get(&fkey).cloned().unwrap_or_default();
                let field_err = validation
                    .field_errors
                    .as_ref()
                    .and_then(|errs| errs.get(&fkey))
                    .cloned();

                let mut field_box = v_flex().gap_1p5().child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.text_primary.to_hsla())
                        .child(if field.required {
                            format!("{} *", field.title)
                        } else {
                            field.title.clone()
                        }),
                );

                if let Some(desc) = &field.description {
                    field_box = field_box.child(
                        div()
                            .text_xs()
                            .text_color(p.text_secondary.to_hsla())
                            .child(desc.clone()),
                    );
                }

                match field.kind {
                    ElicitationFieldKind::SingleSelect => {
                        if let Some(options) = &field.options {
                            let mut opts_col = v_flex().gap_1p5();
                            for (o_idx, opt) in options.iter().enumerate() {
                                let opt_val = opt.value.clone();
                                let fk = fkey.clone();
                                let cid_click = card_id.clone();
                                let selected = matches!(
                                    &draft.value,
                                    Some(mgs_protocol::runs::ElicitationValue::String(s))
                                        if s == &opt.value
                                );
                                let hint = (o_idx < 9).then(|| format!("{}", o_idx + 1));
                                opts_col = opts_col.child(
                                    approval_option_row(
                                        SharedString::from(format!(
                                            "elicit-opt-{card_id}-{fkey}-{o_idx}"
                                        )),
                                        opt.label.clone(),
                                        opt.description.clone().map(SharedString::from),
                                        selected,
                                        opt.recommended == Some(true),
                                        hint,
                                        false,
                                        tokens,
                                    )
                                    .on_click(cx.listener(
                                        move |this, _, window, cx| {
                                            let mut should_clear_custom = false;
                                            if let Some(c) = this.elicitation_cards.get_mut(idx) {
                                                c.set_single_select(&fk, opt_val.clone());
                                                should_clear_custom = c
                                                    .drafts
                                                    .get(&fk)
                                                    .is_some_and(|d| d.custom_text.is_empty());
                                                if let Some(next_i) =
                                                    c.next_unanswered_field_index()
                                                {
                                                    c.select_field_index(next_i);
                                                }
                                            }
                                            if should_clear_custom {
                                                this.clear_elicitation_custom_input_widget(
                                                    &cid_click, &fk, window, cx,
                                                );
                                            }
                                            cx.notify();
                                        },
                                    )),
                                );
                            }
                            field_box = field_box.child(opts_col);
                        }
                    }
                    ElicitationFieldKind::MultiSelect => {
                        if let Some(options) = &field.options {
                            let selected_arr = match &draft.value {
                                Some(mgs_protocol::runs::ElicitationValue::StringArray(a)) => {
                                    a.as_slice()
                                }
                                _ => &[],
                            };
                            let mut opts_col = v_flex().gap_1p5();
                            for (o_idx, opt) in options.iter().enumerate() {
                                let opt_val = opt.value.clone();
                                let fk = fkey.clone();
                                let checked = selected_arr.iter().any(|v| v == &opt.value);
                                let hint = (o_idx < 9).then(|| format!("{}", o_idx + 1));
                                opts_col = opts_col.child(
                                    approval_option_row(
                                        SharedString::from(format!(
                                            "elicit-mopt-{card_id}-{fkey}-{o_idx}"
                                        )),
                                        opt.label.clone(),
                                        opt.description.clone().map(SharedString::from),
                                        checked,
                                        opt.recommended == Some(true),
                                        hint,
                                        true,
                                        tokens,
                                    )
                                    .on_click(cx.listener(
                                        move |this, _, _, cx| {
                                            if let Some(c) = this.elicitation_cards.get_mut(idx) {
                                                c.toggle_multi_select(&fk, &opt_val);
                                                cx.notify();
                                            }
                                        },
                                    )),
                                );
                            }
                            field_box = field_box.child(opts_col);
                        }
                    }
                    ElicitationFieldKind::Boolean => {
                        let fk_t = fkey.clone();
                        let fk_f = fkey.clone();
                        let cur_bool = match draft.value {
                            Some(mgs_protocol::runs::ElicitationValue::Bool(b)) => Some(b),
                            _ => None,
                        };
                        field_box = field_box.child(
                            h_flex()
                                .gap_2()
                                .child(
                                    div().flex_1().child(
                                        approval_option_row(
                                            SharedString::from(format!(
                                                "elicit-bool-yes-{card_id}-{fkey}"
                                            )),
                                            "是",
                                            None,
                                            cur_bool == Some(true),
                                            false,
                                            Some("1".to_string()),
                                            false,
                                            tokens,
                                        )
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.set_boolean(&fk_t, true);
                                                    cx.notify();
                                                }
                                            }),
                                        ),
                                    ),
                                )
                                .child(
                                    div().flex_1().child(
                                        approval_option_row(
                                            SharedString::from(format!(
                                                "elicit-bool-no-{card_id}-{fkey}"
                                            )),
                                            "否",
                                            None,
                                            cur_bool == Some(false),
                                            false,
                                            Some("2".to_string()),
                                            false,
                                            tokens,
                                        )
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.set_boolean(&fk_f, false);
                                                    cx.notify();
                                                }
                                            }),
                                        ),
                                    ),
                                ),
                        );
                    }
                    ElicitationFieldKind::Text | ElicitationFieldKind::Number => {
                        if let Some(input_entity) = active_input {
                            let is_secret = field.secret == Some(true);
                            let mut input_el = Input::new(&input_entity);
                            if is_secret {
                                input_el = input_el.mask_toggle();
                            }
                            field_box = field_box.child(input_el);
                            if is_secret {
                                field_box = field_box.child(
                                    div().text_xs().text_color(p.text_tertiary.to_hsla()).child(
                                        format!("密钥在日志中脱敏显示 ({SECRET_MASK_DISPLAY})"),
                                    ),
                                );
                            }
                        }
                    }
                }

                if let Some(custom_entity) = active_custom_input {
                    let mut custom_el = Input::new(&custom_entity);
                    if field.secret == Some(true) {
                        custom_el = custom_el.mask_toggle();
                    }
                    field_box = field_box.child(custom_el);
                }

                if show_validation && let Some(err_msg) = field_err {
                    field_box = field_box.child(
                        div()
                            .text_xs()
                            .text_color(p.danger.text.to_hsla())
                            .child(err_msg),
                    );
                }
                body_col = body_col.child(field_box);
            }

            // Summary validation hint when attempted and invalid (e.g. errors on other tabs or missing required fields)
            if show_validation && !validation.ok {
                let err_count = validation
                    .field_errors
                    .as_ref()
                    .map(std::collections::BTreeMap::len)
                    .unwrap_or(0);
                let summary_msg = if err_count > 1 {
                    format!("还有 {err_count} 项必填或格式有误，请检查后重新提交")
                } else {
                    validation
                        .error
                        .clone()
                        .unwrap_or_else(|| "请先完成所有必填项后再提交".to_string())
                };
                body_col =
                    body_col.child(inline_banner(InlineBannerTone::Danger, summary_msg, tokens));
            }
        }

        if let Some(err) = card.last_submit_error.clone()
            && !(show_validation
                && !validation.ok
                && validation.error.as_deref() == Some(err.as_str()))
        {
            body_col = body_col.child(inline_banner(InlineBannerTone::Danger, err, tokens));
        }

        let card_box = v_flex()
            .w_full()
            .p_4()
            .gap_3()
            .rounded(px(r.panel))
            .bg(p.surface_raised.to_hsla())
            .border_1()
            .border_color(if is_danger {
                p.danger.raw.to_hsla()
            } else {
                p.brand.to_hsla()
            })
            .shadow(composer_card_shadows(tokens.mode.is_dark()))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(status_pill(
                                badge_label,
                                badge_bg,
                                badge_fg,
                                Some(badge_dot),
                            ))
                            .when_some(card.item.server_name.clone(), |row, srv| {
                                row.child(
                                    div()
                                        .text_xs()
                                        .text_color(p.text_tertiary.to_hsla())
                                        .child(srv),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .when(total > 1, |row| {
                                row.child(
                                    native_icon_button("elicit-prev", 24.0, false, tokens)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            if this.active_elicitation_idx > 0 {
                                                this.active_elicitation_idx -= 1;
                                                cx.notify();
                                            }
                                        }))
                                        .child(icon(
                                            LucideIcon::ChevronLeft,
                                            IconSize::Sm,
                                            p.text_secondary.to_hsla(),
                                        )),
                                )
                                .child(
                                    native_icon_button("elicit-next", 24.0, false, tokens)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            if this.active_elicitation_idx + 1
                                                < this.elicitation_cards.len()
                                            {
                                                this.active_elicitation_idx += 1;
                                                cx.notify();
                                            }
                                        }))
                                        .child(icon(
                                            LucideIcon::ChevronRight,
                                            IconSize::Sm,
                                            p.text_secondary.to_hsla(),
                                        )),
                                )
                            })
                            .child(
                                Button::new("elicit-switch-steer")
                                    .small()
                                    .ghost()
                                    .label("自由介入")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.steer_override = true;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(body_col)
            .child(
                h_flex()
                    .pt_2()
                    .border_t_1()
                    .border_color(p.border.to_hsla())
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("elicit-decline")
                            .ghost()
                            .label("跳过 (Esc)")
                            .disabled(card.submitting)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.submit_elicitation(idx, ElicitationAction::Decline, false, cx);
                            })),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .when(can_recommended, |row| {
                                row.child(
                                    Button::new("elicit-recommended")
                                        .outline()
                                        .label("采纳推荐项")
                                        .disabled(card.submitting)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.submit_elicitation(
                                                idx,
                                                ElicitationAction::Accept,
                                                true,
                                                cx,
                                            );
                                        })),
                                )
                            })
                            .child(
                                Button::new("elicit-accept")
                                    .primary()
                                    .label(if card.submitting {
                                        "提交中…"
                                    } else if card.is_url_mode() {
                                        "继续授权"
                                    } else {
                                        "确认提交"
                                    })
                                    .disabled(card.submitting)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.submit_elicitation(
                                            idx,
                                            ElicitationAction::Accept,
                                            false,
                                            cx,
                                        );
                                    })),
                            ),
                    ),
            );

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
                    .child(card_box),
            )
            .into_any_element()
    }
}

impl Render for ComposerDockView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(pending) = self.pending_textarea_sync.take() {
            self.apply_textarea_value(pending, window, cx);
        }
        let tokens = self.theme_tokens(cx);
        if self.is_in_approval_mode() {
            return self.render_in_place_approval_card(&tokens, window, cx);
        }
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let reading_col_w = tokens.density.reading_column_width;
        let is_general = self.is_general_project();
        let is_new_task = self.is_new_task_mode();
        let preview_contexts = match (
            self.snapshot.navigation.selected_project_id.as_deref(),
            self.snapshot.navigation.selected_task_id.as_deref(),
        ) {
            (Some(proj), Some(tid)) => self.controller.list_preview_contexts(
                self.snapshot.navigation.selected_profile_id.as_deref(),
                proj,
                tid,
            ),
            _ => Vec::new(),
        };
        let can_send =
            !self.submitting && (self.model.has_sendable_content() || !preview_contexts.is_empty());
        let pending_elicit_count = self.elicitation_cards.len();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();

        // Build optional zero-layout-shift floating overlay popup (rendered via `deferred` +
        // `anchored(Anchor::BottomLeft)` so opening ANY popover never shifts ChatStageView!).
        let floating_overlay: Option<AnyElement> = if let Some((_, entries)) =
            self.active_slash.clone()
        {
            let selected_idx = self.slash_selected_idx.min(entries.len().saturating_sub(1));
            let mut popup = v_flex()
                .id("composer-slash-popup")
                .w(px(440.0))
                .max_w(px(reading_col_w))
                .p_1p5()
                .gap_0p5()
                .rounded(px(r.panel))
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
                                    .text_color(if is_sel { text_primary } else { text_secondary })
                                    .truncate()
                                    .child(entry.description.clone()),
                            ),
                    )
                    .when_some(entry.badge.clone(), |row, badge| {
                        row.child(
                            div()
                                .px_1p5()
                                .py_0p5()
                                .rounded(px(r.sm))
                                .bg(p.surface_sunken.to_hsla())
                                .text_xs()
                                .text_color(text_tertiary)
                                .child(badge),
                        )
                    }),
                );
            }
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
                .rounded(px(r.panel))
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
            Some(popup.into_any_element())
        } else if self.branch_picker.open && is_new_task && !is_general {
            let flat_branches = self.branch_picker.flat_filtered_options();
            let kb_idx = self
                .branch_selected_idx
                .min(flat_branches.len().saturating_sub(1));
            let active_mode = self.branch_picker.active_mode;
            let mut picker_panel = v_flex()
                .id("composer-branch-popup")
                .w(px(380.0))
                .max_w(px(reading_col_w))
                .rounded(px(r.panel))
                .bg(p.surface_floating.to_hsla())
                .border_1()
                .border_color(p.border_strong.to_hsla())
                .shadow(floating_shadows(is_dark))
                .overflow_hidden()
                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation();
                })
                .on_mouse_down_out(cx.listener(|this, _, window, cx| {
                    if this.branch_picker.open {
                        this.close_branch_picker(window, cx);
                        this.dismissed_popup_guard =
                            Some((ComposerPopupKind::Branch, Instant::now()));
                        cx.notify();
                    }
                }))
                .child(
                    v_flex()
                        .p_3()
                        .pb_2()
                        .gap_2()
                        .border_b_1()
                        .border_color(p.border.to_hsla())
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
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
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
                                        },
                                    )),
                                )
                                .child(
                                    recessed_segment_item(
                                        "branch-mode-attach",
                                        "续写分支",
                                        active_mode == TaskBranchMode::Attach,
                                        &tokens,
                                    )
                                    .flex_1()
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
                                            let _ = this
                                                .branch_picker
                                                .switch_mode(TaskBranchMode::Attach);
                                            cx.notify();
                                        },
                                    )),
                                )
                                .child(
                                    recessed_segment_item(
                                        "branch-mode-maindir",
                                        "主目录直跑",
                                        active_mode == TaskBranchMode::MainDir,
                                        &tokens,
                                    )
                                    .flex_1()
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
                                            let _ = this
                                                .branch_picker
                                                .switch_mode(TaskBranchMode::MainDir);
                                            cx.notify();
                                        },
                                    )),
                                ),
                        )
                        .child(
                            h_flex()
                                .px_2()
                                .py_1()
                                .gap_2()
                                .items_center()
                                .rounded(px(r.control))
                                .bg(p.surface_sunken.to_hsla())
                                .child(icon(LucideIcon::Search, IconSize::Xs, text_tertiary))
                                .child(
                                    div().flex_1().child(
                                        Input::new(&self.branch_search_input)
                                            .appearance(false)
                                            .bordered(false),
                                    ),
                                ),
                        ),
                );

            let mut branch_list = v_flex()
                .id("composer-branch-list-scroll")
                .w_full()
                .max_h(px(260.0))
                .overflow_y_scroll()
                .p_1p5()
                .gap_0p5();
            if flat_branches.is_empty() {
                branch_list = branch_list.child(
                    div()
                        .py_6()
                        .text_center()
                        .text_xs()
                        .text_color(text_tertiary)
                        .child("未找到匹配的分支"),
                );
            } else {
                for (idx, item) in flat_branches.iter().enumerate() {
                    let opt = item.clone();
                    let is_chosen = self.branch_picker.is_selected(item);
                    let is_highlighted = is_chosen || idx == kb_idx;
                    let label = if opt.source == mgs_protocol::task::BranchRefSource::Remote {
                        format!("origin/{}", opt.name)
                    } else {
                        opt.name.clone()
                    };
                    branch_list = branch_list.child(
                        native_list_row(
                            SharedString::from(format!("branch-opt-{idx}")),
                            30.0,
                            is_highlighted,
                            &tokens,
                        )
                        .justify_between()
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            if *hovered && this.branch_selected_idx != idx {
                                this.branch_selected_idx = idx;
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            match this.branch_picker.select_branch(&opt) {
                                BranchSelectOutcome::Selected { selection, notice } => {
                                    this.notice = notice;
                                    if let Some(pid) =
                                        this.snapshot.navigation.selected_project_id.as_deref()
                                    {
                                        this.controller.remember_last_branch(
                                            this.snapshot.navigation.selected_profile_id.as_deref(),
                                            pid,
                                            selection.to_last_branch_choice(),
                                        );
                                    }
                                    this.close_branch_picker(window, cx);
                                }
                                BranchSelectOutcome::Blocked { reason } => {
                                    this.notice = Some(reason);
                                }
                            }
                            cx.notify();
                        }))
                        .child(
                            h_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_2()
                                .items_center()
                                .child(icon(
                                    LucideIcon::GitBranch,
                                    IconSize::Xs,
                                    if is_chosen {
                                        p.brand_text.to_hsla()
                                    } else {
                                        text_tertiary
                                    },
                                ))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_xs()
                                        .font_weight(if is_chosen {
                                            FontWeight::SEMIBOLD
                                        } else {
                                            FontWeight::NORMAL
                                        })
                                        .text_color(if is_chosen {
                                            p.brand_text.to_hsla()
                                        } else {
                                            text_primary
                                        })
                                        .child(label),
                                ),
                        )
                        .when(is_chosen, |row| {
                            row.child(icon(
                                LucideIcon::Check,
                                IconSize::Xs,
                                p.brand_text.to_hsla(),
                            ))
                        }),
                    );
                }
            }
            picker_panel = picker_panel.child(branch_list);
            Some(picker_panel.into_any_element())
        } else if self.model_picker.open {
            let query = self.model_search_input.read(cx).value().to_string();
            let groups = self.model_picker.grouped_filtered_options(&query);
            let total_filtered: usize = groups.iter().map(|(_, _, items)| items.len()).sum();
            let kb_idx = self
                .model_selected_idx
                .min(total_filtered.saturating_sub(1));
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

            if self.model_picker.options.is_empty() {
                model_list = model_list.child(
                    div()
                        .py_6()
                        .px_3()
                        .text_center()
                        .text_xs()
                        .text_color(text_tertiary)
                        .child("暂无可用模型，请检查引擎安装与配置"),
                );
            } else if groups.is_empty() {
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
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(text_tertiary)
                            .child(format!("{hlabel} ({hid})")),
                    );
                    for opt in items {
                        let idx = row_idx;
                        row_idx += 1;
                        let is_selected =
                            selected_pair == Some((opt.harness.as_str(), opt.model.as_str()));
                        let is_highlighted = is_selected || idx == kb_idx;
                        let vendor = opt.vendor();
                        let opt_clone = opt.clone();
                        let show_id_sub = opt.display_name != opt.model;
                        group_col = group_col.child(
                            native_list_row(
                                SharedString::from(format!("model-opt-{idx}")),
                                34.0,
                                is_highlighted,
                                &tokens,
                            )
                            .justify_between()
                            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                                if *hovered && this.model_selected_idx != idx {
                                    this.model_selected_idx = idx;
                                    cx.notify();
                                }
                            }))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                let choice = this.model_picker.select_option(&opt_clone);
                                if let Some(pid) =
                                    this.snapshot.navigation.selected_project_id.as_deref()
                                {
                                    this.controller.remember_last_model(
                                        this.snapshot.navigation.selected_profile_id.as_deref(),
                                        pid,
                                        choice,
                                    );
                                }
                                this.close_model_picker(window, cx);
                                cx.notify();
                            }))
                            .child(
                                h_flex()
                                    .gap_2p5()
                                    .items_center()
                                    .min_w_0()
                                    .flex_1()
                                    .child(model_vendor_icon(vendor, 16.0, is_dark, text_tertiary))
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
                                                .text_xs()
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
                                            .text_xs()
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
                .rounded(px(r.panel))
                .bg(p.surface_floating.to_hsla())
                .border_1()
                .border_color(p.border_strong.to_hsla())
                .shadow(floating_shadows(is_dark))
                .overflow_hidden()
                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation();
                })
                .on_mouse_down_out(cx.listener(|this, _, window, cx| {
                    if this.model_picker.open {
                        this.close_model_picker(window, cx);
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
                        .map(|e| format!("{} · {}", effort_label_zh(e), effort_description_zh(e)))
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
                                    .child(div().text_xs().text_color(text_tertiary).child(hint)),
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
                                    .on_click(cx.listener(
                                        move |this, _, _, cx| {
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
                                        },
                                    ))
                                }),
                            )),
                    )
                });

            Some(model_panel.into_any_element())
        } else {
            None
        };

        let is_plan_mode = self.model_picker.interaction_mode == TaskInteractionMode::Plan;
        let send_shortcut_hint = if cfg!(target_os = "macos") {
            "⌘↵ 发送"
        } else {
            "Ctrl+Enter 发送"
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
                                .with_priority(tokens.z_index.popover as usize),
                            ),
                        )
                    })
                    // Steer override return strip when user temporarily stepped out of approval card
                    .when(pending_elicit_count > 0 && self.steer_override, |col| {
                        col.child(
                            h_flex()
                                .id("composer-return-approval")
                                .w_full()
                                .h(px(30.0))
                                .px_3()
                                .rounded(px(r.control))
                                .bg(p.brand_soft.to_hsla())
                                .items_center()
                                .justify_between()
                                .hover(move |s| s.bg(accent))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.steer_override = false;
                                    cx.notify();
                                }))
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .child(icon(
                                            LucideIcon::CircleAlert,
                                            IconSize::Xs,
                                            p.brand_text.to_hsla(),
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.brand_text.to_hsla())
                                                .child(format!("有 {pending_elicit_count} 项待确认")),
                                        ),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(p.brand_text.to_hsla())
                                        .child("返回审批"),
                                ),
                        )
                    })
                    // 5. Attachment, Mention, Quote, Diff Comment & Paste-block chips strip
                    .when(
                        self.model.skill_name.is_some()
                            || !self.model.mentions.is_empty()
                            || !self.model.attachments.is_empty()
                            || !self.model.paste_chips.is_empty()
                            || !self.model.plan_quotes.is_empty()
                            || !self.model.diff_comments.is_empty()
                            || !preview_contexts.is_empty(),
                        |col| {
                            let mut chips = h_flex().gap_1p5().flex_wrap().items_center().px_1();
                            for (i, pc) in preview_contexts.iter().enumerate() {
                                let chip_id = pc.id.clone();
                                let prof_opt =
                                    self.snapshot.navigation.selected_profile_id.clone();
                                let proj_opt =
                                    self.snapshot.navigation.selected_project_id.clone();
                                let tid_opt = self.snapshot.navigation.selected_task_id.clone();
                                let (chip_bg, chip_fg, chip_icon) = match pc.kind {
                                    crate::state::PreviewContextKind::Element => (
                                        p.brand_soft.to_hsla(),
                                        p.brand_text.to_hsla(),
                                        LucideIcon::Crosshair,
                                    ),
                                    crate::state::PreviewContextKind::ConsoleError
                                    | crate::state::PreviewContextKind::ServerLog => (
                                        p.danger.soft.to_hsla(),
                                        p.danger.text.to_hsla(),
                                        LucideIcon::TriangleAlert,
                                    ),
                                };
                                let label = crate::views::chat::collapse_one_line(&pc.label, 38);
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-preview-ctx-{i}")))
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(chip_bg)
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            if let (Some(proj), Some(tid)) =
                                                (proj_opt.as_deref(), tid_opt.as_deref())
                                            {
                                                this.controller.remove_preview_context(
                                                    prof_opt.as_deref(),
                                                    proj,
                                                    tid,
                                                    &chip_id,
                                                );
                                            }
                                            cx.notify();
                                        }))
                                        .child(icon(chip_icon, IconSize::Xs, chip_fg))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(chip_fg)
                                                .child(label),
                                        )
                                        .child(icon(LucideIcon::X, IconSize::Xs, chip_fg)),
                                );
                            }
                            if let Some(sk) = self.model.skill_name.clone() {
                                chips = chips.child(
                                    h_flex()
                                        .id("chip-skill")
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
                                        .child(icon(LucideIcon::X, IconSize::Xs, p.brand_text.to_hsla())),
                                );
                            }
                            for (i, m) in self.model.mentions.iter().enumerate() {
                                let path = m.path.clone();
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-mention-{i}")))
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
                                        .child(icon(LucideIcon::X, IconSize::Xs, text_tertiary)),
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
                                        .child(icon(
                                            if is_img {
                                                LucideIcon::Image
                                            } else {
                                                LucideIcon::Paperclip
                                            },
                                            IconSize::Xs,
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
                                                    .text_xs()
                                                    .text_color(text_tertiary)
                                                    .child(sz),
                                            )
                                        })
                                        .child(icon(LucideIcon::X, IconSize::Xs, text_tertiary)),
                                );
                            }
                            for (i, paste) in self.model.paste_chips.iter().enumerate() {
                                let pid = paste.id.clone();
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-paste-{i}")))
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
                                        .child(icon(LucideIcon::X, IconSize::Xs, text_tertiary)),
                                );
                            }
                            for (i, q) in self.model.plan_quotes.iter().enumerate() {
                                let qid = q.id.clone();
                                let preview = crate::views::chat::collapse_one_line(&q.text, 36);
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-quote-{i}")))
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
                                        .child(icon(LucideIcon::Quote, IconSize::Xs, p.brand_text.to_hsla()))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(p.brand_text.to_hsla())
                                                .child(preview),
                                        )
                                        .child(icon(LucideIcon::X, IconSize::Xs, p.brand_text.to_hsla())),
                                );
                            }
                            for (i, dc) in self.model.diff_comments.iter().enumerate() {
                                let cid = dc.id.clone();
                                let file_short = dc
                                    .file_path
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or(&dc.file_path);
                                let body_preview =
                                    crate::views::chat::collapse_one_line(&dc.body, 28);
                                let chip_label =
                                    format!("{file_short}:{} · {body_preview}", dc.line);
                                chips = chips.child(
                                    h_flex()
                                        .id(SharedString::from(format!("chip-diff-comment-{i}")))
                                        .h(px(24.0))
                                        .px_2()
                                        .gap_1()
                                        .rounded_full()
                                        .bg(p.info.soft.to_hsla())
                                        .items_center()
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.model.remove_diff_comment(&cid);
                                            this.persist_draft_now();
                                            cx.notify();
                                        }))
                                        .child(icon(
                                            LucideIcon::FileDiff,
                                            IconSize::Xs,
                                            p.info.text.to_hsla(),
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(p.info.text.to_hsla())
                                                .child(chip_label),
                                        )
                                        .child(icon(
                                            LucideIcon::X,
                                            IconSize::Xs,
                                            p.info.text.to_hsla(),
                                        )),
                                );
                            }
                            col.child(chips)
                        },
                    )
                    // 6. Elevated Floating Composer Card (`--surface-raised`, semantic panel radius,
                    //    zero inner Textarea border/box-in-box, crisp ambient+specular shadow)
                    .child(
                        v_flex()
                            .w_full()
                            .px_3p5()
                            .pt_3()
                            .pb_2p5()
                            .gap_1p5()
                            .rounded(px(r.panel))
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
                                    // Left quiet control chips: Attach + Branch + Model & Effort + Auto/Plan Mode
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
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.close_all_popups(window, cx);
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
                                                        .rounded(px(r.control))
                                                        .items_center()
                                                        .bg(if self.branch_picker.open {
                                                            accent
                                                        } else {
                                                            gpui_kit::transparent_black()
                                                        })
                                                        .hover(move |s| s.bg(accent))
                                                        .active(move |s| s.bg(active_tint))
                                                        .on_click(cx.listener(
                                                            |this, _, window, cx| {
                                                                if this
                                                                    .was_just_dismissed_by_mouse_down(
                                                                        ComposerPopupKind::Branch,
                                                                    )
                                                                {
                                                                    cx.notify();
                                                                    return;
                                                                }
                                                                if this.branch_picker.open {
                                                                    this.close_branch_picker(
                                                                        window, cx,
                                                                    );
                                                                } else {
                                                                    if this.model_picker.open {
                                                                        this.model_picker.open =
                                                                            false;
                                                                        this.model_search_input
                                                                            .update(cx, |s, cx| {
                                                                                s.set_value(
                                                                                    "", window, cx,
                                                                                );
                                                                            });
                                                                    }
                                                                    this.active_slash = None;
                                                                    this.active_mention = None;
                                                                    this.branch_picker.open = true;
                                                                    this.branch_selected_idx = 0;
                                                                    this.branch_search_input
                                                                        .update(cx, |s, cx| {
                                                                            s.focus(window, cx);
                                                                        });
                                                                }
                                                                cx.notify();
                                                            },
                                                        ))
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
                                                    .rounded(px(r.control))
                                                    .items_center()
                                                    .bg(if self.model_picker.open {
                                                        accent
                                                    } else {
                                                        gpui_kit::transparent_black()
                                                    })
                                                    .hover(move |s| s.bg(accent))
                                                    .active(move |s| s.bg(active_tint))
                                                    .on_click(cx.listener(
                                                        |this, _, window, cx| {
                                                            if this
                                                                .was_just_dismissed_by_mouse_down(
                                                                    ComposerPopupKind::Model,
                                                                )
                                                            {
                                                                cx.notify();
                                                                return;
                                                            }
                                                            if this.model_picker.open {
                                                                this.close_model_picker(window, cx);
                                                            } else {
                                                                if this.branch_picker.open {
                                                                    this.branch_picker.open = false;
                                                                    this.branch_picker
                                                                        .query
                                                                        .clear();
                                                                    this.branch_search_input
                                                                        .update(cx, |s, cx| {
                                                                            s.set_value(
                                                                                "", window, cx,
                                                                            );
                                                                        });
                                                                }
                                                                this.active_slash = None;
                                                                this.active_mention = None;
                                                                this.model_picker.open = true;
                                                                this.model_selected_idx = 0;
                                                                if this.model_picker.options.len()
                                                                    > 4
                                                                {
                                                                    this.model_search_input.update(
                                                                        cx,
                                                                        |s, cx| {
                                                                            s.focus(window, cx);
                                                                        },
                                                                    );
                                                                }
                                                            }
                                                            cx.notify();
                                                        },
                                                    ))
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
                                            })
                                            .child(
                                                h_flex()
                                                    .id("composer-mode-toggle")
                                                    .h(px(28.0))
                                                    .px_2()
                                                    .gap_1()
                                                    .rounded(px(r.control))
                                                    .items_center()
                                                    .bg(if is_plan_mode {
                                                        p.brand_soft.to_hsla()
                                                    } else {
                                                        gpui_kit::transparent_black()
                                                    })
                                                    .hover(move |s| s.bg(accent))
                                                    .active(move |s| s.bg(active_tint))
                                                    .tooltip(|window, cx| {
                                                        Tooltip::new(
                                                            "切换自动 / 规划模式 (Shift+Tab)",
                                                        )
                                                        .build(window, cx)
                                                    })
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.model_picker.toggle_interaction_mode();
                                                        cx.notify();
                                                    }))
                                                    .child(icon(
                                                        if is_plan_mode {
                                                            LucideIcon::ClipboardList
                                                        } else {
                                                            LucideIcon::Zap
                                                        },
                                                        IconSize::Xs,
                                                        if is_plan_mode {
                                                            p.brand_text.to_hsla()
                                                        } else {
                                                            text_tertiary
                                                        },
                                                    ))
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(if is_plan_mode {
                                                                FontWeight::MEDIUM
                                                            } else {
                                                                FontWeight::NORMAL
                                                            })
                                                            .text_color(if is_plan_mode {
                                                                p.brand_text.to_hsla()
                                                            } else {
                                                                text_secondary
                                                            })
                                                            .child(if is_plan_mode {
                                                                "规划"
                                                            } else {
                                                                "自动"
                                                            }),
                                                    ),
                                            ),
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
                                                            .h(px(28.0))
                                                            .px_2p5()
                                                            .gap_1()
                                                            .rounded_full()
                                                            .border_1()
                                                            .border_color(p.border_strong.to_hsla())
                                                            .items_center()
                                                            .hover(move |s| s.bg(accent))
                                                            .active(move |s| s.bg(active_tint))
                                                            .on_click(cx.listener(
                                                                |this, _, window, cx| {
                                                                    this.submit(
                                                                        ComposerDispatchMode::Queue,
                                                                        window,
                                                                        cx,
                                                                    );
                                                                },
                                                            ))
                                                            .child(icon(
                                                                LucideIcon::ListPlus,
                                                                IconSize::Sm,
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
                                                            .child(icon(
                                                                LucideIcon::CornerDownRight,
                                                                IconSize::Sm,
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
                                                                    .child("介入"),
                                                            ),
                                                    )
                                                })
                                                .child(
                                                    div()
                                                        .id("composer-stop-run")
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .size(px(30.0))
                                                        .rounded_full()
                                                        .bg(p.danger.solid.to_hsla())
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.stop_active_run(cx);
                                                        }))
                                                        .child(icon(
                                                            LucideIcon::Square,
                                                            IconSize::Xs,
                                                            p.danger.on_solid.to_hsla(),
                                                        )),
                                                )
                                            })
                                            .when(!self.is_running, |row| {
                                                row.child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(text_tertiary)
                                                        .child(send_shortcut_hint),
                                                )
                                                .child(
                                                    div()
                                                        .id("composer-send")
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
                                                        .child(icon(
                                                            LucideIcon::ArrowUp,
                                                            IconSize::Md,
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
            .into_any_element()
    }
}
