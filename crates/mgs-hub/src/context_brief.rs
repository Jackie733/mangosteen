//! Workspace and task context brief builder, living handoff archive generator,
//! deterministic compaction, working-set file tracking, and external code change detection.
//!
//! Mirrors `src/hub/context_brief.ts`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use chrono::{SecondsFormat, Utc};
use mgs_core::prompts::{is_generated_check_fix_prompt, is_generated_review_fix_prompt};
use mgs_core::task_store::{
    read_task_plan_markdown, task_checks_dir, task_handoff_path, task_plan_path, task_runs_dir,
};
use mgs_core::task_worktree::TaskWorktreeInspection;
use mgs_core::validate::{clip_head_tail_utf8, sanitize_output};
use mgs_git::{
    CaptureWorkingTreeOptions, EXCLUDE_PATHSPECS, capture_working_tree_tree_oid, exec_git_default,
};
use mgs_protocol::{
    AgentRunRecord, ProviderSessionCursor, ReviewFindingDisposition, ReviewVerdict,
    RunFailureCategory, RunHandoffMode, RunStatus, RunToolCategory, RunTraceEvent,
    RunTraceEventPayload, SlashCommandKind, TaskBranchMode, TaskCompactedFileSet, TaskDiffStats,
    TaskInteractionMode, TaskMessage, TaskMessageRole, TaskState,
};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::trace_collector::RecentCommandOutcome;

/// Industry dual-threshold for plan.md inline vs outline+pointer (~1,000 tokens).
pub const PLAN_INLINE_MAX_LINES: usize = 120;
pub const PLAN_INLINE_MAX_CHARS: usize = 4_000;
pub const PLAN_OUTLINE_MAX_CHARS: usize = 600;

pub use mgs_protocol::LIVING_HANDOFF_MAX_BYTES;
pub const LIVING_HANDOFF_TARGET_BYTES: usize = 12 * 1024;
pub const LIVING_HANDOFF_CAP_BYTES: usize = 16 * 1024;
pub const LIVING_HANDOFF_DIGEST_BUDGET_CHARS: usize = 7_500;
pub const HOT_BRIEF_RECENT_MESSAGES: usize = 4;
pub const HOT_BRIEF_RECENT_BUDGET_CHARS: usize = 16_000;
pub const COMPACT_SUMMARY_BUDGET_CHARS: usize = 4_000;
pub const MAX_MODIFIED_FILES_LISTED: usize = 25;
pub const TASK_HANDOFF_BRIEF_MAX_BYTES: usize = 5_800;

const MAX_COMPACTED_MODIFIED_FILES: usize = 80;
const MAX_COMPACTED_READ_FILES: usize = 40;
const MIN_FAIR_MSG_CHARS: usize = 120;
const WORKING_SET_MAX_BYTES: usize = 600;
const WORKING_SET_MAX_MODIFIED: usize = 20;
const WORKING_SET_MAX_READ: usize = 15;

// ============================================================================
// UTF-8 safe character helpers & insertion-ordered set
// ============================================================================

pub(crate) fn char_len(s: &str) -> usize {
    s.chars().count()
}

pub(crate) fn slice_chars_head(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

pub(crate) fn slice_chars_tail(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    let total = s.chars().count();
    if total <= max_chars {
        return s;
    }
    match s.char_indices().nth(total - max_chars) {
        Some((idx, _)) => &s[idx..],
        None => s,
    }
}

pub(crate) fn split_crlf_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect()
}

fn normalize_newlines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

/// Minimal insertion-ordered string set matching JavaScript `Set<string>` iteration order.
#[derive(Debug, Default)]
struct OrderedStringSet {
    items: Vec<String>,
    lookup: HashSet<String>,
}

impl OrderedStringSet {
    fn contains(&self, value: &str) -> bool {
        self.lookup.contains(value)
    }

    fn insert(&mut self, value: String) {
        if self.lookup.insert(value.clone()) {
            self.items.push(value);
        }
    }

    fn remove(&mut self, value: &str) {
        if self.lookup.remove(value)
            && let Some(pos) = self.items.iter().position(|item| item == value)
        {
            self.items.remove(pos);
        }
    }

    fn move_to_back(&mut self, value: String) {
        if self.lookup.contains(&value) {
            self.remove(&value);
        }
        self.insert(value);
    }

    fn into_tail_vec(mut self, max_items: usize) -> Vec<String> {
        if self.items.len() > max_items {
            let drain_count = self.items.len() - max_items;
            self.items.drain(0..drain_count);
        }
        self.items
    }

    fn into_vec(self) -> Vec<String> {
        self.items
    }
}

fn mode_wire_str(mode: TaskInteractionMode) -> &'static str {
    match mode {
        TaskInteractionMode::Auto => "auto",
        TaskInteractionMode::Plan => "plan",
    }
}

pub(crate) fn verdict_wire_str(verdict: ReviewVerdict) -> &'static str {
    match verdict {
        ReviewVerdict::Pass => "pass",
        ReviewVerdict::Concern => "concern",
        ReviewVerdict::Block => "block",
    }
}

pub(crate) fn severity_wire_str(sev: mgs_protocol::ReviewFindingSeverity) -> &'static str {
    match sev {
        mgs_protocol::ReviewFindingSeverity::High => "high",
        mgs_protocol::ReviewFindingSeverity::Medium => "medium",
        mgs_protocol::ReviewFindingSeverity::Low => "low",
    }
}

fn is_noisy_infra_category(cat: RunFailureCategory) -> bool {
    matches!(
        cat,
        RunFailureCategory::InfraError
            | RunFailureCategory::RateLimit
            | RunFailureCategory::QuotaExhausted
    )
}

fn is_noisy_infra_failed_message(
    msg: &TaskMessage,
    runs_by_id: &HashMap<&str, &AgentRunRecord>,
) -> bool {
    if msg.role != TaskMessageRole::Assistant {
        return false;
    }
    let Some(run_id) = msg.run_id.as_deref() else {
        return false;
    };
    let Some(run) = runs_by_id.get(run_id) else {
        return false;
    };
    if run.status != RunStatus::Failed || run.code_changed == Some(true) {
        return false;
    }
    run.failure_category.is_some_and(is_noisy_infra_category)
}

#[derive(Debug, Clone)]
pub struct FoldedInfraFailuresResult<'a> {
    pub filtered: Vec<&'a TaskMessage>,
    pub folded_count: usize,
}

pub fn fold_noisy_infra_failures_for_digest<'a>(
    messages: &'a [TaskMessage],
    runs: &[AgentRunRecord],
) -> FoldedInfraFailuresResult<'a> {
    let refs: Vec<&'a TaskMessage> = messages.iter().collect();
    fold_noisy_infra_failures_for_digest_refs(&refs, runs)
}

fn fold_noisy_infra_failures_for_digest_refs<'a>(
    messages: &[&'a TaskMessage],
    runs: &[AgentRunRecord],
) -> FoldedInfraFailuresResult<'a> {
    if messages.is_empty() || runs.is_empty() {
        return FoldedInfraFailuresResult {
            filtered: messages.to_vec(),
            folded_count: 0,
        };
    }
    let mut runs_by_id: HashMap<&str, &AgentRunRecord> = HashMap::with_capacity(runs.len());
    for r in runs {
        runs_by_id.insert(r.id.as_str(), r);
    }
    let mut filtered = Vec::with_capacity(messages.len());
    let mut folded_count = 0usize;
    for &msg in messages {
        if is_noisy_infra_failed_message(msg, &runs_by_id) {
            folded_count += 1;
            continue;
        }
        filtered.push(msg);
    }
    FoldedInfraFailuresResult {
        filtered,
        folded_count,
    }
}

/// Formats a compact deterministic working-set file map (<= 600B) for `fresh_handoff`
/// so a newly handed-off model immediately sees files already explored or edited without blind repo search.
pub fn format_working_set_section(file_ops: &TaskCompactedFileSet) -> String {
    let mod_start = file_ops
        .modified
        .len()
        .saturating_sub(WORKING_SET_MAX_MODIFIED);
    let read_start = file_ops.read.len().saturating_sub(WORKING_SET_MAX_READ);
    let modified = &file_ops.modified[mod_start..];
    let read = &file_ops.read[read_start..];
    if modified.is_empty() && read.is_empty() {
        return String::new();
    }

    let header = "### Explored & Modified Working Set";
    let mut lines: Vec<String> = vec![header.to_string()];

    let format_list = |label: &str, items: &[String], budget_bytes: usize| -> String {
        let mut chosen: Vec<String> = Vec::new();
        let mut bytes = format!("- {label}: ").len();
        for (i, item) in items.iter().enumerate() {
            let token = if i > 0 {
                format!(", `{item}`")
            } else {
                format!("`{item}`")
            };
            let token_bytes = token.len();
            let remaining = items.len() - i;
            let overflow_reserve = if remaining > 1 { 16 } else { 0 };
            if bytes + token_bytes + overflow_reserve > budget_bytes && !chosen.is_empty() {
                return format!("- {label}: {} (+{remaining} more)", chosen.join(", "));
            }
            chosen.push(format!("`{item}`"));
            bytes += token_bytes;
        }
        format!("- {label}: {}", chosen.join(", "))
    };

    let remaining_for_lists = WORKING_SET_MAX_BYTES.saturating_sub(header.len() + 8);
    if !modified.is_empty() && !read.is_empty() {
        let mod_budget = ((remaining_for_lists as f64) * 0.55).floor() as usize;
        let read_budget = remaining_for_lists.saturating_sub(mod_budget);
        lines.push(format_list("Modified", modified, mod_budget));
        lines.push(format_list("Explored", read, read_budget));
    } else if !modified.is_empty() {
        lines.push(format_list("Modified", modified, remaining_for_lists));
    } else {
        lines.push(format_list("Explored", read, remaining_for_lists));
    }

    lines.join("\n")
}

pub fn compute_plan_hash(plan_content: Option<&str>) -> Option<String> {
    let raw = plan_content?;
    if raw.trim().is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    Some(hex::encode(hasher.finalize()))
}

pub fn should_inline_plan(plan_content: &str) -> bool {
    let trimmed = plan_content.trim();
    if trimmed.is_empty() {
        return false;
    }
    let line_count = split_crlf_lines(trimmed).len();
    line_count <= PLAN_INLINE_MAX_LINES && char_len(trimmed) <= PLAN_INLINE_MAX_CHARS
}

pub fn extract_plan_outline(plan_content: &str, max_chars: Option<usize>) -> String {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();

    let max_chars = max_chars.unwrap_or(PLAN_OUTLINE_MAX_CHARS);
    let fence_re = FENCE_RE.get_or_init(|| Regex::new(r"^(?:`{3,}|~{3,})").unwrap());
    let heading_re = HEADING_RE.get_or_init(|| Regex::new(r"^(#{1,3})\s+(.+)$").unwrap());

    let normalized = normalize_newlines(plan_content);
    let mut headings: Vec<String> = Vec::new();
    let mut intro_lines: Vec<String> = Vec::new();
    let mut in_fence = false;
    let mut saw_heading = false;

    for raw in normalized.split('\n') {
        let trimmed = raw.trim();
        if fence_re.is_match(trimmed) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(caps) = heading_re.captures(trimmed) {
            saw_heading = true;
            let level = caps[1].len();
            let title = caps[2].trim();
            headings.push(format!("{}- {title}", "  ".repeat(level.saturating_sub(1))));
            continue;
        }
        if intro_lines.len() < 3
            && !trimmed.is_empty()
            && !trimmed.starts_with("<!--")
            && (saw_heading || headings.is_empty())
        {
            intro_lines.push(trimmed.to_string());
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !intro_lines.is_empty() {
        let joined = intro_lines.join(" ");
        parts.push(slice_chars_head(&joined, 220).to_string());
    }
    if !headings.is_empty() {
        parts.push(headings.join("\n"));
    }
    let joined_parts = parts.join("\n");
    let combined = if joined_parts.trim().is_empty() {
        slice_chars_head(plan_content.trim(), max_chars).to_string()
    } else {
        joined_parts.trim().to_string()
    };
    if char_len(&combined) <= max_chars {
        combined
    } else {
        format!(
            "{}…",
            slice_chars_head(&combined, max_chars.saturating_sub(1))
        )
    }
}

pub fn format_plan_brief_section(plan_path: &str, plan_content: Option<&str>) -> String {
    let Some(raw) = plan_content else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if should_inline_plan(trimmed) {
        return format!("### Task Plan (`{plan_path}`)\n{trimmed}");
    }
    let line_count = split_crlf_lines(trimmed).len();
    let outline = extract_plan_outline(trimmed, None);
    [
        format!(
            "### Task Plan (`{plan_path}`, {line_count} lines / {} chars)",
            char_len(trimmed)
        ),
        outline,
        format!(
            "> Consult `{plan_path}` for details only where consistent with the latest user instructions."
        ),
    ]
    .join("\n")
}

/// Max-min-fair character budget allocator: short messages keep their full length,
/// and unused budget redistributes evenly to longer messages so one huge log never
/// starves short user clarifications.
pub fn max_min_fair_allocations(sizes: &[usize], budget: usize) -> Vec<usize> {
    let n = sizes.len();
    if n == 0 || budget == 0 {
        return vec![0; n];
    }
    let mut allocations = vec![0usize; n];
    let mut indices: Vec<usize> = (0..n).collect();
    indices.sort_by_key(|&i| sizes[i]);
    let mut remaining = budget;
    let mut count = n;
    for idx in indices {
        let fair = remaining / count;
        let take = fair.min(sizes[idx]);
        allocations[idx] = take;
        remaining -= take;
        count -= 1;
    }
    allocations
}

pub fn speaker_label_for_message(m: &TaskMessage) -> String {
    match m.role {
        TaskMessageRole::User => "User".to_string(),
        TaskMessageRole::Reviewer => format!(
            "Reviewer ({}/{})",
            m.harness.as_deref().unwrap_or("reviewer"),
            m.model.as_deref().unwrap_or("")
        ),
        TaskMessageRole::System => "System".to_string(),
        TaskMessageRole::Assistant => format!(
            "Assistant ({}/{})",
            m.harness.as_deref().unwrap_or("lead"),
            m.model.as_deref().unwrap_or("")
        ),
    }
}

pub fn is_original_user_request(message: &TaskMessage) -> bool {
    message.role == TaskMessageRole::User
        && (message.slash_command.is_none()
            || message.slash_command == Some(SlashCommandKind::Plan))
}

/// Keep human decisions independent of the volume of assistant/tool output.
pub fn recent_requirements(
    messages: &[TaskMessage],
    compacted_up_to_message_id: Option<&str>,
    limit: Option<usize>,
    bytes: Option<usize>,
) -> String {
    let refs: Vec<&TaskMessage> = messages.iter().collect();
    recent_requirements_refs(&refs, compacted_up_to_message_id, limit, bytes)
}

pub(crate) fn recent_requirements_refs(
    messages: &[&TaskMessage],
    compacted_up_to_message_id: Option<&str>,
    limit: Option<usize>,
    bytes: Option<usize>,
) -> String {
    let limit = limit.unwrap_or(4);
    let bytes = bytes.unwrap_or(1600);
    let boundary =
        compacted_up_to_message_id.and_then(|cid| messages.iter().position(|m| m.id == cid));

    let requests: Vec<(usize, &TaskMessage)> = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| {
            is_original_user_request(m)
                && !is_generated_review_fix_prompt(&m.text)
                && !is_generated_check_fix_prompt(&m.text)
        })
        .skip(1)
        .map(|(idx, &m)| (idx, m))
        .collect();

    // Keep the decisions at the compaction boundary even after short follow-ups fill the recent window.
    let anchors: Vec<(usize, &TaskMessage)> = match boundary {
        Some(b) => {
            let matching: Vec<(usize, &TaskMessage)> = requests
                .iter()
                .copied()
                .filter(|(idx, _)| *idx <= b)
                .collect();
            let start = matching.len().saturating_sub(2);
            matching[start..].to_vec()
        }
        None => Vec::new(),
    };

    let recent_tail_start = requests.len().saturating_sub(limit);
    let mut seen_indices: HashSet<usize> = HashSet::new();
    let mut recent: Vec<&TaskMessage> = Vec::new();
    for (idx, msg) in anchors
        .into_iter()
        .chain(requests[recent_tail_start..].iter().copied())
    {
        if seen_indices.insert(idx) {
            recent.push(msg);
        }
    }

    if recent.is_empty() {
        return String::new();
    }

    let head_bytes = bytes / 2;
    let tail_bytes = bytes.div_ceil(2);
    let mut lines: Vec<String> = Vec::with_capacity(recent.len() + 2);
    lines.push("### Recent User Clarifications and Fix Requests".to_string());
    lines.push(
        "Later user instructions supersede earlier requests and draft plans. The current request takes precedence."
            .to_string(),
    );
    for m in recent {
        let sanitized = sanitize_output(m.text.trim(), usize::MAX).text;
        let clipped = clip_head_tail_utf8(&sanitized, head_bytes, tail_bytes, true);
        lines.push(format!("[{}] {}", m.id, clipped.text));
    }
    lines.join("\n")
}

/// Returns messages strictly after `compacted_up_to_message_id` (when found).
/// If `compacted_up_to_message_id` is absent or no longer in the slice (rotated out), returns all messages.
pub fn slice_messages_after_compaction<'a>(
    messages: &'a [TaskMessage],
    compacted_up_to_message_id: Option<&str>,
) -> Vec<&'a TaskMessage> {
    let refs: Vec<&'a TaskMessage> = messages.iter().collect();
    slice_messages_after_compaction_refs(&refs, compacted_up_to_message_id)
}

pub(crate) fn slice_messages_after_compaction_refs<'a>(
    messages: &[&'a TaskMessage],
    compacted_up_to_message_id: Option<&str>,
) -> Vec<&'a TaskMessage> {
    let Some(cid) = compacted_up_to_message_id else {
        return messages.to_vec();
    };
    let Some(idx) = messages.iter().position(|m| m.id == cid) else {
        return messages.to_vec();
    };
    messages[idx + 1..].to_vec()
}

/// Recency-weighted budget allocator: protects the newest 1-2 turns from being
/// gutted by older long replies while still reserving a minimum slice for earlier turns.
pub fn recency_weighted_allocations(sizes: &[usize], budget: usize) -> Vec<usize> {
    let n = sizes.len();
    if n == 0 || budget == 0 {
        return vec![0; n];
    }
    let total_raw: usize = sizes.iter().sum();
    if total_raw <= budget {
        return sizes.to_vec();
    }
    if n == 1 {
        return vec![sizes[0].min(budget)];
    }

    let mut allocations = vec![0usize; n];
    let priority_count = n.min(2);
    let earlier_count = n - priority_count;
    let priority_cap = budget
        .min((priority_count * MIN_FAIR_MSG_CHARS).max(((budget as f64) * 0.78).floor() as usize));

    // Reserve a guaranteed slice for the second-to-last message (typically the user request
    // corresponding to the final assistant reply) BEFORE letting the newest reply consume the
    // remainder of priorityCap, so a huge final reply can never starve its preceding turn.
    let second_last_idx = n - 2;
    let last_idx = n - 1;
    let second_last_share = sizes[second_last_idx].min(
        priority_cap.min(MIN_FAIR_MSG_CHARS.max(((priority_cap as f64) * 0.3).floor() as usize)),
    );
    let last_share = sizes[last_idx].min(priority_cap.saturating_sub(second_last_share));
    let unused_priority = priority_cap
        .saturating_sub(second_last_share)
        .saturating_sub(last_share);
    let second_last_final = sizes[second_last_idx].min(second_last_share + unused_priority);

    allocations[second_last_idx] = second_last_final;
    allocations[last_idx] = last_share;

    let used_by_priority = second_last_final + last_share;
    let remaining_for_earlier = budget.saturating_sub(used_by_priority);
    if earlier_count > 0 {
        let earlier_alloc =
            max_min_fair_allocations(&sizes[..earlier_count], remaining_for_earlier);
        allocations[..earlier_count].copy_from_slice(&earlier_alloc);
    }

    // Redistribute any unused earlier budget back to still-truncated newest turns.
    let allocated_sum: usize = allocations.iter().sum();
    let mut leftover = budget.saturating_sub(allocated_sum);
    for i in (0..n).rev() {
        if leftover == 0 {
            break;
        }
        let deficit = sizes[i].saturating_sub(allocations[i]);
        if deficit > 0 {
            let add = deficit.min(leftover);
            allocations[i] += add;
            leftover -= add;
        }
    }
    allocations
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DigestedMessagesResult {
    pub text: String,
    pub truncated: bool,
}

/// Formats a sequence of messages under a strict total character budget, reporting
/// exact truncation status. Supports optional recency priority so the latest turns
/// are preserved intact during cross-model handoffs.
pub fn digest_messages_fairly_with_metrics(
    messages: &[TaskMessage],
    budget_chars: usize,
    recency_priority: bool,
) -> DigestedMessagesResult {
    let refs: Vec<&TaskMessage> = messages.iter().collect();
    digest_messages_fairly_with_metrics_refs(&refs, budget_chars, recency_priority)
}

pub(crate) fn digest_messages_fairly_with_metrics_refs(
    messages: &[&TaskMessage],
    budget_chars: usize,
    recency_priority: bool,
) -> DigestedMessagesResult {
    if messages.is_empty() || budget_chars == 0 {
        return DigestedMessagesResult {
            text: String::new(),
            truncated: false,
        };
    }

    let formatted: Vec<String> = messages
        .iter()
        .map(|m| {
            let body = sanitize_output(m.text.trim(), usize::MAX).text;
            let step_hint = match &m.steps_summary {
                Some(summary) if !summary.edited_files.is_empty() || summary.commands_run > 0 => {
                    let total_edited = summary
                        .edited_files_count
                        .unwrap_or(summary.edited_files.len() as u64)
                        as usize;
                    let shown_len = summary.edited_files.len().min(8);
                    let shown = &summary.edited_files[..shown_len];
                    let extra = if total_edited > shown_len {
                        format!(" (+{} more)", total_edited - shown_len)
                    } else {
                        String::new()
                    };
                    let edited_label = if !shown.is_empty() {
                        format!("{}{extra}", shown.join(", "))
                    } else {
                        "none".to_string()
                    };
                    format!(
                        "\n_[steps: edited={edited_label}, cmds={}]_",
                        summary.commands_run
                    )
                }
                _ => String::new(),
            };
            format!("**{}**:\n{body}{step_hint}", speaker_label_for_message(m))
        })
        .collect();

    let sizes: Vec<usize> = formatted.iter().map(|s| char_len(s)).collect();
    let total_raw: usize = sizes.iter().sum();
    let separator_reserve = messages.len().saturating_sub(1) * 7;
    if total_raw + separator_reserve <= budget_chars {
        return DigestedMessagesResult {
            text: formatted.join("\n\n---\n\n"),
            truncated: false,
        };
    }

    let body_budget = MIN_FAIR_MSG_CHARS.max(budget_chars.saturating_sub(separator_reserve));
    let allocations = if recency_priority {
        recency_weighted_allocations(&sizes, body_budget)
    } else {
        max_min_fair_allocations(&sizes, body_budget)
    };
    let mut parts: Vec<String> = Vec::with_capacity(formatted.len());
    let mut truncated = false;

    for (i, raw) in formatted.iter().enumerate() {
        let alloc = allocations[i];
        let raw_chars = sizes[i];
        if alloc >= raw_chars {
            parts.push(raw.clone());
        } else if alloc < MIN_FAIR_MSG_CHARS {
            truncated = true;
            parts.push(format!(
                "**{}**: [omitted, {raw_chars} chars]",
                speaker_label_for_message(messages[i])
            ));
        } else {
            truncated = true;
            let head = ((alloc as f64) * 0.65).floor() as usize;
            let tail = alloc.saturating_sub(head).saturating_sub(20).max(24);
            parts.push(format!(
                "{}\n…[truncated]…\n{}",
                slice_chars_head(raw, head),
                slice_chars_tail(raw, tail)
            ));
        }
    }

    DigestedMessagesResult {
        text: parts.join("\n\n---\n\n"),
        truncated,
    }
}

/// Formats a sequence of messages under a strict total character budget using max-min-fair allocation.
pub fn digest_messages_fairly(messages: &[TaskMessage], budget_chars: usize) -> String {
    digest_messages_fairly_with_metrics(messages, budget_chars, false).text
}

fn normalize_tracked_path(raw_path: &str) -> Option<String> {
    let replaced = raw_path.trim().replace('\\', "/");
    let cleaned = replaced.strip_prefix("./").unwrap_or(&replaced);
    if cleaned.is_empty()
        || cleaned.starts_with(".git/")
        || cleaned == ".git"
        || cleaned.len() > 512
    {
        return None;
    }
    Some(cleaned.to_string())
}

#[derive(Debug, Clone, Default)]
pub struct CompactedFileOpsDelta<'a> {
    pub modified: &'a [String],
    pub read: &'a [String],
}

/// O(1) incremental merge of newly observed file operations into the persisted task working set.
pub fn merge_compacted_file_ops(
    previous: Option<&TaskCompactedFileSet>,
    delta: CompactedFileOpsDelta<'_>,
) -> TaskCompactedFileSet {
    let mut modified = OrderedStringSet::default();
    let mut read = OrderedStringSet::default();

    if let Some(prev) = previous {
        for p in &prev.modified {
            if let Some(n) = normalize_tracked_path(p) {
                modified.insert(n);
            }
        }
        for p in &prev.read {
            if let Some(n) = normalize_tracked_path(p) {
                read.insert(n);
            }
        }
    }
    for p in delta.modified {
        if let Some(n) = normalize_tracked_path(p) {
            modified.move_to_back(n);
        }
    }
    for p in delta.read {
        if let Some(n) = normalize_tracked_path(p)
            && !modified.contains(&n)
        {
            read.move_to_back(n);
        }
    }
    for m in &modified.items {
        read.remove(m);
    }

    TaskCompactedFileSet {
        modified: modified.into_tail_vec(MAX_COMPACTED_MODIFIED_FILES),
        read: read.into_tail_vec(MAX_COMPACTED_READ_FILES),
    }
}

/// Returns the task working-set file map in O(1) whenever `task.compacted_files` is already
/// incrementally maintained on `task.json`; falls back to a bounded trace scan only for legacy
/// tasks whose `compacted_files` was never populated.
pub fn resolve_working_set_file_ops(
    project_root: &Path,
    task_id: &str,
    persisted: Option<&TaskCompactedFileSet>,
) -> TaskCompactedFileSet {
    if let Some(prev) = persisted {
        return merge_compacted_file_ops(Some(prev), CompactedFileOpsDelta::default());
    }
    extract_trace_file_ops(project_root, task_id, None)
}

/// Deterministically extracts modified and read file paths from recent task trace JSONL files
/// (bounded legacy fallback when incremental `task.compacted_files` is absent).
pub fn extract_trace_file_ops(
    project_root: &Path,
    task_id: &str,
    previous: Option<&TaskCompactedFileSet>,
) -> TaskCompactedFileSet {
    let mut modified = OrderedStringSet::default();
    let mut read = OrderedStringSet::default();

    if let Some(prev) = previous {
        for p in &prev.modified {
            if let Some(n) = normalize_tracked_path(p) {
                modified.insert(n);
            }
        }
        for p in &prev.read {
            if let Some(n) = normalize_tracked_path(p) {
                read.insert(n);
            }
        }
    }

    if let Ok(runs_dir) = task_runs_dir(project_root, task_id)
        && runs_dir.exists()
        && let Ok(entries) = fs::read_dir(&runs_dir)
    {
        let mut files: Vec<String> = entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| name.ends_with(".events.jsonl"))
            .collect();
        files.sort();
        let start = files.len().saturating_sub(4);
        for name in &files[start..] {
            let full = runs_dir.join(name);
            let Ok(meta) = fs::metadata(&full) else {
                continue;
            };
            if meta.len() > 512 * 1024 {
                continue;
            }
            let Ok(content) = fs::read_to_string(&full) else {
                continue;
            };
            for line in content.split('\n') {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<RunTraceEvent>(trimmed) else {
                    continue;
                };
                let (category, files_touched) = match &ev.payload {
                    RunTraceEventPayload::ToolStart {
                        category,
                        files_touched,
                        ..
                    }
                    | RunTraceEventPayload::ToolEnd {
                        category,
                        files_touched,
                        ..
                    } => (*category, files_touched.as_deref()),
                    _ => continue,
                };
                let Some(touched) = files_touched else {
                    continue;
                };
                for raw in touched {
                    let Some(norm) = normalize_tracked_path(raw) else {
                        continue;
                    };
                    match category {
                        RunToolCategory::Write => modified.insert(norm),
                        RunToolCategory::Read => read.insert(norm),
                        _ => {}
                    }
                }
            }
        }
    }

    // Modified files take precedence over read-only list.
    for m in &modified.items {
        read.remove(m);
    }

    TaskCompactedFileSet {
        modified: modified.into_tail_vec(MAX_COMPACTED_MODIFIED_FILES),
        read: read.into_tail_vec(MAX_COMPACTED_READ_FILES),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExternalCodeChangeReport {
    pub changed: bool,
    pub files: Vec<String>,
}

fn is_hex_oid(value: &str) -> bool {
    let len = value.len();
    (7..=64).contains(&len) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Detects whether the worktree changed outside the resumed session since its last synced turn
/// (e.g. another model edited files, user made manual edits, WIP rollback, or main sync).
pub async fn detect_external_code_changes(
    code_root: &Path,
    cursor: Option<&ProviderSessionCursor>,
    insp: &TaskWorktreeInspection,
) -> ExternalCodeChangeReport {
    let Some(cursor) = cursor else {
        return ExternalCodeChangeReport::default();
    };
    let (Some(last_hash), Some(cur_hash)) = (
        cursor.last_synced_code_tree_hash.as_deref(),
        insp.code_tree_hash.as_deref(),
    ) else {
        return ExternalCodeChangeReport::default();
    };
    if last_hash == cur_hash {
        return ExternalCodeChangeReport::default();
    }

    let fallback_files: Vec<String> = insp
        .changed_files
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .take(MAX_MODIFIED_FILES_LISTED)
        .cloned()
        .collect();
    let Some(last_head) = cursor.last_synced_head.as_deref() else {
        return ExternalCodeChangeReport {
            changed: true,
            files: fallback_files,
        };
    };
    if !insp.is_git_repo {
        return ExternalCodeChangeReport {
            changed: true,
            files: fallback_files,
        };
    }

    let commit_spec = format!("{last_head}^{{commit}}");
    let valid_commit = exec_git_default(code_root, &["cat-file", "-e", &commit_spec]).await;
    if !matches!(valid_commit, Ok(ref res) if res.code == 0) {
        return ExternalCodeChangeReport {
            changed: true,
            files: fallback_files,
        };
    }

    // Compare last synced snapshot commit against current ephemeral working-tree snapshot so
    // a single manual edit in a dirty worktree reports ONLY that file rather than every file
    // modified in prior turns.
    let current_snapshot =
        capture_working_tree_tree_oid(code_root, "HEAD", CaptureWorkingTreeOptions::default())
            .await
            .ok();
    let valid_snapshot = current_snapshot.as_deref().filter(|s| is_hex_oid(s));

    let mut diff_args: Vec<&str> = vec!["diff", "--name-status", last_head];
    if let Some(snap) = valid_snapshot {
        diff_args.push(snap);
    }
    diff_args.push("--");
    diff_args.push(".");
    diff_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    diff_args.push(":(exclude)node_modules");

    let diff_res = exec_git_default(code_root, &diff_args).await;
    let untracked_res = if valid_snapshot.is_some() {
        None
    } else {
        Some(exec_git_default(code_root, &["ls-files", "--others", "--exclude-standard"]).await)
    };

    let mut items: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Ok(res) = diff_res
        && res.code == 0
    {
        for raw_line in split_crlf_lines(&res.stdout_lossy()) {
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.split('\t').collect();
            let status = parts
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("M");
            let file_path = if parts.len() >= 3 {
                format!("{} -> {}", parts[1], parts[2])
            } else {
                parts.get(1).copied().unwrap_or("").to_string()
            };
            if file_path.is_empty() || !seen.insert(file_path.clone()) {
                continue;
            }
            items.push(format!("{status} {file_path}"));
            if items.len() >= MAX_MODIFIED_FILES_LISTED {
                break;
            }
        }
    }

    if let Some(Ok(res)) = untracked_res
        && res.code == 0
        && items.len() < MAX_MODIFIED_FILES_LISTED
    {
        for raw_line in split_crlf_lines(&res.stdout_lossy()) {
            let file_path = raw_line.trim();
            if file_path.is_empty() || !seen.insert(file_path.to_string()) {
                continue;
            }
            items.push(format!("? {file_path}"));
            if items.len() >= MAX_MODIFIED_FILES_LISTED {
                break;
            }
        }
    }

    ExternalCodeChangeReport {
        changed: true,
        files: if !items.is_empty() {
            items
        } else {
            fallback_files
        },
    }
}

pub fn build_promotion_brief(task: &TaskState) -> String {
    let non_compact: Vec<&TaskMessage> = task
        .messages
        .iter()
        .filter(|m| {
            m.delegation.is_none()
                && m.consultation.is_none()
                && m.slash_command != Some(SlashCommandKind::Compact)
        })
        .collect();
    let FoldedInfraFailuresResult { filtered, .. } =
        fold_noisy_infra_failures_for_digest_refs(&non_compact, &task.runs);

    let mut sections: Vec<String> = Vec::new();
    if let Some(summary) = task.compacted_summary.as_deref().map(str::trim)
        && !summary.is_empty()
    {
        let clipped = clip_head_tail_utf8(summary, 2400, 600, false);
        sections.push(format!("#### Prior Summary\n{}", clipped.text));
    }
    let orig = filtered
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));
    if let Some(orig_msg) = orig {
        let clipped = clip_head_tail_utf8(orig_msg.text.trim(), 1200, 400, false);
        sections.push(format!("#### Original Discussion Topic\n{}", clipped.text));
    }
    let remaining: Vec<&TaskMessage> = match orig {
        Some(orig_msg) => filtered
            .iter()
            .copied()
            .filter(|m| m.id != orig_msg.id)
            .collect(),
        None => filtered,
    };
    let recent_start = remaining.len().saturating_sub(8);
    let recent = &remaining[recent_start..];
    if !recent.is_empty() {
        let digested = digest_messages_fairly_with_metrics_refs(recent, 4800, true);
        if !digested.text.trim().is_empty() {
            sections.push(format!("#### Key Discussion Highlights\n{}", digested.text));
        }
    }
    let combined = sections.join("\n\n");
    let source = if combined.trim().is_empty() {
        "（前期讨论已归档至 handoff.md）"
    } else {
        combined.trim()
    };
    clip_head_tail_utf8(source, 5200, 800, false).text
}

#[derive(Debug, Clone, Default)]
pub struct UpstreamBaseDriftReport {
    pub base_branch: String,
    pub behind_commits: u64,
    pub changed_files: Vec<String>,
    /// Current base branch tip commit hash for fifth-watermark deduplication on native_resume.
    pub current_base_branch_head: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct WorkspaceSignalSummary {
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub diff_stats: Option<TaskDiffStats>,
    pub changed_files: Option<Vec<String>>,
    pub code_tree_hash: Option<String>,
    pub behind_commits: Option<u64>,
    pub current_base_branch_head: Option<String>,
    pub upstream_changed_files: Option<Vec<String>>,
    pub dirty: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct BuildTaskHandoffBriefInput<'a> {
    pub project_root: &'a Path,
    pub task: &'a TaskState,
    pub goal: Option<&'a str>,
    pub workspace: Option<&'a WorkspaceSignalSummary>,
}

/// Deterministic, zero-LLM 1-page task handoff brief (~4-6KB cap) used to seed a
/// forked 0%-context task with 4 crisp sections:
/// 1. Goal & Next Step
/// 2. Current State & Modified Files
/// 3. Key Decisions & Recent Turns
/// 4. Source Provenance & Pointers
pub fn build_task_handoff_brief(input: &BuildTaskHandoffBriefInput<'_>) -> String {
    let project_root = input.project_root;
    let task = input.task;
    let non_compact: Vec<&TaskMessage> = task
        .messages
        .iter()
        .filter(|m| {
            m.delegation.is_none()
                && m.consultation.is_none()
                && m.slash_command != Some(SlashCommandKind::Compact)
        })
        .collect();
    let FoldedInfraFailuresResult {
        filtered,
        folded_count,
    } = fold_noisy_infra_failures_for_digest_refs(&non_compact, &task.runs);
    let original = filtered
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));

    // 1. Goal & Next Step
    let mut goal_lines: Vec<String> = Vec::new();
    if let Some(trimmed_goal) = input.goal.map(str::trim).filter(|s| !s.is_empty()) {
        let sanitized = sanitize_output(trimmed_goal, usize::MAX).text;
        let clipped = clip_head_tail_utf8(&sanitized, 700, 150, true);
        goal_lines.push(format!("- **Next Step / Handoff Goal**: {}", clipped.text));
    }
    if let Some(orig) = original {
        let sanitized = sanitize_output(orig.text.trim(), usize::MAX).text;
        let clipped = clip_head_tail_utf8(&sanitized, 650, 150, true);
        goal_lines.push(format!("- **Original Task Request**: {}", clipped.text));
    }
    let clarifications: Vec<&TaskMessage> = filtered
        .iter()
        .copied()
        .filter(|m| {
            is_original_user_request(m)
                && original.is_none_or(|orig| m.id != orig.id)
                && !is_generated_review_fix_prompt(&m.text)
                && !is_generated_check_fix_prompt(&m.text)
        })
        .collect();
    let clar_start = clarifications.len().saturating_sub(2);
    for c in &clarifications[clar_start..] {
        let sanitized = sanitize_output(c.text.trim(), usize::MAX).text;
        let clipped = clip_head_tail_utf8(&sanitized, 320, 80, true);
        goal_lines.push(format!("- **Recent Clarification**: {}", clipped.text));
    }
    if goal_lines.is_empty() {
        goal_lines.push(format!(
            "- Continue work handed off from `{}` (`{}`).",
            task.title, task.id
        ));
    }

    // 2. Current State & Modified Files
    let mut state_lines: Vec<String> = Vec::new();
    let branch = input
        .workspace
        .and_then(|w| w.branch.as_deref())
        .or(task.worktree.branch.as_deref());
    let base_branch = input
        .workspace
        .and_then(|w| w.base_branch.as_deref())
        .or(task.worktree.base_branch.as_deref());
    let diff_stats = input.workspace.and_then(|w| w.diff_stats);
    let stat_str = match diff_stats {
        Some(ds) if ds.files_changed > 0 || ds.additions > 0 || ds.deletions > 0 => {
            format!(
                "{} file(s), +{} -{}",
                ds.files_changed, ds.additions, ds.deletions
            )
        }
        _ => "no diff against base".to_string(),
    };
    if let Some(br) = branch {
        let base_suffix = base_branch
            .map(|b| format!(" -> `{b}`"))
            .unwrap_or_default();
        let dirty_suffix = if input.workspace.and_then(|w| w.dirty) == Some(true) {
            ", uncommitted edits present"
        } else {
            ""
        };
        state_lines.push(format!(
            "- **Source Branch**: `{br}`{base_suffix} ({stat_str}{dirty_suffix})"
        ));
    } else {
        let ws_kind = if task.worktree.enabled {
            "worktree"
        } else {
            "non-worktree / general"
        };
        state_lines.push(format!("- **Workspace**: {ws_kind} ({stat_str})"));
    }

    let working_set =
        resolve_working_set_file_ops(project_root, &task.id, task.compacted_files.as_ref());
    let mut modified_set = OrderedStringSet::default();
    if let Some(files) = input.workspace.and_then(|w| w.changed_files.as_deref()) {
        for f in files {
            if let Some(norm) = normalize_tracked_path(f) {
                modified_set.insert(norm);
            }
        }
    }
    for f in &working_set.modified {
        modified_set.insert(f.clone());
    }
    let modified_files = modified_set.into_vec();
    let modified_lookup: HashSet<&str> = modified_files.iter().map(String::as_str).collect();
    if !modified_files.is_empty() {
        let shown_len = modified_files.len().min(MAX_MODIFIED_FILES_LISTED);
        let shown: Vec<String> = modified_files[..shown_len]
            .iter()
            .map(|f| format!("`{f}`"))
            .collect();
        let suffix = if modified_files.len() > shown_len {
            format!(" (+{} more)", modified_files.len() - shown_len)
        } else {
            String::new()
        };
        state_lines.push(format!(
            "- **Modified Files**: {}{suffix}",
            shown.join(", ")
        ));
    }
    let explored_files: Vec<&String> = working_set
        .read
        .iter()
        .filter(|f| !modified_lookup.contains(f.as_str()))
        .take(12)
        .collect();
    if !explored_files.is_empty() {
        let listed: Vec<String> = explored_files.iter().map(|f| format!("`{f}`")).collect();
        state_lines.push(format!("- **Explored Files**: {}", listed.join(", ")));
    }

    if let Some(checks) = &task.latest_checks
        && !checks.results.is_empty()
    {
        let failed: Vec<&str> = checks
            .results
            .iter()
            .filter(|r| !r.passed && r.skipped != Some(true))
            .map(|r| r.name.as_str())
            .collect();
        if !failed.is_empty() {
            let shown = &failed[..failed.len().min(4)];
            state_lines.push(format!("- **Checks**: FAILED ({})", shown.join(", ")));
        } else if checks.all_passed {
            state_lines.push(format!(
                "- **Checks**: passed ({} command(s))",
                checks.results.len()
            ));
        }
    }
    if let Some(review) = &task.latest_review {
        let open_findings: Vec<_> = review
            .findings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
            .collect();
        let finding_summary = if !open_findings.is_empty() {
            let listed: Vec<String> = open_findings
                .iter()
                .take(4)
                .map(|f| format!("[{}] {}", severity_wire_str(f.severity), f.title))
                .collect();
            format!(" — {}", listed.join("; "))
        } else {
            format!(" — {}", slice_chars_head(&review.summary, 160))
        };
        state_lines.push(format!(
            "- **Latest Review**: {}{finding_summary}",
            verdict_wire_str(review.verdict)
        ));
    }

    // 3. Key Decisions & Recent Turns
    let mut decision_parts: Vec<String> = Vec::new();
    if let Some(summary) = task.compacted_summary.as_deref().map(str::trim)
        && !summary.is_empty()
    {
        let sanitized = sanitize_output(summary, usize::MAX).text;
        let clipped = clip_head_tail_utf8(&sanitized, 850, 200, true);
        decision_parts.push(format!("### Prior Summary\n{}", clipped.text));
    }
    let post_compaction =
        slice_messages_after_compaction_refs(&filtered, task.compacted_up_to_message_id.as_deref());
    let recent_pool: Vec<&TaskMessage> = match original {
        Some(orig) => post_compaction
            .into_iter()
            .filter(|m| m.id != orig.id)
            .collect(),
        None => post_compaction,
    };
    let recent_start = recent_pool.len().saturating_sub(6);
    let recent_candidates = &recent_pool[recent_start..];
    if !recent_candidates.is_empty() {
        let digested = digest_messages_fairly_with_metrics_refs(recent_candidates, 1_800, true);
        if !digested.text.trim().is_empty() {
            decision_parts.push(digested.text.trim().to_string());
        }
    }
    if folded_count > 0 {
        decision_parts.push(format!(
            "_{folded_count} transient infra/rate-limit failure turn(s) omitted._"
        ));
    }
    if decision_parts.is_empty() {
        decision_parts.push("_No prior conversation turns recorded yet._".to_string());
    }

    // 4. Source Provenance & Pointers
    let source_plan_path = task_plan_path(project_root, &task.id)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let source_plan = read_task_plan_markdown(project_root, &task.id)
        .ok()
        .flatten();
    let source_handoff_path = task_handoff_path(project_root, &task.id)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut provenance_lines: Vec<String> = vec![format!(
        "- **Source Task**: `{}` (`{}`)",
        task.title, task.id
    )];
    if let Some(br) = branch {
        provenance_lines.push(format!("- **Source Branch**: `{br}`"));
    }
    provenance_lines.push(format!(
        "- **Source Handoff Archive**: `{source_handoff_path}`"
    ));
    if let Some(plan_md) = source_plan.as_deref()
        && !plan_md.trim().is_empty()
    {
        provenance_lines.push(format!("- **Source Plan**: `{source_plan_path}`"));
        let outline = extract_plan_outline(plan_md, Some(320));
        if !outline.is_empty() {
            let single_line: String = outline
                .split('\n')
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            provenance_lines.push(format!("  - Outline: {single_line}"));
        }
    }

    let raw_markdown = [
        format!("## 1. Goal & Next Step\n{}", goal_lines.join("\n")),
        format!(
            "## 2. Current State & Modified Files\n{}",
            state_lines.join("\n")
        ),
        format!(
            "## 3. Key Decisions & Recent Turns\n{}",
            decision_parts.join("\n\n")
        ),
        format!(
            "## 4. Source Provenance & Pointers\n{}",
            provenance_lines.join("\n")
        ),
    ]
    .join("\n\n");

    let sanitized = sanitize_output(&raw_markdown, usize::MAX).text;
    if sanitized.len() <= TASK_HANDOFF_BRIEF_MAX_BYTES {
        return sanitized;
    }
    clip_head_tail_utf8(&sanitized, TASK_HANDOFF_BRIEF_MAX_BYTES - 900, 820, true).text
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactBuildResult {
    pub summary: String,
    pub compacted_up_to_message_id: Option<String>,
    pub compacted_files: TaskCompactedFileSet,
}

#[derive(Debug, Clone)]
pub struct BuildDeterministicCompactionInput<'a> {
    pub project_root: &'a Path,
    pub task: &'a TaskState,
    pub focus: Option<&'a str>,
    pub changed_files: Option<&'a [String]>,
}

/// Deterministic, zero-LLM `/compact [focus]` generator:
/// - Preserves original request anchor & user focus
/// - Carries forward modified/read file lists across compactions
/// - Uses max-min-fair allocation over post-previous-compaction messages
pub fn build_deterministic_compaction(
    input: &BuildDeterministicCompactionInput<'_>,
) -> CompactBuildResult {
    let project_root = input.project_root;
    let task = input.task;
    let extracted =
        resolve_working_set_file_ops(project_root, &task.id, task.compacted_files.as_ref());
    let mut modified_set = OrderedStringSet::default();
    for f in &extracted.modified {
        modified_set.insert(f.clone());
    }
    if let Some(changed) = input.changed_files {
        for f in changed {
            if let Some(n) = normalize_tracked_path(f) {
                modified_set.insert(n);
            }
        }
    }
    let modified_vec = modified_set.into_tail_vec(MAX_COMPACTED_MODIFIED_FILES);
    let modified_lookup: HashSet<&str> = modified_vec.iter().map(String::as_str).collect();
    let read_filtered: Vec<String> = extracted
        .read
        .into_iter()
        .filter(|p| !modified_lookup.contains(p.as_str()))
        .collect();
    let read_start = read_filtered.len().saturating_sub(MAX_COMPACTED_READ_FILES);
    let compacted_files = TaskCompactedFileSet {
        modified: modified_vec,
        read: read_filtered[read_start..].to_vec(),
    };

    // Messages eligible to be folded (exclude the trailing /compact command message itself if already appended).
    let non_compact_messages: Vec<&TaskMessage> = task
        .messages
        .iter()
        .filter(|m| {
            m.delegation.is_none()
                && m.consultation.is_none()
                && m.slash_command != Some(SlashCommandKind::Compact)
        })
        .collect();
    let latest_msg = non_compact_messages
        .last()
        .copied()
        .or_else(|| task.messages.last());
    let new_since_prev = slice_messages_after_compaction_refs(
        &non_compact_messages,
        task.compacted_up_to_message_id.as_deref(),
    );

    let mut sections: Vec<String> = Vec::new();
    if let Some(focus) = input.focus.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(format!("### Focus\n{}", slice_chars_head(focus, 600)));
    }

    let requirements = recent_requirements_refs(&non_compact_messages, None, Some(2), Some(750));
    if !requirements.is_empty() {
        sections.push(requirements);
    }
    let original = non_compact_messages
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));
    if let Some(orig) = original {
        let clipped = clip_head_tail_utf8(orig.text.trim(), 900, 400, false);
        sections.push(format!("### Goal Anchor\n{}", clipped.text));
    }

    if !compacted_files.modified.is_empty() {
        let listed: Vec<String> = compacted_files
            .modified
            .iter()
            .take(40)
            .map(|f| format!("- `{f}`"))
            .collect();
        sections.push(format!(
            "### Modified Files ({})\n{}",
            compacted_files.modified.len(),
            listed.join("\n")
        ));
    }
    if !compacted_files.read.is_empty() {
        let listed: Vec<String> = compacted_files
            .read
            .iter()
            .take(20)
            .map(|f| format!("- `{f}`"))
            .collect();
        sections.push(format!(
            "### Key Read Files ({})\n{}",
            compacted_files.read.len(),
            listed.join("\n")
        ));
    }

    if let Some(checks) = &task.latest_checks {
        let check_summary: Vec<String> = checks
            .results
            .iter()
            .map(|r| {
                let status = if r.skipped == Some(true) {
                    "skipped".to_string()
                } else if r.passed {
                    "passed".to_string()
                } else {
                    match r.exit_code {
                        Some(code) => format!("failed (exit {code})"),
                        None => "failed (exit ?)".to_string(),
                    }
                };
                format!("- {}: {status}", r.name)
            })
            .collect();
        if !check_summary.is_empty() {
            sections.push(format!("### Latest Checks\n{}", check_summary.join("\n")));
        }
    }

    if let Some(review) = &task.latest_review {
        let mut rev_lines = vec![format!(
            "- Verdict: {} — {}",
            verdict_wire_str(review.verdict),
            review.summary
        )];
        for f in review
            .findings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|item| item.disposition != Some(ReviewFindingDisposition::Waived))
            .take(8)
        {
            rev_lines.push(format!(
                "  - [{}] {}",
                severity_wire_str(f.severity),
                f.title
            ));
        }
        sections.push(format!("### Latest Review\n{}", rev_lines.join("\n")));
    }

    let fixed_len = char_len(&sections.join("\n\n"));
    let prev_summary_budget = if task.compacted_summary.is_some() {
        1_200.min(400.max(COMPACT_SUMMARY_BUDGET_CHARS.saturating_sub(fixed_len)))
    } else {
        0
    };
    if let Some(prev_summary) = task.compacted_summary.as_deref()
        && prev_summary_budget > 200
    {
        let head = ((prev_summary_budget as f64) * 0.7).floor() as usize;
        let tail = ((prev_summary_budget as f64) * 0.3).floor() as usize;
        let clipped = clip_head_tail_utf8(prev_summary, head, tail, false);
        sections.push(format!("### Earlier Compacted Notes\n{}", clipped.text));
    }

    let digest_budget =
        600.max(COMPACT_SUMMARY_BUDGET_CHARS.saturating_sub(char_len(&sections.join("\n\n"))));
    let messages_to_digest: Vec<&TaskMessage> = match original {
        Some(orig) => new_since_prev
            .into_iter()
            .filter(|m| m.id != orig.id)
            .collect(),
        None => new_since_prev,
    };
    if !messages_to_digest.is_empty() {
        let digested =
            digest_messages_fairly_with_metrics_refs(&messages_to_digest, digest_budget, false);
        sections.push(format!(
            "### Digested Turns ({})\n{}",
            messages_to_digest.len(),
            digested.text
        ));
    }

    sections.push(format!(
        "_Compacted {} messages at {}._",
        task.messages.len(),
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    ));
    let sanitized = sanitize_output(&sections.join("\n\n"), usize::MAX).text;
    let summary = clip_head_tail_utf8(&sanitized, COMPACT_SUMMARY_BUDGET_CHARS, 800, true).text;

    CompactBuildResult {
        summary,
        compacted_up_to_message_id: latest_msg
            .map(|m| m.id.clone())
            .or_else(|| task.compacted_up_to_message_id.clone()),
        compacted_files,
    }
}

pub fn format_workspace_status_section(
    project_root: &Path,
    task: &TaskState,
    workspace: Option<&WorkspaceSignalSummary>,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    let branch = workspace
        .and_then(|w| w.branch.as_deref())
        .or(task.worktree.branch.as_deref());
    let base_branch = workspace
        .and_then(|w| w.base_branch.as_deref())
        .or(task.worktree.base_branch.as_deref());
    let changed_files = workspace
        .and_then(|w| w.changed_files.as_deref())
        .unwrap_or(&[]);
    let diff_stats = workspace.and_then(|w| w.diff_stats);

    let branch_mode = task
        .worktree
        .branch_mode
        .unwrap_or(if task.worktree.enabled {
            TaskBranchMode::Spawn
        } else {
            TaskBranchMode::MainDir
        });
    let stat_part = match diff_stats {
        Some(ds) if ds.files_changed > 0 || ds.additions > 0 || ds.deletions > 0 => {
            format!(
                " ({} files, +{} -{})",
                ds.files_changed, ds.additions, ds.deletions
            )
        }
        _ => String::new(),
    };

    if branch_mode == TaskBranchMode::Attach
        && let Some(br) = branch
    {
        let upstream_part = base_branch
            .map(|b| format!("; upstream target: `{b}`"))
            .unwrap_or_default();
        lines.push(format!(
            "- Branch: `{br}` (continuing existing branch in isolated worktree{upstream_part}){stat_part} — preserve existing commit history prior to session start"
        ));
    } else if branch_mode == TaskBranchMode::MainDir {
        let br_part = branch
            .map(|b| format!(" on branch `{b}`"))
            .unwrap_or_default();
        lines.push(format!(
            "- Workspace: main project directory{br_part} (shared working tree){stat_part}"
        ));
    } else if let Some(br) = branch {
        let base_part = base_branch
            .map(|b| format!(" -> `{b}`"))
            .unwrap_or_default();
        lines.push(format!(
            "- Branch: `{br}`{base_part} (isolated worktree){stat_part}"
        ));
    }

    if let Some(behind) = workspace.and_then(|w| w.behind_commits)
        && behind > 0
    {
        let all_upstream = workspace
            .and_then(|w| w.upstream_changed_files.as_deref())
            .unwrap_or(&[]);
        let shown_len = all_upstream.len().min(12);
        let file_part = if shown_len > 0 {
            let listed: Vec<String> = all_upstream[..shown_len]
                .iter()
                .map(|f| format!("`{f}`"))
                .collect();
            let extra = if all_upstream.len() > shown_len {
                format!(" (+{} more)", all_upstream.len() - shown_len)
            } else {
                String::new()
            };
            format!(" — changed files: {}{extra}", listed.join(", "))
        } else {
            String::new()
        };
        let base_name = base_branch.filter(|s| !s.is_empty()).unwrap_or("main");
        lines.push(format!(
            "- Upstream base `{base_name}` advanced by {behind} commit(s) (not yet synced into this worktree){file_part}"
        ));
    }

    if !changed_files.is_empty() {
        let shown_len = changed_files.len().min(MAX_MODIFIED_FILES_LISTED);
        let listed: Vec<String> = changed_files[..shown_len]
            .iter()
            .map(|f| format!("`{f}`"))
            .collect();
        let suffix = if changed_files.len() > shown_len {
            format!(" (+{} more)", changed_files.len() - shown_len)
        } else {
            String::new()
        };
        lines.push(format!("- Modified files: {}{suffix}", listed.join(", ")));
    }

    if task.worktree.enabled
        && task.worktree.setup_status == Some(mgs_protocol::TaskWorktreeSetupStatus::Failed)
    {
        let err_preview = task
            .worktree
            .setup_error
            .as_deref()
            .map(|s| {
                let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
                slice_chars_head(&collapsed, 200).to_string()
            })
            .filter(|s| !s.is_empty());
        let err_part = err_preview.map(|e| format!(": {e}")).unwrap_or_default();
        lines.push(format!(
            "- Worktree setupScript failed{err_part} (project dependencies may need manual installation)"
        ));
    }

    if let Some(checks) = &task.latest_checks
        && !checks.results.is_empty()
    {
        let checks_tree_stale = workspace
            .and_then(|w| w.code_tree_hash.as_deref())
            .is_some_and(|h| checks.code_tree_hash.as_deref() != Some(h));
        let checks_base_drifted = workspace
            .and_then(|w| w.current_base_branch_head.as_deref())
            .zip(checks.base_branch_head.as_deref())
            .is_some_and(|(cur, recorded)| cur != recorded);
        let stale_tag = if checks_tree_stale {
            " (stale)"
        } else if checks_base_drifted {
            " (stale: base branch advanced)"
        } else {
            ""
        };
        let failed: Vec<_> = checks
            .results
            .iter()
            .filter(|r| !r.passed && r.skipped != Some(true))
            .collect();
        if !failed.is_empty() {
            let checks_dir = task_checks_dir(project_root, &task.id).unwrap_or_default();
            let fail_desc: Vec<String> = failed
                .iter()
                .take(6)
                .map(|r| {
                    let base_name = Path::new(&r.log_path)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| r.log_path.clone());
                    let log_full = checks_dir.join(base_name);
                    format!("`{}` (log: `{}`)", r.name, log_full.display())
                })
                .collect();
            lines.push(format!(
                "- Latest checks{stale_tag}: FAILED — {}",
                fail_desc.join(", ")
            ));
        } else if checks.all_passed && checks.partial == Some(true) {
            let verified_count = checks
                .results
                .iter()
                .filter(|r| r.passed && r.skipped != Some(true))
                .count();
            let total_applicable = checks.applicable_count.unwrap_or(verified_count as u64);
            lines.push(format!(
                "- Latest checks{stale_tag}: partially verified ({verified_count}/{total_applicable} applicable commands)"
            ));
        } else if checks.all_passed {
            lines.push(format!(
                "- Latest checks{stale_tag}: all passed ({} commands)",
                checks.results.len()
            ));
        }
    }

    if let Some(review) = &task.latest_review
        && matches!(
            review.verdict,
            ReviewVerdict::Block | ReviewVerdict::Concern
        )
    {
        let tree_stale = workspace
            .and_then(|w| w.code_tree_hash.as_deref())
            .zip(review.reviewed_code_tree_hash.as_deref())
            .is_some_and(|(cur, rev)| cur != rev);
        let base_stale = workspace
            .and_then(|w| w.current_base_branch_head.as_deref())
            .zip(review.reviewed_base_branch_head.as_deref())
            .is_some_and(|(cur, rev)| cur != rev);
        if !tree_stale && !base_stale {
            let open_findings: Vec<_> = review
                .findings
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
                .collect();
            let titles: Vec<String> = open_findings
                .iter()
                .take(6)
                .map(|f| format!("[{}] {}", severity_wire_str(f.severity), f.title))
                .collect();
            let detail_part = if !titles.is_empty() {
                format!(" — {}", titles.join("; "))
            } else {
                format!(" — {}", review.summary)
            };
            lines.push(format!(
                "- Latest review: **{}**{detail_part}",
                verdict_wire_str(review.verdict)
            ));
        }
    }

    if lines.is_empty() {
        return String::new();
    }
    format!("### Workspace & Verification Status\n{}", lines.join("\n"))
}

fn extract_compaction_focus(compacted_summary: Option<&str>) -> Option<String> {
    let raw = compacted_summary?.trim();
    if raw.is_empty() {
        return None;
    }
    let marker = "### Focus";
    let start_pos = if raw.starts_with(marker) {
        marker.len()
    } else {
        let needle = "\n### Focus";
        let idx = raw.find(needle)?;
        idx + needle.len()
    };
    let rest = &raw[start_pos..];
    let nl = rest.find('\n')?;
    if !rest[..nl].trim().is_empty() {
        return None;
    }
    let after_newline = &rest[nl + 1..];
    let end_idx = [
        after_newline.find("\n\n### "),
        after_newline.find("\n\n_Compacted "),
    ]
    .into_iter()
    .flatten()
    .min()
    .unwrap_or(after_newline.len());
    let focus = after_newline[..end_idx].trim();
    if focus.is_empty() {
        None
    } else {
        Some(slice_chars_head(focus, 600).to_string())
    }
}

fn strip_leading_h3_line(section: &str) -> &str {
    if section.starts_with("### ")
        && let Some(nl) = section.find('\n')
    {
        return section[nl + 1..].trim();
    }
    section.trim()
}

#[derive(Debug, Clone)]
pub struct BuildLivingHandoffInput<'a> {
    pub project_root: &'a Path,
    pub task: &'a TaskState,
    pub workspace: Option<&'a WorkspaceSignalSummary>,
    pub recent_commit_subjects: Option<&'a [String]>,
    pub recent_commands: Option<&'a [RecentCommandOutcome]>,
}

/// Deterministically builds the living `.mangosteen/tasks/<id>/handoff.md` archive
/// in 4 concise, human-readable sections (target <= 12KB, hard cap <= 16KB),
/// readable on demand by any newly launched agent session.
/// Note: `LIVING_HANDOFF_MAX_BYTES` (48KB) and `MAX_HANDOFF_BYTES` (128KB) remain unchanged
/// so legacy oversized `handoff.md` files on disk continue loading without validation errors.
pub fn build_living_handoff_markdown(input: &BuildLivingHandoffInput<'_>) -> String {
    let project_root = input.project_root;
    let task = input.task;
    let plan_file = task_plan_path(project_root, &task.id)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let plan_content = read_task_plan_markdown(project_root, &task.id)
        .ok()
        .flatten();
    let non_compact_messages: Vec<&TaskMessage> = task
        .messages
        .iter()
        .filter(|m| {
            m.delegation.is_none()
                && m.consultation.is_none()
                && m.slash_command != Some(SlashCommandKind::Compact)
        })
        .collect();
    let original = non_compact_messages
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));

    // 1. 目标与关键决策 (original request + latest user clarifications/constraints + plan.md outline/pointer)
    let mut goal_parts: Vec<String> = Vec::new();
    if let Some(orig) = original {
        let clipped = clip_head_tail_utf8(orig.text.trim(), 1_600, 600, false);
        goal_parts.push(format!("### 原始需求\n{}", clipped.text));
    }
    let requirements = recent_requirements_refs(
        &non_compact_messages,
        task.compacted_up_to_message_id.as_deref(),
        Some(4),
        Some(900),
    );
    if !requirements.is_empty() {
        let req_body = strip_leading_h3_line(&requirements);
        if !req_body.is_empty() {
            goal_parts.push(format!("### 近期澄清与约束\n{req_body}"));
        }
    }
    if let Some(plan_md) = plan_content.as_deref()
        && !plan_md.trim().is_empty()
    {
        goal_parts.push(format!(
            "### 技术方案指针\n- File: `{plan_file}`\n{}",
            extract_plan_outline(plan_md, Some(600))
        ));
    }
    let section1 = format!(
        "## 1. 目标与关键决策\n{}",
        if !goal_parts.is_empty() {
            goal_parts.join("\n\n")
        } else {
            "_暂无任务目标记录。_".to_string()
        }
    );

    // 2. 工作区状态 (branch, diff stats, modified files, recent commits, check/review summary)
    let mut workspace_parts: Vec<String> = Vec::new();
    let ws_section = format_workspace_status_section(project_root, task, input.workspace);
    if !ws_section.is_empty() {
        let ws_body = strip_leading_h3_line(&ws_section);
        if !ws_body.is_empty() {
            workspace_parts.push(ws_body.to_string());
        }
    }
    if let Some(commits) = input.recent_commit_subjects
        && !commits.is_empty()
    {
        let listed: Vec<String> = commits.iter().take(8).map(|s| format!("- {s}")).collect();
        workspace_parts.push(format!("### 近期提交\n{}", listed.join("\n")));
    }
    let section2 = format!(
        "## 2. 工作区状态\n{}",
        if !workspace_parts.is_empty() {
            workspace_parts.join("\n\n")
        } else {
            "_当前无工作区变更记录。_".to_string()
        }
    );

    // 4. 待处理事项与下一步 (failing checks with log paths, open review findings, compaction focus)
    // Computed before Section 3 so the dynamic digest budget respects the 12KB target accurately.
    let mut open_items: Vec<String> = Vec::new();
    if let Some(checks) = &task.latest_checks
        && !checks.results.is_empty()
    {
        let failed: Vec<_> = checks
            .results
            .iter()
            .filter(|r| !r.passed && r.skipped != Some(true))
            .collect();
        if !failed.is_empty() {
            let checks_tree_stale = input
                .workspace
                .and_then(|w| w.code_tree_hash.as_deref())
                .is_some_and(|h| checks.code_tree_hash.as_deref() != Some(h));
            let checks_base_drifted = input
                .workspace
                .and_then(|w| w.current_base_branch_head.as_deref())
                .zip(checks.base_branch_head.as_deref())
                .is_some_and(|(cur, recorded)| cur != recorded);
            let stale_tag = if checks_tree_stale {
                " (stale)"
            } else if checks_base_drifted {
                " (stale: base branch advanced)"
            } else {
                ""
            };
            let checks_dir = task_checks_dir(project_root, &task.id).unwrap_or_default();
            for r in failed.iter().take(6) {
                let base_name = Path::new(&r.log_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| r.log_path.clone());
                let log_full = checks_dir.join(base_name);
                open_items.push(format!(
                    "- 失败检查{stale_tag}：`{}`（日志：`{}`）",
                    r.name,
                    log_full.display()
                ));
            }
        }
    }

    if let Some(review) = &task.latest_review {
        let review_stale = input
            .workspace
            .and_then(|w| w.code_tree_hash.as_deref())
            .zip(review.reviewed_code_tree_hash.as_deref())
            .is_some_and(|(cur, rev)| cur != rev)
            || input
                .workspace
                .and_then(|w| w.current_base_branch_head.as_deref())
                .zip(review.reviewed_base_branch_head.as_deref())
                .is_some_and(|(cur, rev)| cur != rev);
        let active_review_findings: Vec<_> = review
            .findings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
            .collect();
        if !review_stale && !active_review_findings.is_empty() {
            open_items.push(format!(
                "- 审查待处理（{}）：",
                verdict_wire_str(review.verdict)
            ));
            for f in active_review_findings.iter().take(10) {
                let files_part = match f.files.as_deref() {
                    Some(files) if !files.is_empty() => format!(" ({})", files.join(", ")),
                    _ => String::new(),
                };
                let detail_part = match f.detail.as_deref() {
                    Some(detail) if !detail.is_empty() => {
                        format!(": {}", slice_chars_head(detail, 240))
                    }
                    _ => String::new(),
                };
                open_items.push(format!(
                    "  - **[{}] {}**{files_part}{detail_part}",
                    severity_wire_str(f.severity),
                    f.title
                ));
            }
        }
    }

    if let Some(compaction_focus) = extract_compaction_focus(task.compacted_summary.as_deref()) {
        open_items.push(format!("- 压缩聚焦重点：{compaction_focus}"));
    }
    if let Some(reason) = task
        .attention_reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        open_items.push(format!("- 当前待关注：{}", slice_chars_head(reason, 240)));
    }
    let section4 = format!(
        "## 4. 待处理事项与下一步\n{}",
        if !open_items.is_empty() {
            open_items.join("\n")
        } else {
            "_当前无阻塞或待处理事项。_".to_string()
        }
    );

    // 3. 近期进展 (concise post-compaction digest, infra failures folded, notable command outcomes)
    let mut progress_parts: Vec<String> = Vec::new();
    if let Some(summary) = task.compacted_summary.as_deref().map(str::trim)
        && !summary.is_empty()
    {
        let clipped = clip_head_tail_utf8(summary, 1_400, 400, false);
        progress_parts.push(format!("### 已压缩阶段摘要\n{}", clipped.text));
    }
    if let Some(commands) = input.recent_commands
        && !commands.is_empty()
    {
        let start = commands.len().saturating_sub(6);
        let cmd_lines: Vec<String> = commands[start..]
            .iter()
            .map(|c| {
                let badge = if c.failed {
                    match c.exit_code {
                        Some(code) => format!("FAIL exit={code}"),
                        None => "FAIL exit=?".to_string(),
                    }
                } else {
                    "OK".to_string()
                };
                let tail = if c.failed {
                    c.error_tail
                        .as_deref()
                        .map(|t| format!(" — {t}"))
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                format!("- [{badge}] `{}`{tail}", c.command)
            })
            .collect();
        progress_parts.push(format!("### 近期命令结果\n{}", cmd_lines.join("\n")));
    }

    let header = format!("# Task Handoff Archive: {} (`{}`)", task.title, task.id);
    let footer = format!(
        "---\n_Updated: {} · Mode: {} · Messages: {}_",
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        mode_wire_str(task.mode),
        task.messages.len()
    );
    let fixed_bytes = [
        header.as_str(),
        section1.as_str(),
        section2.as_str(),
        &format!("## 3. 近期进展\n{}", progress_parts.join("\n\n")),
        section4.as_str(),
        footer.as_str(),
    ]
    .join("\n\n")
    .len();
    let digest_budget = 1_600.max(
        LIVING_HANDOFF_DIGEST_BUDGET_CHARS
            .min(LIVING_HANDOFF_TARGET_BYTES.saturating_sub(fixed_bytes)),
    );

    let post_compaction = slice_messages_after_compaction_refs(
        &non_compact_messages,
        task.compacted_up_to_message_id.as_deref(),
    );
    let raw_digest_list: Vec<&TaskMessage> = match original {
        Some(orig) => post_compaction
            .into_iter()
            .filter(|m| m.id != orig.id)
            .collect(),
        None => post_compaction,
    };
    let FoldedInfraFailuresResult {
        filtered: digest_list,
        folded_count: folded_infra_count,
    } = fold_noisy_infra_failures_for_digest_refs(&raw_digest_list, &task.runs);
    if !digest_list.is_empty() || folded_infra_count > 0 {
        let digest = digest_messages_fairly_with_metrics_refs(&digest_list, digest_budget, true);
        let note = if folded_infra_count > 0 {
            format!(
                "\n\n_Note: {folded_infra_count} transient infra/rate-limit failure turn(s) omitted._"
            )
        } else {
            String::new()
        };
        progress_parts.push(format!("### 近期对话摘要\n{}{note}", digest.text));
    }
    let section3 = format!(
        "## 3. 近期进展\n{}",
        if !progress_parts.is_empty() {
            progress_parts.join("\n\n")
        } else {
            "_暂无近期进展记录。_".to_string()
        }
    );

    let assembled = [header, section1, section2, section3, section4, footer].join("\n\n");
    let sanitized = sanitize_output(&assembled, usize::MAX).text;
    if sanitized.len() <= LIVING_HANDOFF_CAP_BYTES {
        return sanitized;
    }
    let clipped =
        clip_head_tail_utf8(&sanitized, LIVING_HANDOFF_CAP_BYTES - 1_200, 1_000, true).text;
    if clipped.len() <= LIVING_HANDOFF_CAP_BYTES {
        clipped
    } else {
        sanitize_output(&clipped, LIVING_HANDOFF_CAP_BYTES).text
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltPromptSectionEntry {
    pub key: String,
    pub label: String,
    pub priority: u32,
    pub text: String,
    pub raw_bytes: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct BuildHotBriefInput<'a> {
    pub project_root: &'a Path,
    pub task: &'a TaskState,
    pub handoff_mode: RunHandoffMode,
    pub exclude_message_id: Option<&'a str>,
    pub workspace: Option<&'a WorkspaceSignalSummary>,
}

/// Builds the thin ~1.5KB-3KB Hot Brief entries with exact byte/truncation metadata
/// injected on `first_run` / `fresh_handoff` / `heal#2`.
pub fn build_hot_brief_entries(input: &BuildHotBriefInput<'_>) -> Vec<BuiltPromptSectionEntry> {
    let project_root = input.project_root;
    let task = input.task;
    let mut entries: Vec<BuiltPromptSectionEntry> = Vec::new();
    let plan_file = task_plan_path(project_root, &task.id)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let plan_content = read_task_plan_markdown(project_root, &task.id)
        .ok()
        .flatten();
    let handoff_path_buf = task_handoff_path(project_root, &task.id).ok();
    let handoff_file = handoff_path_buf
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let non_compact_prior: Vec<&TaskMessage> = task
        .messages
        .iter()
        .filter(|m| {
            input.exclude_message_id.is_none_or(|ex| m.id != ex)
                && m.slash_command != Some(SlashCommandKind::Compact)
        })
        .collect();

    // KV-Cache friendly monotonic prefix ordering:
    // [Static] 1. original_request -> [Quasi-static] 2. plan -> 3. compacted_and_working_set
    // -> [Volatile] 4. workspace_status -> 5. prior_context (recent turns)

    // 1. Original task request anchor (only if prior messages exist; on first_run the userMessage IS the request).
    let original_request = non_compact_prior
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));
    if let Some(orig) = original_request {
        let trimmed = orig.text.trim();
        let truncated = char_len(trimmed) > 1_500;
        let text = if truncated {
            format!(
                "### Original Task Request\n{}…\n> Full original request archived in `{handoff_file}`.",
                slice_chars_head(trimmed, 1_200)
            )
        } else {
            format!("### Original Task Request\n{trimmed}")
        };
        entries.push(BuiltPromptSectionEntry {
            key: "original_request".to_string(),
            label: "原始需求锚点".to_string(),
            priority: 1,
            text,
            raw_bytes: format!("### Original Task Request\n{trimmed}").len(),
            truncated,
        });
    }

    // 2. Plan.md smart split (<=120 lines && <=4,000 chars inline, else H1-H3 outline + pointer).
    let plan_section = format_plan_brief_section(&plan_file, plan_content.as_deref());
    if !plan_section.is_empty()
        && let Some(plan_md) = plan_content.as_deref()
    {
        let inlined = should_inline_plan(plan_md);
        entries.push(BuiltPromptSectionEntry {
            key: "plan".to_string(),
            label: if inlined {
                "技术方案 (plan.md 全文)".to_string()
            } else {
                "技术方案 (plan.md 大纲)".to_string()
            },
            priority: 2,
            text: plan_section,
            raw_bytes: plan_md.trim().len(),
            truncated: !inlined,
        });
    }

    // 3. Quasi-static compacted summary + deterministic explored/modified working-set map (fresh_handoff only).
    if input.handoff_mode == RunHandoffMode::FreshHandoff {
        let mut quasi_parts: Vec<String> = Vec::new();
        let mut raw_quasi_bytes = 0usize;
        let mut quasi_truncated = false;

        if let Some(raw_compact) = task
            .compacted_summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            raw_quasi_bytes += raw_compact.len();
            let clipped = clip_head_tail_utf8(raw_compact, 4800, 1200, false);
            if clipped.truncated {
                quasi_truncated = true;
            }
            quasi_parts.push(format!("#### Compacted Context\n{}", clipped.text));
        }

        let working_set_ops =
            resolve_working_set_file_ops(project_root, &task.id, task.compacted_files.as_ref());
        let working_set_text = format_working_set_section(&working_set_ops);
        if !working_set_text.is_empty() {
            raw_quasi_bytes += working_set_text.len();
            quasi_parts.push(working_set_text);
        }

        if !quasi_parts.is_empty() {
            let text = quasi_parts.join("\n\n");
            let text_bytes = text.len();
            entries.push(BuiltPromptSectionEntry {
                key: "compacted_and_working_set".to_string(),
                label: "压缩摘要与工作集文件地图".to_string(),
                priority: 3,
                text,
                raw_bytes: raw_quasi_bytes.max(text_bytes),
                truncated: quasi_truncated,
            });
        }
    }

    // 4. Volatile Worktree & Verification Status (modified files + failing check logs + open review verdicts).
    let ws_section = format_workspace_status_section(project_root, task, input.workspace);
    if !ws_section.is_empty() {
        let changed_len = input
            .workspace
            .and_then(|w| w.changed_files.as_ref())
            .map_or(0, Vec::len);
        let ws_bytes = ws_section.len();
        entries.push(BuiltPromptSectionEntry {
            key: "workspace_status".to_string(),
            label: "工作区与验证信号".to_string(),
            priority: 4,
            text: ws_section,
            raw_bytes: ws_bytes,
            truncated: changed_len > MAX_MODIFIED_FILES_LISTED,
        });
    }

    // 5. Volatile prior context pointer + recent post-compaction turns with noisy infra failures folded (fresh_handoff only).
    if input.handoff_mode == RunHandoffMode::FreshHandoff {
        let post_compaction = slice_messages_after_compaction_refs(
            &non_compact_prior,
            task.compacted_up_to_message_id.as_deref(),
        );
        let raw_recent_candidates: Vec<&TaskMessage> = match original_request {
            Some(orig) => post_compaction
                .into_iter()
                .filter(|m| m.id != orig.id)
                .collect(),
            None => post_compaction,
        };
        let FoldedInfraFailuresResult {
            filtered: clean_candidates,
            folded_count: folded_infra_count,
        } = fold_noisy_infra_failures_for_digest_refs(&raw_recent_candidates, &task.runs);
        let recent_start = clean_candidates
            .len()
            .saturating_sub(HOT_BRIEF_RECENT_MESSAGES);
        let recent_slice = &clean_candidates[recent_start..];
        let has_older_history = task.compacted_summary.is_some()
            || clean_candidates.len() > recent_slice.len()
            || handoff_path_buf.as_ref().is_some_and(|p| p.exists());

        let mut prior_lines: Vec<String> = Vec::new();
        let mut raw_prior_bytes = 0usize;
        let mut truncated = clean_candidates.len() > recent_slice.len();

        if has_older_history {
            prior_lines.push(format!(
                "Detailed prior history, earlier decisions, and check/review context are archived at `{handoff_file}` (read it if you need deeper background)."
            ));
        }
        if !recent_slice.is_empty() {
            let raw_recent: String = recent_slice
                .iter()
                .map(|m| m.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            raw_prior_bytes += raw_recent.len();
            let digested = digest_messages_fairly_with_metrics_refs(
                recent_slice,
                HOT_BRIEF_RECENT_BUDGET_CHARS,
                true,
            );
            if digested.truncated {
                truncated = true;
            }
            prior_lines.push(format!("#### Recent Turns\n{}", digested.text));
        }
        if folded_infra_count > 0 {
            prior_lines.push(format!(
                "> Note: {folded_infra_count} transient infra/rate-limit failure(s) omitted from recent turns."
            ));
        }
        if !prior_lines.is_empty() {
            let text = format!("### Prior Context\n{}", prior_lines.join("\n\n"));
            let text_bytes = text.len();
            entries.push(BuiltPromptSectionEntry {
                key: "prior_context".to_string(),
                label: "交接摘要与近期对话".to_string(),
                priority: 5,
                text,
                raw_bytes: raw_prior_bytes.max(text_bytes),
                truncated,
            });
        }
    }

    entries
}

/// Builds the thin ~1.5KB-3KB Hot Brief sections injected on `first_run` / `fresh_handoff` / `heal#2`.
pub fn build_hot_brief_sections(input: &BuildHotBriefInput<'_>) -> Vec<String> {
    build_hot_brief_entries(input)
        .into_iter()
        .map(|entry| entry.text)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use mgs_core::engine::{
        AppendTaskMessageInput, CreateTaskInput, InitProjectInput, append_task_message,
        create_task, init_project, read_task_state, save_task_plan,
    };
    use mgs_protocol::{
        ReviewFinding, ReviewFindingSeverity, ReviewReport, TaskCheckResult, TaskChecksSnapshot,
    };
    use tempfile::TempDir;

    #[test]
    fn plan_inline_dual_threshold_and_outline() {
        let short_plan = "# Short Plan\n\n## Steps\n- Edit foo.ts\n";
        assert!(should_inline_plan(short_plan));

        let too_many_lines = (0..PLAN_INLINE_MAX_LINES + 5)
            .map(|i| format!("- step {}", i + 1))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(!should_inline_plan(&too_many_lines));

        let too_many_chars = format!("# Long Plan\n\n{}", "x".repeat(PLAN_INLINE_MAX_CHARS + 50));
        assert!(!should_inline_plan(&too_many_chars));

        let outline = extract_plan_outline(
            "# Main Title\nIntro summary line.\n\n## Phase 1\n### Sub 1.1\nBody text\n## Phase 2\n",
            None,
        );
        assert!(outline.contains("Main Title"));
        assert!(outline.contains("Phase 1"));
        assert!(outline.contains("Phase 2"));
    }

    #[test]
    fn max_min_fair_allocations_protects_short_messages() {
        let alloc = max_min_fair_allocations(&[50, 80, 10_000], 500);
        assert_eq!(alloc, vec![50, 80, 370]);
    }

    #[test]
    fn merge_compacted_file_ops_dedupes_and_prioritizes_modified() {
        let merged = merge_compacted_file_ops(
            None,
            CompactedFileOpsDelta {
                modified: &["src/hub/executor.ts".to_string()],
                read: &[
                    "src/hub/prompt.ts".to_string(),
                    "src/hub/executor.ts".to_string(),
                ],
            },
        );
        assert_eq!(merged.modified, vec!["src/hub/executor.ts"]);
        assert_eq!(merged.read, vec!["src/hub/prompt.ts"]);
    }

    #[tokio::test]
    async fn living_handoff_and_task_handoff_brief_sections_and_caps() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        init_project(root, InitProjectInput::default())
            .await
            .unwrap();
        let task = create_task(
            root,
            CreateTaskInput {
                title: Some("4-section living handoff".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        save_task_plan(
            root,
            &task.id,
            "# Auth Overhaul Plan\n\n## Phase 1\nMigrate tokens.\n## Phase 2\nRotate keys.\n",
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(TaskMessageRole::User, "Build OAuth2 PKCE login flow"),
            None,
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(
                TaskMessageRole::User,
                "Constraint: do not break legacy session cookies",
            ),
            None,
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(
                TaskMessageRole::Assistant,
                "Implemented PKCE verifier and callback route.",
            ),
            None,
        )
        .await
        .unwrap();

        let mut state = read_task_state(root, &task.id).unwrap();
        state.compacted_summary = Some(
            "### Focus\nFinish token refresh retry logic\n\n### Goal Anchor\nPKCE".to_string(),
        );
        state.latest_checks = Some(TaskChecksSnapshot {
            id: "chk-fail".to_string(),
            ran_at: 1_000,
            code_tree_hash: Some("tree-1".to_string()),
            base_branch_head: None,
            all_passed: false,
            partial: None,
            applicable_count: None,
            results: vec![TaskCheckResult {
                id: "chk-fail-unit".to_string(),
                check_id: "unit".to_string(),
                name: "Unit Tests".to_string(),
                command: "bun test".to_string(),
                passed: false,
                outcome: Some(mgs_protocol::CheckOutcome::Failed),
                skipped: None,
                skip_reason: None,
                cancelled: None,
                reused_from_run: None,
                exit_code: Some(1),
                timed_out: false,
                duration_ms: 320,
                output_preview: "1 fail".to_string(),
                log_path: "checks/chk-fail-unit.log".to_string(),
                ran_at: 1_000,
            }],
        });
        state.latest_review = Some(ReviewReport {
            evidence: None,
            id: "rev-open".to_string(),
            reviewer_harness: "agy".to_string(),
            reviewer_model: "gemini-4-hydrogen".to_string(),
            verdict: ReviewVerdict::Concern,
            summary: "Missing state param check".to_string(),
            markdown: "Missing state param check".to_string(),
            verification_note: None,
            findings: Some(vec![
                ReviewFinding {
                    id: "F-1".to_string(),
                    severity: ReviewFindingSeverity::High,
                    title: "Validate OAuth state parameter".to_string(),
                    detail: None,
                    files: Some(vec!["src/auth.ts".to_string()]),
                    suggestion: None,
                    disposition: None,
                    waived_reason: None,
                    waived_at: None,
                },
                ReviewFinding {
                    id: "F-2".to_string(),
                    severity: ReviewFindingSeverity::Low,
                    title: "Waived naming nit".to_string(),
                    detail: None,
                    files: None,
                    suggestion: None,
                    disposition: Some(ReviewFindingDisposition::Waived),
                    waived_reason: None,
                    waived_at: None,
                },
            ]),
            verified_checks: None,
            reviewed_code_tree_hash: Some("tree-1".to_string()),
            reviewed_base_branch_head: None,
            reviewed_commit: None,
            reviewer_session_id: None,
            reviewed_at: 1_000,
        });

        let ws = WorkspaceSignalSummary {
            branch: Some("task/oauth".to_string()),
            base_branch: Some("main".to_string()),
            diff_stats: Some(TaskDiffStats {
                files_changed: 3,
                additions: 120,
                deletions: 18,
            }),
            changed_files: Some(vec![
                "src/auth.ts".to_string(),
                "src/callback.ts".to_string(),
                "tests/auth.test.ts".to_string(),
            ]),
            code_tree_hash: Some("tree-1".to_string()),
            behind_commits: None,
            current_base_branch_head: None,
            upstream_changed_files: None,
            dirty: Some(true),
        };
        let commits = vec![
            "feat(auth): add PKCE verifier".to_string(),
            "test(auth): add callback specs".to_string(),
        ];
        let cmds = vec![RecentCommandOutcome {
            command: "bun test tests/auth.test.ts".to_string(),
            exit_code: Some(1),
            failed: true,
            error_tail: Some("Expected 200".to_string()),
        }];

        let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
            project_root: root,
            task: &state,
            workspace: Some(&ws),
            recent_commit_subjects: Some(&commits),
            recent_commands: Some(&cmds),
        });
        let h2s: Vec<&str> = md.lines().filter(|l| l.starts_with("## ")).collect();
        assert_eq!(
            h2s,
            vec![
                "## 1. 目标与关键决策",
                "## 2. 工作区状态",
                "## 3. 近期进展",
                "## 4. 待处理事项与下一步",
            ]
        );
        assert!(md.len() <= LIVING_HANDOFF_CAP_BYTES);
        assert!(md.contains("Build OAuth2 PKCE login flow"));
        assert!(md.contains("do not break legacy session cookies"));
        assert!(md.contains("Finish token refresh retry logic"));
        assert!(md.contains("Validate OAuth state parameter"));
        assert!(!md.contains("Waived naming nit"));
        assert!(md.contains("[FAIL exit=1] `bun test tests/auth.test.ts` — Expected 200"));

        let brief = build_task_handoff_brief(&BuildTaskHandoffBriefInput {
            project_root: root,
            task: &state,
            goal: Some("补齐 OAuth 回调与 E2E 测试"),
            workspace: Some(&ws),
        });
        assert!(brief.contains("## 1. Goal & Next Step"));
        assert!(brief.contains("补齐 OAuth 回调与 E2E 测试"));
        assert!(brief.contains("## 2. Current State & Modified Files"));
        assert!(brief.contains("`src/auth.ts`"));
        assert!(brief.contains("## 3. Key Decisions & Recent Turns"));
        assert!(brief.contains("## 4. Source Provenance & Pointers"));
        assert!(brief.len() <= TASK_HANDOFF_BRIEF_MAX_BYTES + 64);
    }
}
