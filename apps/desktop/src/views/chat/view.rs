//! Native GPUI `ChatStageView` composing `TaskHeader`, 60Hz streaming `MessageFeed`
//! (`TextView` + `MessageScroller`), expandable `WorklogTimeline` + `StepDetailPanel`,
//! inline pure-GPUI HTML artifact cards (0 WebViews inline), `SelectionIsland` quote helper,
//! and interactive `ElicitationCard`s.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
use gpui_kit::component::text::{TextView, TextViewState};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::editors::OpenInEditorRequest;
use mgs_protocol::project::GENERAL_WORKSPACE_ID;
use mgs_protocol::runs::{RunStatus, RunTraceEvent};
use mgs_protocol::shared::AttachmentMeta;
use mgs_protocol::task::{TaskDerivedStatus, TaskDetail, TaskMessageRole};

use crate::state::{DesktopAppController, DesktopUiSnapshot, RightPanelTab, UpdateTaskMetaRequest};
use crate::theme::ui_kit::{
    BannerTone, IconSize, action_menu_item, brand_mark_themed, composer_card_shadows,
    conditional_banner, empty_state, floating_popover_shell, floating_shadows, hairline_divider,
    icon, native_icon_button, status_dot, status_pill, worklog_summary_row,
};
use crate::theme::{
    MangosteenThemeGlobal, MangosteenThemeTokens, model_vendor_icon, resolve_model_vendor,
};

use super::artifacts::{
    HtmlArtifactCard, extract_html_artifacts_from_markdown, set_active_inspector_artifact,
};
use super::header::{StatusPillTone, TaskHeaderModel, reveal_in_folder_label_zh};
use super::scroll::ScrollFollowState;
use super::selection::SelectionIslandState;
use super::timeline::{
    ExecutionStepItem, ProcessTimelineNode, StepDetailModel, StepStatus, TimelineNoticeTone,
    WorklogTimelineBlock, build_process_timeline, build_worklog_blocks_from_message,
    format_duration_ms, get_step_category_label,
};

struct FeedRowModel {
    key: String,
    run_id: Option<String>,
    role: TaskMessageRole,
    model_label: Option<String>,
    streaming: bool,
    blocks: Vec<WorklogTimelineBlock>,
    markdown_text: String,
    md_state: Entity<TextViewState>,
    artifacts: Vec<HtmlArtifactCard>,
    attachments: Vec<AttachmentMeta>,
    mentions: Vec<String>,
}

fn format_att_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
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
    /// Number of immutable persisted rows at the prefix of `feed_rows` (O(1) 60Hz stream updates).
    persisted_rows_count: usize,
    /// Invalidates persisted prefix cache only when `task_detail` actually updates.
    persisted_rows_dirty: bool,
    md_cache: HashMap<String, (String, Entity<TextViewState>)>,
    /// On-demand cached trace events for historical persisted runs.
    historical_traces: HashMap<String, Vec<RunTraceEvent>>,
    loading_trace_runs: HashSet<String>,
    /// Tracks total live worklog/prose blocks so 60Hz token ticks do not inflate unread counter.
    last_live_block_count: usize,
    scroller_state: Entity<MessageScrollerState>,
    scroll_follow: ScrollFollowState,
    expanded_worklog_blocks: HashSet<String>,
    selected_step_detail: Option<StepDetailModel>,
    selection_island: SelectionIslandState,
    ask_input: Entity<InputState>,
    header_menu_open: bool,
    header_menu_dismissed_at: Option<std::time::Instant>,
    copied_feedback_key: Option<String>,
    _copied_feedback_task: Option<Task<()>>,
    error_notice: Option<String>,
    _nav_watch_task: Task<()>,
    _ws_watch_task: Task<()>,
    _stream_watch_task: Task<()>,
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
        let title_input = cx.new(|cx| InputState::new(window, cx).placeholder("输入新的任务标题…"));
        let ask_input = cx.new(|cx| InputState::new(window, cx).placeholder("针对选中片段追问…"));
        let scroller_state = cx.new(|cx| MessageScrollerState::new(0, cx));

        let sub_title = cx.subscribe_in(
            &title_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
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

        // Domain-isolated subscriptions:
        // 1) nav + workspace updates refresh selection/metadata;
        // 2) 60Hz stream ticks update ONLY the live tail row with zero `ui_snapshot()` cloning!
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
                        this.sync_from_controller(cx);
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
                        this.sync_from_controller(cx);
                    })
                    .is_ok();
                if !ok {
                    break;
                }
            }
        });

        let (stream_tx, stream_rx) = smol::channel::bounded::<u64>(4);
        let mut stream_watch = controller.subscribe_stream_changes();
        controller.local_hub().spawn_on_hub(async move {
            while stream_watch.changed().await.is_ok() {
                let rev = *stream_watch.borrow();
                match stream_tx.try_send(rev) {
                    Ok(()) | Err(smol::channel::TrySendError::Full(_)) => {}
                    Err(smol::channel::TrySendError::Closed(_)) => break,
                }
            }
        });
        let stream_watch_task = cx.spawn(async move |this, cx| {
            while stream_rx.recv().await.is_ok() {
                let ok = this
                    .update(cx, |this, cx| {
                        this.sync_stream_tail_only(cx);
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
            persisted_rows_count: 0,
            persisted_rows_dirty: true,
            md_cache: HashMap::new(),
            historical_traces: HashMap::new(),
            loading_trace_runs: HashSet::new(),
            last_live_block_count: 0,
            scroller_state,
            scroll_follow: ScrollFollowState::new(),
            expanded_worklog_blocks: HashSet::new(),
            selected_step_detail: None,
            selection_island: SelectionIslandState::default(),
            ask_input,
            header_menu_open: false,
            header_menu_dismissed_at: None,
            copied_feedback_key: None,
            _copied_feedback_task: None,
            error_notice: None,
            _nav_watch_task: nav_watch_task,
            _ws_watch_task: ws_watch_task,
            _stream_watch_task: stream_watch_task,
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
            self.header_menu_open = false;
            self.md_cache.clear();
            self.historical_traces.clear();
            self.loading_trace_runs.clear();
            self.last_live_block_count = 0;
            self.copied_feedback_key = None;
            self._copied_feedback_task = None;
            self.feed_rows.clear();
            self.persisted_rows_count = 0;
            self.persisted_rows_dirty = true;
            self.error_notice = None;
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

        self.rebuild_header_and_feed(cx);
        cx.notify();
    }

    /// O(1) 60Hz stream tail update: skips `controller.ui_snapshot()` and skips rebuilding
    /// immutable persisted history rows! Only updates the active streaming run tail.
    fn sync_stream_tail_only(&mut self, cx: &mut Context<Self>) {
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        let stream_running = self
            .controller
            .stream_reducer()
            .read()
            .map(|r| r.is_task_running(Some(&project_id), &task_id))
            .unwrap_or(false);
        let run_state_transitioned = stream_running != self.was_stream_running;
        self.was_stream_running = stream_running;

        if run_state_transitioned {
            if self.loading_detail {
                self.pending_detail_refetch = true;
            } else {
                self.fetch_task_detail(profile_id, project_id, task_id, cx);
            }
        }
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
                                this.persisted_rows_dirty = true;
                            }
                            Err(err) => {
                                this.detail_error = Some(format!("解析任务详情失败：{err}"));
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

    fn fetch_historical_run_trace(
        &mut self,
        run_id: String,
        row_ix: usize,
        cx: &mut Context<Self>,
    ) {
        if self.historical_traces.contains_key(&run_id) || self.loading_trace_runs.contains(&run_id)
        {
            return;
        }
        let Some((profile_id, project_id, task_id)) = self.loaded_task_key.clone() else {
            return;
        };
        self.loading_trace_runs.insert(run_id.clone());
        let controller = Arc::clone(&self.controller);
        let (tx, rx) = smol::channel::bounded(1);
        let p_clone = profile_id.clone();
        let proj_clone = project_id.clone();
        let tid_clone = task_id.clone();
        let rid_clone = run_id.clone();

        self.controller.local_hub().spawn_on_hub(async move {
            let res = controller
                .get_task_run_trace(p_clone.as_deref(), &proj_clone, &tid_clone, &rid_clone)
                .await;
            let _ = tx.send(res).await;
        });

        let expected_key = (profile_id, project_id, task_id);
        cx.spawn(async move |this, cx| {
            let Ok(res) = rx.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.loaded_task_key.as_ref() != Some(&expected_key) {
                    return;
                }
                this.loading_trace_runs.remove(&run_id);
                let events: Vec<RunTraceEvent> = match res {
                    Ok(val) => {
                        let events_val = val.get("events").cloned().unwrap_or(val);
                        serde_json::from_value(events_val).unwrap_or_default()
                    }
                    Err(_) => Vec::new(),
                };
                this.historical_traces.insert(run_id, events);
                this.persisted_rows_dirty = true;
                this.rebuild_header_and_feed(cx);
                let len = this.feed_rows.len();
                if row_ix < len {
                    this.scroller_state
                        .update(cx, |s, cx| s.remeasure_items(row_ix..row_ix + 1, cx));
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn copy_with_feedback(&mut self, feedback_key: String, text: String, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.copied_feedback_key = Some(feedback_key.clone());
        cx.notify();
        self._copied_feedback_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(1600))
                .await;
            let _ = this.update(cx, |this, cx| {
                if this.copied_feedback_key.as_deref() == Some(feedback_key.as_str()) {
                    this.copied_feedback_key = None;
                    cx.notify();
                }
            });
        }));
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
        let mut remeasure_indices: Vec<usize> = Vec::new();

        // O(1) 60Hz optimization: only rebuild historical persisted rows when `task_detail`
        // actually changed (`persisted_rows_dirty`). On 60Hz stream ticks, reuse the immutable
        // persisted prefix untouched and only update the active tail run row(s)!
        if self.persisted_rows_dirty {
            self.feed_rows.clear();
            let persisted_messages = self
                .task_detail
                .as_ref()
                .map(|d| d.state.messages.clone())
                .unwrap_or_default();
            for msg in &persisted_messages {
                let trace_events = msg
                    .run_id
                    .as_deref()
                    .and_then(|rid| {
                        live_traces
                            .get(rid)
                            .or_else(|| self.historical_traces.get(rid))
                    })
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let blocks = build_worklog_blocks_from_message(msg, trace_events, None, None);
                let markdown_text = collect_prose_markdown(&blocks, &msg.text);
                let artifacts = extract_html_artifacts_from_markdown(&markdown_text, false);
                let key = format!("msg:{}", msg.id);
                let (md_state, changed) = self.upsert_markdown_state(&key, &markdown_text, cx);
                if changed {
                    remeasure_indices.push(self.feed_rows.len());
                }
                let model_label = msg.effective_model.clone().or_else(|| msg.model.clone());
                let attachments = msg.attachments.clone().unwrap_or_default();
                let mentions = msg
                    .mentions
                    .as_ref()
                    .map(|list| list.iter().map(|m| m.path.clone()).collect())
                    .unwrap_or_default();
                self.feed_rows.push(FeedRowModel {
                    key,
                    run_id: msg.run_id.clone(),
                    role: msg.role,
                    model_label,
                    streaming: false,
                    blocks,
                    markdown_text,
                    md_state,
                    artifacts,
                    attachments,
                    mentions,
                });
            }
            self.persisted_rows_count = self.feed_rows.len();
            self.persisted_rows_dirty = false;
        } else {
            self.feed_rows.truncate(self.persisted_rows_count);
        }

        // Append live 60Hz streaming runs as active feed rows with incremental `TextViewState::push_str`!
        let mut current_live_blocks = 0usize;
        for run in &live_runs {
            let delta = live_deltas.get(&run.id);
            let traces = live_traces.get(&run.id).map(Vec::as_slice).unwrap_or(&[]);
            let live_thinking = delta.map(|d| d.thinking.as_str());
            let nodes = build_process_timeline(traces, live_thinking, delta);

            let mut blocks = Vec::new();
            if !nodes.is_empty() {
                current_live_blocks = current_live_blocks.saturating_add(nodes.len());
                blocks.push(WorklogTimelineBlock::Steps {
                    id: format!("live-steps-{}", run.id),
                    summary_line: format!("执行中 · {} 步", nodes.len()),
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
            if !markdown_text.trim().is_empty() {
                current_live_blocks = current_live_blocks.saturating_add(1);
            }
            let artifacts = extract_html_artifacts_from_markdown(&markdown_text, true);
            let key = format!("live:{}", run.id);
            let (md_state, changed) = self.upsert_markdown_state(&key, &markdown_text, cx);
            if changed {
                remeasure_indices.push(self.feed_rows.len());
            }

            self.feed_rows.push(FeedRowModel {
                key,
                run_id: Some(run.id.clone()),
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
                attachments: Vec::new(),
                mentions: Vec::new(),
            });
        }

        let next_len = self.feed_rows.len();

        // Sync scroll-follow state with MessageScrollerState
        let scroller_following = self.scroller_state.read(cx).is_following_tail();
        let top_ix = self.scroller_state.read(cx).logical_scroll_top().item_ix;
        self.scroll_follow
            .sync_from_scroller(scroller_following, Some(top_ix));

        if next_len != prev_len {
            self.last_live_block_count = current_live_blocks;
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
            let should_follow = if self.scroll_follow.is_following_tail() {
                true
            } else {
                // Only bump unread counter when a new step/prose block appears (or for the first
                // unread update), preventing 60Hz token ticks from inflating the badge count.
                if current_live_blocks > self.last_live_block_count
                    || self.scroll_follow.unread_updates() == 0
                {
                    let _ = self.scroll_follow.on_stream_append();
                }
                false
            };
            self.last_live_block_count = current_live_blocks;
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
        } else {
            self.last_live_block_count = current_live_blocks;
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
            self.title_input.update(cx, |s, cx| {
                s.set_value(draft, window, cx);
                s.focus(window, cx);
            });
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
        if let Err(err) = self.controller.open_in_editor(&OpenInEditorRequest {
            path,
            line: None,
            column: None,
            editor_id: None,
            node_id: None,
            wsl_distro: None,
        }) {
            self.error_notice = Some(err);
            cx.notify();
        }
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
            self.error_notice = Some(err);
            cx.notify();
        }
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
            self.error_notice = Some(err);
            cx.notify();
        }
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
        }
        self.selection_island.clear();
        self.ask_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        cx.notify();
    }

    fn recovery_banner_reason(&self) -> Option<(BannerTone, String, bool)> {
        if let Some(err) = self.detail_error.as_deref() {
            return Some((BannerTone::Danger, err.to_string(), false));
        }
        if let Some(err) = self.error_notice.as_deref() {
            return Some((BannerTone::Danger, err.to_string(), false));
        }
        if self.header_model.as_ref().is_some_and(|h| h.is_running) {
            return None;
        }
        let detail = self.task_detail.as_ref()?;
        if let Some(reason) = detail
            .state
            .attention_reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some((BannerTone::Warning, reason.to_string(), true));
        }
        if let Some(last_run) = detail.state.runs.last()
            && matches!(last_run.status, RunStatus::Failed | RunStatus::Cancelled)
        {
            let err_msg = last_run
                .error_summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("上一轮执行中断或异常结束");
            return Some((
                BannerTone::Warning,
                format!("上一轮执行未完成：{err_msg}"),
                true,
            ));
        }
        None
    }

    fn render_recovery_banner(
        &self,
        tone: BannerTone,
        reason: &str,
        is_run_recovery: bool,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut actions: Vec<AnyElement> = Vec::new();
        if is_run_recovery {
            actions.push(
                Button::new("chat-recovery-retry")
                    .small()
                    .primary()
                    .label("重试上一轮")
                    .on_click(cx.listener(|this, _, _, cx| {
                        let Some((pid, proj, tid)) = this.loaded_task_key.clone() else {
                            return;
                        };
                        let ctrl = Arc::clone(&this.controller);
                        cx.spawn(async move |this, cx| {
                            let res = ctrl.retry_task(pid.as_deref(), &proj, &tid).await;
                            let _ = this.update(cx, |this, cx| {
                                match res {
                                    Ok(_) => {
                                        this.error_notice = None;
                                        this.fetch_task_detail(pid, proj, tid, cx);
                                    }
                                    Err(err) => {
                                        this.error_notice = Some(format!("重试失败：{err}"));
                                    }
                                }
                                cx.notify();
                            });
                        })
                        .detach();
                    }))
                    .into_any_element(),
            );
            actions.push(
                Button::new("chat-recovery-audit")
                    .small()
                    .ghost()
                    .label("查看审计")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.controller.set_right_panel_open(true);
                        this.controller.set_right_panel_tab(RightPanelTab::Context);
                        cx.notify();
                    }))
                    .into_any_element(),
            );
            actions.push(
                Button::new("chat-recovery-dismiss")
                    .small()
                    .ghost()
                    .label("忽略")
                    .on_click(cx.listener(|this, _, _, cx| {
                        let Some((pid, proj, tid)) = this.loaded_task_key.clone() else {
                            return;
                        };
                        let ctrl = Arc::clone(&this.controller);
                        cx.spawn(async move |this, cx| {
                            let _ = ctrl.dismiss_attention(pid.as_deref(), &proj, &tid).await;
                            let _ = this.update(cx, |this, cx| {
                                this.fetch_task_detail(pid, proj, tid, cx);
                            });
                        })
                        .detach();
                    }))
                    .into_any_element(),
            );
        } else {
            actions.push(
                Button::new("chat-error-dismiss")
                    .small()
                    .ghost()
                    .label("关闭")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.error_notice = None;
                        this.detail_error = None;
                        cx.notify();
                    }))
                    .into_any_element(),
            );
        }
        conditional_banner(tone, reason.to_string(), actions, tokens)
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
        let r = tokens.radius;
        let header_h = tokens.layout.quiet_header_height;
        let accent = p.accent.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();

        let Some(header) = &self.header_model else {
            let empty_msg = if self.loading_detail {
                "正在加载任务…".to_string()
            } else if let Some(err) = &self.detail_error {
                err.clone()
            } else {
                "新建任务".to_string()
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
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(text_secondary)
                        .child(empty_msg),
                )
                .child(
                    div()
                        .flex_1()
                        .h_full()
                        .window_control_area(WindowControlArea::Drag),
                )
                .into_any_element();
        };

        let (pill_bg, pill_fg) = self.status_pill_colors(header.status_tone, tokens);
        let status_dot_color = match header.status_tone {
            StatusPillTone::Brand => p.brand.to_hsla(),
            StatusPillTone::Info => p.info.raw.to_hsla(),
            StatusPillTone::Success => p.success.raw.to_hsla(),
            StatusPillTone::Warning => p.warning.raw.to_hsla(),
            StatusPillTone::Danger => p.danger.raw.to_hsla(),
            StatusPillTone::Neutral => text_tertiary,
        };
        let status_zh = match header.derived_status {
            TaskDerivedStatus::NeedsAttention => Some("待确认"),
            TaskDerivedStatus::Running => Some("运行中"),
            TaskDerivedStatus::ChecksFailed => Some("检查失败"),
            TaskDerivedStatus::ReviewConcern => Some("审查建议"),
            TaskDerivedStatus::ReadyToDeliver => Some("可交付"),
            TaskDerivedStatus::Closed => Some("已关闭"),
            TaskDerivedStatus::Idle => None,
        };
        let right_open = self.snapshot.navigation.right_panel_open;
        let has_signals =
            header.has_diff_changes() || header.checks_badge.is_some() || !header.is_closed;
        // Avoid repeating "可交付" when the right-side signal capsule already highlights "交付".
        let status_zh = match status_zh {
            Some("可交付") if has_signals && !header.is_closed => None,
            other => other,
        };
        let compact_branch = header.branch_badge.as_ref().map(|badge| {
            if header.is_general {
                "通用对话".to_string()
            } else if right_open {
                let left_part = badge.split(" → ").next().unwrap_or(badge.as_str());
                left_part
                    .strip_prefix("task/")
                    .unwrap_or(left_part)
                    .to_string()
            } else {
                badge.clone()
            }
        });

        h_flex()
            .id("mgs-chat-task-header")
            .h(px(header_h))
            .w_full()
            .px_4()
            .gap_3()
            .items_center()
            .justify_between()
            .bg(p.surface_paper.to_hsla())
            .border_b_1()
            .border_color(p.border.to_hsla())
            // Left: Project breadcrumb + spacious Title + compact Branch pill + isolated drag spacer
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .items_center()
                    .gap_2()
                    .when(!header.is_general && !right_open, |row| {
                        row.when_some(header.project_name.clone(), |r, pname| {
                            r.child(
                                div()
                                    .max_w(px(120.0))
                                    .truncate()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(text_tertiary)
                                    .child(pname),
                            )
                            .child(div().text_xs().text_color(text_tertiary).child("/"))
                        })
                    })
                    .child(if header.editing_title {
                        h_flex()
                            .items_center()
                            .gap_1()
                            .child(div().w(px(240.0)).child(Input::new(&self.title_input)))
                            .child(
                                Button::new("chat-header-title-save")
                                    .small()
                                    .primary()
                                    .label("保存")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let val = this.title_input.read(cx).value().to_string();
                                        this.commit_inline_title(&val, cx);
                                    })),
                            )
                            .child(
                                native_icon_button("chat-header-title-cancel", 26.0, false, tokens)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if let Some(h) = &mut this.header_model {
                                            h.cancel_edit_title();
                                        }
                                        cx.notify();
                                    }))
                                    .child(icon(LucideIcon::X, IconSize::Xs, text_tertiary)),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .id("chat-header-title-btn")
                            .min_w_0()
                            .truncate()
                            .px_1p5()
                            .py_0p5()
                            .rounded(px(r.sm))
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(text_primary)
                            .hover(move |s| s.bg(accent))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.begin_inline_title_edit(window, cx);
                            }))
                            .child(header.title.clone())
                            .into_any_element()
                    })
                    .when_some(compact_branch, |row, badge| {
                        row.child(
                            h_flex()
                                .max_w(px(if right_open { 112.0 } else { 180.0 }))
                                .px_2()
                                .py_0p5()
                                .gap_1()
                                .items_center()
                                .flex_shrink_0()
                                .rounded(px(r.sm))
                                .bg(p.surface_sunken.to_hsla())
                                .border_1()
                                .border_color(p.border.to_hsla())
                                .child(icon(
                                    if header.is_general {
                                        LucideIcon::MessageSquare
                                    } else {
                                        LucideIcon::GitBranch
                                    },
                                    IconSize::Xs,
                                    text_tertiary,
                                ))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_xs()
                                        .text_color(text_secondary)
                                        .child(badge),
                                ),
                        )
                    })
                    .when_some(status_zh, |row, label| {
                        row.child(status_pill(label, pill_bg, pill_fg, Some(status_dot_color)))
                    })
                    // Isolated window drag region: never wraps interactive inputs or buttons
                    .child(
                        div()
                            .flex_1()
                            .h_full()
                            .min_w(px(12.0))
                            .window_control_area(WindowControlArea::Drag),
                    ),
            )
            // Right: Unified Recessed Signals Capsule + Pin + Overflow Menu + Inspector Toggle
            .child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .flex_shrink_0()
                    .when(has_signals, |row| {
                        let paper = p.surface_paper.to_hsla();
                        row.child(
                            h_flex()
                                .h(px(28.0))
                                .p_0p5()
                                .gap_0p5()
                                .items_center()
                                .rounded(px(r.control))
                                .bg(p.surface_sunken.to_hsla())
                                .border_1()
                                .border_color(p.border.to_hsla())
                                .when(header.has_diff_changes(), |cap| {
                                    cap.child(
                                        h_flex()
                                            .id("chat-header-diff-pill")
                                            .h(px(22.0))
                                            .px_2()
                                            .gap_1()
                                            .items_center()
                                            .rounded(px(r.sm))
                                            .hover(move |s| s.bg(paper))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.controller.set_right_panel_open(true);
                                                this.controller
                                                    .set_right_panel_tab(RightPanelTab::Diff);
                                                cx.notify();
                                            }))
                                            .child(icon(
                                                LucideIcon::FileDiff,
                                                IconSize::Xs,
                                                text_tertiary,
                                            ))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(p.success.text.to_hsla())
                                                    .child(format!("+{}", header.additions)),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(p.danger.text.to_hsla())
                                                    .child(format!("−{}", header.deletions)),
                                            ),
                                    )
                                })
                                .when_some(header.checks_badge.as_ref(), |cap, chk| {
                                    let chk_icon = if chk.all_passed {
                                        LucideIcon::CircleCheck
                                    } else {
                                        LucideIcon::CircleX
                                    };
                                    let chk_color = if !chk.all_passed {
                                        p.danger.text.to_hsla()
                                    } else if chk.stale {
                                        p.warning.text.to_hsla()
                                    } else {
                                        p.success.text.to_hsla()
                                    };
                                    let chk_label = if !chk.all_passed {
                                        "检查失败".to_string()
                                    } else if chk.stale {
                                        "检查·过期".to_string()
                                    } else if chk.partial {
                                        format!(
                                            "检查 {}/{}",
                                            chk.verified_count, chk.total_applicable
                                        )
                                    } else {
                                        "检查通过".to_string()
                                    };
                                    cap.child(
                                        h_flex()
                                            .id("chat-header-checks-pill")
                                            .h(px(22.0))
                                            .px_2()
                                            .gap_1()
                                            .items_center()
                                            .rounded(px(r.sm))
                                            .hover(move |s| s.bg(paper))
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.controller.set_right_panel_open(true);
                                                this.controller
                                                    .set_right_panel_tab(RightPanelTab::Checks);
                                                cx.notify();
                                            }))
                                            .child(icon(chk_icon, IconSize::Xs, chk_color))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(chk_color)
                                                    .child(chk_label),
                                            ),
                                    )
                                })
                                .when(!header.is_closed, |cap| {
                                    let is_gen = header.is_general;
                                    let highlight = !is_gen
                                        && (header.has_diff_changes()
                                            || header.derived_status
                                                == TaskDerivedStatus::ReadyToDeliver);
                                    cap.child(
                                        h_flex()
                                            .id(if is_gen {
                                                "chat-action-promote"
                                            } else {
                                                "chat-action-deliver"
                                            })
                                            .h(px(22.0))
                                            .px_2()
                                            .gap_1()
                                            .items_center()
                                            .rounded(px(r.sm))
                                            .bg(if highlight {
                                                p.brand_soft.to_hsla()
                                            } else {
                                                gpui_kit::transparent_black()
                                            })
                                            .hover(move |s| s.bg(paper))
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.controller.request_code_dialog(if is_gen {
                                                    "promote"
                                                } else {
                                                    "deliver"
                                                });
                                                cx.notify();
                                            }))
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(if highlight {
                                                        p.brand_text.to_hsla()
                                                    } else {
                                                        text_primary
                                                    })
                                                    .child(if is_gen {
                                                        "转入项目"
                                                    } else {
                                                        "交付"
                                                    }),
                                            ),
                                    )
                                }),
                        )
                    })
                    .when(!header.is_general && !header.is_closed, |row| {
                        let preview_status = self.controller.cached_task_preview(
                            self.snapshot.navigation.selected_profile_id.as_deref(),
                            self.snapshot
                                .navigation
                                .selected_project_id
                                .as_deref()
                                .unwrap_or(""),
                            self.snapshot
                                .navigation
                                .selected_task_id
                                .as_deref()
                                .unwrap_or(""),
                        );
                        match preview_status.as_ref().map(|s| s.state.as_str()) {
                            Some("running") => {
                                let port_label = preview_status
                                    .as_ref()
                                    .and_then(|s| s.port)
                                    .map(|pt| format!(":{pt}"))
                                    .unwrap_or_else(|| "预览中".to_string());
                                row.child(
                                    h_flex()
                                        .id("chat-action-live-preview")
                                        .h(px(26.0))
                                        .px_2()
                                        .gap_1p5()
                                        .rounded(px(r.sm))
                                        .bg(p.success.soft.to_hsla())
                                        .items_center()
                                        .tooltip(|window, cx| {
                                            Tooltip::new("打开运行中的实时应用预览 (⌘5)")
                                                .build(window, cx)
                                        })
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.open_live_preview_tab();
                                            cx.notify();
                                        }))
                                        .child(status_dot(p.success.raw.to_hsla(), None))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.success.text.to_hsla())
                                                .child(port_label),
                                        ),
                                )
                            }
                            Some("starting") => row.child(
                                h_flex()
                                    .id("chat-action-live-preview")
                                    .h(px(26.0))
                                    .px_2()
                                    .gap_1p5()
                                    .rounded(px(r.sm))
                                    .bg(p.warning.soft.to_hsla())
                                    .items_center()
                                    .tooltip(|window, cx| {
                                        Tooltip::new("查看预览服务启动进度").build(window, cx)
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.controller.open_live_preview_tab();
                                        cx.notify();
                                    }))
                                    .child(status_dot(p.warning.raw.to_hsla(), None))
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(p.warning.text.to_hsla())
                                            .child("启动中"),
                                    ),
                            ),
                            Some("failed") => row.child(
                                h_flex()
                                    .id("chat-action-live-preview")
                                    .h(px(26.0))
                                    .px_2()
                                    .gap_1p5()
                                    .rounded(px(r.sm))
                                    .bg(p.danger.soft.to_hsla())
                                    .items_center()
                                    .tooltip(|window, cx| {
                                        Tooltip::new("预览服务启动失败，点击查看日志")
                                            .build(window, cx)
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.controller.open_live_preview_tab();
                                        cx.notify();
                                    }))
                                    .child(status_dot(p.danger.raw.to_hsla(), None))
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(p.danger.text.to_hsla())
                                            .child("预览异常"),
                                    ),
                            ),
                            _ => row.child(
                                native_icon_button("chat-action-live-preview", 28.0, false, tokens)
                                    .tooltip(|window, cx| {
                                        Tooltip::new("实时应用预览 (Dev Server · ⌘5)")
                                            .build(window, cx)
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.controller.open_live_preview_tab();
                                        cx.notify();
                                    }))
                                    .child(icon(LucideIcon::Play, IconSize::Sm, text_secondary)),
                            ),
                        }
                    })
                    .when(!header.promoted_to.is_empty(), |row| {
                        row.children(header.promoted_to.iter().enumerate().map(|(ix, rec)| {
                            let target_pid = rec.profile_id.clone();
                            let target_proj = rec.project_id.clone();
                            let target_tid = rec.task_id.clone();
                            let label = format!("↗ {}", rec.project_name);
                            h_flex()
                                .id(("chat-promoted-link", ix))
                                .h(px(26.0))
                                .px_2()
                                .rounded(px(r.sm))
                                .bg(p.brand_soft.to_hsla())
                                .items_center()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.brand_text.to_hsla())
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
                                .child(label)
                        }))
                    })
                    .child(
                        native_icon_button("chat-action-pin", 28.0, header.is_pinned, tokens)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_pin_task(cx);
                            }))
                            .child(icon(
                                if header.is_pinned {
                                    LucideIcon::PinOff
                                } else {
                                    LucideIcon::Pin
                                },
                                IconSize::Sm,
                                if header.is_pinned {
                                    p.brand_text.to_hsla()
                                } else {
                                    text_secondary
                                },
                            )),
                    )
                    .child(
                        native_icon_button(
                            "chat-header-overflow-btn",
                            28.0,
                            self.header_menu_open,
                            tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            if let Some(at) = this.header_menu_dismissed_at.take()
                                && at.elapsed() < std::time::Duration::from_millis(250)
                            {
                                cx.notify();
                                return;
                            }
                            this.header_menu_open = !this.header_menu_open;
                            cx.notify();
                        }))
                        .child(icon(
                            LucideIcon::Ellipsis,
                            IconSize::Md,
                            text_secondary,
                        )),
                    )
                    .child(
                        native_icon_button("chat-toggle-inspector", 28.0, right_open, tokens)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.controller.set_right_panel_open(!right_open);
                                cx.notify();
                            }))
                            .child(icon(
                                if right_open {
                                    LucideIcon::PanelRightClose
                                } else {
                                    LucideIcon::PanelRight
                                },
                                IconSize::Md,
                                if right_open {
                                    p.brand_text.to_hsla()
                                } else {
                                    text_secondary
                                },
                            )),
                    ),
            )
            .into_any_element()
    }

    fn render_header_overflow_menu(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.header_menu_open {
            return None;
        }
        let header = self.header_model.as_ref()?;
        let has_wt = header.worktree_path.is_some() && !header.is_general;
        let is_closed = header.is_closed;
        let is_pinned = header.is_pinned;

        let mut menu = floating_popover_shell("chat-header-overflow-menu", 208.0, tokens)
            .absolute()
            .top(px(tokens.layout.quiet_header_height + 4.0))
            .right(px(16.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| {
                cx.stop_propagation();
            })
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.header_menu_open {
                    this.header_menu_open = false;
                    this.header_menu_dismissed_at = Some(std::time::Instant::now());
                    cx.notify();
                }
            }));

        if has_wt {
            menu = menu
                .child(
                    action_menu_item(
                        "menu-open-editor",
                        LucideIcon::ExternalLink,
                        "在编辑器中打开",
                        None,
                        false,
                        tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.header_menu_open = false;
                        this.open_worktree_in_editor(cx);
                    })),
                )
                .child(
                    action_menu_item(
                        "menu-open-terminal",
                        LucideIcon::Terminal,
                        "在终端中打开",
                        None,
                        false,
                        tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.header_menu_open = false;
                        this.open_worktree_in_terminal(cx);
                    })),
                )
                .child(
                    action_menu_item(
                        "menu-open-folder",
                        LucideIcon::Folder,
                        reveal_in_folder_label_zh(),
                        None,
                        false,
                        tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.header_menu_open = false;
                        this.reveal_worktree_folder(cx);
                    })),
                )
                .child(div().my_1().child(hairline_divider(0.0, tokens)));
        }

        menu = menu.child(
            action_menu_item(
                "menu-toggle-pin",
                if is_pinned {
                    LucideIcon::PinOff
                } else {
                    LucideIcon::Pin
                },
                if is_pinned {
                    "取消置顶任务"
                } else {
                    "置顶任务"
                },
                None,
                false,
                tokens,
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.header_menu_open = false;
                this.toggle_pin_task(cx);
            })),
        );

        if !is_closed {
            menu = menu
                .child(
                    action_menu_item(
                        "menu-rewind",
                        LucideIcon::RotateCcw,
                        "回退检查点",
                        None,
                        false,
                        tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.header_menu_open = false;
                        this.controller.request_code_dialog("rewind");
                        cx.notify();
                    })),
                )
                .child(
                    action_menu_item(
                        "menu-handoff",
                        LucideIcon::Share2,
                        "交接至新任务",
                        None,
                        false,
                        tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.header_menu_open = false;
                        this.controller.request_code_dialog("handoff");
                        cx.notify();
                    })),
                )
                .child(div().my_1().child(hairline_divider(0.0, tokens)));
        } else {
            menu = menu.child(div().my_1().child(hairline_divider(0.0, tokens)));
        }

        menu = menu.child(
            action_menu_item(
                "menu-close-reopen",
                if is_closed {
                    LucideIcon::RotateCcw
                } else {
                    LucideIcon::Archive
                },
                if is_closed {
                    "重新打开任务"
                } else {
                    "关闭任务"
                },
                None,
                !is_closed,
                tokens,
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.header_menu_open = false;
                this.toggle_close_or_reopen(cx);
            })),
        );

        Some(menu.into_any_element())
    }

    fn render_worklog_step_row(
        &self,
        step: &ExecutionStepItem,
        child_count: usize,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint.to_hsla();
        let row_h = tokens.density.tool_summary_row_height;
        let status_dot = match step.status {
            StepStatus::Running => p.info.raw.to_hsla(),
            StepStatus::Done => p.success.raw.to_hsla(),
            StepStatus::Error => p.danger.raw.to_hsla(),
        };
        let detail_model = StepDetailModel::from_step(step, child_count);
        let step_id = step.id.clone();

        h_flex()
            .id(SharedString::from(format!("step-row-{step_id}")))
            .h(px(row_h))
            .w_full()
            .px_2p5()
            .gap_2()
            .items_center()
            .justify_between()
            .rounded_md()
            .hover(move |s| s.bg(accent))
            .active(move |s| s.bg(active_tint))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.selected_step_detail = Some(detail_model.clone());
                cx.notify();
            }))
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .size(px(6.0))
                            .rounded_full()
                            .flex_shrink_0()
                            .bg(status_dot),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.text_tertiary.to_hsla())
                            .child(get_step_category_label(step)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_xs()
                            .text_color(p.text_secondary.to_hsla())
                            .child(step.title.clone()),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .when_some(format_duration_ms(step.duration_ms), |r, dur| {
                        r.child(
                            div()
                                .text_xs()
                                .text_color(p.text_tertiary.to_hsla())
                                .child(dur),
                        )
                    })
                    .child(icon(
                        LucideIcon::Eye,
                        IconSize::Xs,
                        p.text_tertiary.to_hsla(),
                    )),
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
        let r = tokens.radius;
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
                .px_2p5()
                .gap_2()
                .items_center()
                .justify_between()
                .rounded(px(r.sm))
                .bg(p.surface_sunken.to_hsla())
                .child(
                    div()
                        .text_xs()
                        .text_color(p.text_secondary.to_hsla())
                        .child(format!(
                            "探索了 {} 项{}",
                            steps.len(),
                            if *thinking_count > 0 {
                                format!(" · {thinking_count} 次思考")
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
                .px_2p5()
                .gap_2()
                .items_center()
                .rounded(px(r.sm))
                .bg(p.surface_sunken.to_hsla())
                .child(
                    div()
                        .text_xs()
                        .text_color(p.text_secondary.to_hsla())
                        .child(format!(
                            "子 Agent（{spawned_count}）：{completed_count} 已完成 · {running_count} 运行中 · {error_count} 失败"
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
                    .rounded(px(r.sm))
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
        let r = tokens.radius;
        let mono_font = cx.theme().mono_font_family.clone();
        let mono_size = tokens.typography.mono_size;
        let feedback_key = format!("step:{}", detail.step_id);
        let is_copied = self.copied_feedback_key.as_deref() == Some(feedback_key.as_str());
        let mut copy_parts = Vec::new();
        if let Some(inp) = &detail.input_text {
            copy_parts.push(format!("=== 输入 ===\n{inp}"));
        }
        if let Some(out) = &detail.output_text {
            copy_parts.push(format!("=== 输出 ===\n{out}"));
        }
        if copy_parts.is_empty() {
            copy_parts.push(detail.title.clone());
        }
        let copy_payload = copy_parts.join("\n\n");

        div()
            .w_full()
            .px_6()
            .pb_2()
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(tokens.density.reading_column_width))
                    .mx_auto()
                    .p_3()
                    .gap_2()
                    .rounded(px(r.panel))
                    .bg(p.surface_raised.to_hsla())
                    .border_1()
                    .border_color(p.border_strong.to_hsla())
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .child(
                                h_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .flex_shrink_0()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.brand_text.to_hsla())
                                            .child(detail.category_label),
                                    )
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .text_sm()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(p.text_primary.to_hsla())
                                            .child(detail.title.clone()),
                                    )
                                    .when_some(detail.exit_code, |row, code| {
                                        row.child(
                                            div()
                                                .flex_shrink_0()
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
                                h_flex()
                                    .items_center()
                                    .gap_1()
                                    .flex_shrink_0()
                                    .child(
                                        Button::new("copy-step-detail")
                                            .small()
                                            .ghost()
                                            .label(if is_copied { "已复制" } else { "复制" })
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.copy_with_feedback(
                                                    feedback_key.clone(),
                                                    copy_payload.clone(),
                                                    cx,
                                                );
                                            })),
                                    )
                                    .child(
                                        Button::new("close-step-detail")
                                            .small()
                                            .ghost()
                                            .label("关闭")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.selected_step_detail = None;
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    )
                    .child(
                        v_flex()
                            .id("step-detail-body-scroll")
                            .w_full()
                            .max_h(px(280.0))
                            .overflow_y_scroll()
                            .gap_2()
                            .when_some(detail.input_text.clone(), |col, input| {
                                let mf = mono_font.clone();
                                col.child(
                                    v_flex()
                                        .p_2p5()
                                        .rounded(px(r.control))
                                        .bg(p.surface_sunken.to_hsla())
                                        .gap_1()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.text_tertiary.to_hsla())
                                                .child("输入"),
                                        )
                                        .child(
                                            div()
                                                .font_family(mf)
                                                .text_size(px(mono_size))
                                                .text_color(p.text_primary.to_hsla())
                                                .child(input),
                                        ),
                                )
                            })
                            .when_some(detail.output_text.clone(), |col, output| {
                                let mf = mono_font.clone();
                                col.child(
                                    v_flex()
                                        .p_2p5()
                                        .rounded(px(r.control))
                                        .bg(p.surface_sunken.to_hsla())
                                        .gap_1()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.text_tertiary.to_hsla())
                                                .child(if detail.output_truncated {
                                                    "输出（已截断）"
                                                } else {
                                                    "输出"
                                                }),
                                        )
                                        .child(
                                            div()
                                                .font_family(mf)
                                                .text_size(px(mono_size))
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
                                        .child(format!(
                                            "涉及文件：{}",
                                            detail.files_touched.join(", ")
                                        )),
                                )
                            }),
                    ),
            )
            .into_any_element()
    }

    fn render_inline_artifact_card(
        &self,
        card: &HtmlArtifactCard,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let r = tokens.radius;
        let card_for_open = card.clone();
        let code_for_copy = card.copyable_source().to_string();
        let id = card.id.clone();
        let feedback_key = format!("artifact:{id}");
        let is_copied = self.copied_feedback_key.as_deref() == Some(feedback_key.as_str());

        h_flex()
            .w_full()
            .px_3p5()
            .py_2p5()
            .rounded(px(r.panel))
            .bg(p.surface_raised.to_hsla())
            .border_1()
            .border_color(p.border.to_hsla())
            .justify_between()
            .items_center()
            .gap_3()
            .child(
                h_flex()
                    .min_w_0()
                    .flex_1()
                    .items_center()
                    .gap_2p5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(30.0))
                            .rounded(px(r.control))
                            .bg(p.brand_soft.to_hsla())
                            .flex_shrink_0()
                            .child(icon(LucideIcon::Code, IconSize::Sm, p.brand_text.to_hsla())),
                    )
                    .child(
                        v_flex()
                            .min_w_0()
                            .flex_1()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(p.text_primary.to_hsla())
                                    .truncate()
                                    .child(card.title.clone()),
                            )
                            .child(div().text_xs().text_color(p.text_tertiary.to_hsla()).child(
                                format!(
                                    "{} · {} 行{}",
                                    if card.is_mermaid() {
                                        "Mermaid 流程图"
                                    } else {
                                        "交互预览"
                                    },
                                    card.line_count,
                                    if card.is_unclosed_streaming {
                                        " (生成中…)"
                                    } else if card.needs_chart_js {
                                        " · Chart.js"
                                    } else {
                                        ""
                                    }
                                ),
                            )),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .child(
                        Button::new(SharedString::from(format!("artifact-copy-{id}")))
                            .small()
                            .ghost()
                            .label(if is_copied {
                                "已复制"
                            } else {
                                "复制源码"
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.copy_with_feedback(
                                    feedback_key.clone(),
                                    code_for_copy.clone(),
                                    cx,
                                );
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("artifact-inspector-{id}")))
                            .small()
                            .primary()
                            .label("在检查器预览")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_artifact_in_inspector(card_for_open.clone(), cx);
                            })),
                    ),
            )
            .into_any_element()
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
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = self.theme_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let reading_col_w = tokens.density.reading_column_width;

        let header_el = self.render_task_header(&tokens, cx);
        let overflow_menu_el = self.render_header_overflow_menu(&tokens, cx);
        let step_detail_el = self
            .selected_step_detail
            .as_ref()
            .map(|d| self.render_step_detail_panel(d, &tokens, cx));

        let jump_pill_label = self.scroll_follow.jump_pill_label_zh();
        let view_handle = cx.entity().clone();
        let row_count = self.feed_rows.len();

        div()
            .relative()
            .size_full()
            .bg(p.surface_paper.to_hsla())
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    if this.header_model.as_ref().is_some_and(|h| h.editing_title) {
                        if let Some(h) = &mut this.header_model {
                            h.cancel_edit_title();
                        }
                        cx.stop_propagation();
                        cx.notify();
                        return;
                    }
                    if this.header_menu_open {
                        this.header_menu_open = false;
                        cx.stop_propagation();
                        cx.notify();
                    }
                }
            }))
            .child(
                v_flex()
                    .id("mgs-chat-stage")
                    .size_full()
                    // 1. Quiet 48px TaskHeader bar
                    .child(header_el)
                    // MAX-1 conditional recovery / error bar (zero stacked banners or routine toasts)
                    .when_some(
                        self.recovery_banner_reason(),
                        |col, (tone, reason, is_run_recovery)| {
                            col.child(self.render_recovery_banner(
                                tone,
                                &reason,
                                is_run_recovery,
                                &tokens,
                                cx,
                            ))
                        },
                    )
                    // 2. Center MessageFeed (O(1) 60Hz streaming Markdown via MessageScroller + TextView)
                    .child(
                        div()
                            .relative()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .overflow_hidden()
                            .child(if row_count == 0 {
                                empty_state(
                                    brand_mark_themed(36.0, &tokens),
                                    if self.loaded_task_key.is_some() {
                                        "输入下一步指令"
                                    } else {
                                        "在下方描述目标，开启任务"
                                    },
                                    None,
                                    &tokens,
                                )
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
                                        let r = tokens.radius;
                                        let accent = p.accent.to_hsla();
                                        let (
                                            row_key,
                                            row_run_id,
                                            role,
                                            model_label,
                                            streaming,
                                            blocks,
                                            md_state,
                                            raw_md,
                                            artifacts,
                                            attachments,
                                            mentions,
                                            expanded_set,
                                            is_loading_trace,
                                            copied_key,
                                        ) = {
                                            let view = view_handle.read(cx);
                                            let Some(row) = view.feed_rows.get(ix) else {
                                                return div().into_any_element();
                                            };
                                            let loading_trace = row
                                                .run_id
                                                .as_deref()
                                                .is_some_and(|rid| {
                                                    view.loading_trace_runs.contains(rid)
                                                });
                                            (
                                                row.key.clone(),
                                                row.run_id.clone(),
                                                row.role,
                                                row.model_label.clone(),
                                                row.streaming,
                                                row.blocks.clone(),
                                                row.md_state.clone(),
                                                row.markdown_text.clone(),
                                                row.artifacts.clone(),
                                                row.attachments.clone(),
                                                row.mentions.clone(),
                                                view.expanded_worklog_blocks.clone(),
                                                loading_trace,
                                                view.copied_feedback_key.clone(),
                                            )
                                        };

                                        let is_user = role == TaskMessageRole::User;
                                        let role_label = match role {
                                            TaskMessageRole::User => "",
                                            TaskMessageRole::Assistant => "Mangosteen",
                                            TaskMessageRole::Reviewer => "代码审查",
                                            TaskMessageRole::System => "系统",
                                        };
                                        let msg_copy_key = format!("msg:{row_key}");
                                        let msg_is_copied =
                                            copied_key.as_deref() == Some(msg_copy_key.as_str());
                                        let vh_quote = view_handle.clone();
                                        let quote_text = raw_md.clone();

                                        let mut col = v_flex()
                                            .w_full()
                                            .max_w(px(reading_col_w))
                                            .mx_auto()
                                            .px_6()
                                            .py_5()
                                            .gap_3();

                                        // Quiet editorial header only for Assistant/Reviewer/System turns
                                        if !is_user {
                                            let is_dark_row = tokens.mode.is_dark();
                                            let copy_key_click = msg_copy_key.clone();
                                            let vh_copy = view_handle.clone();
                                            let copy_text = raw_md.clone();
                                            col = col.child(
                                                h_flex()
                                                    .justify_between()
                                                    .items_center()
                                                    .child(
                                                        h_flex()
                                                            .items_center()
                                                            .gap_2()
                                                            .when(
                                                                role == TaskMessageRole::Assistant,
                                                                |row| {
                                                                    row.child(brand_mark_themed(
                                                                        16.0, &tokens,
                                                                    ))
                                                                },
                                                            )
                                                            .child(
                                                                div()
                                                                    .text_xs()
                                                                    .font_weight(
                                                                        FontWeight::SEMIBOLD,
                                                                    )
                                                                    .text_color(
                                                                        p.text_secondary.to_hsla(),
                                                                    )
                                                                    .child(role_label),
                                                            )
                                                            .when_some(model_label, |row, ml| {
                                                                let vendor = resolve_model_vendor(
                                                                    None, &ml, None,
                                                                );
                                                                row.child(
                                                                    h_flex()
                                                                        .px_1p5()
                                                                        .py_0p5()
                                                                        .gap_1()
                                                                        .items_center()
                                                                        .rounded(px(r.sm))
                                                                        .bg(p.surface_sunken
                                                                            .to_hsla())
                                                                        .child(model_vendor_icon(
                                                                            vendor,
                                                                            12.0,
                                                                            is_dark_row,
                                                                            p.text_tertiary
                                                                                .to_hsla(),
                                                                        ))
                                                                        .child(
                                                                            div()
                                                                                .text_xs()
                                                                                .text_color(
                                                                                    p.text_tertiary
                                                                                        .to_hsla(),
                                                                                )
                                                                                .child(ml),
                                                                        ),
                                                                )
                                                            })
                                                            .when(streaming, |row| {
                                                                row.child(status_pill(
                                                                    "生成中",
                                                                    p.info.soft.to_hsla(),
                                                                    p.info.text.to_hsla(),
                                                                    Some(p.info.raw.to_hsla()),
                                                                ))
                                                            }),
                                                    )
                                                    .when(!raw_md.trim().is_empty(), |row| {
                                                        row.child(
                                                            h_flex()
                                                                .items_center()
                                                                .gap_1()
                                                                .child(
                                                                    h_flex()
                                                                        .id(SharedString::from(
                                                                            format!(
                                                                                "copy-msg-{row_key}"
                                                                            ),
                                                                        ))
                                                                        .h(px(22.0))
                                                                        .px_1p5()
                                                                        .gap_1()
                                                                        .rounded(px(r.sm))
                                                                        .items_center()
                                                                        .hover(move |s| s.bg(accent))
                                                                        .on_click(move |_, _, cx| {
                                                                            vh_copy.update(
                                                                                cx,
                                                                                |this, cx| {
                                                                                    this.copy_with_feedback(
                                                                                        copy_key_click.clone(),
                                                                                        copy_text.clone(),
                                                                                        cx,
                                                                                    );
                                                                                },
                                                                            );
                                                                        })
                                                                        .child(icon(
                                                                            if msg_is_copied {
                                                                                LucideIcon::Check
                                                                            } else {
                                                                                LucideIcon::Copy
                                                                            },
                                                                            IconSize::Xs,
                                                                            if msg_is_copied {
                                                                                p.success
                                                                                    .text
                                                                                    .to_hsla()
                                                                            } else {
                                                                                p.text_tertiary
                                                                                    .to_hsla()
                                                                            },
                                                                        ))
                                                                        .child(
                                                                            div()
                                                                                .text_xs()
                                                                                .text_color(
                                                                                    if msg_is_copied {
                                                                                        p.success
                                                                                            .text
                                                                                            .to_hsla()
                                                                                    } else {
                                                                                        p.text_tertiary
                                                                                            .to_hsla()
                                                                                    },
                                                                                )
                                                                                .child(
                                                                                    if msg_is_copied
                                                                                    {
                                                                                        "已复制"
                                                                                    } else {
                                                                                        "复制"
                                                                                    },
                                                                                ),
                                                                        ),
                                                                )
                                                                .child(
                                                                    h_flex()
                                                                        .id(SharedString::from(
                                                                            format!(
                                                                                "quote-msg-{row_key}"
                                                                            ),
                                                                        ))
                                                                        .h(px(22.0))
                                                                        .px_1p5()
                                                                        .gap_1()
                                                                        .rounded(px(r.sm))
                                                                        .items_center()
                                                                        .hover(move |s| s.bg(accent))
                                                                        .on_click(move |_, _, cx| {
                                                                            let snippet =
                                                                                super::timeline::collapse_one_line(
                                                                                    &quote_text,
                                                                                    240,
                                                                                );
                                                                            vh_quote.update(
                                                                                cx,
                                                                                |this, cx| {
                                                                                    let id = this
                                                                                        .selection_island
                                                                                        .identity
                                                                                        .clone();
                                                                                    this.selection_island
                                                                                        .capture(
                                                                                            id,
                                                                                            &snippet,
                                                                                        );
                                                                                    cx.notify();
                                                                                },
                                                                            );
                                                                        })
                                                                        .child(icon(
                                                                            LucideIcon::Quote,
                                                                            IconSize::Xs,
                                                                            p.text_tertiary
                                                                                .to_hsla(),
                                                                        ))
                                                                        .child(
                                                                            div()
                                                                                .text_xs()
                                                                                .text_color(
                                                                                    p.text_tertiary
                                                                                        .to_hsla(),
                                                                                )
                                                                                .child("引用"),
                                                                        ),
                                                                ),
                                                        )
                                                    }),
                                            );
                                        }

                                        // Quiet 28px WorkLog disclosure rows (using shared ui_kit::worklog_summary_row)
                                        for blk in &blocks {
                                            if let WorklogTimelineBlock::Steps {
                                                id,
                                                summary_line,
                                                nodes,
                                                running,
                                                error_count,
                                                duration_ms,
                                                ..
                                            } = blk
                                            {
                                                let expanded = expanded_set.contains(id);
                                                let blk_id = id.clone();
                                                let vh_toggle = view_handle.clone();
                                                let nodes_empty = nodes.is_empty();
                                                let rid_for_fetch = row_run_id.clone();
                                                let meta_right = if *error_count > 0 {
                                                    Some(SharedString::from(format!(
                                                        "{error_count} 失败"
                                                    )))
                                                } else {
                                                    format_duration_ms(*duration_ms)
                                                        .map(SharedString::from)
                                                };
                                                let mut worklog_col = v_flex().w_full().gap_1().child(
                                                    worklog_summary_row(
                                                        SharedString::from(format!(
                                                            "toggle-worklog-{id}"
                                                        )),
                                                        expanded,
                                                        *running,
                                                        summary_line.clone(),
                                                        meta_right,
                                                        &tokens,
                                                    )
                                                    .on_click(move |_, _, cx| {
                                                        vh_toggle.update(cx, |this, cx| {
                                                            let now_expanded = if this
                                                                .expanded_worklog_blocks
                                                                .remove(&blk_id)
                                                            {
                                                                false
                                                            } else {
                                                                this.expanded_worklog_blocks
                                                                    .insert(blk_id.clone());
                                                                true
                                                            };
                                                            if now_expanded
                                                                && nodes_empty
                                                                && let Some(rid) =
                                                                    rid_for_fetch.clone()
                                                            {
                                                                this.fetch_historical_run_trace(
                                                                    rid, ix, cx,
                                                                );
                                                            }
                                                            let len = this.feed_rows.len();
                                                            if ix < len {
                                                                this.scroller_state.update(
                                                                    cx,
                                                                    |s, cx| {
                                                                        s.remeasure_items(
                                                                            ix..ix + 1,
                                                                            cx,
                                                                        );
                                                                    },
                                                                );
                                                            }
                                                            cx.notify();
                                                        });
                                                    }),
                                                );

                                                if expanded {
                                                    if !nodes.is_empty() {
                                                        let rendered_nodes: Vec<AnyElement> =
                                                            view_handle.update(cx, |this, cx| {
                                                                nodes
                                                                    .iter()
                                                                    .map(|n| {
                                                                        this.render_timeline_node(
                                                                            n, &tokens, cx,
                                                                        )
                                                                    })
                                                                    .collect()
                                                            });
                                                        worklog_col = worklog_col.child(
                                                            v_flex()
                                                                .ml_3()
                                                                .pl_2()
                                                                .border_l_1()
                                                                .border_color(p.border.to_hsla())
                                                                .gap_0p5()
                                                                .children(rendered_nodes),
                                                        );
                                                    } else {
                                                        let status_text = if is_loading_trace {
                                                            "正在加载执行步骤…"
                                                        } else {
                                                            "暂无详细步骤记录"
                                                        };
                                                        worklog_col = worklog_col.child(
                                                            div()
                                                                .ml_3()
                                                                .pl_2()
                                                                .py_1()
                                                                .border_l_1()
                                                                .border_color(p.border.to_hsla())
                                                                .text_xs()
                                                                .text_color(
                                                                    p.text_tertiary.to_hsla(),
                                                                )
                                                                .child(status_text),
                                                        );
                                                    }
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
                                                        .px_3p5()
                                                        .py_2p5()
                                                        .rounded(px(r.panel))
                                                        .bg(p.brand_soft.to_hsla())
                                                        .gap_1()
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(p.brand_text.to_hsla())
                                                                .child(title.clone()),
                                                        )
                                                        .when_some(
                                                            answer_summary.clone(),
                                                            |c, ans| {
                                                                c.child(
                                                                    div()
                                                                        .text_xs()
                                                                        .text_color(
                                                                            p.text_secondary
                                                                                .to_hsla(),
                                                                        )
                                                                        .child(ans),
                                                                )
                                                            },
                                                        ),
                                                );
                                            }
                                        }

                                        // Reading prose column (`720px` measure, 15px/24px):
                                        // User turn sits in a calm right-weighted recessed pill; Assistant prose lands
                                        // directly on `--surface-paper` without bubble borders.
                                        if !raw_md.trim().is_empty() {
                                            if is_user {
                                                let copy_key_user = msg_copy_key.clone();
                                                let vh_copy = view_handle.clone();
                                                let copy_text = raw_md.clone();
                                                col = col.child(
                                                    v_flex()
                                                        .w_full()
                                                        .items_end()
                                                        .gap_1()
                                                        .child(
                                                            div()
                                                                .max_w(px(540.0))
                                                                .px_4()
                                                                .py_2p5()
                                                                .rounded(px(r.panel))
                                                                .bg(p.surface_sunken.to_hsla())
                                                                .border_1()
                                                                .border_color(p.border.to_hsla())
                                                                .text_size(px(
                                                                    tokens
                                                                        .typography
                                                                        .reading_font_size,
                                                                ))
                                                                .line_height(px(
                                                                    tokens
                                                                        .typography
                                                                        .reading_line_height,
                                                                ))
                                                                .child(
                                                                    TextView::new(&md_state)
                                                                        .selectable(true),
                                                                ),
                                                        )
                                                        .child(
                                                            h_flex()
                                                                .id(SharedString::from(format!(
                                                                    "copy-user-msg-{row_key}"
                                                                )))
                                                                .h(px(22.0))
                                                                .px_1p5()
                                                                .gap_1()
                                                                .rounded(px(r.sm))
                                                                .items_center()
                                                                .hover(move |s| s.bg(accent))
                                                                .on_click(move |_, _, cx| {
                                                                    vh_copy.update(
                                                                        cx,
                                                                        |this, cx| {
                                                                            this.copy_with_feedback(
                                                                                copy_key_user
                                                                                    .clone(),
                                                                                copy_text.clone(),
                                                                                cx,
                                                                            );
                                                                        },
                                                                    );
                                                                })
                                                                .child(icon(
                                                                    if msg_is_copied {
                                                                        LucideIcon::Check
                                                                    } else {
                                                                        LucideIcon::Copy
                                                                    },
                                                                    IconSize::Xs,
                                                                    if msg_is_copied {
                                                                        p.success.text.to_hsla()
                                                                    } else {
                                                                        p.text_tertiary.to_hsla()
                                                                    },
                                                                ))
                                                                .child(
                                                                    div()
                                                                        .text_xs()
                                                                        .text_color(
                                                                            if msg_is_copied {
                                                                                p.success
                                                                                    .text
                                                                                    .to_hsla()
                                                                            } else {
                                                                                p.text_tertiary
                                                                                    .to_hsla()
                                                                            },
                                                                        )
                                                                        .child(if msg_is_copied {
                                                                            "已复制"
                                                                        } else {
                                                                            "复制"
                                                                        }),
                                                                ),
                                                        ),
                                                );
                                            } else {
                                                col = col.child(
                                                    div()
                                                        .w_full()
                                                        .max_w(px(reading_col_w))
                                                        .text_size(px(
                                                            tokens.typography.reading_font_size,
                                                        ))
                                                        .line_height(px(
                                                            tokens.typography.reading_line_height,
                                                        ))
                                                        .child(
                                                            TextView::new(&md_state)
                                                                .selectable(true)
                                                                .stream_fade(
                                                                    streaming
                                                                        && tokens
                                                                            .motion
                                                                            .allow_looping_animations,
                                                                ),
                                                        ),
                                                );
                                            }
                                        }

                                        // Inline message attachments & `@file` mentions chips
                                        if !attachments.is_empty() || !mentions.is_empty() {
                                            let mut chip_row = h_flex().w_full().flex_wrap().gap_1p5();
                                            if is_user {
                                                chip_row = chip_row.justify_end();
                                            }
                                            for (att_ix, att) in attachments.iter().enumerate() {
                                                let is_img = att.mime_type.starts_with("image/");
                                                let att_name = att.name.clone();
                                                let att_size = format_att_bytes(att.size);
                                                let copy_name = att_name.clone();
                                                let att_id = SharedString::from(format!(
                                                    "msg-att-{row_key}-{att_ix}"
                                                ));
                                                chip_row = chip_row.child(
                                                    h_flex()
                                                        .id(att_id)
                                                        .px_2p5()
                                                        .py_1()
                                                        .gap_1p5()
                                                        .items_center()
                                                        .rounded(px(r.control))
                                                        .bg(p.surface_raised.to_hsla())
                                                        .border_1()
                                                        .border_color(p.border.to_hsla())
                                                        .hover(move |s| s.bg(accent))
                                                        .on_click(move |_, _, cx| {
                                                            cx.write_to_clipboard(
                                                                ClipboardItem::new_string(
                                                                    copy_name.clone(),
                                                                ),
                                                            );
                                                        })
                                                        .child(icon(
                                                            if is_img {
                                                                LucideIcon::Image
                                                            } else {
                                                                LucideIcon::Paperclip
                                                            },
                                                            IconSize::Xs,
                                                            p.brand_text.to_hsla(),
                                                        ))
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(p.text_primary.to_hsla())
                                                                .max_w(px(200.0))
                                                                .truncate()
                                                                .child(att_name),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .text_color(p.text_tertiary.to_hsla())
                                                                .child(att_size),
                                                        ),
                                                );
                                            }
                                            for (m_ix, mention_path) in mentions.iter().enumerate() {
                                                let copy_path = mention_path.clone();
                                                let m_id = SharedString::from(format!(
                                                    "msg-mention-{row_key}-{m_ix}"
                                                ));
                                                chip_row = chip_row.child(
                                                    h_flex()
                                                        .id(m_id)
                                                        .px_2()
                                                        .py_0p5()
                                                        .gap_1()
                                                        .items_center()
                                                        .rounded(px(r.sm))
                                                        .bg(p.surface_sunken.to_hsla())
                                                        .border_1()
                                                        .border_color(p.border.to_hsla())
                                                        .hover(move |s| s.bg(accent))
                                                        .on_click(move |_, _, cx| {
                                                            cx.write_to_clipboard(
                                                                ClipboardItem::new_string(
                                                                    copy_path.clone(),
                                                                ),
                                                            );
                                                        })
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(p.brand_text.to_hsla())
                                                                .child(format!("@{mention_path}")),
                                                        ),
                                                );
                                            }
                                            col = col.child(chip_row);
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
                                .jump_button(false)
                                .into_any_element()
                            })
                            // Single unified Chinese Floating Jump-to-Latest pill overlay
                            .when_some(jump_pill_label, |wrapper, label| {
                                wrapper.child(
                                    h_flex()
                                        .id("chat-jump-to-latest-pill")
                                        .absolute()
                                        .bottom_4()
                                        .right_6()
                                        .h(px(30.0))
                                        .px_3()
                                        .gap_1p5()
                                        .rounded_full()
                                        .bg(p.surface_floating.to_hsla())
                                        .border_1()
                                        .border_color(p.border.to_hsla())
                                        .shadow(floating_shadows(is_dark))
                                        .items_center()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.scroll_follow.jump_to_latest();
                                            this.scroller_state
                                                .update(cx, |s, cx| s.scroll_to_end(cx));
                                            cx.notify();
                                        }))
                                        .child(icon(
                                            LucideIcon::ArrowDown,
                                            IconSize::Xs,
                                            p.text_primary.to_hsla(),
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(p.text_primary.to_hsla())
                                                .child(label),
                                        ),
                                )
                            }),
                    )
                    // 3. Optional SelectionIsland floating quote/ask bar (aligned to 720px with px_6)
                    .when(self.selection_island.is_visible(), |col| {
                        let snippet = self
                            .selection_island
                            .preview_snippet(72)
                            .unwrap_or_default();
                        let ask_mode = self.selection_island.ask_mode;
                        col.child(
                            div().w_full().px_6().pb_2().child(
                                v_flex()
                                    .w_full()
                                    .max_w(px(reading_col_w))
                                    .mx_auto()
                                    .px_3p5()
                                    .py_2p5()
                                    .gap_2()
                                    .rounded(px(tokens.radius.panel))
                                    .bg(p.surface_floating.to_hsla())
                                    .border_1()
                                    .border_color(p.brand.to_hsla())
                                    .shadow(composer_card_shadows(is_dark))
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                h_flex()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .gap_1p5()
                                                    .items_center()
                                                    .child(icon(
                                                        LucideIcon::Quote,
                                                        IconSize::Xs,
                                                        p.brand_text.to_hsla(),
                                                    ))
                                                    .child(
                                                        div()
                                                            .flex_1()
                                                            .min_w_0()
                                                            .truncate()
                                                            .text_xs()
                                                            .text_color(p.text_secondary.to_hsla())
                                                            .child(snippet),
                                                    ),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_1()
                                                    .child(
                                                        Button::new("selection-island-quote")
                                                            .small()
                                                            .primary()
                                                            .label("引用到输入框")
                                                            .on_click(cx.listener(
                                                                |this, _, window, cx| {
                                                                    this.quote_selection_to_composer(
                                                                        window, cx,
                                                                    );
                                                                },
                                                            )),
                                                    )
                                                    .when(!ask_mode, |r| {
                                                        r.child(
                                                            Button::new("selection-island-ask")
                                                                .small()
                                                                .outline()
                                                                .label("追问")
                                                                .on_click(cx.listener(
                                                                    |this, _, _, cx| {
                                                                        this.selection_island
                                                                            .enter_ask_mode();
                                                                        cx.notify();
                                                                    },
                                                                )),
                                                        )
                                                    })
                                                    .child(
                                                        native_icon_button(
                                                            "selection-island-dismiss",
                                                            24.0,
                                                            false,
                                                            &tokens,
                                                        )
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.selection_island.clear();
                                                            cx.notify();
                                                        }))
                                                        .child(icon(
                                                            LucideIcon::X,
                                                            IconSize::Xs,
                                                            p.text_tertiary.to_hsla(),
                                                        )),
                                                    ),
                                            ),
                                    )
                                    .when(ask_mode, |c| c.child(Input::new(&self.ask_input))),
                            ),
                        )
                    })
                    // 4. Optional expanded StepDetailPanel (pending Elicitation now morphs in-place inside ComposerDockView)
                    .when_some(step_detail_el, |col, panel| col.child(panel)),
            )
            // Floating Header Overflow Menu (deferred overlay; closes on click-outside & Esc)
            .when_some(overflow_menu_el, |root, menu| {
                root.child(deferred(menu).with_priority(tokens.z_index.popover as usize))
            })
    }
}
