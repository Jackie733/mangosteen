//! Pure-Rust Worklog timeline & `StepDetailPanel` viewmodel builder.
//!
//! Full parity with `src/web/components/mangosteen/worklog/timeline.ts` and `StepDetailPanel.tsx`:
//! - Groups `RunTraceEvent`s and `TaskMessage` blocks into chronological `WorklogTimelineBlock`s
//! - Nests child tool calls under their parent subagent (`parent_call_id`)
//! - Folds consecutive quiet exploration cycles (`read`/`search`/`web` + done thinking) into
//!   compact `ExploreGroup` rows (`28px`) while keeping writes, commands, subagents, questions,
//!   live thinking, and errors prominent
//! - Builds `StepDetailModel` for inspecting inputs, bounded command outputs, exit codes, and
//!   touched files.

use std::collections::HashMap;

use mgs_client::stream::{LiveDeltaState, TrackedReplyBoundary};
use mgs_protocol::reply_segments::{is_brief_pre_tool_commentary, is_user_interaction_tool};
use mgs_protocol::runs::{
    ApprovalResolutionStatus, AssistantMessagePhase, RunToolCategory, RunTraceEvent,
    RunTraceEventPayload,
};
use mgs_protocol::task::{TaskMessage, TaskMessageBlock, TaskMessageStepSummary};
use serde::{Deserialize, Serialize};

/// Execution status of a single worklog step or group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Running,
    Done,
    Error,
}

/// Kind of individual step item in the timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionStepKind {
    Thinking,
    Tool,
}

/// Notice tone for timeline system events (`context.compaction`, `user.steer`, approvals).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineNoticeTone {
    Info,
    Warn,
}

/// Flattened execution step record for tool calls and reasoning blocks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionStepItem {
    pub id: String,
    pub kind: ExecutionStepKind,
    pub category: Option<RunToolCategory>,
    pub tool_name: Option<String>,
    pub parent_call_id: Option<String>,
    pub title: String,
    pub status: StepStatus,
    pub duration_ms: Option<u64>,
    pub detail: Option<String>,
    pub input_truncated: bool,
    pub output: Option<String>,
    pub output_truncated: bool,
    pub exit_code: Option<i32>,
    pub files_touched: Vec<String>,
    pub started_at: Option<i64>,
    pub completed_seq: Option<u64>,
}

/// Chronological node inside an expanded worklog process timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProcessTimelineNode {
    Thinking {
        id: String,
        text: String,
        status: StepStatus,
        duration_ms: Option<u64>,
        started_at: Option<i64>,
    },
    Commentary {
        id: String,
        text: String,
        phase: Option<AssistantMessagePhase>,
        substantial: bool,
    },
    Tool {
        id: String,
        step: ExecutionStepItem,
        children: Vec<ExecutionStepItem>,
    },
    ExploreGroup {
        id: String,
        steps: Vec<ExecutionStepItem>,
        thinking_count: usize,
        thinking_ms: u64,
        status: StepStatus,
        duration_ms: Option<u64>,
    },
    SubagentGroup {
        id: String,
        spawned_count: usize,
        completed_count: usize,
        running_count: usize,
        error_count: usize,
        nodes: Vec<ProcessTimelineNode>,
    },
    Notice {
        id: String,
        tone: TimelineNoticeTone,
        label: String,
        detail: Option<String>,
    },
}

/// High-level semantic block rendered inside a task conversation message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorklogTimelineBlock {
    Steps {
        id: String,
        summary_line: String,
        nodes: Vec<ProcessTimelineNode>,
        running: bool,
        total_steps: usize,
        error_count: usize,
        duration_ms: Option<u64>,
    },
    Prose {
        id: String,
        text: String,
        commentary: bool,
    },
    Question {
        id: String,
        call_id: String,
        title: String,
        answer_summary: Option<String>,
        duration_ms: Option<u64>,
    },
}

/// Expanded inspection payload rendered by `StepDetailPanel`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepDetailModel {
    pub step_id: String,
    pub category_label: &'static str,
    pub title: String,
    pub tool_name: Option<String>,
    pub status: StepStatus,
    pub duration_label: Option<String>,
    pub exit_code: Option<i32>,
    pub input_text: Option<String>,
    pub input_truncated: bool,
    pub output_text: Option<String>,
    pub output_truncated: bool,
    pub files_touched: Vec<String>,
    pub child_count: usize,
}

impl StepDetailModel {
    #[must_use]
    pub fn from_step(step: &ExecutionStepItem, child_count: usize) -> Self {
        Self {
            step_id: step.id.clone(),
            category_label: get_step_category_label(step),
            title: step.title.clone(),
            tool_name: step.tool_name.clone(),
            status: step.status,
            duration_label: format_duration_ms(step.duration_ms),
            exit_code: step.exit_code,
            input_text: step.detail.clone(),
            input_truncated: step.input_truncated,
            output_text: step.output.clone(),
            output_truncated: step.output_truncated,
            files_touched: step.files_touched.clone(),
            child_count,
        }
    }
}

/// Shortens file paths to basenames, adding parent directory only when basenames collide.
#[must_use]
pub fn format_short_file_labels(paths: &[String]) -> Vec<String> {
    let normalized: Vec<String> = paths
        .iter()
        .map(|p| {
            let slash = p.replace('\\', "/");
            slash.strip_prefix("./").unwrap_or(&slash).to_string()
        })
        .collect();
    let mut base_counts: HashMap<&str, usize> = HashMap::new();
    let bases: Vec<&str> = normalized
        .iter()
        .map(|p| {
            let base = p.rsplit('/').next().unwrap_or(p.as_str());
            let effective = if base.is_empty() { p.as_str() } else { base };
            *base_counts.entry(effective).or_insert(0) += 1;
            effective
        })
        .collect();
    normalized
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let base = bases[i];
            if base_counts.get(base).copied().unwrap_or(0) <= 1 {
                return base.to_string();
            }
            let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
            if parts.len() >= 2 {
                format!("{}/{}", parts[parts.len() - 2], parts[parts.len() - 1])
            } else {
                base.to_string()
            }
        })
        .collect()
}

/// Formats a compact 1-line summary from a persisted [`TaskMessageStepSummary`].
#[must_use]
pub fn build_step_summary_line(summary: &TaskMessageStepSummary) -> String {
    let mut parts = Vec::new();
    if let Some(ms) = summary.thinking_ms
        && ms > 0
    {
        let secs = ((ms as f64) / 1000.0).round().max(1.0) as u64;
        parts.push(format!("Thought {secs}s"));
    }
    if summary.read_files > 0 {
        parts.push(format!("Read {} files", summary.read_files));
    }
    let edited_total = summary
        .edited_files_count
        .unwrap_or(0)
        .max(summary.edited_files.len() as u64);
    if edited_total > 0 {
        if edited_total <= 2 && summary.edited_files.len() as u64 == edited_total {
            let labels = format_short_file_labels(&summary.edited_files);
            parts.push(format!("Edited {}", labels.join(", ")));
        } else if !summary.edited_files.is_empty() {
            let sample = format_short_file_labels(
                &summary.edited_files[..summary.edited_files.len().min(2)],
            );
            parts.push(format!(
                "Edited {} (+{} total)",
                sample.join(", "),
                edited_total
            ));
        } else {
            parts.push(format!("Edited {edited_total} files"));
        }
    }
    if summary.commands_run > 0 {
        if summary.commands_failed > 0 {
            parts.push(format!(
                "Ran {} cmds ({} failed)",
                summary.commands_run, summary.commands_failed
            ));
        } else {
            parts.push(format!("Ran {} cmds ✓", summary.commands_run));
        }
    }
    if parts.is_empty() && summary.total_tools > 0 {
        parts.push(format!("{} steps", summary.total_tools));
    }
    parts.join(" · ")
}

#[must_use]
pub fn get_step_category_label(step: &ExecutionStepItem) -> &'static str {
    if step.kind == ExecutionStepKind::Thinking {
        return "Thinking";
    }
    match step.category {
        Some(RunToolCategory::Read) => "Read",
        Some(RunToolCategory::Search) => "Search",
        Some(RunToolCategory::Write) => "Edit",
        Some(RunToolCategory::Bash) => "Command",
        Some(RunToolCategory::MgsCli) => "Workbench",
        Some(RunToolCategory::Web) => "Web",
        Some(RunToolCategory::Mcp) => "MCP",
        Some(RunToolCategory::Subagent) => "Subagent",
        Some(RunToolCategory::Media) => "Media",
        _ => {
            if is_user_interaction_tool(step.tool_name.as_deref()) {
                "Question"
            } else {
                "Tool"
            }
        }
    }
}

#[must_use]
pub fn collapse_one_line(text: &str, max_chars: usize) -> String {
    let first = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let compact: String = first.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = compact.chars().count();
    if count <= max_chars {
        compact
    } else {
        let prefix: String = compact.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{prefix}…")
    }
}

#[must_use]
pub fn format_duration_ms(ms: Option<u64>) -> Option<String> {
    let val = ms?;
    if val < 1000 {
        Some(format!("{}ms", val.max(1)))
    } else {
        Some(format!("{:.1}s", (val as f64) / 1000.0))
    }
}

/// Computes the trailing live thinking delta that has not yet been flushed as a trace event.
#[must_use]
pub fn resolve_trailing_live_thinking(
    events: &[RunTraceEvent],
    live_thinking: Option<&str>,
) -> String {
    let trimmed_live = live_thinking.map(str::trim).unwrap_or("");
    if trimmed_live.is_empty() {
        return String::new();
    }
    let mut flushed_count = 0usize;
    let mut last_flushed = "";
    for ev in events {
        if let RunTraceEventPayload::Thinking { text, .. } = &ev.payload {
            let clean = text.trim();
            if !clean.is_empty() {
                flushed_count += 1;
                last_flushed = clean;
            }
        }
    }
    if flushed_count == 0 {
        return trimmed_live.to_string();
    }
    if last_flushed.is_empty() {
        return String::new();
    }
    // Slice safely on UTF-8 char boundaries for the last 80 chars.
    let char_len = last_flushed.chars().count();
    let skip = char_len.saturating_sub(80);
    let anchor: String = last_flushed.chars().skip(skip).collect();
    if let Some(pos) = trimmed_live.rfind(&anchor) {
        trimmed_live[pos + anchor.len()..].trim().to_string()
    } else {
        String::new()
    }
}

fn clean_tool_title(summary: &str, files_touched: &[String], tool_name: &str) -> String {
    let raw = if !summary.trim().is_empty() {
        summary.to_string()
    } else if !files_touched.is_empty() {
        files_touched.join(", ")
    } else {
        tool_name.to_string()
    };
    let compact = collapse_one_line(&raw, 160);
    if compact.is_empty() {
        tool_name.to_string()
    } else {
        compact
    }
}

fn is_explore_category(category: Option<RunToolCategory>) -> bool {
    matches!(
        category,
        Some(RunToolCategory::Read | RunToolCategory::Search | RunToolCategory::Web)
    )
}

fn is_quiet_exploration_node(node: &ProcessTimelineNode) -> bool {
    match node {
        ProcessTimelineNode::Thinking { status, .. } => *status == StepStatus::Done,
        ProcessTimelineNode::Tool { step, children, .. } => {
            children.is_empty()
                && step.status != StepStatus::Error
                && is_explore_category(step.category)
        }
        _ => false,
    }
}

fn find_next_tool_name_after(events: &[RunTraceEvent], from_index: usize) -> Option<&str> {
    for ev in events.iter().skip(from_index + 1) {
        match &ev.payload {
            RunTraceEventPayload::ToolStart { tool_name, .. } => return Some(tool_name.as_str()),
            RunTraceEventPayload::AssistantMessage { .. } => return None,
            _ => {}
        }
    }
    None
}

/// Extracts flat [`ExecutionStepItem`] entries from trace events plus trailing live thinking.
#[must_use]
pub fn extract_execution_steps(
    events: &[RunTraceEvent],
    live_thinking: Option<&str>,
) -> Vec<ExecutionStepItem> {
    let mut list: Vec<ExecutionStepItem> = Vec::new();
    let mut by_call_id: HashMap<String, usize> = HashMap::new();

    for ev in events {
        match &ev.payload {
            RunTraceEventPayload::Thinking {
                text, duration_ms, ..
            } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                list.push(ExecutionStepItem {
                    id: format!("thinking-{}", ev.seq),
                    kind: ExecutionStepKind::Thinking,
                    category: None,
                    tool_name: None,
                    parent_call_id: None,
                    title: {
                        let c = collapse_one_line(trimmed, 120);
                        if c.is_empty() {
                            "Thinking".to_string()
                        } else {
                            c
                        }
                    },
                    status: StepStatus::Done,
                    duration_ms: *duration_ms,
                    detail: Some(trimmed.to_string()),
                    input_truncated: false,
                    output: None,
                    output_truncated: false,
                    exit_code: None,
                    files_touched: Vec::new(),
                    started_at: Some(ev.ts),
                    completed_seq: Some(ev.seq),
                });
            }
            RunTraceEventPayload::ToolStart {
                call_id,
                parent_call_id,
                tool_name,
                category,
                summary,
                input_text,
                input_truncated,
                files_touched,
                ..
            } => {
                let files = files_touched.clone().unwrap_or_default();
                let item = ExecutionStepItem {
                    id: call_id.clone(),
                    kind: ExecutionStepKind::Tool,
                    category: Some(*category),
                    tool_name: Some(tool_name.clone()),
                    parent_call_id: parent_call_id.clone(),
                    title: clean_tool_title(summary, &files, tool_name),
                    status: StepStatus::Running,
                    duration_ms: None,
                    detail: input_text.clone(),
                    input_truncated: input_truncated == &Some(true),
                    output: None,
                    output_truncated: false,
                    exit_code: None,
                    files_touched: files,
                    started_at: Some(ev.ts),
                    completed_seq: None,
                };
                if let Some(&idx) = by_call_id.get(call_id) {
                    list[idx] = item;
                } else {
                    by_call_id.insert(call_id.clone(), list.len());
                    list.push(item);
                }
            }
            RunTraceEventPayload::ToolProgress {
                call_id,
                output_delta,
                status_text,
                ..
            } => {
                if let Some(&idx) = by_call_id.get(call_id)
                    && list[idx].status == StepStatus::Running
                {
                    if let Some(delta) = output_delta {
                        let mut next = list[idx].output.take().unwrap_or_default();
                        next.push_str(delta);
                        if next.len() > 4096 {
                            let start = next.len() - 4096;
                            let mut boundary = start;
                            while !next.is_char_boundary(boundary) && boundary < next.len() {
                                boundary += 1;
                            }
                            next = next[boundary..].to_string();
                        }
                        list[idx].output = Some(next);
                    }
                    if let Some(st) = status_text {
                        let compact = collapse_one_line(st, 160);
                        if !compact.is_empty() {
                            list[idx].title = compact;
                        }
                    }
                }
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                parent_call_id,
                tool_name,
                category,
                summary,
                output,
                output_truncated,
                is_error,
                exit_code,
                duration_ms,
                files_touched,
                ..
            } => {
                let status = if *is_error == Some(true) {
                    StepStatus::Error
                } else {
                    StepStatus::Done
                };
                if let Some(&idx) = by_call_id.get(call_id) {
                    let prev = &mut list[idx];
                    let files = match files_touched {
                        Some(f) if !f.is_empty() => f.clone(),
                        _ => prev.files_touched.clone(),
                    };
                    let computed_duration = duration_ms
                        .or_else(|| prev.started_at.map(|start| (ev.ts - start).max(0) as u64));
                    prev.category = Some(*category);
                    if prev.parent_call_id.is_none() {
                        prev.parent_call_id = parent_call_id.clone();
                    }
                    if !summary.trim().is_empty() {
                        prev.title = clean_tool_title(summary, &files, tool_name);
                    }
                    prev.status = status;
                    prev.duration_ms = computed_duration;
                    prev.output = output.clone();
                    prev.output_truncated = *output_truncated == Some(true);
                    prev.exit_code = *exit_code;
                    prev.files_touched = files;
                    prev.completed_seq = Some(ev.seq);
                } else {
                    let files = files_touched.clone().unwrap_or_default();
                    by_call_id.insert(call_id.clone(), list.len());
                    list.push(ExecutionStepItem {
                        id: call_id.clone(),
                        kind: ExecutionStepKind::Tool,
                        category: Some(*category),
                        tool_name: Some(tool_name.clone()),
                        parent_call_id: parent_call_id.clone(),
                        title: clean_tool_title(summary, &files, tool_name),
                        status,
                        duration_ms: *duration_ms,
                        detail: None,
                        input_truncated: false,
                        output: output.clone(),
                        output_truncated: *output_truncated == Some(true),
                        exit_code: *exit_code,
                        files_touched: files,
                        started_at: None,
                        completed_seq: Some(ev.seq),
                    });
                }
            }
            _ => {}
        }
    }

    let trailing = resolve_trailing_live_thinking(events, live_thinking);
    if !trailing.is_empty() {
        list.push(ExecutionStepItem {
            id: "live-thinking".to_string(),
            kind: ExecutionStepKind::Thinking,
            category: None,
            tool_name: None,
            parent_call_id: None,
            title: {
                let c = collapse_one_line(&trailing, 120);
                if c.is_empty() {
                    "Thinking".to_string()
                } else {
                    c
                }
            },
            status: StepStatus::Running,
            duration_ms: None,
            detail: Some(trailing),
            input_truncated: false,
            output: None,
            output_truncated: false,
            exit_code: None,
            files_touched: Vec::new(),
            started_at: None,
            completed_seq: None,
        });
    }

    list
}

/// Builds the full chronological, nested, exploration-folded process timeline from trace events.
#[must_use]
pub fn build_process_timeline(
    events: &[RunTraceEvent],
    live_thinking: Option<&str>,
    delta: Option<&LiveDeltaState>,
) -> Vec<ProcessTimelineNode> {
    let mut untruncated_msg_by_seq: HashMap<u64, (String, Option<AssistantMessagePhase>)> =
        HashMap::new();
    let mut pre_tool_text_by_seq: HashMap<u64, String> = HashMap::new();

    if let Some(d) = delta {
        for boundary in &d.tracked_boundaries {
            match boundary {
                TrackedReplyBoundary::AssistantMessage { seq, text, phase } => {
                    let clean = text.trim();
                    if !clean.is_empty() {
                        untruncated_msg_by_seq.insert(*seq, (clean.to_string(), *phase));
                    }
                }
                TrackedReplyBoundary::ToolStart {
                    seq, pre_tool_text, ..
                } => {
                    if let Some(pre) = pre_tool_text.as_deref().map(str::trim)
                        && !pre.is_empty()
                    {
                        pre_tool_text_by_seq.insert(*seq, pre.to_string());
                    }
                }
            }
        }
    }

    struct RawEntry {
        seq_key: i128,
        node: ProcessTimelineNode,
    }

    let mut raw_entries: Vec<RawEntry> = Vec::new();
    // Map call_id -> index into raw_entries for top-level Tool nodes
    let mut tool_idx_by_call: HashMap<String, usize> = HashMap::new();
    // Map child_call_id -> (parent_entry_idx, child_vec_idx)
    let mut child_loc_by_call: HashMap<String, (usize, usize)> = HashMap::new();
    let mut pending_msgs: Vec<(u64, String, Option<AssistantMessagePhase>, usize)> = Vec::new();

    let flush_pending = |pending: &mut Vec<(u64, String, Option<AssistantMessagePhase>, usize)>,
                         raw: &mut Vec<RawEntry>,
                         explicit_next_tool: Option<&str>| {
        for (seq, text, phase, ev_idx) in pending.drain(..) {
            let next_tool =
                explicit_next_tool.or_else(|| find_next_tool_name_after(events, ev_idx));
            let substantial = !is_brief_pre_tool_commentary(&text, next_tool, phase);
            raw.push(RawEntry {
                seq_key: i128::from(seq) * 2,
                node: ProcessTimelineNode::Commentary {
                    id: format!("commentary-{seq}"),
                    text,
                    phase,
                    substantial,
                },
            });
        }
    };

    for (ev_idx, ev) in events.iter().enumerate() {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                let clean = match untruncated_msg_by_seq.get(&ev.seq) {
                    Some((u_text, _)) if u_text.len() >= text.trim().len() => u_text.clone(),
                    _ => text.trim().to_string(),
                };
                let eff_phase =
                    (*phase).or_else(|| untruncated_msg_by_seq.get(&ev.seq).and_then(|(_, p)| *p));
                if !clean.is_empty() {
                    pending_msgs.push((ev.seq, clean, eff_phase, ev_idx));
                }
            }
            RunTraceEventPayload::Thinking {
                text, duration_ms, ..
            } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                flush_pending(&mut pending_msgs, &mut raw_entries, None);
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Thinking {
                        id: format!("thinking-{}", ev.seq),
                        text: trimmed.to_string(),
                        status: StepStatus::Done,
                        duration_ms: *duration_ms,
                        started_at: Some(ev.ts),
                    },
                });
            }
            RunTraceEventPayload::ToolStart {
                call_id,
                parent_call_id,
                tool_name,
                category,
                summary,
                input_text,
                input_truncated,
                files_touched,
                ..
            } => {
                let last_pending_text = pending_msgs
                    .last()
                    .map(|(_, t, _, _)| t.clone())
                    .unwrap_or_default();
                flush_pending(
                    &mut pending_msgs,
                    &mut raw_entries,
                    Some(tool_name.as_str()),
                );
                if let Some(pre) = pre_tool_text_by_seq.get(&ev.seq)
                    && pre != &last_pending_text
                    && !last_pending_text.ends_with(pre.as_str())
                {
                    let substantial =
                        !is_brief_pre_tool_commentary(pre, Some(tool_name.as_str()), None);
                    raw_entries.push(RawEntry {
                        seq_key: i128::from(ev.seq) * 2 - 1,
                        node: ProcessTimelineNode::Commentary {
                            id: format!("commentary-pre-{}", ev.seq),
                            text: pre.clone(),
                            phase: None,
                            substantial,
                        },
                    });
                }

                let files = files_touched.clone().unwrap_or_default();
                let item = ExecutionStepItem {
                    id: call_id.clone(),
                    kind: ExecutionStepKind::Tool,
                    category: Some(*category),
                    tool_name: Some(tool_name.clone()),
                    parent_call_id: parent_call_id.clone(),
                    title: clean_tool_title(summary, &files, tool_name),
                    status: StepStatus::Running,
                    duration_ms: None,
                    detail: input_text.clone(),
                    input_truncated: *input_truncated == Some(true),
                    output: None,
                    output_truncated: false,
                    exit_code: None,
                    files_touched: files,
                    started_at: Some(ev.ts),
                    completed_seq: None,
                };

                if let Some(&existing_idx) = tool_idx_by_call.get(call_id) {
                    if let ProcessTimelineNode::Tool { step, .. } =
                        &mut raw_entries[existing_idx].node
                    {
                        *step = item;
                    }
                    continue;
                }

                if let Some(parent_id) = parent_call_id
                    && let Some(&parent_idx) = tool_idx_by_call.get(parent_id)
                {
                    if let Some(&(p_idx, c_idx)) = child_loc_by_call.get(call_id) {
                        if let ProcessTimelineNode::Tool { children, .. } =
                            &mut raw_entries[p_idx].node
                        {
                            children[c_idx] = item;
                        }
                    } else if let ProcessTimelineNode::Tool { children, .. } =
                        &mut raw_entries[parent_idx].node
                    {
                        let c_idx = children.len();
                        children.push(item);
                        child_loc_by_call.insert(call_id.clone(), (parent_idx, c_idx));
                    }
                    continue;
                }

                let entry_idx = raw_entries.len();
                tool_idx_by_call.insert(call_id.clone(), entry_idx);
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Tool {
                        id: call_id.clone(),
                        step: item,
                        children: Vec::new(),
                    },
                });
            }
            RunTraceEventPayload::ToolProgress {
                call_id,
                output_delta,
                status_text,
                ..
            } => {
                let target_step: Option<&mut ExecutionStepItem> =
                    if let Some(&idx) = tool_idx_by_call.get(call_id) {
                        match &mut raw_entries[idx].node {
                            ProcessTimelineNode::Tool { step, .. } => Some(step),
                            _ => None,
                        }
                    } else if let Some(&(p_idx, c_idx)) = child_loc_by_call.get(call_id) {
                        match &mut raw_entries[p_idx].node {
                            ProcessTimelineNode::Tool { children, .. } => children.get_mut(c_idx),
                            _ => None,
                        }
                    } else {
                        None
                    };
                if let Some(step) = target_step
                    && step.status == StepStatus::Running
                {
                    if let Some(delta_text) = output_delta {
                        let mut next = step.output.take().unwrap_or_default();
                        next.push_str(delta_text);
                        if next.len() > 4096 {
                            let mut start = next.len() - 4096;
                            while !next.is_char_boundary(start) && start < next.len() {
                                start += 1;
                            }
                            next = next[start..].to_string();
                        }
                        step.output = Some(next);
                    }
                    if let Some(st) = status_text {
                        let compact = collapse_one_line(st, 160);
                        if !compact.is_empty() {
                            step.title = compact;
                        }
                    }
                }
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                parent_call_id,
                tool_name,
                category,
                summary,
                output,
                output_truncated,
                is_error,
                exit_code,
                duration_ms,
                files_touched,
                ..
            } => {
                let status = if *is_error == Some(true) {
                    StepStatus::Error
                } else {
                    StepStatus::Done
                };
                if let Some(&idx) = tool_idx_by_call.get(call_id) {
                    if let ProcessTimelineNode::Tool { step, .. } = &mut raw_entries[idx].node {
                        apply_tool_end(
                            step,
                            ev.seq,
                            ev.ts,
                            *category,
                            tool_name,
                            summary,
                            output,
                            *output_truncated == Some(true),
                            status,
                            *exit_code,
                            *duration_ms,
                            files_touched.as_deref(),
                        );
                    }
                    continue;
                }
                if let Some(&(p_idx, c_idx)) = child_loc_by_call.get(call_id) {
                    if let ProcessTimelineNode::Tool { children, .. } = &mut raw_entries[p_idx].node
                        && let Some(step) = children.get_mut(c_idx)
                    {
                        apply_tool_end(
                            step,
                            ev.seq,
                            ev.ts,
                            *category,
                            tool_name,
                            summary,
                            output,
                            *output_truncated == Some(true),
                            status,
                            *exit_code,
                            *duration_ms,
                            files_touched.as_deref(),
                        );
                    }
                    continue;
                }

                // Orphan tool.end (no prior tool.start)
                flush_pending(&mut pending_msgs, &mut raw_entries, None);
                let files = files_touched.clone().unwrap_or_default();
                let item = ExecutionStepItem {
                    id: call_id.clone(),
                    kind: ExecutionStepKind::Tool,
                    category: Some(*category),
                    tool_name: Some(tool_name.clone()),
                    parent_call_id: parent_call_id.clone(),
                    title: clean_tool_title(summary, &files, tool_name),
                    status,
                    duration_ms: *duration_ms,
                    detail: None,
                    input_truncated: false,
                    output: output.clone(),
                    output_truncated: *output_truncated == Some(true),
                    exit_code: *exit_code,
                    files_touched: files,
                    started_at: None,
                    completed_seq: Some(ev.seq),
                };
                if let Some(parent_id) = parent_call_id
                    && let Some(&parent_idx) = tool_idx_by_call.get(parent_id)
                    && let ProcessTimelineNode::Tool { children, .. } =
                        &mut raw_entries[parent_idx].node
                {
                    let c_idx = children.len();
                    children.push(item);
                    child_loc_by_call.insert(call_id.clone(), (parent_idx, c_idx));
                } else {
                    let entry_idx = raw_entries.len();
                    tool_idx_by_call.insert(call_id.clone(), entry_idx);
                    raw_entries.push(RawEntry {
                        seq_key: i128::from(ev.seq) * 2,
                        node: ProcessTimelineNode::Tool {
                            id: call_id.clone(),
                            step: item,
                            children: Vec::new(),
                        },
                    });
                }
            }
            RunTraceEventPayload::ContextCompaction {
                before_tokens,
                after_tokens,
                summary,
                ..
            } => {
                flush_pending(&mut pending_msgs, &mut raw_entries, None);
                let reclaimed = match (before_tokens, after_tokens) {
                    (Some(b), Some(a)) if b > a => {
                        format!(" ({}k → {}k)", (b + 500) / 1000, (a + 500) / 1000)
                    }
                    _ => String::new(),
                };
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Notice {
                        id: format!("compaction-{}", ev.seq),
                        tone: TimelineNoticeTone::Info,
                        label: format!("Context compacted{reclaimed}"),
                        detail: summary.clone(),
                    },
                });
            }
            RunTraceEventPayload::UserSteer { text, .. } => {
                flush_pending(&mut pending_msgs, &mut raw_entries, None);
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Notice {
                        id: format!("steer-{}", ev.seq),
                        tone: TimelineNoticeTone::Info,
                        label: format!("Steered: {}", collapse_one_line(text, 120)),
                        detail: None,
                    },
                });
            }
            RunTraceEventPayload::ApprovalRequested {
                tool_name,
                summary,
                reason,
                ..
            } => {
                flush_pending(&mut pending_msgs, &mut raw_entries, None);
                let suffix = if summary.trim().is_empty() {
                    String::new()
                } else {
                    format!(" ({})", collapse_one_line(summary, 80))
                };
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Notice {
                        id: format!("approval-req-{}", ev.seq),
                        tone: TimelineNoticeTone::Warn,
                        label: format!("Approval requested: {tool_name}{suffix}"),
                        detail: (!reason.trim().is_empty()).then(|| reason.clone()),
                    },
                });
            }
            RunTraceEventPayload::ApprovalResolved {
                resolution, reason, ..
            } => {
                if matches!(
                    resolution,
                    ApprovalResolutionStatus::Denied
                        | ApprovalResolutionStatus::AutoDenied
                        | ApprovalResolutionStatus::Cancelled
                ) {
                    flush_pending(&mut pending_msgs, &mut raw_entries, None);
                    let suffix = reason
                        .as_deref()
                        .map(|r| format!(": {}", collapse_one_line(r, 100)))
                        .unwrap_or_default();
                    raw_entries.push(RawEntry {
                        seq_key: i128::from(ev.seq) * 2,
                        node: ProcessTimelineNode::Notice {
                            id: format!("approval-res-{}", ev.seq),
                            tone: TimelineNoticeTone::Warn,
                            label: format!("Approval denied{suffix}"),
                            detail: None,
                        },
                    });
                }
            }
            RunTraceEventPayload::TraceTruncated { .. } => {
                raw_entries.push(RawEntry {
                    seq_key: i128::from(ev.seq) * 2,
                    node: ProcessTimelineNode::Notice {
                        id: format!("truncated-{}", ev.seq),
                        tone: TimelineNoticeTone::Warn,
                        label: "Trace reached capacity limit; inspect run log for full detail"
                            .to_string(),
                        detail: None,
                    },
                });
            }
            _ => {}
        }
    }

    let trailing = resolve_trailing_live_thinking(events, live_thinking);
    if !trailing.is_empty() {
        flush_pending(&mut pending_msgs, &mut raw_entries, None);
    }

    raw_entries.sort_by_key(|e| e.seq_key);
    let mut raw_nodes: Vec<ProcessTimelineNode> = raw_entries.into_iter().map(|e| e.node).collect();

    if !trailing.is_empty() {
        raw_nodes.push(ProcessTimelineNode::Thinking {
            id: "live-thinking".to_string(),
            text: trailing,
            status: StepStatus::Running,
            duration_ms: None,
            started_at: None,
        });
    }

    fold_exploration_and_subagent_groups(raw_nodes)
}

#[allow(clippy::too_many_arguments)]
fn apply_tool_end(
    step: &mut ExecutionStepItem,
    seq: u64,
    ts: i64,
    category: RunToolCategory,
    tool_name: &str,
    summary: &str,
    output: &Option<String>,
    output_truncated: bool,
    status: StepStatus,
    exit_code: Option<i32>,
    duration_ms: Option<u64>,
    files_touched: Option<&[String]>,
) {
    let files = match files_touched {
        Some(f) if !f.is_empty() => f.to_vec(),
        _ => step.files_touched.clone(),
    };
    let computed_duration =
        duration_ms.or_else(|| step.started_at.map(|start| (ts - start).max(0) as u64));
    step.category = Some(category);
    if !summary.trim().is_empty() {
        step.title = clean_tool_title(summary, &files, tool_name);
    }
    step.status = status;
    step.duration_ms = computed_duration;
    step.output = output.clone();
    step.output_truncated = output_truncated;
    step.exit_code = exit_code;
    step.files_touched = files;
    step.completed_seq = Some(seq);
}

fn fold_exploration_and_subagent_groups(
    raw_nodes: Vec<ProcessTimelineNode>,
) -> Vec<ProcessTimelineNode> {
    // 1. Fold consecutive quiet exploration cycles (thinking + read/search/web)
    let mut after_explore: Vec<ProcessTimelineNode> = Vec::with_capacity(raw_nodes.len());
    let mut run: Vec<ProcessTimelineNode> = Vec::new();

    let flush_explore_run = |buf: &mut Vec<ProcessTimelineNode>,
                             out: &mut Vec<ProcessTimelineNode>| {
        if buf.is_empty() {
            return;
        }
        let mut tool_steps: Vec<ExecutionStepItem> = Vec::new();
        let mut thinking_count = 0usize;
        let mut thinking_ms = 0u64;
        for n in buf.iter() {
            match n {
                ProcessTimelineNode::Tool { step, .. } => tool_steps.push(step.clone()),
                ProcessTimelineNode::Thinking { duration_ms, .. } => {
                    thinking_count += 1;
                    thinking_ms = thinking_ms.saturating_add(duration_ms.unwrap_or(0));
                }
                _ => {}
            }
        }
        if tool_steps.len() >= 2 || thinking_count >= 2 {
            let total_ms = tool_steps
                .iter()
                .map(|s| s.duration_ms.unwrap_or(0))
                .sum::<u64>()
                .saturating_add(thinking_ms);
            let status = if tool_steps.iter().any(|s| s.status == StepStatus::Running) {
                StepStatus::Running
            } else {
                StepStatus::Done
            };
            let first_id = tool_steps
                .first()
                .map(|s| s.id.clone())
                .unwrap_or_else(|| format!("think-{}", out.len()));
            out.push(ProcessTimelineNode::ExploreGroup {
                id: format!("explore-{first_id}"),
                steps: tool_steps,
                thinking_count,
                thinking_ms,
                status,
                duration_ms: (total_ms > 0).then_some(total_ms),
            });
            buf.clear();
        } else {
            out.append(buf);
        }
    };

    for node in raw_nodes {
        if is_quiet_exploration_node(&node) {
            run.push(node);
        } else {
            flush_explore_run(&mut run, &mut after_explore);
            after_explore.push(node);
        }
    }
    flush_explore_run(&mut run, &mut after_explore);

    // 2. Fold consecutive top-level subagent tool nodes (>= 2) into a SubagentGroup
    let mut final_nodes: Vec<ProcessTimelineNode> = Vec::with_capacity(after_explore.len());
    let mut subagent_run: Vec<ProcessTimelineNode> = Vec::new();

    let flush_subagents = |buf: &mut Vec<ProcessTimelineNode>,
                           out: &mut Vec<ProcessTimelineNode>| {
        if buf.len() >= 2 {
            let mut completed = 0usize;
            let mut running = 0usize;
            let mut errors = 0usize;
            for n in buf.iter() {
                if let ProcessTimelineNode::Tool { step, .. } = n {
                    match step.status {
                        StepStatus::Done => completed += 1,
                        StepStatus::Running => running += 1,
                        StepStatus::Error => errors += 1,
                    }
                }
            }
            let first_id = match buf.first() {
                Some(ProcessTimelineNode::Tool { id, .. }) => id.clone(),
                _ => format!("sub-{}", out.len()),
            };
            out.push(ProcessTimelineNode::SubagentGroup {
                id: format!("subagent-group-{first_id}"),
                spawned_count: buf.len(),
                completed_count: completed,
                running_count: running,
                error_count: errors,
                nodes: std::mem::take(buf),
            });
        } else {
            out.append(buf);
        }
    };

    for node in after_explore {
        let is_subagent = matches!(
            &node,
            ProcessTimelineNode::Tool { step, .. }
                if step.category == Some(RunToolCategory::Subagent)
        );
        if is_subagent {
            subagent_run.push(node);
        } else {
            flush_subagents(&mut subagent_run, &mut final_nodes);
            final_nodes.push(node);
        }
    }
    flush_subagents(&mut subagent_run, &mut final_nodes);

    final_nodes
}

/// Builds chronological [`WorklogTimelineBlock`]s from a [`TaskMessage`] and optional trace events.
#[must_use]
pub fn build_worklog_blocks_from_message(
    message: &TaskMessage,
    trace_events: &[RunTraceEvent],
    live_thinking: Option<&str>,
    delta: Option<&LiveDeltaState>,
) -> Vec<WorklogTimelineBlock> {
    let mut blocks = Vec::new();
    let timeline_nodes =
        if !trace_events.is_empty() || live_thinking.is_some_and(|s| !s.trim().is_empty()) {
            build_process_timeline(trace_events, live_thinking, delta)
        } else {
            Vec::new()
        };

    if let Some(persisted_blocks) = &message.blocks
        && !persisted_blocks.is_empty()
    {
        let mut attached_trace = false;
        for (idx, blk) in persisted_blocks.iter().enumerate() {
            match blk {
                TaskMessageBlock::Steps { summary } => {
                    let nodes = if !attached_trace && !timeline_nodes.is_empty() {
                        attached_trace = true;
                        timeline_nodes.clone()
                    } else {
                        Vec::new()
                    };
                    let (running, total_steps, error_count, duration_ms) =
                        summarize_nodes(&nodes, summary);
                    let summary_line = {
                        let built = build_step_summary_line(summary);
                        if built.is_empty() {
                            format!("{total_steps} steps")
                        } else {
                            built
                        }
                    };
                    blocks.push(WorklogTimelineBlock::Steps {
                        id: format!("{}-steps-{idx}", message.id),
                        summary_line,
                        nodes,
                        running,
                        total_steps,
                        error_count,
                        duration_ms,
                    });
                }
                TaskMessageBlock::Prose { text, commentary } => {
                    if !text.trim().is_empty() {
                        blocks.push(WorklogTimelineBlock::Prose {
                            id: format!("{}-prose-{idx}", message.id),
                            text: text.clone(),
                            commentary: *commentary == Some(true),
                        });
                    }
                }
                TaskMessageBlock::Question {
                    call_id,
                    title,
                    answer_summary,
                    duration_ms,
                } => {
                    blocks.push(WorklogTimelineBlock::Question {
                        id: format!("{}-question-{idx}", message.id),
                        call_id: call_id.clone(),
                        title: title.clone(),
                        answer_summary: answer_summary.clone(),
                        duration_ms: *duration_ms,
                    });
                }
            }
        }
        return blocks;
    }

    // Fallback when message has `steps_summary` or raw `trace_events` without persisted `blocks`.
    if !timeline_nodes.is_empty() || message.steps_summary.is_some() {
        let fallback_summary = message.steps_summary.clone().unwrap_or_default();
        let (running, total_steps, error_count, duration_ms) =
            summarize_nodes(&timeline_nodes, &fallback_summary);
        let summary_line = {
            let built = build_step_summary_line(&fallback_summary);
            if !built.is_empty() {
                built
            } else {
                build_summary_line_from_nodes(&timeline_nodes)
            }
        };
        if !summary_line.is_empty() || !timeline_nodes.is_empty() {
            blocks.push(WorklogTimelineBlock::Steps {
                id: format!("{}-steps", message.id),
                summary_line,
                nodes: timeline_nodes,
                running,
                total_steps,
                error_count,
                duration_ms,
            });
        }
    }

    if !message.text.trim().is_empty() {
        blocks.push(WorklogTimelineBlock::Prose {
            id: format!("{}-prose", message.id),
            text: message.text.clone(),
            commentary: false,
        });
    }

    blocks
}

fn summarize_nodes(
    nodes: &[ProcessTimelineNode],
    summary: &TaskMessageStepSummary,
) -> (bool, usize, usize, Option<u64>) {
    if nodes.is_empty() {
        return (
            false,
            summary.total_tools as usize,
            summary.commands_failed as usize,
            summary.thinking_ms,
        );
    }
    let mut running = false;
    let mut total = 0usize;
    let mut errors = 0usize;
    let mut total_ms = 0u64;

    for node in nodes {
        match node {
            ProcessTimelineNode::Thinking {
                status,
                duration_ms,
                ..
            } => {
                total += 1;
                if *status == StepStatus::Running {
                    running = true;
                }
                total_ms = total_ms.saturating_add(duration_ms.unwrap_or(0));
            }
            ProcessTimelineNode::Tool { step, children, .. } => {
                total += 1 + children.len();
                if step.status == StepStatus::Running
                    || children.iter().any(|c| c.status == StepStatus::Running)
                {
                    running = true;
                }
                if step.status == StepStatus::Error {
                    errors += 1;
                }
                errors += children
                    .iter()
                    .filter(|c| c.status == StepStatus::Error)
                    .count();
                total_ms = total_ms.saturating_add(step.duration_ms.unwrap_or(0));
            }
            ProcessTimelineNode::ExploreGroup {
                steps,
                thinking_count,
                status,
                duration_ms,
                ..
            } => {
                total += steps.len() + thinking_count;
                if *status == StepStatus::Running {
                    running = true;
                }
                total_ms = total_ms.saturating_add(duration_ms.unwrap_or(0));
            }
            ProcessTimelineNode::SubagentGroup {
                spawned_count,
                running_count,
                error_count,
                ..
            } => {
                total += spawned_count;
                if *running_count > 0 {
                    running = true;
                }
                errors += error_count;
            }
            ProcessTimelineNode::Commentary { .. } | ProcessTimelineNode::Notice { .. } => {}
        }
    }

    (running, total, errors, (total_ms > 0).then_some(total_ms))
}

fn build_summary_line_from_nodes(nodes: &[ProcessTimelineNode]) -> String {
    let mut read_count = 0usize;
    let mut edit_count = 0usize;
    let mut cmd_count = 0usize;
    let mut cmd_failed = 0usize;
    let mut subagent_count = 0usize;
    let mut total_tools = 0usize;

    for node in nodes {
        match node {
            ProcessTimelineNode::ExploreGroup { steps, .. } => {
                read_count += steps.len();
                total_tools += steps.len();
            }
            ProcessTimelineNode::SubagentGroup { spawned_count, .. } => {
                subagent_count += spawned_count;
                total_tools += spawned_count;
            }
            ProcessTimelineNode::Tool { step, .. } => {
                total_tools += 1;
                match step.category {
                    Some(
                        RunToolCategory::Read | RunToolCategory::Search | RunToolCategory::Web,
                    ) => {
                        read_count += 1;
                    }
                    Some(RunToolCategory::Write) => edit_count += 1,
                    Some(RunToolCategory::Bash) => {
                        cmd_count += 1;
                        if step.status == StepStatus::Error {
                            cmd_failed += 1;
                        }
                    }
                    Some(RunToolCategory::Subagent) => subagent_count += 1,
                    _ => {}
                }
            }
            _ => {}
        }
    }

    let mut parts = Vec::new();
    if read_count > 0 {
        parts.push(format!("Explored {read_count} items"));
    }
    if edit_count > 0 {
        parts.push(format!("Edited {edit_count} files"));
    }
    if cmd_count > 0 {
        if cmd_failed > 0 {
            parts.push(format!("Ran {cmd_count} cmds ({cmd_failed} failed)"));
        } else {
            parts.push(format!("Ran {cmd_count} cmds ✓"));
        }
    }
    if subagent_count > 0 {
        parts.push(format!("{subagent_count} subagents"));
    }
    if parts.is_empty() && total_tools > 0 {
        parts.push(format!("{total_tools} steps"));
    }
    parts.join(" · ")
}
