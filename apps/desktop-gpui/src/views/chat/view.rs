//! Native GPUI `ChatStageView` composing `TaskHeader`, 60Hz streaming `MessageFeed`
//! (`TextView` + `MessageScroller`), expandable `WorklogTimeline` + `StepDetailPanel`,
//! inline pure-GPUI HTML artifact cards (0 WebViews inline), `SelectionIsland` quote helper,
//! and interactive `ElicitationCard`s.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
use gpui_kit::component::text::{TextView, TextViewState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::editors::OpenInEditorRequest;
use mgs_protocol::project::GENERAL_WORKSPACE_ID;
use mgs_protocol::runs::{ElicitationAction, ElicitationFieldKind, PendingElicitationItem};
use mgs_protocol::task::{TaskDetail, TaskMessageRole};

use crate::state::{DesktopAppController, DesktopUiSnapshot, RightPanelTab, UpdateTaskMetaRequest};
use crate::theme::{MangosteenThemeGlobal, MangosteenThemeTokens};

use super::artifacts::{
    HtmlArtifactCard, extract_html_artifacts_from_markdown, set_active_inspector_artifact,
};
use super::elicitation::{ApprovalRiskTone, ElicitationCardModel, SECRET_MASK_DISPLAY};
use super::header::{StatusPillTone, TaskHeaderModel};
use super::scroll::ScrollFollowState;
use super::selection::SelectionIslandState;
use super::timeline::{
    ExecutionStepItem, ProcessTimelineNode, StepDetailModel, StepStatus, TimelineNoticeTone,
    WorklogTimelineBlock, build_process_timeline, build_worklog_blocks_from_message,
    format_duration_ms, get_step_category_label,
};

struct FeedRowModel {
    key: String,
    role: TaskMessageRole,
    model_label: Option<String>,
    streaming: bool,
    blocks: Vec<WorklogTimelineBlock>,
    markdown_text: String,
    md_state: Entity<TextViewState>,
    artifacts: Vec<HtmlArtifactCard>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TaskRefreshSignature {
    updated_at: u64,
    is_running: bool,
    derived_status: String,
    attention_reason: Option<String>,
}

/// Top-level chat stage view exported to `desktop-shell-views`.
pub struct ChatStageView {
    controller: Arc<DesktopAppController>,
    snapshot: DesktopUiSnapshot,
    loaded_task_key: Option<(Option<String>, String, String)>,
    last_task_refresh_sig: Option<TaskRefreshSignature>,
    was_stream_running: bool,
    pending_detail_refetch: bool,
    task_detail: Option<TaskDetail>,
    loading_detail: bool,
    detail_error: Option<String>,
    header_model: Option<TaskHeaderModel>,
    title_input: Entity<InputState>,
    feed_rows: Vec<FeedRowModel>,
    md_cache: HashMap<String, (String, Entity<TextViewState>)>,
    scroller_state: Entity<MessageScrollerState>,
    scroll_follow: ScrollFollowState,
    expanded_worklog_blocks: HashSet<String>,
    selected_step_detail: Option<StepDetailModel>,
    selection_island: SelectionIslandState,
    ask_input: Entity<InputState>,
    elicitation_cards: Vec<ElicitationCardModel>,
    active_elicitation_idx: usize,
    elicitation_inputs: HashMap<String, Entity<InputState>>,
    elicitation_custom_inputs: HashMap<String, Entity<InputState>>,
    status_toast: Option<String>,
    _ui_watch_task: Task<()>,
    _detail_fetch_task: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

impl ChatStageView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let snapshot = controller.ui_snapshot();
        let title_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Rename task title…"));
        let ask_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Ask a follow-up on selection…"));
        let scroller_state = cx.new(|cx| MessageScrollerState::new(0, cx));

        let sub_title = cx.subscribe_in(
            &title_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. } | InputEvent::Blur) {
                    let val = state.read(cx).value().to_string();
                    this.commit_inline_title(&val, cx);
                }
            },
        );
        let sub_ask = cx.subscribe_in(
            &ask_input,
            window,
            |this, state, ev: &InputEvent, window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    let q = state.read(cx).value().to_string();
                    this.selection_island.question_draft = q;
                    this.quote_selection_to_composer(window, cx);
                }
            },
        );

        // Bridge Tokio `watch::Receiver<u64>` onto a bounded smol channel for 60Hz GPUI updates.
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
                        this.sync_from_controller(cx);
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
            loaded_task_key: None,
            last_task_refresh_sig: None,
            was_stream_running: false,
            pending_detail_refetch: false,
            task_detail: None,
            loading_detail: false,
            detail_error: None,
            header_model: None,
            title_input,
            feed_rows: Vec::new(),
            md_cache: HashMap::new(),
            scroller_state,
            scroll_follow: ScrollFollowState::new(),
            expanded_worklog_blocks: HashSet::new(),
            selected_step_detail: None,
            selection_island: SelectionIslandState::default(),
            ask_input,
            elicitation_cards: Vec::new(),
            active_elicitation_idx: 0,
            elicitation_inputs: HashMap::new(),
            elicitation_custom_inputs: HashMap::new(),
            status_toast: None,
            _ui_watch_task: ui_watch_task,
            _detail_fetch_task: None,
            _subscriptions: vec![sub_title, sub_ask],
        };
        view.sync_from_controller(cx);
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

    fn current_task_key(&self) -> Option<(Option<String>, String, String)> {
        let nav = &self.snapshot.navigation;
        let project_id = nav.selected_project_id.clone()?;
        let task_id = nav.selected_task_id.clone()?;
        Some((nav.selected_profile_id.clone(), project_id, task_id))
    }

    fn current_task_refresh_signature(
        &self,
        profile_id: Option<&str>,
        project_id: &str,
        task_id: &str,
    ) -> Option<TaskRefreshSignature> {
        let effective_pid = profile_id.or(self.snapshot.active_profile_id.as_deref());
        self.snapshot
            .workspace
            .tasks
            .iter()
            .find(|t| {
                t.project_id == project_id
                    && t.task_id == task_id
                    && effective_pid.is_none_or(|pid| t.profile_id == pid)
            })
            .map(|t| TaskRefreshSignature {
                updated_at: t.updated_at,
                is_running: t.is_running,
                derived_status: t.derived_status.clone(),
                attention_reason: t.attention_reason.clone(),
            })
    }

    fn sync_from_controller(&mut self, cx: &mut Context<Self>) {
        self.snapshot = self.controller.ui_snapshot();
        let next_key = self.current_task_key();
        let task_changed = next_key != self.loaded_task_key;

        if task_changed {
            self.loaded_task_key = next_key.clone();
            self.last_task_refresh_sig = None;
            self.was_stream_running = false;
            self.pending_detail_refetch = false;
            self.task_detail = None;
            self.detail_error = None;
            self.header_model = None;
            self.md_cache.clear();
            self.feed_rows.clear();
            self.expanded_worklog_blocks.clear();
            self.selected_step_detail = None;
            self.scroll_follow.on_task_switch();
            let identity = next_key
                .as_ref()
                .map(|(_, p, t)| format!("{p}:{t}"))
                .unwrap_or_default();
            self.selection_island.reset_for_identity(identity);
            self.scroller_state.update(cx, |s, cx| s.reset(0, cx));

            if let Some((profile_id, project_id, task_id)) = next_key {
                self.last_task_refresh_sig = self.current_task_refresh_signature(
                    profile_id.as_deref(),
                    &project_id,
                    &task_id,
                );
                self.was_stream_running = self
                    .controller
                    .stream_reducer()
                    .read()
                    .map(|r| r.is_task_running(Some(&project_id), &task_id))
                    .unwrap_or(false);
                self.fetch_task_detail(profile_id, project_id, task_id, cx);
            }
        } else if let Some((profile_id, project_id, task_id)) = next_key {
            let next_sig =
                self.current_task_refresh_signature(profile_id.as_deref(), &project_id, &task_id);
            let stream_running = self
                .controller
                .stream_reducer()
                .read()
                .map(|r| r.is_task_running(Some(&project_id), &task_id))
                .unwrap_or(false);

            let summary_changed = next_sig.is_some() && next_sig != self.last_task_refresh_sig;
            let run_state_transitioned = stream_running != self.was_stream_running;
            self.last_task_refresh_sig = next_sig;
            self.was_stream_running = stream_running;

            // Re-fetch persisted task detail on initial missing detail, workspace metadata updates
            // (new turn, close/reopen, rewind), or live run start/end transitions — never on 60Hz
            // streaming delta ticks.
            if self.task_detail.is_none() || summary_changed || run_state_transitioned {
                if self.loading_detail {
                    self.pending_detail_refetch = true;
                } else {
                    self.fetch_task_detail(profile_id, project_id, task_id, cx);
                }
            }
        }

        self.sync_elicitations_from_stream_and_workspace();
        self.rebuild_header_and_feed(cx);
        cx.notify();
    }

    fn fetch_task_detail(
        &mut self,
        profile_id: Option<String>,
        project_id: String,
        task_id: String,
        cx: &mut Context<Self>,
    ) {
        self.loading_detail = true;
        let controller = Arc::clone(&self.controller);
        let (tx, rx) = smol::channel::bounded(1);
        let p_clone = profile_id.clone();
        let proj_clone = project_id.clone();
        let tid_clone = task_id.clone();

        self.controller.local_hub().spawn_on_hub(async move {
            let res = controller
                .get_task_detail(p_clone.as_deref(), &proj_clone, &tid_clone)
                .await;
            let _ = tx.send(res).await;
        });

        let expected_key = (profile_id, project_id, task_id);
        self._detail_fetch_task = Some(cx.spawn(async move |this, cx| {
            let Ok(res) = rx.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.loaded_task_key.as_ref() != Some(&expected_key) {
                    return;
                }
                this.loading_detail = false;
                match res {
                    Ok(val) => {
                        let detail_val = val.get("detail").cloned().unwrap_or(val);
                        match serde_json::from_value::<TaskDetail>(detail_val) {
                            Ok(detail) => {
                                this.task_detail = Some(detail);
                                this.detail_error = None;
                            }
                            Err(err) => {
                                this.detail_error = Some(format!("Failed to decode task: {err}"));
                            }
                        }
                    }
                    Err(err) => {
                        this.detail_error = Some(err);
                    }
                }
                this.rebuild_header_and_feed(cx);
                if this.pending_detail_refetch {
                    this.pending_detail_refetch = false;
                    if let Some((pid, proj, tid)) = this.loaded_task_key.clone() {
                        this.fetch_task_detail(pid, proj, tid, cx);
                    }
                }
                cx.notify();
            });
        }));
    }

    fn sync_elicitations_from_stream_and_workspace(&mut self) {
        let Some((_, ref project_id, ref task_id)) = self.loaded_task_key else {
            self.elicitation_cards.clear();
            self.active_elicitation_idx = 0;
            return;
        };

        let mut items: Vec<PendingElicitationItem> = Vec::new();
        let mut seen_ids = HashSet::new();

        // 1. Live stream reducer elicitations
        if let Ok(reducer) = self.controller.stream_reducer().read() {
            for item in &reducer.pending_elicitations {
                if item.task_id == *task_id
                    && item
                        .project_id
                        .as_deref()
                        .is_none_or(|pid| pid == project_id.as_str())
                    && seen_ids.insert(item.elicitation_id.clone())
                {
                    items.push(item.clone());
                }
            }
        }

        // 2. Workspace snapshot elicitations (handles remote profiles / reconnect hydration)
        for ws_item in &self.snapshot.workspace.elicitations {
            if ws_item.task_id.as_deref() == Some(task_id.as_str())
                && ws_item
                    .project_id
                    .as_deref()
                    .is_none_or(|pid| pid == project_id.as_str())
                && seen_ids.insert(ws_item.elicitation_id.clone())
                && let Ok(parsed) =
                    serde_json::from_value::<PendingElicitationItem>(ws_item.raw.clone())
            {
                items.push(parsed);
            }
        }

        // Preserve existing interactive drafts for unchanged elicitation IDs.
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

        self.elicitation_cards = next_cards;
        if self.active_elicitation_idx >= self.elicitation_cards.len() {
            self.active_elicitation_idx = 0;
        }
    }

    fn rebuild_header_and_feed(&mut self, cx: &mut Context<Self>) {
        let Some((_, ref project_id, ref task_id)) = self.loaded_task_key else {
            return;
        };
        let is_general = project_id == GENERAL_WORKSPACE_ID;

        let project_name = self
            .snapshot
            .workspace
            .sources
            .iter()
            .flat_map(|s| s.projects.iter())
            .find(|p| p.id == *project_id)
            .map(|p| p.name.clone());

        let (is_running, live_runs, live_deltas, live_traces) =
            if let Ok(reducer) = self.controller.stream_reducer().read() {
                let running = reducer.is_task_running(Some(project_id.as_str()), task_id);
                let runs: Vec<_> = reducer
                    .active_runs_for_task(Some(project_id.as_str()), task_id)
                    .into_iter()
                    .cloned()
                    .collect();
                let mut deltas = HashMap::new();
                let mut traces = HashMap::new();
                for run in &runs {
                    if let Some(d) = reducer.delta_for_run(&run.id) {
                        deltas.insert(run.id.clone(), d.clone());
                    }
                    let tr = reducer.traces_for_run(&run.id);
                    if !tr.is_empty() {
                        traces.insert(run.id.clone(), tr.to_vec());
                    }
                }
                (running, runs, deltas, traces)
            } else {
                (false, Vec::new(), HashMap::new(), HashMap::new())
            };

        if let Some(detail) = &self.task_detail {
            let mut next_header = TaskHeaderModel::from_task_detail(
                Some(project_id.clone()),
                project_name,
                detail,
                is_general,
                is_running,
            );
            if let Some(prev) = &self.header_model
                && prev.task_id == next_header.task_id
                && prev.editing_title
            {
                next_header.editing_title = true;
                next_header.title_draft = prev.title_draft.clone();
            }
            self.header_model = Some(next_header);
        }

        let prev_len = self.feed_rows.len();
        let mut next_rows: Vec<FeedRowModel> = Vec::new();
        let mut remeasure_indices: Vec<usize> = Vec::new();

        let persisted_messages = self
            .task_detail
            .as_ref()
            .map(|d| d.state.messages.clone())
            .unwrap_or_default();
        for msg in &persisted_messages {
            let trace_events = msg
                .run_id
                .as_deref()
                .and_then(|rid| live_traces.get(rid))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let blocks = build_worklog_blocks_from_message(msg, trace_events, None, None);
            let markdown_text = collect_prose_markdown(&blocks, &msg.text);
            let artifacts = extract_html_artifacts_from_markdown(&markdown_text, false);
            let key = format!("msg:{}", msg.id);
            let (md_state, changed) = self.upsert_markdown_state(&key, &markdown_text, cx);
            if changed {
                remeasure_indices.push(next_rows.len());
            }
            let model_label = msg.effective_model.clone().or_else(|| msg.model.clone());
            next_rows.push(FeedRowModel {
                key,
                role: msg.role,
                model_label,
                streaming: false,
                blocks,
                markdown_text,
                md_state,
                artifacts,
            });
        }

        // Append live 60Hz streaming runs as active feed rows with incremental `TextViewState::push_str`!
        for run in &live_runs {
            let delta = live_deltas.get(&run.id);
            let traces = live_traces.get(&run.id).map(Vec::as_slice).unwrap_or(&[]);
            let live_thinking = delta.map(|d| d.thinking.as_str());
            let nodes = build_process_timeline(traces, live_thinking, delta);

            let mut blocks = Vec::new();
            if !nodes.is_empty() {
                blocks.push(WorklogTimelineBlock::Steps {
                    id: format!("live-steps-{}", run.id),
                    summary_line: format!("Running · {} steps", nodes.len()),
                    nodes,
                    running: true,
                    total_steps: traces.len().max(1),
                    error_count: 0,
                    duration_ms: None,
                });
            }

            let markdown_text = delta
                .map(|d| {
                    if !d.segment_text.trim().is_empty() {
                        d.segment_text.clone()
                    } else {
                        d.text.clone()
                    }
                })
                .unwrap_or_default();
            let artifacts = extract_html_artifacts_from_markdown(&markdown_text, true);
            let key = format!("live:{}", run.id);
            let (md_state, changed) = self.upsert_markdown_state(&key, &markdown_text, cx);
            if changed {
                remeasure_indices.push(next_rows.len());
            }

            next_rows.push(FeedRowModel {
                key,
                role: TaskMessageRole::Assistant,
                model_label: Some(
                    run.effective_model
                        .clone()
                        .unwrap_or_else(|| run.model.clone()),
                ),
                streaming: true,
                blocks,
                markdown_text,
                md_state,
                artifacts,
            });
        }

        let next_len = next_rows.len();
        self.feed_rows = next_rows;

        // Sync scroll-follow state with MessageScrollerState
        let scroller_following = self.scroller_state.read(cx).is_following_tail();
        let top_ix = self.scroller_state.read(cx).logical_scroll_top().item_ix;
        self.scroll_follow
            .sync_from_scroller(scroller_following, Some(top_ix));

        if next_len != prev_len {
            if next_len > prev_len {
                let added = next_len - prev_len;
                let should_follow = self.scroll_follow.on_stream_append();
                self.scroller_state.update(cx, |s, cx| {
                    s.append(added, cx);
                    if should_follow {
                        s.scroll_to_end(cx);
                    }
                });
            } else {
                self.scroller_state
                    .update(cx, |s, cx| s.reset(next_len, cx));
            }
        } else if !remeasure_indices.is_empty() {
            let should_follow = self.scroll_follow.on_stream_append();
            self.scroller_state.update(cx, |s, cx| {
                for ix in remeasure_indices {
                    if ix < next_len {
                        s.remeasure_items(ix..ix + 1, cx);
                    }
                }
                if should_follow {
                    s.scroll_to_end(cx);
                }
            });
        }
    }

    /// Incrementally pushes new Markdown suffixes via `TextViewState::push_str` for 60Hz streaming,
    /// falling back to `set_text` if the text was rewritten.
    fn upsert_markdown_state(
        &mut self,
        key: &str,
        next_text: &str,
        cx: &mut Context<Self>,
    ) -> (Entity<TextViewState>, bool) {
        if let Some((prev_text, entity)) = self.md_cache.get_mut(key) {
            if prev_text == next_text {
                return (entity.clone(), false);
            }
            if let Some(suffix) = next_text.strip_prefix(prev_text.as_str())
                && !suffix.is_empty()
            {
                entity.update(cx, |state, cx| state.push_str(suffix, cx));
            } else {
                entity.update(cx, |state, cx| state.set_text(next_text, cx));
            }
            *prev_text = next_text.to_string();
            return (entity.clone(), true);
        }

        let entity = cx.new(|cx| TextViewState::markdown(next_text, cx));
        self.md_cache
            .insert(key.to_string(), (next_text.to_string(), entity.clone()));
        (entity, true)
    }

    fn begin_inline_title_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(header) = &mut self.header_model {
            header.begin_edit_title();
            let draft = header.title_draft.clone();
            self.title_input
                .update(cx, |s, cx| s.set_value(draft, window, cx));
            cx.notify();
        }
    }

    fn commit_inline_title(&mut self, raw: &str, cx: &mut Context<Self>) {
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        let Some(header) = &mut self.header_model else {
            return;
        };
        let Some(next_title) = header.commit_edit_title(raw) else {
            cx.notify();
            return;
        };
        let controller = Arc::clone(&self.controller);
        self.controller.local_hub().spawn_on_hub(async move {
            let _ = controller
                .update_task_meta(
                    profile_id.as_deref(),
                    &project_id,
                    &task_id,
                    UpdateTaskMetaRequest {
                        title: Some(next_title),
                        ..Default::default()
                    },
                )
                .await;
        });
        cx.notify();
    }

    fn toggle_pin_task(&mut self, cx: &mut Context<Self>) {
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        let next_pinned = self.header_model.as_ref().is_some_and(|h| !h.is_pinned);
        if let Some(h) = &mut self.header_model {
            h.is_pinned = next_pinned;
        }
        let controller = Arc::clone(&self.controller);
        self.controller.local_hub().spawn_on_hub(async move {
            let _ = controller
                .pin_task(profile_id.as_deref(), &project_id, &task_id, next_pinned)
                .await;
        });
        cx.notify();
    }

    fn toggle_close_or_reopen(&mut self, cx: &mut Context<Self>) {
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        let is_closed = self.header_model.as_ref().is_some_and(|h| h.is_closed);
        let controller = Arc::clone(&self.controller);
        self.controller.local_hub().spawn_on_hub(async move {
            if is_closed {
                let _ = controller
                    .reopen_task(profile_id.as_deref(), &project_id, &task_id)
                    .await;
            } else {
                let _ = controller
                    .close_task(profile_id.as_deref(), &project_id, &task_id, false)
                    .await;
            }
        });
        cx.notify();
    }

    fn open_worktree_in_editor(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self
            .header_model
            .as_ref()
            .and_then(|h| h.worktree_path.clone())
        else {
            return;
        };
        match self.controller.open_in_editor(&OpenInEditorRequest {
            path,
            line: None,
            column: None,
            editor_id: None,
            node_id: None,
            wsl_distro: None,
        }) {
            Ok(editor) => self.status_toast = Some(format!("Opened in {editor}")),
            Err(err) => self.status_toast = Some(err),
        }
        cx.notify();
    }

    fn open_worktree_in_terminal(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self
            .header_model
            .as_ref()
            .and_then(|h| h.worktree_path.clone())
        else {
            return;
        };
        if let Err(err) = self.controller.open_in_terminal(&path, None, None) {
            self.status_toast = Some(err);
        }
        cx.notify();
    }

    fn reveal_worktree_folder(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self
            .header_model
            .as_ref()
            .and_then(|h| h.worktree_path.clone())
        else {
            return;
        };
        if let Err(err) = self.controller.reveal_in_file_manager(&path, None, None) {
            self.status_toast = Some(err);
        }
        cx.notify();
    }

    fn open_artifact_in_inspector(&mut self, card: HtmlArtifactCard, cx: &mut Context<Self>) {
        let task_id = self.loaded_task_key.as_ref().map(|(_, _, t)| t.clone());
        set_active_inspector_artifact(task_id, card);
        self.controller.set_right_panel_open(true);
        self.controller
            .set_right_panel_tab(RightPanelTab::SandboxPreview);
        cx.notify();
    }

    fn quote_selection_to_composer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        if let Some(quote) = self.selection_island.build_quote_draft() {
            let mut draft = self
                .controller
                .load_draft(profile_id.as_deref(), &project_id, &task_id)
                .unwrap_or_default();
            draft.plan_quotes.push(quote);
            let q = self.selection_island.question_draft.trim();
            if !q.is_empty() {
                if !draft.text.is_empty() {
                    draft.text.push('\n');
                }
                draft.text.push_str(q);
            }
            let _ =
                self.controller
                    .save_draft(profile_id.as_deref(), &project_id, &task_id, &draft);
            self.status_toast = Some("Quoted to Composer".to_string());
        }
        self.selection_island.clear();
        self.ask_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        cx.notify();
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
        let ph = placeholder.to_string();
        let entity = cx.new(|cx| {
            let state = InputState::new(window, cx).placeholder(ph);
            if is_secret { state.masked(true) } else { state }
        });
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
        let ph = placeholder.to_string();
        let entity = cx.new(|cx| {
            let state = InputState::new(window, cx).placeholder(ph);
            if is_secret { state.masked(true) } else { state }
        });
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
        let req = match card.to_answer_request(profile_id, action) {
            Ok(req) => req,
            Err(validation) => {
                card.last_submit_error = validation.error;
                cx.notify();
                return;
            }
        };
        card.submitting = true;
        card.last_submit_error = None;
        let eid = card.item.elicitation_id.clone();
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
                this.sync_elicitations_from_stream_and_workspace();
                cx.notify();
            });
        })
        .detach();

        cx.notify();
    }

    fn status_pill_colors(
        &self,
        tone: StatusPillTone,
        tokens: &MangosteenThemeTokens,
    ) -> (Hsla, Hsla) {
        let p = tokens.palette;
        match tone {
            StatusPillTone::Brand => (p.brand_soft.to_hsla(), p.brand_text.to_hsla()),
            StatusPillTone::Info => (p.info.soft.to_hsla(), p.info.text.to_hsla()),
            StatusPillTone::Success => (p.success.soft.to_hsla(), p.success.text.to_hsla()),
            StatusPillTone::Warning => (p.warning.soft.to_hsla(), p.warning.text.to_hsla()),
            StatusPillTone::Danger => (p.danger.soft.to_hsla(), p.danger.text.to_hsla()),
            StatusPillTone::Neutral => (p.surface_sunken.to_hsla(), p.text_secondary.to_hsla()),
        }
    }

    fn render_task_header(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let header_h = tokens.layout.quiet_header_height;

        let Some(header) = &self.header_model else {
            let empty_msg = if self.loading_detail {
                "Loading task…".to_string()
            } else if let Some(err) = &self.detail_error {
                err.clone()
            } else {
                "Select or start a task".to_string()
            };
            return h_flex()
                .h(px(header_h))
                .w_full()
                .px_4()
                .items_center()
                .justify_between()
                .bg(p.surface_paper.to_hsla())
                .border_b_1()
                .border_color(p.border.to_hsla())
                .child(
                    div()
                        .text_sm()
                        .text_color(p.text_secondary.to_hsla())
                        .child(empty_msg),
                )
                .into_any_element();
        };

        let (pill_bg, pill_fg) = self.status_pill_colors(header.status_tone, tokens);
        let right_open = self.snapshot.navigation.right_panel_open;

        h_flex()
            .id("mgs-chat-task-header")
            .h(px(header_h))
            .w_full()
            .px_4()
            .gap_2()
            .items_center()
            .justify_between()
            .bg(p.surface_paper.to_hsla())
            .border_b_1()
            .border_color(p.border.to_hsla())
            // Left: Title + Branch badge + Derived Status pill + Model/Effort badge
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_2()
                    .child(if header.editing_title {
                        div()
                            .w(px(260.0))
                            .child(Input::new(&self.title_input))
                            .into_any_element()
                    } else {
                        Button::new("chat-header-title-btn")
                            .xsmall()
                            .ghost()
                            .label(header.title.clone())
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.begin_inline_title_edit(window, cx);
                            }))
                            .into_any_element()
                    })
                    .when_some(header.branch_badge.clone(), |row, badge| {
                        row.child(
                            div()
                                .px_2()
                                .py_0p5()
                                .rounded_md()
                                .bg(p.surface_sunken.to_hsla())
                                .border_1()
                                .border_color(p.border.to_hsla())
                                .text_xs()
                                .text_color(p.text_secondary.to_hsla())
                                .child(badge),
                        )
                    })
                    .child(
                        div()
                            .px_2()
                            .py_0p5()
                            .rounded_full()
                            .bg(pill_bg)
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(pill_fg)
                            .child(header.status_label),
                    )
                    .when_some(header.model_badge.as_ref(), |row, mb| {
                        row.child(
                            div()
                                .px_2()
                                .py_0p5()
                                .rounded_md()
                                .bg(p.surface_sunken.to_hsla())
                                .text_xs()
                                .text_color(p.text_tertiary.to_hsla())
                                .child(mb.display_label()),
                        )
                    }),
            )
            // Right: Diff/Checks pills + Open-in Editor/Terminal/Folder + Quick Actions
            .child(
                h_flex()
                    .items_center()
                    .gap_1()
                    .when(header.has_diff_changes(), |row| {
                        let diff_label = format!("+{} -{}", header.additions, header.deletions);
                        row.child(
                            Button::new("chat-header-diff-pill")
                                .xsmall()
                                .outline()
                                .label(diff_label)
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.set_right_panel_open(true);
                                    this.controller.set_right_panel_tab(RightPanelTab::Diff);
                                    cx.notify();
                                })),
                        )
                    })
                    .when_some(header.checks_badge.as_ref(), |row, chk| {
                        row.child(
                            Button::new("chat-header-checks-pill")
                                .xsmall()
                                .outline()
                                .label(chk.label())
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.set_right_panel_open(true);
                                    this.controller.set_right_panel_tab(RightPanelTab::Checks);
                                    cx.notify();
                                })),
                        )
                    })
                    .when(
                        header.worktree_path.is_some() && !header.is_general,
                        |row| {
                            row.child(
                                Button::new("chat-open-editor")
                                    .xsmall()
                                    .ghost()
                                    .label("Editor")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.open_worktree_in_editor(cx);
                                    })),
                            )
                            .child(
                                Button::new("chat-open-terminal")
                                    .xsmall()
                                    .ghost()
                                    .label("Terminal")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.open_worktree_in_terminal(cx);
                                    })),
                            )
                            .child(
                                Button::new("chat-open-folder")
                                    .xsmall()
                                    .ghost()
                                    .label("Folder")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.reveal_worktree_folder(cx);
                                    })),
                            )
                        },
                    )
                    .child(
                        Button::new("chat-action-pin")
                            .xsmall()
                            .ghost()
                            .label(if header.is_pinned { "Unpin" } else { "Pin" })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_pin_task(cx);
                            })),
                    )
                    .when(!header.is_closed, |row| {
                        row.child(
                            Button::new("chat-action-rewind")
                                .xsmall()
                                .ghost()
                                .label("Rewind")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.request_code_dialog("rewind");
                                    cx.notify();
                                })),
                        )
                        .child(
                            Button::new("chat-action-handoff")
                                .xsmall()
                                .ghost()
                                .label("Handoff")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.request_code_dialog("handoff");
                                    cx.notify();
                                })),
                        )
                        .child(if header.is_general {
                            Button::new("chat-action-promote")
                                .xsmall()
                                .outline()
                                .label("Promote")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.request_code_dialog("promote");
                                    cx.notify();
                                }))
                        } else {
                            Button::new("chat-action-deliver")
                                .xsmall()
                                .primary()
                                .label("Deliver")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.request_code_dialog("deliver");
                                    cx.notify();
                                }))
                        })
                    })
                    .when(!header.promoted_to.is_empty(), |row| {
                        row.children(header.promoted_to.iter().enumerate().map(|(ix, rec)| {
                            let target_pid = rec.profile_id.clone();
                            let target_proj = rec.project_id.clone();
                            let target_tid = rec.task_id.clone();
                            let label = format!("↗ {}: {}", rec.project_name, rec.task_title);
                            Button::new(("chat-promoted-link", ix))
                                .xsmall()
                                .outline()
                                .label(label)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let fallback_pid =
                                        this.snapshot.navigation.selected_profile_id.clone();
                                    this.controller.select_task(
                                        target_pid.clone().or(fallback_pid),
                                        Some(target_proj.clone()),
                                        Some(target_tid.clone()),
                                    );
                                    cx.notify();
                                }))
                        }))
                    })
                    .child(
                        Button::new("chat-action-close-reopen")
                            .xsmall()
                            .ghost()
                            .label(if header.is_closed { "Reopen" } else { "Close" })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_close_or_reopen(cx);
                            })),
                    )
                    .child(
                        Button::new("chat-toggle-inspector")
                            .xsmall()
                            .outline()
                            .label(if right_open {
                                "Hide Panel"
                            } else {
                                "Inspector"
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.controller.set_right_panel_open(!right_open);
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }

    fn render_worklog_step_row(
        &self,
        step: &ExecutionStepItem,
        child_count: usize,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let row_h = tokens.density.tool_summary_row_height;
        let status_dot = match step.status {
            StepStatus::Running => p.info.solid.to_hsla(),
            StepStatus::Done => p.success.solid.to_hsla(),
            StepStatus::Error => p.danger.solid.to_hsla(),
        };
        let detail_model = StepDetailModel::from_step(step, child_count);
        let step_id = step.id.clone();

        h_flex()
            .id(SharedString::from(format!("step-row-{step_id}")))
            .h(px(row_h))
            .w_full()
            .px_2()
            .gap_2()
            .items_center()
            .justify_between()
            .rounded_md()
            .bg(p.surface_sunken.to_hsla())
            .border_1()
            .border_color(p.border.to_hsla())
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_2()
                    .child(div().size(px(6.0)).rounded_full().bg(status_dot))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.text_secondary.to_hsla())
                            .child(get_step_category_label(step)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_xs()
                            .text_color(p.text_primary.to_hsla())
                            .child(step.title.clone()),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_1()
                    .when_some(format_duration_ms(step.duration_ms), |r, dur| {
                        r.child(
                            div()
                                .text_xs()
                                .text_color(p.text_tertiary.to_hsla())
                                .child(dur),
                        )
                    })
                    .child(
                        Button::new(SharedString::from(format!("inspect-step-{step_id}")))
                            .xsmall()
                            .ghost()
                            .label("Inspect")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.selected_step_detail = Some(detail_model.clone());
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element()
    }

    fn render_timeline_node(
        &self,
        node: &ProcessTimelineNode,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let row_h = tokens.density.tool_summary_row_height;
        match node {
            ProcessTimelineNode::Tool { step, children, .. } => {
                self.render_worklog_step_row(step, children.len(), tokens, cx)
            }
            ProcessTimelineNode::Thinking {
                id,
                text,
                status,
                duration_ms,
                ..
            } => {
                let preview = super::timeline::collapse_one_line(text, 100);
                let step = ExecutionStepItem {
                    id: id.clone(),
                    kind: super::timeline::ExecutionStepKind::Thinking,
                    category: None,
                    tool_name: None,
                    parent_call_id: None,
                    title: preview,
                    status: *status,
                    duration_ms: *duration_ms,
                    detail: Some(text.clone()),
                    input_truncated: false,
                    output: None,
                    output_truncated: false,
                    exit_code: None,
                    files_touched: Vec::new(),
                    started_at: None,
                    completed_seq: None,
                };
                self.render_worklog_step_row(&step, 0, tokens, cx)
            }
            ProcessTimelineNode::ExploreGroup {
                steps,
                thinking_count,
                duration_ms,
                ..
            } => h_flex()
                .h(px(row_h))
                .w_full()
                .px_2()
                .gap_2()
                .items_center()
                .justify_between()
                .rounded_md()
                .bg(p.surface_sunken.to_hsla())
                .border_1()
                .border_color(p.border.to_hsla())
                .child(
                    div()
                        .text_xs()
                        .text_color(p.text_secondary.to_hsla())
                        .child(format!(
                            "Explored {} items{}",
                            steps.len(),
                            if *thinking_count > 0 {
                                format!(" · {thinking_count} thoughts")
                            } else {
                                String::new()
                            }
                        )),
                )
                .when_some(format_duration_ms(*duration_ms), |r, dur| {
                    r.child(
                        div()
                            .text_xs()
                            .text_color(p.text_tertiary.to_hsla())
                            .child(dur),
                    )
                })
                .into_any_element(),
            ProcessTimelineNode::SubagentGroup {
                spawned_count,
                completed_count,
                running_count,
                error_count,
                ..
            } => h_flex()
                .h(px(row_h))
                .w_full()
                .px_2()
                .gap_2()
                .items_center()
                .rounded_md()
                .bg(p.surface_sunken.to_hsla())
                .border_1()
                .border_color(p.border.to_hsla())
                .child(
                    div()
                        .text_xs()
                        .text_color(p.text_secondary.to_hsla())
                        .child(format!(
                            "Subagents ({spawned_count}): {completed_count} done · {running_count} running · {error_count} failed"
                        )),
                )
                .into_any_element(),
            ProcessTimelineNode::Commentary { text, .. } => div()
                .px_2()
                .py_1()
                .text_xs()
                .text_color(p.text_secondary.to_hsla())
                .child(text.clone())
                .into_any_element(),
            ProcessTimelineNode::Notice { tone, label, .. } => {
                let color = match tone {
                    TimelineNoticeTone::Info => p.info.text.to_hsla(),
                    TimelineNoticeTone::Warn => p.warning.text.to_hsla(),
                };
                h_flex()
                    .h(px(row_h))
                    .w_full()
                    .px_2()
                    .items_center()
                    .rounded_md()
                    .bg(p.surface_sunken.to_hsla())
                    .child(div().text_xs().text_color(color).child(label.clone()))
                    .into_any_element()
            }
        }
    }

    fn render_step_detail_panel(
        &self,
        detail: &StepDetailModel,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        v_flex()
            .w_full()
            .max_w(px(tokens.density.max_reading_width))
            .mx_auto()
            .p_3()
            .gap_2()
            .rounded_lg()
            .bg(p.surface_raised.to_hsla())
            .border_1()
            .border_color(p.border_strong.to_hsla())
            .child(
                h_flex()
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
                                    .child(detail.category_label),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(p.text_primary.to_hsla())
                                    .child(detail.title.clone()),
                            )
                            .when_some(detail.exit_code, |r, code| {
                                r.child(
                                    div()
                                        .text_xs()
                                        .text_color(if code == 0 {
                                            p.success.text.to_hsla()
                                        } else {
                                            p.danger.text.to_hsla()
                                        })
                                        .child(format!("exit {code}")),
                                )
                            }),
                    )
                    .child(
                        Button::new("close-step-detail")
                            .xsmall()
                            .ghost()
                            .label("Close")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.selected_step_detail = None;
                                cx.notify();
                            })),
                    ),
            )
            .when_some(detail.input_text.clone(), |col, input| {
                col.child(
                    v_flex()
                        .p_2()
                        .rounded_md()
                        .bg(p.surface_sunken.to_hsla())
                        .gap_1()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.text_tertiary.to_hsla())
                                .child("Input"),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(p.text_primary.to_hsla())
                                .child(input),
                        ),
                )
            })
            .when_some(detail.output_text.clone(), |col, output| {
                col.child(
                    v_flex()
                        .p_2()
                        .rounded_md()
                        .bg(p.surface_sunken.to_hsla())
                        .gap_1()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.text_tertiary.to_hsla())
                                .child(if detail.output_truncated {
                                    "Output (truncated)"
                                } else {
                                    "Output"
                                }),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(p.text_primary.to_hsla())
                                .child(output),
                        ),
                )
            })
            .when(!detail.files_touched.is_empty(), |col| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(p.text_secondary.to_hsla())
                        .child(format!("Files: {}", detail.files_touched.join(", "))),
                )
            })
            .into_any_element()
    }

    fn render_inline_artifact_card(
        &self,
        card: &HtmlArtifactCard,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let card_for_open = card.clone();
        let code_for_copy = card.code.clone();
        let id = card.id.clone();

        h_flex()
            .w_full()
            .px_3()
            .py_2()
            .rounded_lg()
            .bg(p.surface_sunken.to_hsla())
            .border_1()
            .border_color(p.border.to_hsla())
            .justify_between()
            .items_center()
            .gap_3()
            .child(
                v_flex()
                    .min_w_0()
                    .flex_1()
                    .gap_0p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(p.text_primary.to_hsla())
                            .child(card.title.clone()),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(p.text_secondary.to_hsla())
                            .child(format!(
                                "HTML Artifact · {} lines{} · 0 WebViews inline",
                                card.line_count,
                                if card.is_unclosed_streaming {
                                    " (streaming…)"
                                } else if card.needs_chart_js {
                                    " · Chart.js"
                                } else {
                                    ""
                                }
                            )),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_1()
                    .child(
                        Button::new(SharedString::from(format!("artifact-copy-{id}")))
                            .xsmall()
                            .ghost()
                            .label("Copy HTML")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(
                                    code_for_copy.clone(),
                                ));
                                this.status_toast = Some("Copied HTML artifact".to_string());
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("artifact-inspector-{id}")))
                            .xsmall()
                            .primary()
                            .label("Preview in Inspector")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_artifact_in_inspector(card_for_open.clone(), cx);
                            })),
                    ),
            )
            .into_any_element()
    }

    fn render_elicitation_deck(
        &mut self,
        tokens: &MangosteenThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.elicitation_cards.is_empty() {
            return None;
        }
        let total = self.elicitation_cards.len();
        let idx = self.active_elicitation_idx.min(total - 1);
        let card = self.elicitation_cards[idx].clone();
        let card_id = card.item.elicitation_id.clone();
        let validation = card.validate();
        let can_recommended = card.can_apply_recommended();
        let p = tokens.palette;
        let border_color = match card.risk_tone {
            ApprovalRiskTone::Danger => p.danger.raw.to_hsla(),
            ApprovalRiskTone::Info => p.brand.to_hsla(),
        };

        // Pre-prepare input entities for visible text/number and custom-select fields.
        let active_field = card.active_field().cloned();
        let active_input = active_field.as_ref().and_then(|f| {
            if matches!(
                f.kind,
                ElicitationFieldKind::Text | ElicitationFieldKind::Number
            ) {
                let is_secret = f.secret == Some(true);
                let ph = if is_secret {
                    "Enter secret value…"
                } else if f.kind == ElicitationFieldKind::Number {
                    "Enter number…"
                } else {
                    "Enter response…"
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
                        .unwrap_or("Other (custom response)…");
                    Some(self.ensure_elicitation_custom_input(
                        &card_id, &f.key, is_secret, ph, window, cx,
                    ))
                } else {
                    None
                }
            });

        let mut container = v_flex()
            .w_full()
            .max_w(px(tokens.density.reading_column_width))
            .mx_auto()
            .mb_2()
            .p_3()
            .gap_2()
            .rounded_lg()
            .bg(p.surface_raised.to_hsla())
            .border_1()
            .border_color(border_color);

        // Card header + pager + collapse
        container = container.child(
            h_flex()
                .justify_between()
                .items_center()
                .gap_2()
                .child(
                    h_flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(if card.risk_tone == ApprovalRiskTone::Danger {
                                    p.danger.text.to_hsla()
                                } else {
                                    p.brand_text.to_hsla()
                                })
                                .child(if card.is_url_mode() {
                                    "Authorization URL"
                                } else {
                                    "Agent Question"
                                }),
                        )
                        .when_some(card.item.server_name.clone(), |r, srv| {
                            r.child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_tertiary.to_hsla())
                                    .child(srv),
                            )
                        })
                        .when(total > 1, |r| {
                            r.child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_secondary.to_hsla())
                                    .child(format!("{}/{total}", idx + 1)),
                            )
                        }),
                )
                .child(
                    h_flex()
                        .items_center()
                        .gap_1()
                        .when(total > 1, |r| {
                            r.child(
                                Button::new("elicitation-prev")
                                    .xsmall()
                                    .ghost()
                                    .label("Prev")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if this.active_elicitation_idx > 0 {
                                            this.active_elicitation_idx -= 1;
                                            cx.notify();
                                        }
                                    })),
                            )
                            .child(
                                Button::new("elicitation-next")
                                    .xsmall()
                                    .ghost()
                                    .label("Next")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if this.active_elicitation_idx + 1
                                            < this.elicitation_cards.len()
                                        {
                                            this.active_elicitation_idx += 1;
                                            cx.notify();
                                        }
                                    })),
                            )
                        })
                        .child(
                            Button::new("elicitation-collapse")
                                .xsmall()
                                .ghost()
                                .label(if card.collapsed { "Expand" } else { "Collapse" })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(c) = this.elicitation_cards.get_mut(idx) {
                                        c.collapsed = !c.collapsed;
                                        cx.notify();
                                    }
                                })),
                        ),
                ),
        );

        if !card.collapsed {
            container = container.child(
                div()
                    .text_sm()
                    .text_color(p.text_primary.to_hsla())
                    .child(card.item.message.clone()),
            );

            if card.is_url_mode() {
                if let Some(safe) = card.safe_url() {
                    container = container.child(
                        h_flex()
                            .p_2()
                            .rounded_md()
                            .bg(p.surface_sunken.to_hsla())
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(p.brand_text.to_hsla())
                                    .child(card.url_host().unwrap_or(safe)),
                            ),
                    );
                }
            } else {
                // Multi-question step tabs
                if card.is_multi_question() {
                    let mut tab_row = h_flex().gap_1().flex_wrap();
                    for (f_idx, f) in card.item.fields.iter().enumerate() {
                        let label = f
                            .header
                            .clone()
                            .unwrap_or_else(|| format!("Q{}", f_idx + 1));
                        let is_active = f_idx == card.active_field_index;
                        let answered = card.is_field_answered(f);
                        tab_row = tab_row.child(
                            Button::new(SharedString::from(format!(
                                "elicit-tab-{card_id}-{f_idx}"
                            )))
                            .xsmall()
                            .label(if answered {
                                format!("{label} ✓")
                            } else {
                                label
                            })
                            .when(is_active, |b| b.primary())
                            .when(!is_active, |b| b.outline())
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    if let Some(c) = this.elicitation_cards.get_mut(idx) {
                                        c.select_field_index(f_idx);
                                        cx.notify();
                                    }
                                },
                            )),
                        );
                    }
                    container = container.child(tab_row);
                }

                // Active field body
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
                                let mut opts_col = v_flex().gap_1();
                                for (o_idx, opt) in options.iter().enumerate() {
                                    let opt_val = opt.value.clone();
                                    let fk = fkey.clone();
                                    let selected = matches!(
                                        &draft.value,
                                        Some(mgs_protocol::runs::ElicitationValue::String(s))
                                            if s == &opt.value
                                    );
                                    let label = if opt.recommended == Some(true) {
                                        format!("{} (Recommended)", opt.label)
                                    } else {
                                        opt.label.clone()
                                    };
                                    opts_col =
                                        opts_col.child(
                                            Button::new(SharedString::from(format!(
                                                "elicit-opt-{card_id}-{fkey}-{o_idx}"
                                            )))
                                            .small()
                                            .label(label)
                                            .when(selected, |b| b.primary())
                                            .when(!selected, |b| b.outline())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.set_single_select(&fk, opt_val.clone());
                                                    if let Some(next_i) =
                                                        c.next_unanswered_field_index()
                                                    {
                                                        c.select_field_index(next_i);
                                                    }
                                                    cx.notify();
                                                }
                                            })),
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
                                let mut opts_col = v_flex().gap_1();
                                for (o_idx, opt) in options.iter().enumerate() {
                                    let opt_val = opt.value.clone();
                                    let fk = fkey.clone();
                                    let checked = selected_arr.iter().any(|v| v == &opt.value);
                                    let prefix = if checked { "[x] " } else { "[ ] " };
                                    let suffix = if opt.recommended == Some(true) {
                                        " (Recommended)"
                                    } else {
                                        ""
                                    };
                                    opts_col =
                                        opts_col.child(
                                            Button::new(SharedString::from(format!(
                                                "elicit-mopt-{card_id}-{fkey}-{o_idx}"
                                            )))
                                            .small()
                                            .label(format!("{prefix}{}{suffix}", opt.label))
                                            .when(checked, |b| b.primary())
                                            .when(!checked, |b| b.outline())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.toggle_multi_select(&fk, &opt_val);
                                                    cx.notify();
                                                }
                                            })),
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
                            field_box =
                                field_box.child(
                                    h_flex()
                                        .gap_2()
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "elicit-bool-yes-{card_id}-{fkey}"
                                            )))
                                            .small()
                                            .label("Yes")
                                            .when(cur_bool == Some(true), |b| b.primary())
                                            .when(cur_bool != Some(true), |b| b.outline())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.set_boolean(&fk_t, true);
                                                    cx.notify();
                                                }
                                            })),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "elicit-bool-no-{card_id}-{fkey}"
                                            )))
                                            .small()
                                            .label("No")
                                            .when(cur_bool == Some(false), |b| b.primary())
                                            .when(cur_bool != Some(false), |b| b.outline())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if let Some(c) = this.elicitation_cards.get_mut(idx)
                                                {
                                                    c.set_boolean(&fk_f, false);
                                                    cx.notify();
                                                }
                                            })),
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
                                        div()
                                            .text_xs()
                                            .text_color(p.text_tertiary.to_hsla())
                                            .child(format!(
                                                "Secret input masked ({SECRET_MASK_DISPLAY}) in logs & summaries"
                                            )),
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

                    if let Some(err_msg) = field_err {
                        field_box = field_box.child(
                            div()
                                .text_xs()
                                .text_color(p.danger.text.to_hsla())
                                .child(err_msg),
                        );
                    }
                    container = container.child(field_box);
                }
            }

            if let Some(err) = card.last_submit_error.clone() {
                container = container.child(
                    div()
                        .text_xs()
                        .text_color(p.danger.text.to_hsla())
                        .child(err),
                );
            }

            // Action footer: Apply Recommended + Submit + Skip/Decline
            container = container.child(
                h_flex()
                    .justify_end()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("elicit-decline")
                            .small()
                            .ghost()
                            .label("Skip")
                            .disabled(card.submitting)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.submit_elicitation(idx, ElicitationAction::Decline, false, cx);
                            })),
                    )
                    .when(can_recommended, |row| {
                        row.child(
                            Button::new("elicit-recommended")
                                .small()
                                .outline()
                                .label("Apply Recommended")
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
                            .small()
                            .primary()
                            .label(if card.submitting {
                                "Submitting…"
                            } else if card.is_url_mode() {
                                "Continue"
                            } else {
                                "Submit"
                            })
                            .disabled(card.submitting || !validation.ok)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.submit_elicitation(idx, ElicitationAction::Accept, false, cx);
                            })),
                    ),
            );
        }

        Some(container.into_any_element())
    }
}

fn collect_prose_markdown(blocks: &[WorklogTimelineBlock], fallback_text: &str) -> String {
    let mut parts = Vec::new();
    for blk in blocks {
        if let WorklogTimelineBlock::Prose { text, .. } = blk {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    if parts.is_empty() {
        fallback_text.to_string()
    } else {
        parts.join("\n\n")
    }
}

impl Render for ChatStageView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = self.theme_tokens(cx);
        let p = tokens.palette;
        let max_reading_w = tokens.density.max_reading_width;
        let reading_col_w = tokens.density.reading_column_width;

        let header_el = self.render_task_header(&tokens, cx);
        let elicitation_el = self.render_elicitation_deck(&tokens, window, cx);
        let step_detail_el = self
            .selected_step_detail
            .as_ref()
            .map(|d| self.render_step_detail_panel(d, &tokens, cx));

        let jump_pill_label = self.scroll_follow.jump_pill_label();
        let view_handle = cx.entity().clone();

        // Snapshot minimal data needed for the virtualized MessageScroller callback.
        let row_count = self.feed_rows.len();

        v_flex()
            .id("mgs-chat-stage")
            .size_full()
            .bg(p.surface_paper.to_hsla())
            // 1. TaskHeader bar
            .child(header_el)
            // Optional transient toast banner
            .when_some(self.status_toast.clone(), |col, msg| {
                col.child(
                    h_flex()
                        .w_full()
                        .px_4()
                        .py_1()
                        .bg(p.surface_sunken.to_hsla())
                        .border_b_1()
                        .border_color(p.border.to_hsla())
                        .justify_between()
                        .items_center()
                        .child(
                            div()
                                .text_xs()
                                .text_color(p.text_secondary.to_hsla())
                                .child(msg),
                        )
                        .child(
                            Button::new("chat-dismiss-toast")
                                .xsmall()
                                .ghost()
                                .label("Dismiss")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.status_toast = None;
                                    cx.notify();
                                })),
                        ),
                )
            })
            // 2. Center MessageFeed (60Hz streaming Markdown via MessageScroller + TextView)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_hidden()
                    .child(if row_count == 0 {
                        v_flex()
                            .size_full()
                            .items_center()
                            .justify_center()
                            .p_6()
                            .gap_2()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.text_primary.to_hsla())
                                    .child(if self.loaded_task_key.is_some() {
                                        "Ready for your next turn"
                                    } else {
                                        "Start a new task or select one from the sidebar"
                                    }),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_secondary.to_hsla())
                                    .child("Type below or use /plan, /review, /check, /ask, or @file mentions."),
                            )
                            .into_any_element()
                    } else {
                        MessageScroller::new(
                            "mgs-message-feed-scroller",
                            self.scroller_state.clone(),
                            move |ix, _window, cx| {
                                let tokens = MangosteenThemeGlobal::try_global(cx)
                                    .map(|g| g.tokens.clone())
                                    .unwrap_or_else(|| {
                                        if cx.theme().is_dark() {
                                            MangosteenThemeTokens::dark()
                                        } else {
                                            MangosteenThemeTokens::light()
                                        }
                                    });
                                let p = tokens.palette;
                                let (
                                    row_key,
                                    role,
                                    model_label,
                                    streaming,
                                    blocks,
                                    md_state,
                                    raw_md,
                                    artifacts,
                                    expanded_set,
                                ) = {
                                    let view = view_handle.read(cx);
                                    let Some(row) = view.feed_rows.get(ix) else {
                                        return div().into_any_element();
                                    };
                                    (
                                        row.key.clone(),
                                        row.role,
                                        row.model_label.clone(),
                                        row.streaming,
                                        row.blocks.clone(),
                                        row.md_state.clone(),
                                        row.markdown_text.clone(),
                                        row.artifacts.clone(),
                                        view.expanded_worklog_blocks.clone(),
                                    )
                                };

                                let role_label = match role {
                                    TaskMessageRole::User => "You",
                                    TaskMessageRole::Assistant => "Assistant",
                                    TaskMessageRole::Reviewer => "Reviewer",
                                    TaskMessageRole::System => "System",
                                };
                                let is_user = role == TaskMessageRole::User;
                                let vh_quote = view_handle.clone();
                                let quote_text = raw_md.clone();

                                let mut col = v_flex()
                                    .w_full()
                                    .max_w(px(max_reading_w))
                                    .mx_auto()
                                    .px_4()
                                    .py_3()
                                    .gap_2();

                                // Message metadata row + quick Quote button (SelectionIsland helper)
                                col = col.child(
                                    h_flex()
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
                                                        .text_color(if is_user {
                                                            p.brand_text.to_hsla()
                                                        } else {
                                                            p.text_secondary.to_hsla()
                                                        })
                                                        .child(role_label),
                                                )
                                                .when_some(model_label, |r, ml| {
                                                    r.child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(p.text_tertiary.to_hsla())
                                                            .child(ml),
                                                    )
                                                })
                                                .when(streaming, |r| {
                                                    r.child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(p.info.text.to_hsla())
                                                            .child("Streaming…"),
                                                    )
                                                }),
                                        )
                                        .when(!raw_md.trim().is_empty(), |r| {
                                            r.child(
                                                Button::new(SharedString::from(format!(
                                                    "quote-msg-{row_key}"
                                                )))
                                                .xsmall()
                                                .ghost()
                                                .label("Quote")
                                                .on_click(move |_, _, cx| {
                                                    let snippet =
                                                        super::timeline::collapse_one_line(
                                                            &quote_text,
                                                            240,
                                                        );
                                                    vh_quote.update(cx, |this, cx| {
                                                        let id = this
                                                            .selection_island
                                                            .identity
                                                            .clone();
                                                        this.selection_island
                                                            .capture(id, &snippet);
                                                        cx.notify();
                                                    });
                                                }),
                                            )
                                        }),
                                );

                                // Compact 28px Worklog step summary blocks
                                for blk in &blocks {
                                    if let WorklogTimelineBlock::Steps {
                                        id,
                                        summary_line,
                                        nodes,
                                        running,
                                        error_count,
                                        ..
                                    } = blk
                                    {
                                        let expanded = expanded_set.contains(id);
                                        let blk_id = id.clone();
                                        let vh_toggle = view_handle.clone();
                                        let mut worklog_col = v_flex().w_full().gap_1().child(
                                            h_flex()
                                                .h(px(tokens.density.tool_summary_row_height))
                                                .w_full()
                                                .px_2()
                                                .rounded_md()
                                                .bg(p.surface_sunken.to_hsla())
                                                .border_1()
                                                .border_color(p.border.to_hsla())
                                                .justify_between()
                                                .items_center()
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2()
                                                        .child(
                                                            div()
                                                                .size(px(6.0))
                                                                .rounded_full()
                                                                .bg(if *error_count > 0 {
                                                                    p.danger.solid.to_hsla()
                                                                } else if *running {
                                                                    p.info.solid.to_hsla()
                                                                } else {
                                                                    p.success.solid.to_hsla()
                                                                }),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(
                                                                    p.text_secondary.to_hsla(),
                                                                )
                                                                .child(summary_line.clone()),
                                                        ),
                                                )
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "toggle-worklog-{id}"
                                                    )))
                                                    .xsmall()
                                                    .ghost()
                                                    .label(if expanded { "Hide" } else { "Steps" })
                                                    .on_click(move |_, _, cx| {
                                                        vh_toggle.update(cx, |this, cx| {
                                                            if !this
                                                                .expanded_worklog_blocks
                                                                .remove(&blk_id)
                                                            {
                                                                this.expanded_worklog_blocks
                                                                    .insert(blk_id.clone());
                                                            }
                                                            cx.notify();
                                                        });
                                                    }),
                                                ),
                                        );

                                        if expanded && !nodes.is_empty() {
                                            let rendered_nodes: Vec<AnyElement> =
                                                view_handle.update(cx, |this, cx| {
                                                    nodes
                                                        .iter()
                                                        .map(|n| {
                                                            this.render_timeline_node(n, &tokens, cx)
                                                        })
                                                        .collect()
                                                });
                                            worklog_col = worklog_col.children(rendered_nodes);
                                        }
                                        col = col.child(worklog_col);
                                    } else if let WorklogTimelineBlock::Question {
                                        title,
                                        answer_summary,
                                        ..
                                    } = blk
                                    {
                                        col = col.child(
                                            v_flex()
                                                .px_3()
                                                .py_2()
                                                .rounded_md()
                                                .bg(p.brand_soft.to_hsla())
                                                .gap_0p5()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(p.brand_text.to_hsla())
                                                        .child(title.clone()),
                                                )
                                                .when_some(answer_summary.clone(), |c, ans| {
                                                    c.child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(p.text_secondary.to_hsla())
                                                            .child(ans),
                                                    )
                                                }),
                                        );
                                    }
                                }

                                // Reading prose column (`720px` reading measure, 15px/24px)
                                if !raw_md.trim().is_empty() {
                                    let prose_box = div()
                                        .w_full()
                                        .max_w(px(reading_col_w))
                                        .text_size(px(tokens.typography.reading_font_size))
                                        .line_height(px(tokens.typography.reading_line_height))
                                        .when(is_user, |d| {
                                            d.px_3()
                                                .py_2()
                                                .rounded_lg()
                                                .bg(p.surface_sunken.to_hsla())
                                        })
                                        .child(
                                            TextView::new(&md_state)
                                                .selectable(true)
                                                .stream_fade(
                                                    streaming
                                                        && tokens.motion.allow_looping_animations,
                                                ),
                                        );
                                    col = col.child(prose_box);
                                }

                                // Lightweight inline HTML artifact preview cards (0 WebViews inline!)
                                if !artifacts.is_empty() {
                                    let rendered_cards: Vec<AnyElement> =
                                        view_handle.update(cx, |this, cx| {
                                            artifacts
                                                .iter()
                                                .map(|card| {
                                                    this.render_inline_artifact_card(
                                                        card, &tokens, cx,
                                                    )
                                                })
                                                .collect()
                                        });
                                    col = col.children(rendered_cards);
                                }

                                col.into_any_element()
                            },
                        )
                        .scrollbar(true)
                        .jump_button(true)
                        .with_jump_button_label("Jump to latest")
                        .into_any_element()
                    })
                    // Explicit pinned "Jump to latest" pill overlay
                    .when_some(jump_pill_label, |wrapper, label| {
                        wrapper.child(
                            div()
                                .absolute()
                                .bottom_3()
                                .right_4()
                                .child(
                                    Button::new("chat-jump-to-latest-pill")
                                        .small()
                                        .primary()
                                        .label(label)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.scroll_follow.jump_to_latest();
                                            this.scroller_state
                                                .update(cx, |s, cx| s.scroll_to_end(cx));
                                            cx.notify();
                                        })),
                                ),
                        )
                    }),
            )
            // 3. Optional SelectionIsland floating quote/ask bar
            .when(self.selection_island.is_visible(), |col| {
                let snippet = self
                    .selection_island
                    .preview_snippet(72)
                    .unwrap_or_default();
                let ask_mode = self.selection_island.ask_mode;
                col.child(
                    v_flex()
                        .w_full()
                        .max_w(px(reading_col_w))
                        .mx_auto()
                        .mb_2()
                        .p_2()
                        .gap_1p5()
                        .rounded_lg()
                        .bg(p.surface_floating.to_hsla())
                        .border_1()
                        .border_color(p.brand.to_hsla())
                        .child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .gap_2()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_xs()
                                        .text_color(p.text_secondary.to_hsla())
                                        .child(format!("Selected: {snippet}")),
                                )
                                .child(
                                    h_flex()
                                        .gap_1()
                                        .child(
                                            Button::new("selection-island-quote")
                                                .xsmall()
                                                .primary()
                                                .label("Quote to Composer")
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.quote_selection_to_composer(window, cx);
                                                })),
                                        )
                                        .when(!ask_mode, |r| {
                                            r.child(
                                                Button::new("selection-island-ask")
                                                    .xsmall()
                                                    .outline()
                                                    .label("Follow-up")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.selection_island.enter_ask_mode();
                                                        cx.notify();
                                                    })),
                                            )
                                        })
                                        .child(
                                            Button::new("selection-island-dismiss")
                                                .xsmall()
                                                .ghost()
                                                .label("×")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.selection_island.clear();
                                                    cx.notify();
                                                })),
                                        ),
                                ),
                        )
                        .when(ask_mode, |c| c.child(Input::new(&self.ask_input))),
                )
            })
            // 4. Optional expanded StepDetailPanel
            .when_some(step_detail_el, |col, panel| col.child(panel))
            // 5. Pending ElicitationCard(s)
            .when_some(elicitation_el, |col, card| col.child(card))
    }
}
