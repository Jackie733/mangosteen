//! Structured trace collector for agent runs: bounded in-memory ring buffer, JSONL file
//! persistence, token/cost accumulation, inferred context compaction detection, tool timing,
//! touched file tracking, and recent command outcomes.
//!
//! Mirrors `src/hub/trace_collector.ts`.

use std::collections::{HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    AgentAction, CompactionMode, MAX_RUN_TRACE_BYTES, RunBillingMode, RunCostSource,
    RunCostSummary, RunCurrency, RunTerminalStatus, RunTokenUsage, RunToolCategory, RunTraceEvent,
    RunTraceEventPayload, RunUsageSource, WorkspaceKind,
};
use serde::{Deserialize, Serialize};

pub type CollectorAppendInput = RunTraceEventPayload;

pub type TraceEventCallback = Arc<dyn Fn(&RunTraceEvent) + Send + Sync>;
pub type ToolLifecycleCallback = Arc<dyn Fn(&RunTraceEventPayload) + Send + Sync>;

const MAX_IN_MEMORY_EVENTS: usize = 4000;
const MAX_TRACKED_TOUCHED_FILES: usize = 120;
const MAX_RECENT_COMMANDS: usize = 8;
const PERSIST_FLUSH_THRESHOLD_BYTES: usize = 16 * 1024;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Pricing metadata source mirroring `ResolvedModelPriceSpec["source"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelPriceSource {
    Override,
    Catalog,
    Builtin,
    Fallback,
}

/// Resolved per-1M-token USD pricing specification passed into [`RunTraceCollector`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPriceSpec {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    pub source: ModelPriceSource,
}

impl Default for ModelPriceSpec {
    fn default() -> Self {
        Self {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: 0.0,
            context_window: None,
            source: ModelPriceSource::Fallback,
        }
    }
}

/// Computes USD cost summary for a run, mirroring `computeRunCost` in `src/hub/pricing.ts`.
pub fn compute_run_cost(
    usage: Option<&RunTokenUsage>,
    spec: &ModelPriceSpec,
    billing_mode: RunBillingMode,
    quota_pool: &str,
    reported_cost_usd: Option<f64>,
) -> RunCostSummary {
    if billing_mode == RunBillingMode::Free {
        return RunCostSummary {
            api_cost_usd: 0.0,
            equivalent_cost_usd: 0.0,
            billing_mode,
            cost_source: RunCostSource::Free,
            quota_pool: quota_pool.to_string(),
            currency: RunCurrency::Usd,
        };
    }

    let valid_reported = reported_cost_usd.filter(|v| v.is_finite() && *v >= 0.0);
    let mut raw_cost = valid_reported.unwrap_or(0.0);
    let mut cost_source = if valid_reported.is_some() {
        RunCostSource::Reported
    } else {
        RunCostSource::Unknown
    };

    if valid_reported.is_none()
        && spec.source != ModelPriceSource::Fallback
        && let Some(u) = usage
    {
        let uncached_in = u.uncached_input_tokens as f64;
        let cache_read = u.cache_read_tokens as f64;
        let cache_write = u.cache_write_tokens as f64;
        let out_all = (u.output_tokens + u.reasoning_tokens) as f64;
        raw_cost = (uncached_in * spec.input
            + cache_read * spec.cache_read
            + cache_write * spec.cache_write
            + out_all * spec.output)
            / 1_000_000.0;
        cost_source = RunCostSource::Estimated;
    }

    let rounded = (raw_cost * 1_000_000.0).round() / 1_000_000.0;
    RunCostSummary {
        api_cost_usd: if billing_mode == RunBillingMode::Api {
            rounded
        } else {
            0.0
        },
        equivalent_cost_usd: rounded,
        billing_mode,
        cost_source,
        quota_pool: quota_pool.to_string(),
        currency: RunCurrency::Usd,
    }
}

pub struct TraceCollectorOptions {
    pub run_id: String,
    pub action: Option<AgentAction>,
    pub workspace_kind: Option<WorkspaceKind>,
    pub trace_file_path: PathBuf,
    pub started_at: i64,
    pub billing_mode: RunBillingMode,
    pub quota_pool: String,
    pub model_spec: ModelPriceSpec,
    pub on_event: Option<TraceEventCallback>,
    /// Invoked for every `tool.start` / `tool.end` even after `MAX_RUN_TRACE_BYTES` truncation.
    pub on_tool_lifecycle: Option<ToolLifecycleCallback>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentCommandOutcome {
    pub command: String,
    pub exit_code: Option<i32>,
    pub failed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_tail: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TouchedFileOps {
    pub modified: Vec<String>,
    pub read: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AuthoritativeTotalsInput {
    pub usage: Option<RunTokenUsage>,
    pub cost_usd: Option<f64>,
    pub turns_count: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ContextUsageInput {
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub usage: Option<RunTokenUsage>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TraceMetricsSnapshot {
    pub quota_pool: String,
    pub billing_mode: RunBillingMode,
    pub usage: Option<RunTokenUsage>,
    pub usage_source: Option<RunUsageSource>,
    pub cost: RunCostSummary,
    pub turns_count: Option<u64>,
    pub tool_calls_count: Option<u64>,
    pub tool_error_count: Option<u64>,
    pub compaction_count: Option<u64>,
    pub peak_context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub duration_ms: u64,
    pub llm_duration_ms: u64,
    pub tool_duration_ms: u64,
    pub ttft_ms: Option<u64>,
    pub trace_truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FinalizeRunInput {
    pub status: RunTerminalStatus,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub code_changed: Option<bool>,
    pub error_summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FinalizedTraceSummary {
    pub usage: Option<RunTokenUsage>,
    pub cost: RunCostSummary,
    pub turns_count: Option<u64>,
    pub tool_calls_count: Option<u64>,
    pub tool_error_count: Option<u64>,
    pub compaction_count: Option<u64>,
    pub peak_context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub llm_duration_ms: u64,
    pub tool_duration_ms: u64,
    pub ttft_ms: Option<u64>,
    pub trace_truncated: bool,
    pub touched_files: TouchedFileOps,
    pub recent_commands: Vec<RecentCommandOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TraceEventsPage {
    pub events: Vec<RunTraceEvent>,
    pub next_seq: u64,
    pub total_events: u64,
    pub has_more: bool,
}

fn extract_command_error_tail(output: Option<&str>) -> Option<String> {
    let raw = output?;
    if raw.trim().is_empty() {
        return None;
    }
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let tail_slice = if lines.len() > 3 {
        &lines[lines.len() - 3..]
    } else {
        &lines[..]
    };
    let tail = tail_slice.join(" | ");
    let char_count = tail.chars().count();
    if char_count <= 280 {
        Some(tail)
    } else {
        let clipped: String = tail.chars().skip(char_count - 279).collect();
        Some(format!("…{clipped}"))
    }
}

fn add_usage(acc: &RunTokenUsage, delta: &RunTokenUsage) -> RunTokenUsage {
    let input_tokens = acc.input_tokens.saturating_add(delta.input_tokens);
    let uncached_input_tokens = acc
        .uncached_input_tokens
        .saturating_add(delta.uncached_input_tokens);
    let cache_read_tokens = acc
        .cache_read_tokens
        .saturating_add(delta.cache_read_tokens);
    let cache_write_tokens = acc
        .cache_write_tokens
        .saturating_add(delta.cache_write_tokens);
    let output_tokens = acc.output_tokens.saturating_add(delta.output_tokens);
    let reasoning_tokens = acc.reasoning_tokens.saturating_add(delta.reasoning_tokens);
    let total_tokens = input_tokens
        .saturating_add(output_tokens)
        .saturating_add(reasoning_tokens);
    RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens,
        cache_write_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
    }
}

/// Insertion-ordered bounded LRU set preserving JS `Set` insertion/eviction semantics.
#[derive(Debug, Default)]
struct OrderedBoundedSet {
    items: VecDeque<String>,
    lookup: HashSet<String>,
    max_len: usize,
}

impl OrderedBoundedSet {
    fn new(max_len: usize) -> Self {
        Self {
            items: VecDeque::new(),
            lookup: HashSet::new(),
            max_len,
        }
    }

    fn contains(&self, value: &str) -> bool {
        self.lookup.contains(value)
    }

    fn remove(&mut self, value: &str) {
        if self.lookup.remove(value)
            && let Some(pos) = self.items.iter().position(|item| item == value)
        {
            self.items.remove(pos);
        }
    }

    fn insert_at_back(&mut self, value: String) {
        if self.lookup.contains(&value) {
            self.remove(&value);
        }
        self.lookup.insert(value.clone());
        self.items.push_back(value);
        while self.items.len() > self.max_len {
            if let Some(oldest) = self.items.pop_front() {
                self.lookup.remove(&oldest);
            }
        }
    }

    fn to_vec(&self) -> Vec<String> {
        self.items.iter().cloned().collect()
    }
}

pub struct RunTraceCollector {
    opts: TraceCollectorOptions,
    seq: u64,
    trace_bytes_written: usize,
    trace_truncated: bool,
    memory_ring: VecDeque<RunTraceEvent>,

    trace_dir: PathBuf,
    trace_dir_exists: bool,
    pending_persist_lines: Vec<String>,
    pending_persist_bytes: usize,

    turns_count: u64,
    max_turn_index_seen: u64,
    tool_calls_count: u64,
    tool_error_count: u64,
    compaction_count: u64,
    saw_structured_turn: bool,
    saw_tool_event: bool,
    saw_tool_end: bool,
    observed_tool_calls: HashSet<String>,
    peak_context_tokens: u64,
    prev_turn_context_tokens: u64,
    reported_context_window: Option<u64>,
    saw_explicit_compaction_in_turn: bool,

    turn_usage_acc: RunTokenUsage,
    has_turn_usage: bool,
    turn_reported_cost_sum: f64,
    has_turn_reported_cost: bool,
    authoritative_usage: Option<RunTokenUsage>,
    authoritative_cost_usd: Option<f64>,
    authoritative_turns_count: Option<u64>,

    ttft_ms: Option<u64>,
    thinking_started_at: Option<i64>,
    thinking_ended_at: Option<i64>,
    last_boundary_at: i64,
    active_tools: HashSet<String>,
    tool_busy_started_at: Option<i64>,
    accumulated_tool_ms: u64,
    touched_modified: OrderedBoundedSet,
    touched_read: OrderedBoundedSet,
    recent_commands: VecDeque<RecentCommandOutcome>,
}

impl RunTraceCollector {
    pub fn new(opts: TraceCollectorOptions) -> Self {
        let trace_dir = opts
            .trace_file_path
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let trace_dir_exists = trace_dir.exists();
        let started_at = opts.started_at;
        Self {
            opts,
            seq: 0,
            trace_bytes_written: 0,
            trace_truncated: false,
            memory_ring: VecDeque::with_capacity(256),
            trace_dir,
            trace_dir_exists,
            pending_persist_lines: Vec::new(),
            pending_persist_bytes: 0,
            turns_count: 0,
            max_turn_index_seen: 0,
            tool_calls_count: 0,
            tool_error_count: 0,
            compaction_count: 0,
            saw_structured_turn: false,
            saw_tool_event: false,
            saw_tool_end: false,
            observed_tool_calls: HashSet::new(),
            peak_context_tokens: 0,
            prev_turn_context_tokens: 0,
            reported_context_window: None,
            saw_explicit_compaction_in_turn: false,
            turn_usage_acc: RunTokenUsage::default(),
            has_turn_usage: false,
            turn_reported_cost_sum: 0.0,
            has_turn_reported_cost: false,
            authoritative_usage: None,
            authoritative_cost_usd: None,
            authoritative_turns_count: None,
            ttft_ms: None,
            thinking_started_at: None,
            thinking_ended_at: None,
            last_boundary_at: started_at,
            active_tools: HashSet::new(),
            tool_busy_started_at: None,
            accumulated_tool_ms: 0,
            touched_modified: OrderedBoundedSet::new(MAX_TRACKED_TOUCHED_FILES),
            touched_read: OrderedBoundedSet::new(MAX_TRACKED_TOUCHED_FILES),
            recent_commands: VecDeque::with_capacity(MAX_RECENT_COMMANDS),
        }
    }

    pub fn run_id(&self) -> &str {
        &self.opts.run_id
    }

    fn drain_persist(&mut self) {
        if !self.trace_dir_exists || self.pending_persist_lines.is_empty() {
            return;
        }
        let payload = self.pending_persist_lines.concat();
        self.pending_persist_lines.clear();
        self.pending_persist_bytes = 0;
        if self.trace_dir.exists()
            && let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.opts.trace_file_path)
        {
            let _ = file.write_all(payload.as_bytes());
        }
    }

    pub fn flush_sync(&mut self) {
        self.drain_persist();
    }

    pub async fn flush_async(&mut self) {
        self.drain_persist();
    }

    fn persist_line(&mut self, ev: &RunTraceEvent) {
        if !self.trace_dir_exists {
            return;
        }
        if let Ok(mut line) = serde_json::to_string(ev) {
            line.push('\n');
            let bytes = line.len();
            self.trace_bytes_written = self.trace_bytes_written.saturating_add(bytes);
            self.pending_persist_lines.push(line);
            self.pending_persist_bytes = self.pending_persist_bytes.saturating_add(bytes);
            if self.pending_persist_bytes >= PERSIST_FLUSH_THRESHOLD_BYTES {
                self.drain_persist();
            }
        }
    }

    fn push_event(&mut self, ev: RunTraceEvent, persist_to_disk: bool) {
        if self.memory_ring.len() >= MAX_IN_MEMORY_EVENTS {
            self.memory_ring.pop_front();
        }
        if persist_to_disk {
            self.persist_line(&ev);
        }
        if let Some(cb) = &self.opts.on_event {
            cb(&ev);
        }
        self.memory_ring.push_back(ev);
    }

    fn read_memory_events_after(&self, after_seq: u64, limit: usize) -> (Vec<RunTraceEvent>, bool) {
        if self.memory_ring.is_empty() || limit == 0 {
            return (Vec::new(), false);
        }
        let earliest = self.memory_ring.front().expect("non-empty").seq;
        let len = self.memory_ring.len();
        let mut start_offset = if after_seq >= earliest {
            ((after_seq - earliest + 1) as usize).min(len)
        } else {
            0
        };
        while start_offset > 0 && self.memory_ring[start_offset - 1].seq > after_seq {
            start_offset -= 1;
        }
        while start_offset < len && self.memory_ring[start_offset].seq <= after_seq {
            start_offset += 1;
        }
        let remaining = len - start_offset;
        let take = limit.min(remaining);
        let events = self
            .memory_ring
            .range(start_offset..start_offset + take)
            .cloned()
            .collect();
        (events, remaining > limit)
    }

    fn emit_raw_event(
        &mut self,
        payload: RunTraceEventPayload,
        ts: i64,
        persist_to_disk: bool,
    ) -> RunTraceEvent {
        self.seq += 1;
        let full = RunTraceEvent {
            seq: self.seq,
            ts,
            payload,
        };
        self.push_event(full.clone(), persist_to_disk);
        full
    }

    pub fn set_authoritative_totals(&mut self, totals: AuthoritativeTotalsInput) {
        if let Some(usage) = totals.usage {
            self.saw_structured_turn = true;
            self.authoritative_usage = Some(usage);
        }
        if let Some(cost) = totals.cost_usd
            && cost.is_finite()
            && cost >= 0.0
        {
            self.authoritative_cost_usd = Some(cost);
        }
        if let Some(turns) = totals.turns_count
            && turns > 0
        {
            self.saw_structured_turn = true;
            self.authoritative_turns_count = Some(turns);
        }
    }

    fn effective_context_window(&self) -> Option<u64> {
        self.reported_context_window
            .or(self.opts.model_spec.context_window)
    }

    /// Updates live context watermark and model context window without altering turn token sums.
    pub fn observe_context_usage(&mut self, update: ContextUsageInput) {
        if let Some(window) = update.context_window
            && window > 0
        {
            self.reported_context_window = Some(window);
        }
        if let Some(tokens) = update.context_tokens
            && tokens > 0
        {
            self.peak_context_tokens = self.peak_context_tokens.max(tokens);
        }
    }

    pub fn observe_thinking_delta(&mut self, now: Option<i64>) {
        let now = now.unwrap_or_else(now_ms);
        if self.thinking_started_at.is_none() {
            self.thinking_started_at = Some(now);
        }
        self.thinking_ended_at = None;
    }

    pub fn observe_text_delta(&mut self, now: Option<i64>) {
        let now = now.unwrap_or_else(now_ms);
        if self.thinking_started_at.is_some() && self.thinking_ended_at.is_none() {
            self.thinking_ended_at = Some(now);
        }
    }

    pub fn append(&mut self, input: CollectorAppendInput) {
        self.append_at(input, now_ms());
    }

    pub fn append_at(&mut self, input: CollectorAppendInput, now: i64) {
        let mut event_to_emit = input;

        match &mut event_to_emit {
            RunTraceEventPayload::TurnStart { turn_index } => {
                self.max_turn_index_seen = self.max_turn_index_seen.max(*turn_index);
                self.saw_explicit_compaction_in_turn = false;
                self.thinking_started_at = None;
                self.thinking_ended_at = None;
                self.last_boundary_at = now;
            }
            RunTraceEventPayload::TurnEnd {
                turn_index,
                context_tokens,
                usage,
                cost_usd,
                ..
            } => {
                let turn_idx = *turn_index;
                self.saw_structured_turn = true;
                self.max_turn_index_seen = self.max_turn_index_seen.max(turn_idx);
                self.turns_count = (self.turns_count + 1).max(self.max_turn_index_seen);
                if let Some(u) = usage {
                    self.has_turn_usage = true;
                    self.turn_usage_acc = add_usage(&self.turn_usage_acc, u);
                }
                if let Some(cost) = *cost_usd
                    && cost.is_finite()
                    && cost >= 0.0
                {
                    self.turn_reported_cost_sum += cost;
                    self.has_turn_reported_cost = true;
                }
                if let Some(ctx_tokens) = *context_tokens
                    && ctx_tokens > 0
                {
                    self.peak_context_tokens = self.peak_context_tokens.max(ctx_tokens);
                    if self.prev_turn_context_tokens > 8000
                        && (ctx_tokens as f64) < (self.prev_turn_context_tokens as f64) * 0.7
                        && !self.saw_explicit_compaction_in_turn
                    {
                        let reclaimed = self.prev_turn_context_tokens.saturating_sub(ctx_tokens);
                        self.compaction_count += 1;
                        let before = self.prev_turn_context_tokens;
                        self.emit_raw_event(
                            RunTraceEventPayload::ContextCompaction {
                                turn_index: turn_idx,
                                mode: CompactionMode::Inferred,
                                before_tokens: Some(before),
                                after_tokens: Some(ctx_tokens),
                                reclaimed_tokens: Some(reclaimed),
                                summary: Some(format!(
                                    "上下文占用由 {before} 降至 {ctx_tokens}（推断压缩回收 {reclaimed} tokens）"
                                )),
                            },
                            now,
                            true,
                        );
                    }
                    self.prev_turn_context_tokens = ctx_tokens;
                }
                self.saw_explicit_compaction_in_turn = false;
            }
            RunTraceEventPayload::Thinking { duration_ms, .. } => {
                if self.ttft_ms.is_none() {
                    self.ttft_ms = Some(now.saturating_sub(self.opts.started_at).max(0) as u64);
                }
                let effective_end = self.thinking_ended_at.unwrap_or(now);
                let computed = duration_ms.unwrap_or_else(|| {
                    if let Some(started) = self.thinking_started_at {
                        effective_end.saturating_sub(started).max(100) as u64
                    } else {
                        now.saturating_sub(self.last_boundary_at)
                            .clamp(100, 120_000) as u64
                    }
                });
                *duration_ms = Some(computed);
                self.thinking_started_at = None;
                self.thinking_ended_at = None;
                self.last_boundary_at = now;
            }
            RunTraceEventPayload::AssistantMessage { .. } => {
                if self.ttft_ms.is_none() {
                    self.ttft_ms = Some(now.saturating_sub(self.opts.started_at).max(0) as u64);
                }
                self.thinking_started_at = None;
                self.thinking_ended_at = None;
                self.last_boundary_at = now;
            }
            RunTraceEventPayload::ToolStart {
                call_id,
                category,
                files_touched,
                ..
            } => {
                self.thinking_started_at = None;
                self.thinking_ended_at = None;
                self.saw_tool_event = true;
                if self.ttft_ms.is_none() {
                    self.ttft_ms = Some(now.saturating_sub(self.opts.started_at).max(0) as u64);
                }
                if self.observed_tool_calls.insert(call_id.clone()) {
                    self.tool_calls_count += 1;
                }
                if self.active_tools.is_empty() {
                    self.tool_busy_started_at = Some(now);
                }
                self.active_tools.insert(call_id.clone());
                if let Some(files) = files_touched
                    && !files.is_empty()
                {
                    let cat = *category;
                    let cloned = files.clone();
                    self.record_touched_files(cat, &cloned);
                }
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                category,
                summary,
                output,
                is_error,
                exit_code,
                duration_ms,
                files_touched,
                ..
            } => {
                self.saw_tool_event = true;
                self.saw_tool_end = true;
                if let Some(files) = files_touched
                    && !files.is_empty()
                {
                    let cat = *category;
                    let cloned = files.clone();
                    self.record_touched_files(cat, &cloned);
                }
                if matches!(category, RunToolCategory::Bash | RunToolCategory::MgsCli)
                    && !summary.is_empty()
                {
                    let failed = *is_error == Some(true) || exit_code.is_some_and(|code| code != 0);
                    let error_tail = if failed {
                        extract_command_error_tail(output.as_deref())
                    } else {
                        None
                    };
                    let flat_cmd = summary.split_whitespace().collect::<Vec<_>>().join(" ");
                    let cmd: String = flat_cmd.chars().take(120).collect();
                    self.recent_commands.push_back(RecentCommandOutcome {
                        command: cmd,
                        exit_code: *exit_code,
                        failed,
                        error_tail,
                    });
                    while self.recent_commands.len() > MAX_RECENT_COMMANDS {
                        self.recent_commands.pop_front();
                    }
                }
                if self.observed_tool_calls.insert(call_id.clone()) {
                    self.tool_calls_count += 1;
                }
                if !self.active_tools.contains(call_id) {
                    if let Some(dur) = *duration_ms
                        && dur > 0
                        && self.active_tools.is_empty()
                    {
                        self.accumulated_tool_ms = self.accumulated_tool_ms.saturating_add(dur);
                    }
                } else {
                    self.active_tools.remove(call_id);
                    if self.active_tools.is_empty()
                        && let Some(busy_start) = self.tool_busy_started_at.take()
                    {
                        let wall_delta = now.saturating_sub(busy_start).max(0) as u64;
                        let effective_delta = match *duration_ms {
                            Some(dur) if dur > 0 && wall_delta < 5 => dur,
                            _ => wall_delta,
                        };
                        self.accumulated_tool_ms =
                            self.accumulated_tool_ms.saturating_add(effective_delta);
                    }
                }
                if *is_error == Some(true) {
                    self.tool_error_count += 1;
                }
                self.last_boundary_at = now;
            }
            RunTraceEventPayload::ContextCompaction { after_tokens, .. } => {
                self.compaction_count += 1;
                self.saw_explicit_compaction_in_turn = true;
                let after = after_tokens.filter(|&v| v > 0).unwrap_or(0);
                self.peak_context_tokens = after;
                self.prev_turn_context_tokens = after;
            }
            _ => {}
        }

        if matches!(
            event_to_emit,
            RunTraceEventPayload::ToolStart { .. } | RunTraceEventPayload::ToolEnd { .. }
        ) && let Some(cb) = &self.opts.on_tool_lifecycle
        {
            cb(&event_to_emit);
        }

        let is_lightweight = matches!(
            event_to_emit,
            RunTraceEventPayload::RunInit { .. }
                | RunTraceEventPayload::TurnStart { .. }
                | RunTraceEventPayload::TurnEnd { .. }
                | RunTraceEventPayload::UserSteer { .. }
                | RunTraceEventPayload::ContextCompaction { .. }
                | RunTraceEventPayload::RunError { .. }
                | RunTraceEventPayload::RunEnd { .. }
        );

        if !is_lightweight && self.trace_bytes_written >= MAX_RUN_TRACE_BYTES {
            if !self.trace_truncated {
                self.trace_truncated = true;
                self.emit_raw_event(
                    RunTraceEventPayload::TraceTruncated {
                        max_bytes: MAX_RUN_TRACE_BYTES as u64,
                    },
                    now,
                    true,
                );
            }
            self.emit_raw_event(event_to_emit, now, false);
            return;
        }

        self.emit_raw_event(event_to_emit, now, true);
    }

    fn effective_usage(&self) -> RunTokenUsage {
        self.authoritative_usage
            .clone()
            .unwrap_or_else(|| self.turn_usage_acc.clone())
    }

    fn effective_cost(&self, usage: &RunTokenUsage) -> RunCostSummary {
        let reported = self.authoritative_cost_usd.or_else(|| {
            self.has_turn_reported_cost
                .then_some(self.turn_reported_cost_sum)
        });
        let usage_opt =
            (self.authoritative_usage.is_some() || self.has_turn_usage).then_some(usage);
        compute_run_cost(
            usage_opt,
            &self.opts.model_spec,
            self.opts.billing_mode,
            &self.opts.quota_pool,
            reported,
        )
    }

    fn current_tool_duration_ms(&self, now: i64, wall_duration_ms: u64) -> u64 {
        let in_flight = self
            .tool_busy_started_at
            .map(|start| now.saturating_sub(start).max(0) as u64)
            .unwrap_or(0);
        self.accumulated_tool_ms
            .saturating_add(in_flight)
            .min(wall_duration_ms)
    }

    pub fn snapshot_metrics(&self, now: Option<i64>) -> TraceMetricsSnapshot {
        let now = now.unwrap_or_else(now_ms);
        let usage = self.effective_usage();
        let cost = self.effective_cost(&usage);
        let duration_ms = now.saturating_sub(self.opts.started_at).max(0) as u64;
        let tool_duration_ms = self.current_tool_duration_ms(now, duration_ms);
        let llm_duration_ms = duration_ms.saturating_sub(tool_duration_ms);
        let turns_count = self
            .turns_count
            .max(self.max_turn_index_seen)
            .max(self.authoritative_turns_count.unwrap_or(0));
        let has_usage = self.authoritative_usage.is_some() || self.has_turn_usage;

        TraceMetricsSnapshot {
            quota_pool: self.opts.quota_pool.clone(),
            billing_mode: self.opts.billing_mode,
            usage: has_usage.then_some(usage),
            usage_source: has_usage.then_some(RunUsageSource::Reported),
            cost,
            turns_count: (self.saw_structured_turn || turns_count > 0).then_some(turns_count),
            tool_calls_count: (self.saw_structured_turn || self.saw_tool_event)
                .then_some(self.tool_calls_count),
            tool_error_count: (self.saw_tool_end
                || (self.saw_structured_turn && !self.saw_tool_event))
                .then_some(self.tool_error_count),
            compaction_count: (self.compaction_count > 0).then_some(self.compaction_count),
            peak_context_tokens: (self.peak_context_tokens > 0).then_some(self.peak_context_tokens),
            context_window: self.effective_context_window(),
            duration_ms,
            llm_duration_ms,
            tool_duration_ms,
            ttft_ms: self.ttft_ms,
            trace_truncated: self.trace_truncated.then_some(true),
        }
    }

    fn record_touched_files(&mut self, category: RunToolCategory, files: &[String]) {
        if !matches!(category, RunToolCategory::Write | RunToolCategory::Read) {
            return;
        }
        for raw in files {
            let normalized = raw.trim().replace('\\', "/");
            let cleaned = normalized.strip_prefix("./").unwrap_or(&normalized);
            if cleaned.is_empty()
                || cleaned.starts_with(".git/")
                || cleaned == ".git"
                || cleaned.len() > 512
            {
                continue;
            }
            if category == RunToolCategory::Write {
                self.touched_read.remove(cleaned);
                self.touched_modified.insert_at_back(cleaned.to_string());
            } else if !self.touched_modified.contains(cleaned) {
                self.touched_read.insert_at_back(cleaned.to_string());
            }
        }
    }

    pub fn get_touched_file_ops(&self) -> TouchedFileOps {
        TouchedFileOps {
            modified: self.touched_modified.to_vec(),
            read: self.touched_read.to_vec(),
        }
    }

    pub fn get_recent_command_outcomes(&self) -> Vec<RecentCommandOutcome> {
        self.recent_commands.iter().cloned().collect()
    }

    pub fn finalize_run(&mut self, input: FinalizeRunInput) -> FinalizedTraceSummary {
        if let Some(busy_start) = self.tool_busy_started_at.take() {
            let delta = now_ms().saturating_sub(busy_start).max(0) as u64;
            self.accumulated_tool_ms = self.accumulated_tool_ms.saturating_add(delta);
            self.active_tools.clear();
        }

        let usage = self.effective_usage();
        let cost = self.effective_cost(&usage);
        let tool_duration_ms = self.accumulated_tool_ms.min(input.duration_ms);
        let llm_duration_ms = input.duration_ms.saturating_sub(tool_duration_ms);
        let turns_count = self
            .turns_count
            .max(self.max_turn_index_seen)
            .max(self.authoritative_turns_count.unwrap_or(0));
        let has_usage = self.authoritative_usage.is_some() || self.has_turn_usage;
        let turns_opt = (self.saw_structured_turn || turns_count > 0).then_some(turns_count);
        let tool_calls_opt =
            (self.saw_structured_turn || self.saw_tool_event).then_some(self.tool_calls_count);
        let tool_errors_opt = (self.saw_tool_end
            || (self.saw_structured_turn && !self.saw_tool_event))
            .then_some(self.tool_error_count);
        let compaction_opt = (self.compaction_count > 0).then_some(self.compaction_count);
        let peak_ctx_opt = (self.peak_context_tokens > 0).then_some(self.peak_context_tokens);
        let ctx_window = self.effective_context_window();
        let usage_opt = has_usage.then_some(usage);

        self.append(RunTraceEventPayload::RunEnd {
            status: input.status,
            exit_code: input.exit_code,
            duration_ms: input.duration_ms,
            llm_duration_ms: Some(llm_duration_ms),
            tool_duration_ms: Some(tool_duration_ms),
            ttft_ms: self.ttft_ms,
            turns_count: turns_opt,
            tool_calls_count: tool_calls_opt,
            tool_error_count: tool_errors_opt,
            compaction_count: compaction_opt,
            peak_context_tokens: peak_ctx_opt,
            context_window: ctx_window,
            usage: usage_opt.clone(),
            cost: Some(cost.clone()),
            code_changed: input.code_changed,
            error_summary: input.error_summary.filter(|s| !s.is_empty()),
        });
        self.flush_sync();

        FinalizedTraceSummary {
            usage: usage_opt,
            cost,
            turns_count: turns_opt,
            tool_calls_count: tool_calls_opt,
            tool_error_count: tool_errors_opt,
            compaction_count: compaction_opt,
            peak_context_tokens: peak_ctx_opt,
            context_window: ctx_window,
            llm_duration_ms,
            tool_duration_ms,
            ttft_ms: self.ttft_ms,
            trace_truncated: self.trace_truncated,
            touched_files: self.get_touched_file_ops(),
            recent_commands: self.get_recent_command_outcomes(),
        }
    }

    /// Returns the bounded in-memory ring of recent events without hitting disk.
    pub fn get_recent_memory_events(&self, limit: usize) -> Vec<RunTraceEvent> {
        if self.memory_ring.is_empty() || limit == 0 {
            return Vec::new();
        }
        let len = self.memory_ring.len();
        let take = limit.min(len);
        let start = len - take;
        self.memory_ring.range(start..len).cloned().collect()
    }

    pub fn get_events(&mut self, after_seq: u64, limit: usize) -> TraceEventsPage {
        let earliest_in_mem = self.memory_ring.front().map(|e| e.seq).unwrap_or(0);
        if !self.memory_ring.is_empty() && after_seq >= earliest_in_mem.saturating_sub(1) {
            let (events, has_more) = self.read_memory_events_after(after_seq, limit);
            let next_seq = events
                .last()
                .map(|e| e.seq)
                .unwrap_or_else(|| after_seq.max(self.seq));
            return TraceEventsPage {
                events,
                next_seq,
                total_events: self.seq,
                has_more,
            };
        }

        self.flush_sync();
        if self.opts.trace_file_path.exists()
            && let Ok(raw) = fs::read_to_string(&self.opts.trace_file_path)
        {
            let mut parsed: Vec<RunTraceEvent> = Vec::new();
            for line in raw.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(obj) = serde_json::from_str::<RunTraceEvent>(trimmed)
                    && obj.seq > after_seq
                {
                    parsed.push(obj);
                    if parsed.len() > limit {
                        break;
                    }
                }
            }
            if parsed.len() <= limit && !self.memory_ring.is_empty() {
                let last_disk_seq = parsed.last().map(|e| e.seq).unwrap_or(after_seq);
                let remaining = limit.saturating_sub(parsed.len()) + 1;
                let (mem_tail, _) = self.read_memory_events_after(last_disk_seq, remaining);
                for ev in mem_tail {
                    parsed.push(ev);
                    if parsed.len() > limit {
                        break;
                    }
                }
            }
            let has_overflow = parsed.len() > limit;
            if has_overflow {
                parsed.truncate(limit);
            }
            let last_returned_seq = parsed.last().map(|e| e.seq).unwrap_or(after_seq);
            let has_more =
                has_overflow || (!self.memory_ring.is_empty() && last_returned_seq < self.seq);
            let next_seq = parsed
                .last()
                .map(|e| e.seq)
                .unwrap_or_else(|| after_seq.max(self.seq));
            return TraceEventsPage {
                events: parsed,
                next_seq,
                total_events: self.seq,
                has_more,
            };
        }

        let (events, has_more) = self.read_memory_events_after(after_seq, limit);
        let next_seq = events
            .last()
            .map(|e| e.seq)
            .unwrap_or_else(|| after_seq.max(self.seq));
        TraceEventsPage {
            events,
            next_seq,
            total_events: self.seq,
            has_more,
        }
    }
}

impl Drop for RunTraceCollector {
    fn drop(&mut self) {
        self.drain_persist();
    }
}
