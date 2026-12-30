//! Agent turn, review, consultation (oracle), delivery summary, and steer prompt assembly,
//! response parsers, trace step summarization, and chronological timeline block partitioning.
//!
//! Mirrors `src/hub/prompt.ts`.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::attachments::{attachment_file_name, task_attachments_dir};
use mgs_core::review_report::strip_review_verdict_prefix;
use mgs_core::skills::{discover_project_skills, load_skill_prompt_content};
use mgs_core::task_store::{read_task_plan_markdown, task_plan_path};
use mgs_core::validate::{
    MAX_MESSAGE_BLOCKS, clip_head_tail_utf8, is_safe_text_str, sanitize_output,
    validate_message_blocks,
};
pub use mgs_protocol::reply_segments::{
    PartitionedAssistantMessages, partition_trace_assistant_messages,
};
use mgs_protocol::reply_segments::{
    find_next_tool_name_after, is_brief_pre_tool_commentary, is_fallback_commentary_reply,
    is_user_interaction_tool, match_rendered_prose_prefix,
};
use mgs_protocol::{
    ApprovalResolutionStatus, AttachmentMeta, ChangedFile, ConsultationRecommendation,
    HandoffSectionMetric, OutputLanguage, ProjectChecksConfig, ProviderSessionCursor,
    ReviewCheckStatus, ReviewEvidenceCoverage, ReviewFinding, ReviewFindingDisposition,
    ReviewFindingSeverity, ReviewReport, ReviewVerdict, ReviewVerifiedCheck, RunHandoffMode,
    RunToolCategory, RunTraceEvent, RunTraceEventPayload, TaskConsultationReport, TaskDiffStats,
    TaskFileMention, TaskInteractionMode, TaskMessage, TaskMessageBlock, TaskMessageRole,
    TaskMessageStepSummary, TaskState, WorkspaceKind,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::context_brief::{
    BuildHotBriefInput, BuiltPromptSectionEntry, ExternalCodeChangeReport, UpstreamBaseDriftReport,
    WorkspaceSignalSummary, build_hot_brief_entries, compute_plan_hash,
    digest_messages_fairly_with_metrics_refs, is_original_user_request, max_min_fair_allocations,
    recent_requirements_refs, should_inline_plan, slice_chars_head,
    slice_messages_after_compaction_refs,
};
pub use crate::drivers::types::NativeSlashPromptPayload;
use crate::drivers::types::estimate_tokens;

pub const WORKTREE_DIFF_INLINE_MAX_BYTES: usize = 8 * 1024;
const CORE_DIRECTIVE_FALLBACK_MAX_BYTES: usize = 512;

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn random_hex(num_bytes: usize) -> String {
    let mut bytes = Vec::with_capacity(num_bytes);
    while bytes.len() < num_bytes {
        let u = Uuid::new_v4();
        let remaining = num_bytes - bytes.len();
        bytes.extend_from_slice(&u.as_bytes()[..remaining.min(16)]);
    }
    hex::encode(bytes)
}

fn split_crlf_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect()
}

fn json_value_to_js_string(val: Option<&Value>, fallback: &str) -> String {
    match val {
        None | Some(Value::Null) => fallback.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

fn severity_wire_str(sev: ReviewFindingSeverity) -> &'static str {
    match sev {
        ReviewFindingSeverity::High => "high",
        ReviewFindingSeverity::Medium => "medium",
        ReviewFindingSeverity::Low => "low",
    }
}

fn verdict_wire_str(verdict: ReviewVerdict) -> &'static str {
    match verdict {
        ReviewVerdict::Pass => "pass",
        ReviewVerdict::Concern => "concern",
        ReviewVerdict::Block => "block",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltPromptWithMetrics {
    pub prompt: String,
    /// Prompt sections preceding `user_message`, used when passing native slash commands cleanly to protocol drivers.
    pub context_prefix: String,
    /// Task-invariant role prefix suitable for native developer/system instruction channels (Codex `developerInstructions` / ACP `systemPrompt.append`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_prefix: Option<String>,
    /// Prompt body with `role_prefix` omitted when delivered via native system/developer instructions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_without_role_prefix: Option<String>,
    pub sections: Vec<HandoffSectionMetric>,
    pub truncated_sections: Vec<String>,
}

/// The existing handoff ceiling also applies to small model windows. Reserve response
/// space before packing input, using a conservative three UTF-8 bytes per estimated token.
pub fn prompt_budget_bytes(window_tokens: Option<u64>, request: &str) -> usize {
    let envelope = (64 * 1024usize).saturating_add(request.len());
    let Some(win) = window_tokens else {
        return envelope;
    };
    if win == 0 {
        return envelope;
    }
    let output = 4096u64.min(win.div_ceil(4));
    let avail = win.saturating_sub(output).saturating_mul(3);
    envelope.min(avail as usize)
}

/// Never dropped, truncated, or rejected regardless of background/history size.
fn is_sacrosanct_section(key: &str) -> bool {
    matches!(
        key,
        "user_message" | "user_focus" | "mentions" | "attachments"
    )
}

/// Essential system/mode/workspace/output directives; kept in full when budget allows,
/// clipped only if SACROSANCT alone saturates budget.
fn is_core_directive_section(key: &str) -> bool {
    matches!(
        key,
        "role_prefix"
            | "review_role"
            | "oracle_role"
            | "delivery_role"
            | "mode_switch"
            | "mode_directive"
            | "task_workspace"
            | "output_format"
    )
}

/// Simple 4-tier priority for droppable/truncatable background sections (higher kept first).
fn optional_tier(key: &str) -> u8 {
    match key {
        // Tier 3: High-signal turn directives & workspace alerts
        "recent_requests"
        | "previous_findings"
        | "waived_findings"
        | "external_code_changes"
        | "upstream_base_drift"
        | "language_reminder"
        | "mcp_servers"
        | "active_skill"
        | "workspace_status" => 3,
        // Tier 2: Code, diff & verification snapshots
        "incremental_diff"
        | "worktree_diff"
        | "changed_files"
        | "original_request"
        | "checks_snapshot"
        | "review_snapshot"
        | "compacted_and_working_set" => 2,
        // Tier 1: Conversation history
        "conversation_delta" | "prior_context" => 1,
        // Tier 0: Draft plans & weak hints (dropped first)
        "plan_delta"
        | "plan"
        | "available_skills"
        | "task_title"
        | "commit_style_samples"
        | "background_conversation" => 0,
        _ => 1,
    }
}

/// Allocate by tier while preserving prefix cache order and keeping current user input intact at the tail.
fn fit_context(entries: &mut [BuiltPromptSectionEntry], budget: usize) {
    let available = budget.saturating_sub(entries.len().saturating_sub(1) * 2);
    let omission = "\n[部分背景已截断。按需查阅本任务的 handoff.md、plan.md 或工作区。]";
    let omission_bytes = omission.len();

    for entry in entries.iter_mut() {
        if entry.key != "user_message" {
            entry.text = sanitize_output(&entry.text, usize::MAX).text;
        }
        if entry.key == "plan" || entry.key == "plan_delta" {
            entry.text = format!(
                "Draft only. Newer user instructions supersede this plan.\n{}",
                entry.text
            );
        }
    }

    let mut sacrosanct_indices: Vec<usize> = Vec::new();
    let mut core_indices: Vec<usize> = Vec::new();
    let mut optional_indices: Vec<usize> = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        if is_sacrosanct_section(&entry.key) {
            sacrosanct_indices.push(idx);
        } else if is_core_directive_section(&entry.key) {
            core_indices.push(idx);
        } else {
            optional_indices.push(idx);
        }
    }

    let total_bytes: usize = entries.iter().map(|e| e.text.len()).sum();
    let overflow = total_bytes > available;
    let sacrosanct_bytes: usize = sacrosanct_indices
        .iter()
        .map(|&i| entries[i].text.len())
        .sum();
    let core_sizes: Vec<usize> = core_indices
        .iter()
        .map(|&i| entries[i].text.len())
        .collect();
    let core_bytes: usize = core_sizes.iter().sum();

    // Never reject the current turn: if SACROSANCT + CORE_DIRECTIVES exceed budget, drop all optional
    // background first and gracefully clip verbose core directives while keeping user input intact.
    if sacrosanct_bytes + core_bytes > available {
        for &idx in &optional_indices {
            if !entries[idx].text.is_empty() {
                entries[idx].text.clear();
                entries[idx].truncated = true;
            }
        }
        let core_budget = available.saturating_sub(sacrosanct_bytes);
        if core_budget > 0 && !core_indices.is_empty() {
            let allocs = max_min_fair_allocations(&core_sizes, core_budget);
            for (pos, &idx) in core_indices.iter().enumerate() {
                let allowed = allocs[pos];
                if core_sizes[pos] > allowed {
                    entries[idx].text = if allowed > 0 {
                        sanitize_output(&entries[idx].text, allowed).text
                    } else {
                        String::new()
                    };
                    entries[idx].truncated = true;
                }
            }
        } else {
            for &idx in &core_indices {
                if entries[idx].text.len() > CORE_DIRECTIVE_FALLBACK_MAX_BYTES {
                    entries[idx].text =
                        sanitize_output(&entries[idx].text, CORE_DIRECTIVE_FALLBACK_MAX_BYTES).text;
                    entries[idx].truncated = true;
                }
            }
        }
        return;
    }

    let mut remaining = available.saturating_sub(sacrosanct_bytes + core_bytes);
    // Reserve omission notice strictly from optional budget so core directives are never squeezed.
    let can_append_omission = overflow && remaining >= omission_bytes;
    if can_append_omission {
        remaining -= omission_bytes;
    }

    let mut ordered_optional = optional_indices.clone();
    ordered_optional
        .sort_by(|&a, &b| optional_tier(&entries[b].key).cmp(&optional_tier(&entries[a].key)));
    for idx in ordered_optional {
        let entry_bytes = entries[idx].text.len();
        if entry_bytes > remaining {
            entries[idx].text = if remaining == 0 {
                String::new()
            } else {
                sanitize_output(&entries[idx].text, remaining).text
            };
            entries[idx].truncated = true;
        }
        remaining = remaining.saturating_sub(entries[idx].text.len());
    }

    if can_append_omission {
        let target_idx = optional_indices
            .iter()
            .copied()
            .find(|&i| entries[i].truncated && !entries[i].text.is_empty())
            .or_else(|| {
                optional_indices
                    .iter()
                    .copied()
                    .find(|&i| entries[i].truncated)
            });
        if let Some(idx) = target_idx {
            if entries[idx].text.is_empty() {
                entries[idx].text = omission.trim_start().to_string();
            } else {
                entries[idx].text.push_str(omission);
            }
        }
    }
}

fn finalize_prompt_sections(
    mut entries: Vec<BuiltPromptSectionEntry>,
    budget: Option<usize>,
) -> BuiltPromptWithMetrics {
    fit_context(&mut entries, budget.unwrap_or(64 * 1024));
    let mut sections: Vec<HandoffSectionMetric> = Vec::with_capacity(entries.len());
    let mut truncated_sections: Vec<String> = Vec::new();
    let mut context_parts: Vec<&str> = Vec::new();
    let mut role_prefix: Option<String> = None;
    let mut non_role_parts: Vec<&str> = Vec::new();

    for entry in &entries {
        let final_bytes = entry.text.len();
        sections.push(HandoffSectionMetric {
            key: entry.key.clone(),
            label: entry.label.clone(),
            priority: entry.priority,
            raw_bytes: entry.raw_bytes.max(final_bytes) as u64,
            final_bytes: final_bytes as u64,
            est_tokens: estimate_tokens(&entry.text),
            truncated: entry.truncated,
        });
        if entry.truncated {
            truncated_sections.push(entry.key.clone());
        }
        if entry.key != "user_message" && !entry.text.is_empty() {
            context_parts.push(entry.text.as_str());
        }
        if entry.key == "role_prefix" && !entry.text.is_empty() {
            role_prefix = Some(entry.text.clone());
        } else if !entry.text.is_empty() {
            non_role_parts.push(entry.text.as_str());
        }
    }

    let rendered_prompt: String = entries
        .iter()
        .filter(|e| !e.text.is_empty())
        .map(|e| e.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let context_prefix = context_parts.join("\n\n");
    let prompt_without_role_prefix = role_prefix.as_ref().map(|_| non_role_parts.join("\n\n"));

    BuiltPromptWithMetrics {
        prompt: rendered_prompt,
        context_prefix,
        role_prefix,
        prompt_without_role_prefix,
        sections,
        truncated_sections,
    }
}

fn make_section_entry(
    key: impl Into<String>,
    label: impl Into<String>,
    priority: u32,
    text: String,
    raw_bytes: Option<usize>,
    truncated: bool,
) -> BuiltPromptSectionEntry {
    let final_bytes = text.len();
    BuiltPromptSectionEntry {
        key: key.into(),
        label: label.into(),
        priority,
        text,
        raw_bytes: raw_bytes.unwrap_or(final_bytes),
        truncated,
    }
}

fn language_directive(lang: Option<OutputLanguage>) -> &'static str {
    match lang {
        Some(OutputLanguage::En) => "Respond in English.",
        Some(OutputLanguage::ZhCn) => "请使用简体中文回复（代码与标识符保持原样）。",
        Some(OutputLanguage::Auto) | None => "Respond in the same language as the user's message.",
    }
}

fn format_mentions(mentions: Option<&[TaskFileMention]>) -> String {
    let Some(mentions) = mentions else {
        return String::new();
    };
    if mentions.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = mentions
        .iter()
        .map(|m| match m.start_line {
            Some(start) if start > 0 => {
                let end_suffix = match m.end_line {
                    Some(end) if end > 0 && end != start => format!("-{end}"),
                    _ => String::new(),
                };
                format!("- `{}:{start}{end_suffix}`", m.path)
            }
            _ => format!("- `{}`", m.path),
        })
        .collect();
    format!("### Referenced Files\n{}", lines.join("\n"))
}

fn format_attachments(
    project_root: &Path,
    task_id: &str,
    attachments: Option<&[AttachmentMeta]>,
) -> String {
    let Some(attachments) = attachments else {
        return String::new();
    };
    if attachments.is_empty() {
        return String::new();
    }
    let Ok(dir) = task_attachments_dir(project_root, task_id) else {
        return String::new();
    };
    let mut lines: Vec<String> = Vec::with_capacity(attachments.len());
    for a in attachments {
        let Ok(file_name) = attachment_file_name(a) else {
            continue;
        };
        let full = dir.join(file_name);
        lines.push(format!(
            "- `{}` ({}, {})",
            full.display(),
            a.name,
            a.mime_type
        ));
    }
    if lines.is_empty() {
        return String::new();
    }
    format!("### Attached Files\n{}", lines.join("\n"))
}

#[derive(Debug, Clone)]
pub struct SteerPromptInput<'a> {
    pub project_root: &'a Path,
    pub code_root: Option<&'a Path>,
    pub task_id: &'a str,
    pub text: &'a str,
    pub mentions: Option<&'a [TaskFileMention]>,
    pub attachments: Option<&'a [AttachmentMeta]>,
    pub skill_name: Option<&'a str>,
}

/// Formats mid-turn steer text so file mentions, attachments, and optional skill instructions
/// are preserved instead of silently dropped when sent to an active session.
pub fn build_steer_prompt_text(input: &SteerPromptInput<'_>) -> String {
    let mut parts: Vec<String> = vec![input.text.trim().to_string()];
    if let Some(skill_name) = input.skill_name
        && let Ok(Some(skill_body)) =
            load_skill_prompt_content(input.project_root, skill_name, input.code_root)
        && !skill_body.content.trim().is_empty()
    {
        let clipped = clip_head_tail_utf8(skill_body.content.trim(), 48_000, 16_000, false);
        let skill_dir = Path::new(&skill_body.skill.path)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        parts.push(format!(
            "### Skill: /{skill_name}\n_Skill file: `{}` (directory: `{skill_dir}`)_\n\n{}",
            skill_body.skill.path, clipped.text
        ));
    }
    let mentions_section = format_mentions(input.mentions);
    if !mentions_section.is_empty() {
        parts.push(mentions_section);
    }
    let attachments_section =
        format_attachments(input.project_root, input.task_id, input.attachments);
    if !attachments_section.is_empty() {
        parts.push(attachments_section);
    }
    parts
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

struct RecentHistoryMetrics {
    text: String,
    truncated: bool,
    raw_bytes: usize,
}

fn format_recent_history_with_metrics(
    messages: &[&TaskMessage],
    after_message_id: Option<&str>,
    max_chars: usize,
    max_messages: Option<usize>,
    recency_priority: bool,
) -> RecentHistoryMetrics {
    let eligible: Vec<&TaskMessage> = messages
        .iter()
        .copied()
        .filter(|m| m.consultation.is_none() && m.delegation.is_none())
        .collect();
    let mut rotated_fallback = false;
    let slice: &[&TaskMessage] = if let Some(after_id) = after_message_id {
        if let Some(idx) = eligible.iter().position(|m| m.id == after_id) {
            &eligible[idx + 1..]
        } else {
            // Safe fallback if afterMessageId rotated out of MAX_TASK_MESSAGES: only take the last 6 messages.
            rotated_fallback = true;
            let start = eligible.len().saturating_sub(6);
            &eligible[start..]
        }
    } else {
        let limit = max_messages.unwrap_or(14);
        let start = eligible.len().saturating_sub(limit);
        &eligible[start..]
    };

    if slice.is_empty() {
        return RecentHistoryMetrics {
            text: String::new(),
            truncated: false,
            raw_bytes: 0,
        };
    }

    let budget = if rotated_fallback {
        max_chars.min(4_000)
    } else {
        max_chars
    };
    let raw_bytes: usize = slice
        .iter()
        .map(|m| m.text.len())
        .sum::<usize>()
        .saturating_add(slice.len().saturating_sub(1));
    let digested = digest_messages_fairly_with_metrics_refs(slice, budget, recency_priority);
    RecentHistoryMetrics {
        text: digested.text,
        truncated: digested.truncated || rotated_fallback,
        raw_bytes,
    }
}

fn format_original_request(request: &TaskMessage) -> String {
    let clipped = clip_head_tail_utf8(&request.text, 6000, 4000, false);
    format!("### Original Task Request\n{}", clipped.text)
}

/// Builds the task- and mode-invariant static role prefix (Token 0) so KV caches can be shared
/// across tasks and mode transitions (Plan <-> Auto) without leaving conflicting persistent
/// developer/system instructions on resumed native sessions.
fn build_role_prefix(
    workspace_kind: Option<WorkspaceKind>,
    output_language: Option<OutputLanguage>,
    checks: Option<&ProjectChecksConfig>,
) -> String {
    if workspace_kind == Some(WorkspaceKind::General) {
        return [
            "You are an AI assistant in a Mangosteen general conversation (not attached to any code repository).".to_string(),
            "- Help the user discuss, research, analyze, write, or brainstorm naturally. Do not assume there is a codebase to inspect unless the user provides files, attachments, or explicit paths.".to_string(),
            "- A clean scratch directory is available when running in Auto mode if you need to run calculations, test snippets, or save temporary files.".to_string(),
            "- When generating images, charts, reports, or downloadable deliverables, save them in the task's scratch directory (or use built-in image generation tools); Mangosteen automatically surfaces generated images inline and lists scratch files in the Files panel.".to_string(),
            "- For interactive UI prototypes, mockups, or custom visual demos, produce a self-contained single-file HTML document using inline CSS/JS/SVG (no external CDN; Mangosteen's offline sandbox also provides local Chart.js and utility CSS classes without external network fetches); either save it as a `.html` file in the scratch directory (preferred for iterative edits) or emit a complete `html` code block—Mangosteen renders it inline in a secure sandbox preview.".to_string(),
            format!("- {}", language_directive(output_language)),
        ]
        .join("\n");
    }

    let configured_checks = checks.map(|c| c.commands.as_slice()).unwrap_or(&[]);
    let verification_line = if !configured_checks.is_empty() {
        let cmd_list: Vec<String> = configured_checks
            .iter()
            .map(|c| match c.match_paths.as_deref() {
                Some(paths) if !paths.is_empty() => {
                    format!("`{}` (when matching {})", c.command, paths.join(", "))
                }
                _ => format!("`{}`", c.command),
            })
            .collect();
        format!(
            "- Verification is agent-driven when implementing changes (Mangosteen does not force heavy post-turn auto-checks). Available project check commands: {}. Scale verification proportionally to the risk and blast radius of your edits (following repository guidance such as `AGENTS.md`): skip heavy suites for trivial copy/style/comment tweaks, and run fast targeted tests or relevant checks for logic/state/UI behavior changes. Any configured check command that passes on your final working tree is automatically claimed by Mangosteen without re-running.",
            cmd_list.join(", ")
        )
    } else {
        "- Verification is agent-driven when implementing changes: run relevant checks/tests proportional to the change.".to_string()
    };

    [
        "You are working inside Mangosteen in an isolated workspace.".to_string(),
        verification_line,
        "- Do not modify branches outside this worktree without the user's request, and avoid corrupting `.git/` metadata directly.".to_string(),
        "- If the user only asks to preview a quick throwaway interactive UI prototype without modifying repository code, emit a self-contained single-file `html` code block (inline CSS/JS/SVG; local Chart.js and utility classes are available offline in Mangosteen's sandbox preview) instead of leaving untracked HTML files in the worktree.".to_string(),
        format!("- {}", language_directive(output_language)),
    ]
    .join("\n")
}

fn build_mode_directive(
    mode: TaskInteractionMode,
    workspace_kind: Option<WorkspaceKind>,
    plan_file: &str,
) -> String {
    if workspace_kind == Some(WorkspaceKind::General) {
        if mode == TaskInteractionMode::Plan {
            return [
                "### Active Mode: Plan / Document Mode".to_string(),
                format!(
                    "- Focus on structured analysis, architecture, or specification drafting. Write or update the optional document at `{plan_file}` when producing a concrete plan or spec."
                ),
                "- Do not modify files outside the task's Plan file.".to_string(),
            ]
            .join("\n");
        }
        return "### Active Mode: Auto\n- General conversation mode is active.".to_string();
    }
    if mode == TaskInteractionMode::Plan {
        return [
            "### Active Mode: Plan Mode".to_string(),
            "- Project source and Git metadata are read-only. Do not modify repository source or run destructive commands.".to_string(),
            format!(
                "- Inspect the codebase as needed, align on requirements/architecture with the user, and present your structured Markdown plan directly in your reply (or update `{plan_file}` when writable; Mangosteen automatically saves structured plan replies to `plan.md`)."
            ),
        ]
        .join("\n");
    }
    "### Active Mode: Auto\n- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly.".to_string()
}

fn build_task_workspace_section(
    task_id: &str,
    code_root: &Path,
    plan_file: &str,
    mode: TaskInteractionMode,
    workspace_kind: Option<WorkspaceKind>,
) -> String {
    let mut lines = vec![
        "### Task Workspace".to_string(),
        format!("- Task ID: `{task_id}`"),
    ];
    if workspace_kind == Some(WorkspaceKind::General) {
        if mode == TaskInteractionMode::Plan {
            lines.push(format!("- Plan file: `{plan_file}`"));
        } else {
            lines.push(format!("- Scratch directory: `{}`", code_root.display()));
        }
    } else {
        lines.push(format!("- Working directory: `{}`", code_root.display()));
        if mode == TaskInteractionMode::Plan {
            lines.push(format!("- Plan file: `{plan_file}`"));
        }
    }
    lines.join("\n")
}

#[derive(Debug, Clone)]
pub struct MountedMcpServerRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct TurnPromptInput<'a> {
    pub budget_bytes: Option<usize>,
    pub project_root: &'a Path,
    pub code_root: &'a Path,
    pub task: &'a TaskState,
    pub user_text: &'a str,
    pub mode: TaskInteractionMode,
    pub workspace_kind: Option<WorkspaceKind>,
    pub handoff_mode: RunHandoffMode,
    pub last_synced_message_id: Option<&'a str>,
    /// Resumed provider session cursor for watermark delta calculation.
    pub cursor: Option<&'a ProviderSessionCursor>,
    /// Optional explicit indicator for whether `cursor.last_synced_plan_hash` was tracked
    /// (defaults to `cursor.is_some()`).
    pub cursor_tracks_plan_hash: Option<bool>,
    /// Current worktree & verification snapshot for fresh handoff / external diff detection.
    pub workspace: Option<&'a WorkspaceSignalSummary>,
    /// External workspace file changes detected since cursor's last synced codeTreeHash.
    pub external_code_changes: Option<&'a ExternalCodeChangeReport>,
    /// Upstream base branch drift summary (Tier 1: behindCommits + changed file list).
    pub upstream_drift: Option<&'a UpstreamBaseDriftReport>,
    pub mentions: Option<&'a [TaskFileMention]>,
    pub attachments: Option<&'a [AttachmentMeta]>,
    pub skill_name: Option<&'a str>,
    pub output_language: Option<OutputLanguage>,
    pub checks: Option<&'a ProjectChecksConfig>,
    /// Effective MCP servers mounted for this turn (ids + names only, never secrets).
    pub mcp_servers: Option<&'a [MountedMcpServerRef]>,
    /// Stable fingerprint of mounted MCP servers for delta notices on native_resume.
    pub mcp_signature: Option<&'a str>,
    /// Exclude the just-appended user message from history delta when building prompt.
    pub exclude_message_id: Option<&'a str>,
}

pub fn build_turn_prompt_with_metrics(input: &TurnPromptInput<'_>) -> BuiltPromptWithMetrics {
    let mut entries: Vec<BuiltPromptSectionEntry> = Vec::new();
    let plan_file = task_plan_path(input.project_root, &input.task.id)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let plan_content = read_task_plan_markdown(input.project_root, &input.task.id)
        .ok()
        .flatten();

    let prior_messages: Vec<&TaskMessage> = input
        .task
        .messages
        .iter()
        .filter(|m| input.exclude_message_id.is_none_or(|ex| m.id != ex))
        .collect();

    if input.handoff_mode == RunHandoffMode::NativeResume {
        let cursor = input.cursor;
        // 1. Mode transition delta (0 bytes when unchanged).
        if cursor.and_then(|c| c.last_synced_mode) != Some(input.mode) {
            let lang = language_directive(input.output_language);
            let mode_switch_text = if input.workspace_kind == Some(WorkspaceKind::General) {
                if input.mode == TaskInteractionMode::Plan {
                    format!(
                        "[Mode Switched -> Plan] Focus on discussion and structured document output; write any updates to `{plan_file}` without modifying other files. {lang}"
                    )
                } else {
                    format!(
                        "[Mode Switched -> Auto] General conversation mode is active (scratch directory: `{}`). {lang}",
                        input.code_root.display()
                    )
                }
            } else if input.mode == TaskInteractionMode::Plan {
                format!(
                    "[Mode Switched -> Plan] Repository source and Git metadata are now read-only; present your structured Markdown plan directly in your reply (or update `{plan_file}` when writable; Mangosteen automatically saves structured plan replies to `plan.md`). {lang}"
                )
            } else {
                format!(
                    "[Mode Switched -> Auto] Full worktree write access is now enabled in `{}`; implement cleanly. {lang}",
                    input.code_root.display()
                )
            };
            entries.push(make_section_entry(
                "mode_switch",
                "模式切换提示",
                1,
                mode_switch_text,
                None,
                false,
            ));
        }

        // 2. Plan delta (0 bytes when planHash matches lastSyncedPlanHash).
        let current_plan_hash = compute_plan_hash(plan_content.as_deref());
        let has_tracked_plan_hash = input.cursor_tracks_plan_hash.unwrap_or(cursor.is_some());
        if has_tracked_plan_hash
            && let Some(c) = cursor
            && current_plan_hash != c.last_synced_plan_hash
        {
            if current_plan_hash.is_none() {
                entries.push(make_section_entry(
                    "plan_delta",
                    "技术方案变更（已移除）",
                    2,
                    format!("[Plan Removed] `{plan_file}` was removed since your last turn."),
                    None,
                    false,
                ));
            } else if let Some(plan_md) = plan_content.as_deref()
                && should_inline_plan(plan_md)
            {
                entries.push(make_section_entry(
                    "plan_delta",
                    "技术方案变更（内联）",
                    2,
                    format!(
                        "[Plan Updated] `{plan_file}` changed since your last turn:\n\n{}",
                        plan_md.trim()
                    ),
                    None,
                    false,
                ));
            } else {
                entries.push(make_section_entry(
                    "plan_delta",
                    "技术方案变更（指针）",
                    2,
                    format!(
                        "[Plan Updated] `{plan_file}` changed since your last turn. Re-read it before editing."
                    ),
                    plan_content.as_ref().map(|p| p.len()),
                    true,
                ));
            }
        }

        // 3. External workspace code change delta (protects A -> B(edit) -> A against stale file memory).
        if let Some(ext) = input.external_code_changes
            && ext.changed
        {
            let text = if !ext.files.is_empty() {
                format!(
                    "[Workspace Modified Externally] Files changed outside your session since your last turn (re-read before editing): {}",
                    ext.files.join(", ")
                )
            } else {
                format!(
                    "[Workspace Modified Externally] Files in `{}` changed outside your session since your last turn; re-check modified files before editing.",
                    input.code_root.display()
                )
            };
            entries.push(make_section_entry(
                "external_code_changes",
                "外部工作区改动提醒",
                3,
                text,
                None,
                false,
            ));
        }

        // 3b. Upstream base branch drift notice (fifth-watermark deduplicated; injects once per base tip advance).
        if let Some(drift) = input.upstream_drift
            && drift.behind_commits > 0
        {
            let base_tip_already_synced =
                drift
                    .current_base_branch_head
                    .as_deref()
                    .is_some_and(|head| {
                        cursor.and_then(|c| c.last_synced_base_branch_head.as_deref()) == Some(head)
                    });
            if !base_tip_already_synced {
                let shown_len = drift.changed_files.len().min(12);
                let file_part = if shown_len > 0 {
                    let listed: Vec<String> = drift.changed_files[..shown_len]
                        .iter()
                        .map(|f| format!("`{f}`"))
                        .collect();
                    let extra = if drift.changed_files.len() > shown_len {
                        format!(" (+{} more)", drift.changed_files.len() - shown_len)
                    } else {
                        String::new()
                    };
                    format!(" Modified upstream files: {}{extra}.", listed.join(", "))
                } else {
                    String::new()
                };
                entries.push(make_section_entry(
                    "upstream_base_drift",
                    "上游主干推进提醒",
                    3,
                    format!(
                        "[Upstream Base Advanced] Base branch `{}` has {} new commit(s) not yet synced into this worktree.{file_part}",
                        drift.base_branch, drift.behind_commits
                    ),
                    None,
                    false,
                ));
            }
        }

        // 4. External conversation delta strictly after lastSyncedMessageId & compactedUpToMessageId.
        let post_compact = slice_messages_after_compaction_refs(
            &prior_messages,
            input.task.compacted_up_to_message_id.as_deref(),
        );
        let after_id = input
            .last_synced_message_id
            .or_else(|| cursor.and_then(|c| c.last_synced_message_id.as_deref()));
        let delta = format_recent_history_with_metrics(&post_compact, after_id, 12_000, None, true);
        if !delta.text.is_empty() {
            entries.push(make_section_entry(
                "conversation_delta",
                "新增对话增量",
                4,
                format!(
                    "### New Conversation Context Since Your Last Turn\n{}",
                    delta.text
                ),
                Some(delta.raw_bytes),
                delta.truncated,
            ));
        }
    } else {
        // first_run / fresh_handoff: mode-independent static role prefix -> per-turn mode directive -> Hot Brief -> dynamic workspace paths.
        entries.push(make_section_entry(
            "role_prefix",
            "角色与工作区指令",
            0,
            build_role_prefix(input.workspace_kind, input.output_language, input.checks),
            None,
            false,
        ));
        entries.push(make_section_entry(
            "mode_directive",
            "当前模式指令",
            1,
            build_mode_directive(input.mode, input.workspace_kind, &plan_file),
            None,
            false,
        ));

        entries.extend(build_hot_brief_entries(&BuildHotBriefInput {
            project_root: input.project_root,
            task: input.task,
            handoff_mode: input.handoff_mode,
            exclude_message_id: input.exclude_message_id,
            workspace: input.workspace,
        }));

        entries.push(make_section_entry(
            "task_workspace",
            "任务工作区路径",
            4,
            build_task_workspace_section(
                &input.task.id,
                input.code_root,
                &plan_file,
                input.mode,
                input.workspace_kind,
            ),
            None,
            false,
        ));

        // Compact Available Skills catalog on first_run/fresh_handoff so agents can autonomously discover & read SKILL.md files.
        if input.skill_name.is_none()
            && let Ok(available_skills) =
                discover_project_skills(input.project_root, Some(input.code_root))
            && !available_skills.is_empty()
        {
            let listed: Vec<String> = available_skills
                .iter()
                .take(25)
                .map(|s| {
                    if s.description.is_empty() {
                        format!("- `{}` (`{}`)", s.name, s.path)
                    } else {
                        format!("- `{}` (`{}`): {}", s.name, s.path, s.description)
                    }
                })
                .collect();
            entries.push(make_section_entry(
                "available_skills",
                "可用 Skills 目录",
                4,
                format!(
                    "### Available Skills\nRead the corresponding `SKILL.md` when a task matches a skill:\n{}",
                    listed.join("\n")
                ),
                None,
                false,
            ));
        }
    }

    // Active Skill injection (explicitly invoked for this turn, including source path for relative scripts/references).
    if let Some(skill_name) = input.skill_name
        && let Ok(Some(loaded)) =
            load_skill_prompt_content(input.project_root, skill_name, Some(input.code_root))
    {
        let clipped = clip_head_tail_utf8(&loaded.content, 48_000, 16_000, false);
        let skill_dir = Path::new(&loaded.skill.path)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        entries.push(make_section_entry(
            "active_skill",
            format!("Skill ({})", loaded.skill.name),
            5,
            format!(
                "### Active Skill: {}\n_Skill file: `{}` (directory: `{skill_dir}`)_\n\n{}",
                loaded.skill.name, loaded.skill.path, clipped.text
            ),
            Some(loaded.content.len()),
            clipped.truncated,
        ));
    }

    // References & Attachments.
    let mention_block = format_mentions(input.mentions);
    if !mention_block.is_empty() {
        entries.push(make_section_entry(
            "mentions",
            "引用文件 (@)",
            6,
            mention_block,
            None,
            false,
        ));
    }

    let mut merged_attachments: Vec<AttachmentMeta> = Vec::new();
    let mut seen_attachment_ids: HashSet<String> = HashSet::new();
    // On first_run / fresh_handoff (including promoted general tasks and cross-model handoffs),
    // expose task-level attachments so the model sees inherited specs/images on turn 1.
    if input.handoff_mode != RunHandoffMode::NativeResume {
        for att in &input.task.attachments {
            if seen_attachment_ids.insert(att.id.clone()) {
                merged_attachments.push(att.clone());
            }
        }
    }
    if let Some(turn_attachments) = input.attachments {
        for att in turn_attachments {
            if seen_attachment_ids.insert(att.id.clone()) {
                merged_attachments.push(att.clone());
            }
        }
    }
    let attach_block = format_attachments(
        input.project_root,
        &input.task.id,
        Some(&merged_attachments),
    );
    if !attach_block.is_empty() {
        entries.push(make_section_entry(
            "attachments",
            "附件列表",
            7,
            attach_block,
            None,
            false,
        ));
    }

    // Emit an explicit language reminder even on empty-context native_resume when the user
    // changed project/Hub outputLanguage OR when resuming a pre-upgrade session whose cursor
    // predates `lastSyncedOutputLanguage` (missing field = not yet synced).
    let effective_output_language = input.output_language.unwrap_or(OutputLanguage::Auto);
    if input.handoff_mode == RunHandoffMode::NativeResume
        && !entries.iter().any(|e| e.key == "mode_switch")
        && input.cursor.and_then(|c| c.last_synced_output_language)
            != Some(effective_output_language)
    {
        let label = if input
            .cursor
            .and_then(|c| c.last_synced_output_language)
            .is_some()
        {
            "[Language Updated]"
        } else {
            "[Language]"
        };
        entries.push(make_section_entry(
            "language_reminder",
            "语言偏好提醒",
            7,
            format!(
                "{label} {}",
                language_directive(Some(effective_output_language))
            ),
            None,
            false,
        ));
    }

    // Generic mounted MCP notice: emitted on fresh turns when MCP servers are active,
    // or on native_resume whenever the mounted MCP signature changed since the last synced turn.
    let mounted_mcp = input.mcp_servers.unwrap_or(&[]);
    let current_mcp_sig = input.mcp_signature.unwrap_or("");
    let prev_mcp_sig = input
        .cursor
        .and_then(|c| c.last_synced_mcp_signature.as_deref())
        .unwrap_or("");
    let format_mcp_list = || {
        mounted_mcp
            .iter()
            .map(|s| {
                if !s.name.is_empty() && s.name != s.id {
                    format!("`{}` ({})", s.id, s.name)
                } else {
                    format!("`{}`", s.id)
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    if input.handoff_mode != RunHandoffMode::NativeResume {
        if !mounted_mcp.is_empty() {
            entries.push(make_section_entry(
                "mcp_servers",
                "已挂载 MCP",
                7,
                format!(
                    "[MCP] Available MCP servers in this session: {}. Use their MCP tools directly when relevant.",
                    format_mcp_list()
                ),
                None,
                false,
            ));
        }
    } else if current_mcp_sig != prev_mcp_sig {
        if !mounted_mcp.is_empty() {
            entries.push(make_section_entry(
                "mcp_servers",
                "MCP 配置更新",
                7,
                format!(
                    "[MCP Updated] Available MCP servers in this session: {}. Use their MCP tools directly when relevant.",
                    format_mcp_list()
                ),
                None,
                false,
            ));
        } else if !prev_mcp_sig.is_empty() {
            entries.push(make_section_entry(
                "mcp_servers",
                "MCP 配置更新",
                7,
                "[MCP Updated] No custom MCP servers are mounted in this session.".to_string(),
                None,
                false,
            ));
        }
    }

    // An unchanged native session already has its own history.
    if input.handoff_mode != RunHandoffMode::NativeResume
        || entries
            .iter()
            .any(|e| e.key == "conversation_delta" || e.key == "plan_delta")
    {
        let requirements = recent_requirements_refs(
            &prior_messages,
            input.task.compacted_up_to_message_id.as_deref(),
            None,
            None,
        );
        if !requirements.is_empty() {
            entries.push(make_section_entry(
                "recent_requests",
                "近期澄清与修改要求",
                2,
                requirements,
                None,
                false,
            ));
        }
    }

    let budget = input
        .budget_bytes
        .unwrap_or_else(|| prompt_budget_bytes(None, input.user_text));

    // Dynamic user message at the tail (0-byte wrapper on unchanged native_resume).
    if entries.is_empty() {
        return finalize_prompt_sections(
            vec![make_section_entry(
                "user_message",
                "当前用户消息",
                8,
                input.user_text.to_string(),
                None,
                false,
            )],
            Some(budget),
        );
    }
    entries.push(make_section_entry(
        "user_message",
        "当前用户消息",
        8,
        format!("### User Message\n{}", input.user_text),
        None,
        false,
    ));

    finalize_prompt_sections(entries, Some(budget))
}

pub fn build_turn_prompt(input: &TurnPromptInput<'_>) -> String {
    build_turn_prompt_with_metrics(input).prompt
}

// ============================================================================
// Diff formatting & Review / Oracle / Delivery prompts
// ============================================================================

fn format_changed_files_section(
    changed_files: &[String],
    changed_file_details: Option<&[ChangedFile]>,
    diff_stats: Option<TaskDiffStats>,
    priority: u32,
) -> BuiltPromptSectionEntry {
    const MAX_LISTED: usize = 150;
    let total_count = changed_file_details.map_or(changed_files.len(), <[ChangedFile]>::len);
    let stats_line = match diff_stats {
        Some(ds) => format!(
            "\n\nDiff stats: {} file(s), +{}/-{}",
            ds.files_changed, ds.additions, ds.deletions
        ),
        None => String::new(),
    };
    let mut lines: Vec<String> = match changed_file_details {
        Some(details) => details
            .iter()
            .take(MAX_LISTED)
            .map(|f| {
                let has_counts = f.additions.is_some() || f.deletions.is_some();
                let meta = if has_counts {
                    format!(
                        "{}, +{}/-{}",
                        f.status,
                        f.additions.unwrap_or(0),
                        f.deletions.unwrap_or(0)
                    )
                } else {
                    f.status.clone()
                };
                format!("- `{}` ({meta})", f.path)
            })
            .collect(),
        None => changed_files
            .iter()
            .take(MAX_LISTED)
            .map(|f| format!("- `{f}`"))
            .collect(),
    };
    if total_count > MAX_LISTED {
        lines.push(format!("- … (+{} more file(s))", total_count - MAX_LISTED));
    }
    let body = if lines.is_empty() {
        "(none)".to_string()
    } else {
        lines.join("\n")
    };
    make_section_entry(
        "changed_files",
        format!("变更文件清单 ({total_count})"),
        priority,
        format!("### Changed Files ({total_count}){stats_line}\n{body}"),
        None,
        total_count > MAX_LISTED,
    )
}

struct ParsedDiffFileSummary {
    path: String,
    additions: u64,
    deletions: u64,
    hunks: Vec<String>,
}

fn parse_unified_diff_summary(diff_text: &str) -> Vec<ParsedDiffFileSummary> {
    static DIFF_GIT_RE: OnceLock<Regex> = OnceLock::new();
    let diff_git_re =
        DIFF_GIT_RE.get_or_init(|| Regex::new(r"^diff --git a/(.+?) b/(.+)$").unwrap());

    let mut summaries: Vec<ParsedDiffFileSummary> = Vec::new();
    for raw_line in split_crlf_lines(diff_text) {
        if let Some(rest) = raw_line.strip_prefix("diff --git ") {
            let file_path = diff_git_re
                .captures(raw_line)
                .and_then(|c| c.get(2).or_else(|| c.get(1)))
                .map(|m| m.as_str())
                .unwrap_or(rest)
                .trim()
                .to_string();
            summaries.push(ParsedDiffFileSummary {
                path: file_path,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
            });
            continue;
        }
        let Some(current) = summaries.last_mut() else {
            continue;
        };
        if raw_line.starts_with("@@ ") {
            if current.hunks.len() < 6 {
                let hunk = if raw_line.chars().count() > 120 {
                    format!("{}…", slice_chars_head(raw_line, 119))
                } else {
                    raw_line.to_string()
                };
                current.hunks.push(hunk);
            }
        } else if raw_line.starts_with('+') && !raw_line.starts_with("+++") {
            current.additions += 1;
        } else if raw_line.starts_with('-') && !raw_line.starts_with("---") {
            current.deletions += 1;
        }
    }
    summaries
}

struct LargeDiffPointerInput<'a> {
    diff_text: &'a str,
    raw_bytes: usize,
    code_root: &'a Path,
    inspect_cmd: &'a str,
    changed_files: Option<&'a [String]>,
    changed_file_details: Option<&'a [ChangedFile]>,
    diff_stats: Option<TaskDiffStats>,
    pinned_patch_path: Option<&'a str>,
    max_summary_bytes: usize,
    preview_bytes: Option<usize>,
    label: &'a str,
}

/// Formats a compact pointerized index for diffs exceeding `WORKTREE_DIFF_INLINE_MAX_BYTES` (8 KiB):
/// per-file `+/-` stats + `@@` hunk headers (plus optional compact preview) and an on-demand
/// `git diff -- <path>` instruction.
fn build_large_diff_pointer_body(input: &LargeDiffPointerInput<'_>) -> String {
    let size_kb = input.raw_bytes.div_ceil(1024);
    let parsed = parse_unified_diff_summary(input.diff_text);
    let mut parts: Vec<String> = Vec::new();

    if let Some(pinned) = input.pinned_patch_path {
        parts.push(format!(
            "> {} is {size_kb}KB (>8KB). Read the available patch in `{pinned}` and inspect files in this copy.",
            input.label
        ));
    } else {
        parts.push(format!(
            "> {} is {size_kb}KB (>8KB). Inspect full hunks on demand in `{}` via `git status --short`, `{}`, and direct file reads.",
            input.label,
            input.code_root.display(),
            input.inspect_cmd
        ));
    }

    let mut index_lines: Vec<String> = Vec::new();
    if !parsed.is_empty() {
        let total_adds: u64 = parsed.iter().map(|f| f.additions).sum();
        let total_dels: u64 = parsed.iter().map(|f| f.deletions).sum();
        let stats = input.diff_stats.unwrap_or(TaskDiffStats {
            files_changed: parsed.len() as u64,
            additions: total_adds,
            deletions: total_dels,
        });
        index_lines.push(format!(
            "Diff summary: {} file(s), +{}/-{}",
            stats.files_changed, stats.additions, stats.deletions
        ));
        let listed_len = parsed.len().min(40);
        for file in &parsed[..listed_len] {
            let hunk_suffix = if !file.hunks.is_empty() {
                let hunks: Vec<String> = file.hunks.iter().map(|h| format!("`{h}`")).collect();
                format!(" — {}", hunks.join(" | "))
            } else {
                String::new()
            };
            index_lines.push(format!(
                "- `{}` (+{}/-{}){hunk_suffix}",
                file.path, file.additions, file.deletions
            ));
        }
        if parsed.len() > listed_len {
            index_lines.push(format!("- … (+{} more file(s))", parsed.len() - listed_len));
        }
    } else if input.changed_file_details.is_some_and(|d| !d.is_empty())
        || input.changed_files.is_some_and(|f| !f.is_empty())
    {
        let count = input
            .changed_file_details
            .map(<[ChangedFile]>::len)
            .unwrap_or_else(|| input.changed_files.map_or(0, <[String]>::len));
        if let Some(ds) = input.diff_stats {
            index_lines.push(format!(
                "Diff summary: {} file(s), +{}/-{}",
                ds.files_changed, ds.additions, ds.deletions
            ));
        } else {
            index_lines.push(format!("Diff summary: {count} file(s)"));
        }
        if let Some(details) = input.changed_file_details {
            for f in details.iter().take(40) {
                let has_counts = f.additions.is_some() || f.deletions.is_some();
                let meta = if has_counts {
                    format!(
                        "{}, +{}/-{}",
                        f.status,
                        f.additions.unwrap_or(0),
                        f.deletions.unwrap_or(0)
                    )
                } else {
                    f.status.clone()
                };
                index_lines.push(format!("- `{}` ({meta})", f.path));
            }
        } else if let Some(files) = input.changed_files {
            for f in files.iter().take(40) {
                index_lines.push(format!("- `{f}`"));
            }
        }
    }

    if !index_lines.is_empty() {
        let clipped_index = sanitize_output(&index_lines.join("\n"), input.max_summary_bytes).text;
        parts.push(clipped_index);
    }

    if let Some(preview_bytes) = input.preview_bytes
        && preview_bytes > 0
        && !input.diff_text.trim().is_empty()
    {
        let preview_budget = preview_bytes.min(2_800);
        let preview = sanitize_output(input.diff_text, preview_budget);
        if !preview.text.trim().is_empty() {
            parts.push(format!(
                "Compact diff preview (first {}B of {}B):\n```diff\n{}\n```",
                preview_budget.min(input.raw_bytes),
                input.raw_bytes,
                preview.text.trim_end()
            ));
        }
    }

    parts.join("\n\n")
}

fn collect_waived_review_findings(task: &TaskState) -> Vec<ReviewFinding> {
    // Preserve insertion order while moving updated keys to the back (matching JS Map.delete + set).
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, Option<ReviewFinding>> = HashMap::new();

    let mut apply_findings = |findings: Option<&[ReviewFinding]>| {
        let Some(findings) = findings else {
            return;
        };
        for f in findings {
            let key = format!("{}::{}", f.id, f.title);
            if let Some(pos) = order.iter().position(|k| k == &key) {
                order.remove(pos);
            }
            order.push(key.clone());
            let val = if f.disposition == Some(ReviewFindingDisposition::Waived) {
                Some(f.clone())
            } else {
                None
            };
            map.insert(key, val);
        }
    };

    for msg in &task.messages {
        if msg.role != TaskMessageRole::Reviewer {
            continue;
        }
        if let Some(ref rep) = msg.review_report {
            apply_findings(rep.findings.as_deref());
        }
    }
    if let Some(ref latest) = task.latest_review {
        apply_findings(latest.findings.as_deref());
    }

    let waived: Vec<ReviewFinding> = order
        .into_iter()
        .filter_map(|k| map.remove(&k).flatten())
        .collect();
    let start = waived.len().saturating_sub(24);
    waived[start..].to_vec()
}

#[derive(Debug, Clone)]
pub struct ReviewPromptInput<'a> {
    pub pinned_coverage: Option<ReviewEvidenceCoverage>,
    pub budget_bytes: Option<usize>,
    pub project_root: &'a Path,
    pub code_root: &'a Path,
    pub task: &'a TaskState,
    pub diff_text: &'a str,
    pub changed_files: &'a [String],
    pub changed_file_details: Option<&'a [ChangedFile]>,
    pub diff_stats: Option<TaskDiffStats>,
    pub previous_review: Option<&'a ReviewReport>,
    pub baseline_head: Option<&'a str>,
    pub code_tree_hash: Option<&'a str>,
    pub incremental_diff_text: Option<&'a str>,
    pub incremental_files: Option<&'a [String]>,
    pub incremental_diff_truncated: Option<bool>,
    pub previous_reviewed_commit: Option<&'a str>,
    pub user_focus: Option<&'a str>,
    pub output_language: Option<OutputLanguage>,
}

const REVIEW_OUTPUT_SCHEMA_JSON: &str = r#"{
  "verdict": "pass | concern | block",
  "summary": "One concise sentence summarizing the conclusion (do not prefix with 'Verdict:' or '结论 block')",
  "verificationNote": "Optional 1-line note on commands and checks verified, unverified scope, and workspace cleanliness",
  "findings": [
    {
      "id": "F-1",
      "severity": "high | medium | low",
      "title": "Short issue title",
      "detail": "Concrete failure path and why it matters",
      "files": [
        "path/to/file.ts"
      ],
      "suggestion": "Minimal, practical fix"
    }
  ]
}"#;

pub fn build_review_prompt_with_metrics(input: &ReviewPromptInput<'_>) -> BuiltPromptWithMetrics {
    let plan_content = read_task_plan_markdown(input.project_root, &input.task.id)
        .ok()
        .flatten();
    let prior_review_count = input
        .task
        .messages
        .iter()
        .filter(|m| m.role == TaskMessageRole::Reviewer)
        .count();
    let review_round = prior_review_count.max(usize::from(input.task.latest_review.is_some())) + 1;
    let is_re_review = review_round > 1;
    let inc_diff_raw = input.incremental_diff_text.unwrap_or("");
    let has_incremental_diff = is_re_review && !inc_diff_raw.trim().is_empty();
    let raw_incremental_bytes = inc_diff_raw.len();
    let raw_diff_bytes = input.diff_text.len();
    let inline_incremental_diff =
        has_incremental_diff && raw_incremental_bytes <= WORKTREE_DIFF_INLINE_MAX_BYTES;
    let inline_full_diff = raw_diff_bytes > 0 && raw_diff_bytes <= WORKTREE_DIFF_INLINE_MAX_BYTES;

    let all_msg_refs: Vec<&TaskMessage> = input.task.messages.iter().collect();
    let original_request = input
        .task
        .messages
        .iter()
        .find(|m| is_original_user_request(m));
    let requirements = recent_requirements_refs(
        &all_msg_refs,
        input.task.compacted_up_to_message_id.as_deref(),
        None,
        None,
    );
    let checks = input.task.latest_checks.as_ref();
    let prev_rev = input.previous_review.or(input.task.latest_review.as_ref());
    let previous_open_findings: Vec<&ReviewFinding> = prev_rev
        .and_then(|r| r.findings.as_deref())
        .unwrap_or(&[])
        .iter()
        .filter(|f| f.disposition != Some(ReviewFindingDisposition::Waived))
        .collect();
    let waived_findings = collect_waived_review_findings(input.task);

    let mut role_lines: Vec<String> = vec![
        format!(
            "You are an independent heterogeneous **Code Reviewer** inspecting Mangosteen task `{}` (\"{}\"){}.",
            input.task.id,
            input.task.title,
            if is_re_review {
                format!(" — **Re-review Round #{review_round}**")
            } else {
                String::new()
            }
        ),
        format!(
            "- Workspace: `{}` (read-only: DO NOT modify repository files or leave background processes running).",
            input.code_root.display()
        ),
    ];
    if let Some(cov) = input.pinned_coverage {
        role_lines.push("- This is a pinned file-only copy. Read only relative paths here. No project scripts, external tools, network, delegation or live checkout. Git metadata is not mounted.".to_string());
        if cov == ReviewEvidenceCoverage::Partial {
            role_lines.push("- Partial coverage: some changed inputs were withheld. Explicitly report limitations. Do not claim a full pass.".to_string());
        } else {
            role_lines.push("- The cumulative diff is in .mgs-review/changes.patch.".to_string());
        }
    }
    role_lines.push("- Focus on real bugs, regressions, security issues, and test validity with a concrete failure path. Avoid nitpicks and speculative micro-edge-cases.".to_string());
    role_lines.push("- Severity & verdict calibration: `block` ONLY for `high` issues (data loss/corruption, security vulnerability, broken core flow, or definite regression); `concern` for actionable `medium` defects; `pass` when no `high` or material `medium` defect remains.".to_string());
    role_lines.push("- Engineering proportionality: judge risks against the project's actual scope and threat model (do not escalate local single-user/reversible UX edge cases into distributed-transaction or adversarial threat models unless the task explicitly targets them).".to_string());
    role_lines.push(
        "- A pre-existing issue that this task does not make worse must not affect the verdict."
            .to_string(),
    );
    if is_re_review {
        role_lines.push("- Re-review convergence rule: Recheck previous findings against the current code and verify whether the incremental changes introduced any new `high` or concrete `medium` regressions. Do NOT expand scope into new low-probability edge cases on already-reviewed logic, and do NOT re-raise explicitly waived findings. If all previous `high` issues are fixed and no concrete regression was introduced, prefer `pass`.".to_string());
    }
    role_lines.push(format!("- {}", language_directive(input.output_language)));

    let mut entries: Vec<BuiltPromptSectionEntry> = vec![make_section_entry(
        "review_role",
        "审查角色指令",
        0,
        role_lines.join("\n"),
        None,
        false,
    )];

    if let Some(orig) = original_request {
        entries.push(make_section_entry(
            "original_request",
            "原始需求",
            1,
            format_original_request(orig),
            None,
            false,
        ));
    }
    if !requirements.is_empty() {
        entries.push(make_section_entry(
            "recent_requests",
            "近期澄清与修改要求",
            2,
            requirements,
            None,
            false,
        ));
    }
    if let Some(plan_md) = plan_content.as_deref()
        && !plan_md.trim().is_empty()
    {
        let trimmed = plan_md.trim();
        let clipped = clip_head_tail_utf8(trimmed, 4000, 1500, false);
        entries.push(make_section_entry(
            "plan",
            "技术方案 (plan.md)",
            3,
            format!("### Task Plan\n{}", clipped.text),
            Some(trimmed.len()),
            clipped.truncated,
        ));
    }
    if let Some(focus) = input.user_focus.map(str::trim).filter(|s| !s.is_empty()) {
        entries.push(make_section_entry(
            "user_focus",
            "指定审查重点",
            4,
            format!("### Specific Review Request\n{focus}"),
            None,
            false,
        ));
    }
    if !previous_open_findings.is_empty() {
        let lines: Vec<String> = previous_open_findings
            .iter()
            .map(|f| {
                let files_part = match f.files.as_deref() {
                    Some(files) if !files.is_empty() => format!(" ({})", files.join(", ")),
                    _ => String::new(),
                };
                format!(
                    "- [{}] [{}] {}{files_part}",
                    severity_wire_str(f.severity),
                    f.id,
                    f.title
                )
            })
            .collect();
        entries.push(make_section_entry(
            "previous_findings",
            "上一轮待复核项",
            5,
            format!(
                "### Previous Open Findings to Recheck\n{}",
                lines.join("\n")
            ),
            None,
            false,
        ));
    }
    if !waived_findings.is_empty() {
        let lines: Vec<String> = waived_findings
            .iter()
            .map(|f| {
                let reason_part = f
                    .waived_reason
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(|r| format!(" — {r}"))
                    .unwrap_or_default();
                format!(
                    "- [{}] [{}] {}{reason_part}",
                    severity_wire_str(f.severity),
                    f.id,
                    f.title
                )
            })
            .collect();
        entries.push(make_section_entry(
            "waived_findings",
            "已人工豁免项（不再重提）",
            5,
            format!(
                "### Explicitly Waived Findings (Accepted Risk — Do NOT Re-raise)\n{}",
                lines.join("\n")
            ),
            None,
            false,
        ));
    }
    if let (Some(tree_hash), Some(checks_snap)) = (input.code_tree_hash, checks)
        && checks_snap.code_tree_hash.as_deref() == Some(tree_hash)
    {
        let partial_note = if checks_snap.partial == Some(true) {
            let passed_count = checks_snap
                .results
                .iter()
                .filter(|r| r.passed && r.skipped != Some(true))
                .count();
            let applicable = checks_snap
                .applicable_count
                .unwrap_or(checks_snap.results.len() as u64);
            format!(" — PARTIALLY VERIFIED ({passed_count}/{applicable} applicable checks run)")
        } else {
            String::new()
        };
        let lines: Vec<String> = checks_snap
            .results
            .iter()
            .map(|r| {
                let status = if r.skipped == Some(true) {
                    "skipped"
                } else if r.cancelled == Some(true) {
                    "cancelled"
                } else if r.timed_out {
                    "timed_out"
                } else if r.passed {
                    "passed"
                } else {
                    "failed"
                };
                format!("- {}: {status}", r.name)
            })
            .collect();
        entries.push(make_section_entry(
            "checks_snapshot",
            "当前快照 Checks 结果",
            6,
            format!(
                "### Checks on This Code Snapshot (not proof of coverage{partial_note})\n{}",
                lines.join("\n")
            ),
            None,
            false,
        ));
    }

    entries.push(format_changed_files_section(
        input.changed_files,
        input.changed_file_details,
        input.diff_stats,
        7,
    ));

    if has_incremental_diff {
        let since_label = input
            .previous_reviewed_commit
            .map(|c| format!(" (since `{}`)", slice_chars_head(c, 9)))
            .unwrap_or_default();
        let inc_files = input.incremental_files.unwrap_or(&[]);
        let inc_files_header = if !inc_files.is_empty() {
            let shown_len = inc_files.len().min(30);
            let listed: Vec<String> = inc_files[..shown_len]
                .iter()
                .map(|f| format!("`{f}`"))
                .collect();
            let extra = if inc_files.len() > shown_len {
                format!(" (+{} more)", inc_files.len() - shown_len)
            } else {
                String::new()
            };
            format!(
                "\nChanged since last review ({}): {}{extra}\n",
                inc_files.len(),
                listed.join(", ")
            )
        } else {
            String::new()
        };
        let inspect_inc_cmd = if input.pinned_coverage.is_some() {
            ".mgs-review/incremental.patch".to_string()
        } else if let Some(prev_commit) = input.previous_reviewed_commit {
            format!("git diff {prev_commit} -- <path>")
        } else {
            "git diff HEAD -- <path>".to_string()
        };

        if inline_incremental_diff {
            let inc_trunc_note = if input.incremental_diff_truncated == Some(true) {
                format!(
                    "\n> Note: Incremental diff was truncated; inspect full per-file changes via `{inspect_inc_cmd}`.\n"
                )
            } else {
                String::new()
            };
            entries.push(make_section_entry(
                "incremental_diff",
                "自上次审查后的增量 Diff",
                7,
                format!(
                    "### Incremental Diff Since Last Review{since_label}{inc_files_header}{inc_trunc_note}\n```diff\n{inc_diff_raw}\n```"
                ),
                Some(raw_incremental_bytes),
                input.incremental_diff_truncated == Some(true),
            ));
        } else {
            let inc_pointer_body = build_large_diff_pointer_body(&LargeDiffPointerInput {
                diff_text: inc_diff_raw,
                raw_bytes: raw_incremental_bytes,
                code_root: input.code_root,
                inspect_cmd: &inspect_inc_cmd,
                changed_files: Some(inc_files),
                changed_file_details: None,
                diff_stats: None,
                pinned_patch_path: input
                    .pinned_coverage
                    .map(|_| ".mgs-review/incremental.patch"),
                max_summary_bytes: 2_400,
                preview_bytes: None,
                label: "Incremental diff",
            });
            entries.push(make_section_entry(
                "incremental_diff",
                "自上次审查后的增量 Diff（按需检查）",
                7,
                format!(
                    "### Incremental Changes Since Last Review{since_label}{inc_files_header}\n{inc_pointer_body}"
                ),
                Some(raw_incremental_bytes),
                true,
            ));
        }
    }

    let baseline = input
        .baseline_head
        .map(|h| format!(" (relative to `{h}`)"))
        .unwrap_or_default();
    let inspect_diff_cmd = match input.baseline_head {
        Some(h) => format!("git diff {h} -- <path>"),
        None => "git diff -- <path>".to_string(),
    };
    let diff_heading = if has_incremental_diff {
        format!("### Cumulative Worktree Diff (Background Context){baseline}")
    } else {
        format!("### Worktree Diff{baseline}")
    };

    if inline_full_diff {
        entries.push(make_section_entry(
            "worktree_diff",
            if has_incremental_diff {
                "累计 Worktree Diff（背景参考）"
            } else {
                "Worktree Diff"
            },
            8,
            format!("{diff_heading}\n```diff\n{}\n```", input.diff_text),
            Some(raw_diff_bytes),
            false,
        ));
    } else if raw_diff_bytes > 0 {
        let pointer_body = build_large_diff_pointer_body(&LargeDiffPointerInput {
            diff_text: input.diff_text,
            raw_bytes: raw_diff_bytes,
            code_root: input.code_root,
            inspect_cmd: &inspect_diff_cmd,
            changed_files: Some(input.changed_files),
            changed_file_details: input.changed_file_details,
            diff_stats: input.diff_stats,
            pinned_patch_path: input.pinned_coverage.map(|_| ".mgs-review/changes.patch"),
            max_summary_bytes: 3_000,
            preview_bytes: None,
            label: if has_incremental_diff {
                "Cumulative diff"
            } else {
                "Full diff"
            },
        });
        let pointer_heading = if input.pinned_coverage.is_some() {
            diff_heading
        } else {
            format!(
                "### {}{baseline}",
                if has_incremental_diff {
                    "Cumulative Worktree Changes (On-Demand Inspection)"
                } else {
                    "Worktree Diff Inspection Guide"
                }
            )
        };
        entries.push(make_section_entry(
            "worktree_diff",
            if has_incremental_diff {
                "累计 Worktree Diff（按需检查）"
            } else {
                "Worktree Diff（按需检查）"
            },
            8,
            format!("{pointer_heading}\n{pointer_body}"),
            Some(raw_diff_bytes),
            true,
        ));
    }

    entries.push(make_section_entry(
        "output_format",
        "输出格式约束",
        9,
        [
            "### Output Format",
            "The UI renders `summary`, `findings`, and `verificationNote` directly from the `mangosteen-review` JSON block as an interactive checklist.",
            "- Do NOT repeat individual findings (titles, explanations, suggestions, or file lists) in Markdown prose.",
            "- Output a single fenced `mangosteen-review` JSON block (add brief Markdown before it ONLY if there is cross-cutting context not captured in the JSON fields):",
            "```mangosteen-review",
            REVIEW_OUTPUT_SCHEMA_JSON,
            "```",
        ]
        .join("\n"),
        None,
        false,
    ));

    finalize_prompt_sections(entries, input.budget_bytes)
}

pub fn build_review_prompt(input: &ReviewPromptInput<'_>) -> String {
    build_review_prompt_with_metrics(input).prompt
}

#[derive(Debug, Clone)]
pub struct ParseReviewReportInput<'a> {
    pub reply_text: &'a str,
    pub reviewer_harness: &'a str,
    pub reviewer_model: &'a str,
    pub reviewed_code_tree_hash: Option<&'a str>,
    pub reviewed_base_branch_head: Option<&'a str>,
    pub reviewed_commit: Option<&'a str>,
    pub reviewer_session_id: Option<&'a str>,
}

pub fn parse_review_report_from_reply(input: &ParseReviewReportInput<'_>) -> ReviewReport {
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static EXPLICIT_VERDICT_RE: OnceLock<Regex> = OnceLock::new();
    static LEADING_HASHES_RE: OnceLock<Regex> = OnceLock::new();

    let block_re =
        BLOCK_RE.get_or_init(|| Regex::new(r"(?i)```mangosteen-review\s*\n([\s\S]*?)```").unwrap());
    let explicit_verdict_re = EXPLICIT_VERDICT_RE.get_or_init(|| {
        Regex::new(r"(?im)^\s*(?:[-*]\s*)?(?:\*\*)?(?:verdict|结论)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(pass|concern|block)(?:\*\*)?\b").unwrap()
    });
    let leading_hashes_re = LEADING_HASHES_RE.get_or_init(|| Regex::new(r"^#+\s*").unwrap());

    let raw = input.reply_text.trim();
    let mut verdict = ReviewVerdict::Concern;
    let mut parsed_structured_verdict = false;
    let mut summary = String::new();
    let mut verification_note: Option<String> = None;
    let mut findings: Option<Vec<ReviewFinding>> = None;
    let mut verified_checks: Option<Vec<ReviewVerifiedCheck>> = None;

    if let Some(caps) = block_re.captures(raw)
        && let Some(json_body) = caps.get(1)
        && let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(json_body.as_str())
    {
        if let Some(v) = parsed.get("verdict").and_then(Value::as_str) {
            match v {
                "pass" => {
                    verdict = ReviewVerdict::Pass;
                    parsed_structured_verdict = true;
                }
                "concern" => {
                    verdict = ReviewVerdict::Concern;
                    parsed_structured_verdict = true;
                }
                "block" => {
                    verdict = ReviewVerdict::Block;
                    parsed_structured_verdict = true;
                }
                _ => {}
            }
        }
        if let Some(s) = parsed
            .get("summary")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            summary = sanitize_output(&strip_review_verdict_prefix(s), 2000).text;
        }
        if let Some(note) = parsed
            .get("verificationNote")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            verification_note = Some(sanitize_output(note, 1500).text);
        }
        if let Some(arr) = parsed.get("findings").and_then(Value::as_array) {
            let parsed_findings: Vec<ReviewFinding> = arr
                .iter()
                .filter_map(Value::as_object)
                .take(32)
                .enumerate()
                .map(|(idx, item)| {
                    let raw_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .map(|s| sanitize_output(s.trim(), 32).text.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("F-{}", idx + 1));
                    let severity = match item.get("severity").and_then(Value::as_str) {
                        Some("high") => ReviewFindingSeverity::High,
                        Some("low") => ReviewFindingSeverity::Low,
                        _ => ReviewFindingSeverity::Medium,
                    };
                    let title = sanitize_output(
                        &json_value_to_js_string(item.get("title"), "Review finding"),
                        300,
                    )
                    .text;
                    let detail = item
                        .get("detail")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| sanitize_output(s, 2000).text);
                    let sanitized_files: Vec<String> = item
                        .get("files")
                        .and_then(Value::as_array)
                        .map(|files| {
                            files
                                .iter()
                                .filter_map(Value::as_str)
                                .map(|f| sanitize_output(f.trim(), 300).text.trim().to_string())
                                .filter(|f| !f.is_empty())
                                .take(12)
                                .collect()
                        })
                        .unwrap_or_default();
                    let suggestion = item
                        .get("suggestion")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| sanitize_output(s, 1500).text);
                    ReviewFinding {
                        id: raw_id,
                        severity,
                        title,
                        detail,
                        files: (!sanitized_files.is_empty()).then_some(sanitized_files),
                        suggestion,
                        disposition: None,
                        waived_reason: None,
                        waived_at: None,
                    }
                })
                .collect();
            if !parsed_findings.is_empty() {
                findings = Some(parsed_findings);
            }
        }
        if let Some(arr) = parsed.get("verifiedChecks").and_then(Value::as_array) {
            let parsed_checks: Vec<ReviewVerifiedCheck> = arr
                .iter()
                .filter_map(Value::as_object)
                .take(32)
                .map(|item| {
                    let raw_name = item.get("name").or_else(|| item.get("criterionId"));
                    let name =
                        sanitize_output(&json_value_to_js_string(raw_name, "check"), 160).text;
                    let status = match item.get("status").and_then(Value::as_str) {
                        Some("passed") => ReviewCheckStatus::Passed,
                        Some("failed") => ReviewCheckStatus::Failed,
                        _ => ReviewCheckStatus::Skipped,
                    };
                    let method = item
                        .get("method")
                        .and_then(Value::as_str)
                        .map(|s| sanitize_output(s, 300).text);
                    let evidence = item
                        .get("evidence")
                        .and_then(Value::as_str)
                        .map(|s| sanitize_output(s, 600).text);
                    ReviewVerifiedCheck {
                        name,
                        status,
                        method,
                        evidence,
                    }
                })
                .collect();
            if !parsed_checks.is_empty() {
                verified_checks = Some(parsed_checks);
            }
        }
    }

    let stripped_markdown = block_re.replace(raw, "").trim().to_string();
    let raw_markdown = if parsed_structured_verdict || !stripped_markdown.is_empty() {
        stripped_markdown
    } else if !raw.is_empty() {
        raw.to_string()
    } else {
        "已完成代码审查。".to_string()
    };
    let markdown = sanitize_output(&raw_markdown, 240 * 1024).text;

    if !parsed_structured_verdict {
        if let Some(caps) = explicit_verdict_re.captures(&markdown)
            && let Some(m) = caps.get(1)
        {
            verdict = match m.as_str().to_ascii_lowercase().as_str() {
                "pass" => ReviewVerdict::Pass,
                "block" => ReviewVerdict::Block,
                _ => ReviewVerdict::Concern,
            };
            parsed_structured_verdict = true;
        } else {
            verdict = ReviewVerdict::Concern;
        }
    }

    if summary.is_empty() {
        let first_line = split_crlf_lines(&markdown)
            .into_iter()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("已完成代码审查");
        let without_hashes = leading_hashes_re.replace(first_line, "");
        let cleaned_first_line =
            sanitize_output(&strip_review_verdict_prefix(without_hashes.trim()), 400).text;
        summary = if parsed_structured_verdict {
            cleaned_first_line
        } else {
            sanitize_output(
                &format!("审查结果未按结构化格式返回，请人工查看正文：{cleaned_first_line}"),
                400,
            )
            .text
        };
    } else if !parsed_structured_verdict {
        summary = sanitize_output(
            &format!("审查结果未按结构化格式返回，请人工查看正文：{summary}"),
            2000,
        )
        .text;
    }

    ReviewReport {
        evidence: None,
        id: format!("rev-{}", random_hex(4)),
        reviewer_harness: input.reviewer_harness.to_string(),
        reviewer_model: input.reviewer_model.to_string(),
        verdict,
        summary,
        markdown,
        verification_note,
        findings,
        verified_checks,
        reviewed_code_tree_hash: input.reviewed_code_tree_hash.map(ToString::to_string),
        reviewed_base_branch_head: input
            .reviewed_base_branch_head
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        reviewed_commit: input
            .reviewed_commit
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        reviewer_session_id: input
            .reviewer_session_id
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        reviewed_at: now_millis_i64(),
    }
}

#[derive(Debug, Clone)]
pub struct OraclePromptInput<'a> {
    pub budget_bytes: Option<usize>,
    pub project_root: &'a Path,
    pub code_root: &'a Path,
    pub task: &'a TaskState,
    pub question: &'a str,
    pub workspace_kind: Option<WorkspaceKind>,
    pub workspace: Option<&'a WorkspaceSignalSummary>,
    pub changed_files: Option<&'a [String]>,
    pub changed_file_details: Option<&'a [ChangedFile]>,
    pub diff_stats: Option<TaskDiffStats>,
    pub baseline_head: Option<&'a str>,
    pub mentions: Option<&'a [TaskFileMention]>,
    pub attachments: Option<&'a [AttachmentMeta]>,
    pub output_language: Option<OutputLanguage>,
}

const ORACLE_OUTPUT_SCHEMA_JSON: &str = r#"{
  "summary": "One concise sentence summarizing the key answer/takeaway",
  "recommendations": [
    {
      "id": "C-1",
      "title": "Short actionable recommendation",
      "detail": "Concrete rationale or minimal implementation step",
      "files": [
        "path/to/file.ts"
      ]
    }
  ]
}"#;

pub fn build_oracle_prompt_with_metrics(input: &OraclePromptInput<'_>) -> BuiltPromptWithMetrics {
    let is_general = input.workspace_kind == Some(WorkspaceKind::General);
    let plan_content = read_task_plan_markdown(input.project_root, &input.task.id)
        .ok()
        .flatten();
    let eligible_messages: Vec<&TaskMessage> = input
        .task
        .messages
        .iter()
        .filter(|m| m.consultation.is_none() && m.delegation.is_none())
        .collect();
    let original_request = eligible_messages
        .iter()
        .copied()
        .find(|m| is_original_user_request(m));
    let requirements = recent_requirements_refs(
        &eligible_messages,
        input.task.compacted_up_to_message_id.as_deref(),
        None,
        None,
    );

    let mut role_lines: Vec<String> = vec![format!(
        "You are an independent heterogeneous **Read-Only Technical Consultant (Oracle)** assisting on Mangosteen task `{}` (\"{}\").",
        input.task.id, input.task.title
    )];
    if is_general {
        role_lines.push(format!(
            "- Workspace: general conversation scratch directory (`{}`, read-only: DO NOT modify files or run destructive commands).",
            input.code_root.display()
        ));
    } else {
        role_lines.push(format!(
            "- Workspace: `{}` (STRICTLY READ-ONLY: DO NOT edit, write, or create files, DO NOT run mutating git/package commands, and DO NOT leave background processes running).",
            input.code_root.display()
        ));
        let base_ref = input
            .baseline_head
            .filter(|s| !s.is_empty())
            .unwrap_or("HEAD");
        role_lines.push(format!(
            "- You have full read-only exploration access to the live worktree: inspect files directly, search with `rg`, and inspect changes with `git status --short` / `git diff {base_ref} -- <path>` as needed to ground your answer in concrete evidence."
        ));
    }
    role_lines.push("- Answer the user's consultation question directly, concisely, and objectively with concrete file/symbol references where applicable. Avoid speculative over-engineering.".to_string());
    role_lines.push(format!("- {}", language_directive(input.output_language)));

    let mut entries: Vec<BuiltPromptSectionEntry> = vec![make_section_entry(
        "oracle_role",
        "跨模型会诊角色指令",
        0,
        role_lines.join("\n"),
        None,
        false,
    )];

    if let Some(orig) = original_request {
        entries.push(make_section_entry(
            "original_request",
            "原始需求",
            1,
            format_original_request(orig),
            None,
            false,
        ));
    }
    if !requirements.is_empty() {
        entries.push(make_section_entry(
            "recent_requests",
            "近期澄清与修改要求",
            2,
            requirements,
            None,
            false,
        ));
    }
    if let Some(plan_md) = plan_content.as_deref()
        && !plan_md.trim().is_empty()
    {
        let trimmed = plan_md.trim();
        let clipped = clip_head_tail_utf8(trimmed, 3200, 1200, false);
        entries.push(make_section_entry(
            "plan",
            "技术方案 (plan.md)",
            3,
            format!("### Task Plan\n{}", clipped.text),
            Some(trimmed.len()),
            clipped.truncated,
        ));
    }
    if !is_general && let Some(ws) = input.workspace {
        let branch = ws.branch.as_deref().unwrap_or("HEAD");
        let base_suffix = ws
            .base_branch
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|b| format!(" (base `{b}`)"))
            .unwrap_or_default();
        let mut ws_lines = vec![
            "### Workspace State".to_string(),
            format!("- Branch: `{branch}`{base_suffix}"),
        ];
        if let Some(bh) = input.baseline_head.filter(|s| !s.is_empty()) {
            ws_lines.push(format!(
                "- Compare baseline: `{}` (inspect changes on demand via `git diff {bh} -- <path>`)",
                slice_chars_head(bh, 12)
            ));
        }
        entries.push(make_section_entry(
            "workspace_status",
            "工作区状态",
            4,
            ws_lines.join("\n"),
            None,
            false,
        ));
    }
    if !is_general
        && (input.changed_file_details.is_some_and(|d| !d.is_empty())
            || input.changed_files.is_some_and(|f| !f.is_empty()))
    {
        entries.push(format_changed_files_section(
            input.changed_files.unwrap_or(&[]),
            input.changed_file_details,
            input
                .diff_stats
                .or_else(|| input.workspace.and_then(|w| w.diff_stats)),
            5,
        ));
    }

    let recent_hist =
        format_recent_history_with_metrics(&eligible_messages, None, 8_000, Some(10), true);
    if !recent_hist.text.trim().is_empty() {
        entries.push(make_section_entry(
            "prior_context",
            "近期对话摘要",
            6,
            format!("### Recent Task Context\n{}", recent_hist.text),
            Some(recent_hist.raw_bytes),
            recent_hist.truncated,
        ));
    }

    let mentions_text = format_mentions(input.mentions);
    if !mentions_text.is_empty() {
        entries.push(make_section_entry(
            "mentions",
            "引用文件",
            7,
            mentions_text,
            None,
            false,
        ));
    }
    let attachments_text =
        format_attachments(input.project_root, &input.task.id, input.attachments);
    if !attachments_text.is_empty() {
        entries.push(make_section_entry(
            "attachments",
            "附件",
            7,
            attachments_text,
            None,
            false,
        ));
    }

    entries.push(make_section_entry(
        "output_format",
        "会诊输出格式",
        8,
        [
            "### Output Format",
            "Write your analysis and answer in clear Markdown.",
            "If you have concrete, actionable recommendations that the user may adopt in one click for the lead model to implement, optionally append a fenced `mangosteen-consultation` JSON block at the end:",
            "```mangosteen-consultation",
            ORACLE_OUTPUT_SCHEMA_JSON,
            "```",
            "If no code action is needed (pure Q&A / explanation), plain Markdown without the JSON fence is completely fine.",
        ]
        .join("\n"),
        None,
        false,
    ));

    entries.push(make_section_entry(
        "user_message",
        "会诊问题",
        9,
        format!("### Consultation Question\n{}", input.question.trim()),
        None,
        false,
    ));

    finalize_prompt_sections(entries, input.budget_bytes)
}

#[derive(Debug, Clone)]
pub struct ParseConsultationInput<'a> {
    pub reply_text: &'a str,
    pub oracle_harness: &'a str,
    pub oracle_model: &'a str,
    pub question: &'a str,
    pub consulted_code_tree_hash: Option<&'a str>,
}

pub fn parse_consultation_from_reply(input: &ParseConsultationInput<'_>) -> TaskConsultationReport {
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static LEADING_HASHES_RE: OnceLock<Regex> = OnceLock::new();

    let block_re = BLOCK_RE
        .get_or_init(|| Regex::new(r"(?i)```mangosteen-consultation\s*\n([\s\S]*?)```").unwrap());
    let leading_hashes_re = LEADING_HASHES_RE.get_or_init(|| Regex::new(r"^#+\s*").unwrap());

    let raw = input.reply_text.trim();
    let mut summary = String::new();
    let mut recommendations: Option<Vec<ConsultationRecommendation>> = None;

    if let Some(caps) = block_re.captures(raw)
        && let Some(json_body) = caps.get(1)
        && let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(json_body.as_str())
    {
        if let Some(s) = parsed
            .get("summary")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            summary = sanitize_output(s, 2000).text;
        }
        if let Some(arr) = parsed.get("recommendations").and_then(Value::as_array) {
            let items: Vec<ConsultationRecommendation> = arr
                .iter()
                .filter_map(Value::as_object)
                .take(32)
                .enumerate()
                .filter_map(|(idx, item)| {
                    let raw_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .map(|s| sanitize_output(s.trim(), 32).text.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("C-{}", idx + 1));
                    let title_str = json_value_to_js_string(item.get("title"), "");
                    let title = sanitize_output(title_str.trim(), 360)
                        .text
                        .trim()
                        .to_string();
                    if title.is_empty() {
                        return None;
                    }
                    let detail = item
                        .get("detail")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| sanitize_output(s, 3000).text);
                    let files: Vec<String> = item
                        .get("files")
                        .and_then(Value::as_array)
                        .map(|fs| {
                            fs.iter()
                                .filter_map(Value::as_str)
                                .map(|f| sanitize_output(f.trim(), 400).text.trim().to_string())
                                .filter(|f| !f.is_empty())
                                .take(16)
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(ConsultationRecommendation {
                        id: raw_id,
                        title,
                        detail,
                        files: (!files.is_empty()).then_some(files),
                    })
                })
                .collect();
            if !items.is_empty() {
                recommendations = Some(items);
            }
        }
    }

    let stripped_markdown = block_re.replace(raw, "").trim().to_string();
    let fallback_md = if !stripped_markdown.is_empty() {
        stripped_markdown.as_str()
    } else if !summary.is_empty() {
        summary.as_str()
    } else if !raw.is_empty() {
        raw
    } else {
        "已完成跨模型会诊。"
    };
    let markdown = sanitize_output(fallback_md, 240 * 1024).text;
    if summary.is_empty() {
        let first_line = split_crlf_lines(&markdown)
            .into_iter()
            .map(|l| leading_hashes_re.replace(l, "").trim().to_string())
            .find(|l| !l.is_empty())
            .unwrap_or_else(|| "已完成跨模型会诊".to_string());
        summary = sanitize_output(&first_line, 400).text;
    }

    TaskConsultationReport {
        id: format!("ask-{}", random_hex(4)),
        oracle_harness: input.oracle_harness.to_string(),
        oracle_model: input.oracle_model.to_string(),
        question: sanitize_output(input.question.trim(), 32 * 1024).text,
        summary,
        markdown,
        recommendations,
        consulted_code_tree_hash: input.consulted_code_tree_hash.map(ToString::to_string),
        consulted_at: now_millis_i64(),
    }
}

#[derive(Debug, Clone)]
pub struct DeliverySummaryPromptInput<'a> {
    pub budget_bytes: Option<usize>,
    pub project_root: &'a Path,
    pub code_root: &'a Path,
    pub task: &'a TaskState,
    pub diff_text: &'a str,
    pub changed_files: &'a [String],
    pub changed_file_details: Option<&'a [ChangedFile]>,
    pub diff_stats: Option<TaskDiffStats>,
    pub baseline_head: Option<&'a str>,
    pub code_tree_hash: Option<&'a str>,
    pub recent_commit_subjects: Option<&'a [String]>,
    pub output_language: Option<OutputLanguage>,
}

const DELIVERY_OUTPUT_SCHEMA_JSON: &str = r#"{
  "subject": "One-line commit subject describing the delivered result (not the original request)",
  "body": "- One bullet per notable change (max 8)\n- …"
}"#;

pub fn build_delivery_summary_prompt_with_metrics(
    input: &DeliverySummaryPromptInput<'_>,
) -> BuiltPromptWithMetrics {
    let plan_content = read_task_plan_markdown(input.project_root, &input.task.id)
        .ok()
        .flatten();
    let diff_raw = input.diff_text;
    let raw_diff_bytes = diff_raw.len();
    let inline_diff = raw_diff_bytes <= WORKTREE_DIFF_INLINE_MAX_BYTES;

    let mut entries: Vec<BuiltPromptSectionEntry> = vec![
        make_section_entry(
            "delivery_role",
            "交付摘要指令",
            0,
            [
                format!(
                    "You are drafting the final **delivery commit text** for Mangosteen task `{}`.",
                    input.task.id
                ),
                format!(
                    "- Workspace: `{}` (read-only: DO NOT modify repository files).",
                    input.code_root.display()
                ),
                "- The Diff below is the sole source of truth: describe only changes actually present in it. Never claim changes that are not in the Diff.".to_string(),
                "- The task title and conversation are weak background hints only. NEVER copy the first user message (it is the original request, often phrased as an instruction) as the subject.".to_string(),
                format!("- {}", language_directive(input.output_language)),
            ]
            .join("\n"),
            None,
            false,
        ),
        make_section_entry(
            "task_title",
            "任务标题（弱参考）",
            1,
            format!(
                "### Task Title (weak hint only, do not copy verbatim)\n{}",
                input.task.title
            ),
            None,
            false,
        ),
    ];

    let all_msg_refs: Vec<&TaskMessage> = input.task.messages.iter().collect();
    let history = format_recent_history_with_metrics(&all_msg_refs, None, 2_400, Some(4), true);
    if !history.text.is_empty() {
        entries.push(make_section_entry(
            "background_conversation",
            "近期对话背景（弱参考）",
            2,
            format!("### Background Conversation (weak hint)\n{}", history.text),
            Some(history.raw_bytes),
            history.truncated,
        ));
    }
    if let Some(plan_md) = plan_content.as_deref()
        && !plan_md.trim().is_empty()
    {
        let trimmed = plan_md.trim();
        let clipped = clip_head_tail_utf8(trimmed, 4000, 1500, false);
        entries.push(make_section_entry(
            "plan",
            "技术方案 (plan.md)",
            3,
            format!("### Task Plan\n{}", clipped.text),
            Some(trimmed.len()),
            clipped.truncated,
        ));
    }

    if let (Some(tree_hash), Some(checks)) =
        (input.code_tree_hash, input.task.latest_checks.as_ref())
        && checks.code_tree_hash.as_deref() == Some(tree_hash)
    {
        let partial_note = if checks.partial == Some(true) {
            let passed_count = checks
                .results
                .iter()
                .filter(|r| r.passed && r.skipped != Some(true))
                .count();
            let applicable = checks
                .applicable_count
                .unwrap_or(checks.results.len() as u64);
            format!("; partially verified ({passed_count}/{applicable} applicable)")
        } else {
            String::new()
        };
        let lines: Vec<String> = checks
            .results
            .iter()
            .map(|r| {
                let status = if r.skipped == Some(true) {
                    "skipped"
                } else if r.cancelled == Some(true) {
                    "cancelled"
                } else if r.timed_out {
                    "timed_out"
                } else if r.passed {
                    "passed"
                } else {
                    "failed"
                };
                format!("- {}: {status}", r.name)
            })
            .collect();
        entries.push(make_section_entry(
            "checks_snapshot",
            "当前快照 Checks 结果",
            4,
            format!(
                "### Checks on This Code Snapshot (name/pass-fail only; do not invent commands{partial_note})\n{}",
                lines.join("\n")
            ),
            None,
            false,
        ));
    }

    if let (Some(tree_hash), Some(review)) =
        (input.code_tree_hash, input.task.latest_review.as_ref())
        && review.reviewed_code_tree_hash.as_deref() == Some(tree_hash)
    {
        let summary_suffix = if review.summary.is_empty() {
            String::new()
        } else {
            format!(" — {}", review.summary)
        };
        entries.push(make_section_entry(
            "review_snapshot",
            "当前快照审查结论",
            5,
            format!(
                "### Review on This Code Snapshot\n- verdict: {}{summary_suffix}",
                verdict_wire_str(review.verdict)
            ),
            None,
            false,
        ));
    }

    entries.push(format_changed_files_section(
        input.changed_files,
        input.changed_file_details,
        input.diff_stats,
        6,
    ));

    if let Some(subjects) = input.recent_commit_subjects {
        let samples: Vec<&String> = subjects
            .iter()
            .filter(|s| !s.trim().is_empty())
            .take(20)
            .collect();
        if !samples.is_empty() {
            let lines: Vec<String> = samples.iter().map(|s| format!("- {s}")).collect();
            entries.push(make_section_entry(
                "commit_style_samples",
                "目标分支提交风格参考",
                7,
                format!(
                    "### Recent Commit Subjects on the Target Branch (style samples)\n{}\n\nIdentify the dominant style (e.g. Conventional Commits vs plain sentences). If the samples are mixed or too few, default to a concise Conventional Commits subject.",
                    lines.join("\n")
                ),
                None,
                false,
            ));
        }
    }

    let baseline = input
        .baseline_head
        .map(|h| format!(" (relative to `{h}`)"))
        .unwrap_or_default();
    let inspect_diff_cmd = match input.baseline_head {
        Some(h) => format!("git diff {h} -- <path>"),
        None => "git diff -- <path>".to_string(),
    };

    if inline_diff {
        entries.push(make_section_entry(
            "worktree_diff",
            "Worktree Diff",
            8,
            format!("### Worktree Diff{baseline}\n```diff\n{diff_raw}\n```"),
            Some(raw_diff_bytes),
            false,
        ));
    } else {
        let pointer_body = build_large_diff_pointer_body(&LargeDiffPointerInput {
            diff_text: diff_raw,
            raw_bytes: raw_diff_bytes,
            code_root: input.code_root,
            inspect_cmd: &inspect_diff_cmd,
            changed_files: Some(input.changed_files),
            changed_file_details: input.changed_file_details,
            diff_stats: input.diff_stats,
            pinned_patch_path: None,
            max_summary_bytes: 3_000,
            preview_bytes: Some(2_400),
            label: "Worktree diff",
        });
        entries.push(make_section_entry(
            "worktree_diff",
            "Worktree Diff（大补丁指针）",
            8,
            format!("### Worktree Diff{baseline}\n{pointer_body}"),
            Some(raw_diff_bytes),
            true,
        ));
    }

    entries.push(make_section_entry(
        "output_format",
        "输出格式约束",
        9,
        [
            "### Output Format",
            "Reply with ONLY a fenced `mangosteen-delivery` JSON block (no prose outside the fence):",
            "```mangosteen-delivery",
            DELIVERY_OUTPUT_SCHEMA_JSON,
            "```",
        ]
        .join("\n"),
        None,
        false,
    ));

    finalize_prompt_sections(entries, input.budget_bytes)
}

pub fn build_delivery_summary_prompt(input: &DeliverySummaryPromptInput<'_>) -> String {
    build_delivery_summary_prompt_with_metrics(input).prompt
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySuggestion {
    pub subject: String,
    pub body: String,
}

fn normalize_delivery_subject(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut subject = sanitize_output(&collapsed, 2000).text.trim().to_string();
    subject = subject
        .trim_start_matches(|c: char| matches!(c, '-' | '#' | '>' | '*') || c.is_whitespace())
        .trim()
        .to_string();
    subject = subject
        .trim_end_matches(|c: char| matches!(c, '。' | '.') || c.is_whitespace())
        .trim()
        .to_string();
    let chars: Vec<char> = subject.chars().collect();
    if chars.len() > 120 {
        let last_space_char_idx = chars[..120].iter().rposition(|&ch| ch == ' ');
        let chosen: String = match last_space_char_idx {
            Some(idx) if idx > 60 => chars[..idx].iter().collect(),
            _ => chars[..120].iter().collect(),
        };
        subject = chosen
            .trim()
            .trim_end_matches(['。', '.'])
            .trim()
            .to_string();
    }
    subject
}

fn normalize_delivery_body(raw: &str, subject: &str) -> String {
    static BULLET_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    let bullet_re = BULLET_PREFIX_RE.get_or_init(|| Regex::new(r"^\s*[-*•]\s*").unwrap());

    let mut seen: HashSet<String> = HashSet::new();
    let mut lines: Vec<String> = Vec::new();
    for raw_line in split_crlf_lines(raw) {
        let stripped = bullet_re.replace(raw_line, "");
        let cleaned = sanitize_output(stripped.trim(), 600)
            .text
            .trim()
            .to_string();
        if cleaned.is_empty() || cleaned == subject {
            continue;
        }
        let key = cleaned.to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        lines.push(format!("- {cleaned}"));
        if lines.len() >= 8 {
            break;
        }
    }
    lines.join("\n")
}

pub fn parse_delivery_suggestion_from_reply(
    reply_text: &str,
    fallback_subject: Option<&str>,
) -> Option<DeliverySuggestion> {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    static STRIP_FENCE_RE: OnceLock<Regex> = OnceLock::new();

    let fence_re = FENCE_RE
        .get_or_init(|| Regex::new(r"(?i)```mangosteen-delivery\s*\n([\s\S]*?)```").unwrap());
    let strip_fence_re = STRIP_FENCE_RE.get_or_init(|| Regex::new(r"(?i)```[a-z-]*|```").unwrap());

    let raw = reply_text.trim();
    if raw.is_empty() {
        return None;
    }

    let mut candidates: Vec<&str> = Vec::new();
    if let Some(caps) = fence_re.captures(raw)
        && let Some(m) = caps.get(1)
    {
        candidates.push(m.as_str().trim());
    }
    candidates.push(raw);
    if let (Some(start), Some(end)) = (raw.find('{'), raw.rfind('}'))
        && end > start
    {
        candidates.push(&raw[start..=end]);
    }

    for candidate in candidates {
        if let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(candidate) {
            let subject = parsed
                .get("subject")
                .and_then(Value::as_str)
                .map(normalize_delivery_subject)
                .unwrap_or_default();
            let body = normalize_delivery_body(
                parsed.get("body").and_then(Value::as_str).unwrap_or(""),
                &subject,
            );
            if subject.is_empty() && body.is_empty() {
                continue;
            }
            let final_subject = if subject.is_empty() {
                normalize_delivery_subject(fallback_subject.unwrap_or(""))
            } else {
                subject
            };
            return Some(DeliverySuggestion {
                subject: final_subject,
                body,
            });
        }
    }

    // Plain-text fallback: first non-empty line is the subject, the rest is the body.
    let plain = strip_fence_re.replace_all(raw, "");
    let lines: Vec<&str> = split_crlf_lines(plain.trim())
        .into_iter()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let first = *lines.first()?;
    let subject = normalize_delivery_subject(first);
    if subject.is_empty() {
        return None;
    }
    let body = normalize_delivery_body(&lines[1..].join("\n"), &subject);
    Some(DeliverySuggestion { subject, body })
}

// ============================================================================
// Trace step summarization & chronological message timeline blocks
// ============================================================================

fn compute_relative_posix_path(base: &Path, target: &Path) -> Option<String> {
    let base_comps: Vec<Component<'_>> = base.components().collect();
    let target_comps: Vec<Component<'_>> = target.components().collect();
    if base_comps.is_empty() || target_comps.is_empty() {
        return None;
    }
    let mut common = 0usize;
    while common < base_comps.len()
        && common < target_comps.len()
        && base_comps[common] == target_comps[common]
    {
        common += 1;
    }
    if common == 0 {
        return None;
    }
    let mut rel = PathBuf::new();
    for _ in common..base_comps.len() {
        rel.push("..");
    }
    for comp in &target_comps[common..] {
        rel.push(comp.as_os_str());
    }
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() { None } else { Some(s) }
}

fn normalize_edited_step_file_path(
    raw_path: &str,
    normalized_code_root: Option<&str>,
) -> Option<String> {
    let trimmed = raw_path.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return None;
    }
    let mut candidate = trimmed;
    if let Some(root) = normalized_code_root {
        let prefix = if root.ends_with('/') {
            root.to_string()
        } else {
            format!("{root}/")
        };
        if candidate == root {
            return None;
        }
        if let Some(stripped) = candidate.strip_prefix(&prefix) {
            candidate = stripped.to_string();
        } else if Path::new(raw_path).is_absolute()
            && let Some(rel) = compute_relative_posix_path(Path::new(root), Path::new(raw_path))
            && !rel.starts_with("..")
            && !Path::new(&rel).is_absolute()
        {
            candidate = rel;
        }
    }
    let stripped = candidate.strip_prefix("./").unwrap_or(&candidate);
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

fn resolve_abs_posix_path(p: &Path) -> String {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    abs.to_string_lossy().replace('\\', "/")
}

pub fn summarize_trace_steps(
    events: &[RunTraceEvent],
    code_root: Option<&Path>,
) -> Option<TaskMessageStepSummary> {
    let mut read_files = 0u64;
    let mut edited_order: Vec<String> = Vec::new();
    let mut edited_set: HashSet<String> = HashSet::new();
    let mut started_call_ids: HashSet<String> = HashSet::new();
    let mut commands_run = 0u64;
    let mut commands_failed = 0u64;
    let mut total_tools = 0u64;
    let mut thinking_count = 0u64;
    let mut thinking_ms_total = 0u64;
    let normalized_code_root = code_root.map(resolve_abs_posix_path);

    let mut insert_edited = |files: &[String]| {
        for f in files {
            if let Some(norm) = normalize_edited_step_file_path(f, normalized_code_root.as_deref())
                && edited_set.insert(norm.clone())
            {
                edited_order.push(norm);
            }
        }
    };

    for ev in events {
        match &ev.payload {
            RunTraceEventPayload::Thinking { duration_ms, .. } => {
                thinking_count += 1;
                if let Some(dur) = *duration_ms
                    && dur > 0
                {
                    thinking_ms_total = thinking_ms_total.saturating_add(dur);
                } else {
                    thinking_ms_total = thinking_ms_total.saturating_add(1500);
                }
            }
            RunTraceEventPayload::ToolStart {
                call_id,
                category,
                files_touched,
                ..
            } => {
                started_call_ids.insert(call_id.clone());
                total_tools += 1;
                match category {
                    RunToolCategory::Read | RunToolCategory::Search => read_files += 1,
                    RunToolCategory::Write => {
                        if let Some(files) = files_touched {
                            insert_edited(files);
                        }
                    }
                    RunToolCategory::Bash => commands_run += 1,
                    _ => {}
                }
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                category,
                is_error,
                files_touched,
                ..
            } => {
                if started_call_ids.insert(call_id.clone()) {
                    total_tools += 1;
                    match category {
                        RunToolCategory::Read | RunToolCategory::Search => read_files += 1,
                        RunToolCategory::Bash => commands_run += 1,
                        _ => {}
                    }
                }
                if *category == RunToolCategory::Write
                    && let Some(files) = files_touched
                {
                    insert_edited(files);
                }
                if *category == RunToolCategory::Bash && *is_error == Some(true) {
                    commands_failed += 1;
                }
            }
            _ => {}
        }
    }

    if total_tools == 0 && thinking_count == 0 && edited_order.is_empty() {
        return None;
    }

    let edited_files_count = edited_order.len() as u64;
    edited_order.truncate(500);
    Some(TaskMessageStepSummary {
        thinking_ms: (thinking_count > 0).then_some(thinking_ms_total),
        read_files,
        edited_files: edited_order,
        edited_files_count: Some(edited_files_count),
        commands_run,
        commands_failed,
        total_tools,
    })
}

/// Partition a completed run's trace events + final persisted reply into chronological
/// semantic blocks (`steps` | `prose` | `question`) for cold-load rendering without fetching trace JSONL.
///
/// Returns `None` for ordinary single-stage turns (no substantial mid-turn prose and no
/// completed interactive question) so `task.json` incurs zero extra overhead in the common case.
pub fn build_message_timeline_blocks(
    events: &[RunTraceEvent],
    reply_text: &str,
    code_root: Option<&Path>,
    rewrite_prose: Option<&dyn Fn(&str) -> String>,
) -> Option<Vec<TaskMessageBlock>> {
    if events.is_empty() {
        return None;
    }

    // Map completed user-interaction tools (`ask_question` / `elicitation`) by callId.
    let mut completed_question_end_by_call_id: HashMap<&str, &RunTraceEvent> = HashMap::new();
    let mut started_call_ids: HashSet<&str> = HashSet::new();
    let mut last_step_index: Option<usize> = None;

    for (i, ev) in events.iter().enumerate() {
        match &ev.payload {
            RunTraceEventPayload::Thinking { text, .. } => {
                if !text.trim().is_empty() {
                    last_step_index = Some(i);
                }
            }
            RunTraceEventPayload::ToolStart { call_id, .. } => {
                started_call_ids.insert(call_id.as_str());
                last_step_index = Some(i);
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                tool_name,
                is_error,
                ..
            } => {
                if started_call_ids.insert(call_id.as_str()) {
                    last_step_index = Some(i);
                }
                if is_user_interaction_tool(Some(tool_name)) && *is_error != Some(true) {
                    completed_question_end_by_call_id.insert(call_id.as_str(), ev);
                }
            }
            RunTraceEventPayload::ContextCompaction { .. }
            | RunTraceEventPayload::UserSteer { .. }
            | RunTraceEventPayload::ApprovalRequested { .. } => {
                last_step_index = Some(i);
            }
            RunTraceEventPayload::ApprovalResolved {
                resolution:
                    ApprovalResolutionStatus::Denied
                    | ApprovalResolutionStatus::AutoDenied
                    | ApprovalResolutionStatus::Cancelled,
                ..
            } => {
                last_step_index = Some(i);
            }
            _ => {}
        }
    }

    let mut blocks: Vec<TaskMessageBlock> = Vec::new();
    let mut step_buffer: Vec<RunTraceEvent> = Vec::new();
    let mut emitted_prose_texts: Vec<String> = Vec::new();
    let mut emitted_commentary_texts: Vec<String> = Vec::new();
    let mut handled_question_call_ids: HashSet<String> = HashSet::new();
    let mut has_non_trivial_split = false;
    let mut has_post_step_assistant_message = false;

    let flush_step_buffer = |step_buffer: &mut Vec<RunTraceEvent>,
                             blocks: &mut Vec<TaskMessageBlock>| {
        if step_buffer.is_empty() {
            return;
        }
        if let Some(raw_summary) = summarize_trace_steps(step_buffer, code_root) {
            let safe_edited_files: Vec<String> = raw_summary
                .edited_files
                .iter()
                .map(|f| sanitize_output(f, 1024).text.trim().to_string())
                .filter(|f| is_safe_text_str(f, 1024, false))
                .collect();
            let edited_files_count = raw_summary
                .edited_files_count
                .map(|c| c.max(safe_edited_files.len() as u64));
            blocks.push(TaskMessageBlock::Steps {
                summary: TaskMessageStepSummary {
                    thinking_ms: raw_summary.thinking_ms,
                    read_files: raw_summary.read_files,
                    edited_files: safe_edited_files.into_iter().take(500).collect(),
                    edited_files_count,
                    commands_run: raw_summary.commands_run,
                    commands_failed: raw_summary.commands_failed,
                    total_tools: raw_summary.total_tools,
                },
            });
        }
        step_buffer.clear();
    };

    for (i, ev) in events.iter().enumerate() {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                let clean = text.trim();
                if clean.is_empty() {
                    continue;
                }
                if last_step_index.is_some_and(|last| i < last) {
                    let next_tool_name = find_next_tool_name_after(events, i);
                    let is_commentary = is_brief_pre_tool_commentary(clean, next_tool_name, *phase);
                    flush_step_buffer(&mut step_buffer, &mut blocks);
                    let rewritten_clean = match rewrite_prose {
                        Some(rw) => rw(clean).trim().to_string(),
                        None => clean.to_string(),
                    };
                    if rewritten_clean.is_empty() {
                        continue;
                    }
                    blocks.push(TaskMessageBlock::Prose {
                        text: rewritten_clean.clone(),
                        commentary: is_commentary.then_some(true),
                    });
                    if is_commentary {
                        emitted_commentary_texts.push(rewritten_clean);
                    } else {
                        emitted_prose_texts.push(rewritten_clean);
                    }
                    has_non_trivial_split = true;
                } else {
                    has_post_step_assistant_message = true;
                }
                continue;
            }
            RunTraceEventPayload::ToolStart {
                call_id,
                tool_name,
                summary,
                ..
            } if is_user_interaction_tool(Some(tool_name))
                && completed_question_end_by_call_id.contains_key(call_id.as_str()) =>
            {
                flush_step_buffer(&mut step_buffer, &mut blocks);
                let end_ev = completed_question_end_by_call_id[call_id.as_str()];
                handled_question_call_ids.insert(call_id.clone());
                let safe_call_id = sanitize_output(call_id.trim(), 256).text.trim().to_string();
                if safe_call_id.is_empty() {
                    continue;
                }
                let (end_summary, end_output, end_duration_ms) = match &end_ev.payload {
                    RunTraceEventPayload::ToolEnd {
                        summary,
                        output,
                        duration_ms,
                        ..
                    } => (summary.as_str(), output.as_deref(), *duration_ms),
                    _ => ("", None, None),
                };
                let raw_title_src = if !end_summary.trim().is_empty() {
                    end_summary.trim()
                } else if !summary.trim().is_empty() {
                    summary.trim()
                } else {
                    tool_name.as_str()
                };
                let raw_title = raw_title_src
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                let safe_title = {
                    let t1 = sanitize_output(&raw_title, 400).text.trim().to_string();
                    if !t1.is_empty() {
                        t1
                    } else {
                        let t2 = sanitize_output(tool_name, 200).text.trim().to_string();
                        if !t2.is_empty() {
                            t2
                        } else {
                            "提问".to_string()
                        }
                    }
                };
                let safe_answer_summary = end_output
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| sanitize_output(s, 2000).text.trim().to_string())
                    .filter(|s| !s.is_empty());
                let duration_ms = match end_duration_ms {
                    Some(d) => d,
                    None => end_ev.ts.saturating_sub(ev.ts).max(0) as u64,
                };
                blocks.push(TaskMessageBlock::Question {
                    call_id: safe_call_id,
                    title: safe_title,
                    answer_summary: safe_answer_summary,
                    duration_ms: (duration_ms > 0).then_some(duration_ms),
                });
                has_non_trivial_split = true;
                continue;
            }
            RunTraceEventPayload::ToolEnd { call_id, .. }
                if handled_question_call_ids.contains(call_id) =>
            {
                continue;
            }
            _ => {}
        }

        step_buffer.push(ev.clone());
    }
    flush_step_buffer(&mut step_buffer, &mut blocks);

    if !has_non_trivial_split || blocks.is_empty() {
        return None;
    }

    let trimmed_reply = reply_text.trim();
    if !trimmed_reply.is_empty() {
        if !emitted_prose_texts.is_empty() {
            let m = match_rendered_prose_prefix(trimmed_reply, &emitted_prose_texts);
            // Fail-closed guard: EVERY emitted inline prose segment must match the persisted reply
            // prefix cleanly, otherwise omit optional blocks so no segment can ever render twice.
            if !m.matched_all {
                return None;
            }
            if !m.remaining.is_empty() {
                blocks.push(TaskMessageBlock::Prose {
                    text: m.remaining,
                    commentary: None,
                });
            }
        } else if !is_fallback_commentary_reply(
            trimmed_reply,
            false,
            has_post_step_assistant_message,
            &emitted_commentary_texts,
        ) {
            blocks.push(TaskMessageBlock::Prose {
                text: trimmed_reply.to_string(),
                commentary: None,
            });
        }
    }

    if blocks.is_empty() || blocks.len() > MAX_MESSAGE_BLOCKS {
        return None;
    }

    let raw_val = serde_json::to_value(&blocks).ok()?;
    if validate_message_blocks(&raw_val, "taskMessage.blocks").is_err() {
        return None;
    }

    Some(blocks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mgs_core::engine::{
        AppendTaskMessageInput, CreateTaskInput, InitProjectInput, append_task_message,
        create_task, init_project, read_task_state, save_task_plan,
    };
    use tempfile::TempDir;

    #[test]
    fn prompt_budget_bytes_matches_ts_formula() {
        assert_eq!(prompt_budget_bytes(Some(4096), ""), 9216);
        assert_eq!(prompt_budget_bytes(None, "hello"), 64 * 1024 + 5);
    }

    #[tokio::test]
    async fn turn_prompt_watermarks_and_tight_budget_never_drop_user_input() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        init_project(root, InitProjectInput::default())
            .await
            .unwrap();
        let task = create_task(
            root,
            CreateTaskInput {
                title: Some("Small window".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(TaskMessageRole::User, "Use SQLite"),
            None,
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(TaskMessageRole::User, "Use PostgreSQL instead"),
            None,
        )
        .await
        .unwrap();
        append_task_message(
            root,
            &task.id,
            AppendTaskMessageInput::new(TaskMessageRole::Assistant, "trace".repeat(4000)),
            None,
        )
        .await
        .unwrap();
        save_task_plan(root, &task.id, &"SQLite ".repeat(500))
            .await
            .unwrap();

        let state = read_task_state(root, &task.id).unwrap();
        let budget = prompt_budget_bytes(Some(4096), "");
        let built = build_turn_prompt_with_metrics(&TurnPromptInput {
            budget_bytes: Some(budget),
            project_root: root,
            code_root: root,
            task: &state,
            user_text: "检查索引",
            mode: TaskInteractionMode::Auto,
            workspace_kind: None,
            handoff_mode: RunHandoffMode::FreshHandoff,
            last_synced_message_id: None,
            cursor: None,
            cursor_tracks_plan_hash: None,
            workspace: None,
            external_code_changes: None,
            upstream_drift: None,
            mentions: None,
            attachments: None,
            skill_name: None,
            output_language: None,
            checks: None,
            mcp_servers: None,
            mcp_signature: None,
            exclude_message_id: None,
        });
        assert!(built.prompt.len() <= budget);
        assert!(built.truncated_sections.contains(&"plan".to_string()));
        assert!(built.prompt.contains("已截断"));
        assert!(built.prompt.contains("PostgreSQL"));
        assert!(built.prompt.ends_with("检查索引"));
        assert!(built.role_prefix.is_some());
        assert!(built.prompt_without_role_prefix.is_some());

        // Native resume with matching watermarks produces zero-byte wrapper.
        let cursor = ProviderSessionCursor {
            harness: "agy".to_string(),
            model: "gemini-4-neon".to_string(),
            session_id: "sess-1".to_string(),
            last_synced_message_id: state.messages.last().map(|m| m.id.clone()),
            last_synced_run_id: None,
            last_synced_at: 1_000,
            last_dispatch_id: "run-0".to_string(),
            dispatch_seq: None,
            healthy: true,
            last_synced_plan_hash: compute_plan_hash(Some(&"SQLite ".repeat(500))),
            last_synced_code_tree_hash: None,
            last_synced_head: None,
            last_synced_base_branch_head: Some("sha-11111111".to_string()),
            last_synced_mode: Some(TaskInteractionMode::Auto),
            last_synced_output_language: Some(OutputLanguage::ZhCn),
            last_synced_mcp_signature: None,
            reuse_key: None,
        };
        let drift = UpstreamBaseDriftReport {
            base_branch: "main".to_string(),
            behind_commits: 2,
            changed_files: vec!["src/core/engine.ts".to_string()],
            current_base_branch_head: Some("sha-11111111".to_string()),
        };
        let unchanged = build_turn_prompt_with_metrics(&TurnPromptInput {
            budget_bytes: None,
            project_root: root,
            code_root: root,
            task: &state,
            user_text: "继续",
            mode: TaskInteractionMode::Auto,
            workspace_kind: None,
            handoff_mode: RunHandoffMode::NativeResume,
            last_synced_message_id: None,
            cursor: Some(&cursor),
            cursor_tracks_plan_hash: None,
            workspace: None,
            external_code_changes: None,
            upstream_drift: Some(&drift),
            mentions: None,
            attachments: None,
            skill_name: None,
            output_language: Some(OutputLanguage::ZhCn),
            checks: None,
            mcp_servers: None,
            mcp_signature: None,
            exclude_message_id: None,
        });
        assert_eq!(unchanged.prompt, "继续");
    }

    #[tokio::test]
    async fn large_diff_pointerization_and_review_delivery_parsers() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        init_project(root, InitProjectInput::default())
            .await
            .unwrap();
        let task = create_task(
            root,
            CreateTaskInput {
                title: Some("Large diff test".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let state = read_task_state(root, &task.id).unwrap();

        let mut big_lines = vec![
            "diff --git a/src/alpha.ts b/src/alpha.ts".to_string(),
            "--- a/src/alpha.ts".to_string(),
            "+++ b/src/alpha.ts".to_string(),
            "@@ -10,4 +10,160 @@ export function processAlpha()".to_string(),
            "-const oldAlpha = 1;".to_string(),
        ];
        for i in 0..160 {
            big_lines.push(format!("+export const alpha_{i} = \"{}\";", "a".repeat(45)));
        }
        let big_diff = big_lines.join("\n");
        assert!(big_diff.len() > WORKTREE_DIFF_INLINE_MAX_BYTES);

        let files = vec!["src/alpha.ts".to_string()];
        let rev = build_review_prompt_with_metrics(&ReviewPromptInput {
            pinned_coverage: None,
            budget_bytes: None,
            project_root: root,
            code_root: root,
            task: &state,
            diff_text: &big_diff,
            changed_files: &files,
            changed_file_details: None,
            diff_stats: Some(TaskDiffStats {
                files_changed: 1,
                additions: 160,
                deletions: 1,
            }),
            previous_review: None,
            baseline_head: Some("deadbeef"),
            code_tree_hash: Some("hash-b"),
            incremental_diff_text: None,
            incremental_files: None,
            incremental_diff_truncated: None,
            previous_reviewed_commit: None,
            user_focus: None,
            output_language: None,
        });
        let diff_sec = rev
            .sections
            .iter()
            .find(|s| s.key == "worktree_diff")
            .unwrap();
        assert!(diff_sec.truncated);
        assert!(diff_sec.final_bytes <= WORKTREE_DIFF_INLINE_MAX_BYTES as u64);
        assert!(rev.prompt.contains(">8KB"));
        assert!(rev.prompt.contains("`src/alpha.ts` (+160/-1)"));
        assert!(rev.prompt.contains("git diff deadbeef -- <path>"));

        let parsed_rev = parse_review_report_from_reply(&ParseReviewReportInput {
            reply_text: "```mangosteen-review\n{\"verdict\":\"block\",\"summary\":\"Verdict: block - Race condition in cache\",\"findings\":[{\"id\":\"F-1\",\"severity\":\"high\",\"title\":\"Cache race\"}]}\n```",
            reviewer_harness: "agy",
            reviewer_model: "gemini-4-neon",
            reviewed_code_tree_hash: Some("hash-b"),
            reviewed_base_branch_head: None,
            reviewed_commit: None,
            reviewer_session_id: None,
        });
        assert_eq!(parsed_rev.verdict, ReviewVerdict::Block);
        assert_eq!(parsed_rev.summary, "Race condition in cache");
        assert_eq!(parsed_rev.findings.as_ref().map(Vec::len), Some(1));

        let parsed_del = parse_delivery_suggestion_from_reply(
            "```mangosteen-delivery\n{\"subject\":\"feat: add cache guard.\",\"body\":\"- Guard concurrent writes\\n- Add unit tests\"}\n```",
            None,
        )
        .unwrap();
        assert_eq!(parsed_del.subject, "feat: add cache guard");
        assert!(parsed_del.body.contains("- Guard concurrent writes"));
    }
}
