//! Reply segmentation, commentary classification, and prose prefix deduplication helpers.
//!
//! Mirrors `src/core/reply_segments.ts` with exact conservation and backend/frontend parity.

use crate::runs::{AssistantMessagePhase, RunTraceEvent, RunTraceEventPayload};

pub const BRIEF_COMMENTARY_MAX_CHARS: usize = 220;

const USER_INTERACTION_KEYWORDS: &[&str] = &[
    "request_user_input",
    "ask_user_question",
    "askuserquestion",
    "ask_question",
    "elicitation",
    "ask_user",
    "question",
];

/// Identifies human-facing interactive question tools (e.g. `ask_question`, `request_user_input`,
/// ACP `elicitation`). Prose emitted right before such a tool is formal reply text and must never
/// be folded into collapsible investigation steps.
pub fn is_user_interaction_tool(tool_name: Option<&str>) -> bool {
    let normalized = tool_name.unwrap_or("").trim();
    if normalized.is_empty() {
        return false;
    }
    let lower = normalized.to_ascii_lowercase();
    let rest = if let Some(after_run) = lower.strip_prefix("run") {
        let trimmed_after = after_run.trim_start();
        if trimmed_after.len() < after_run.len() {
            trimmed_after
        } else {
            lower.as_str()
        }
    } else {
        lower.as_str()
    };

    for &kw in USER_INTERACTION_KEYWORDS {
        if let Some(after_kw) = rest.strip_prefix(kw) {
            let boundary_ok = match after_kw.chars().next() {
                None => true,
                Some('_') | Some('-') => true,
                Some(ch) => !ch.is_ascii_alphanumeric(),
            };
            if boundary_ok {
                return true;
            }
        }
    }
    false
}

/// Matches JS `/\n\s*\n/`.
fn has_blank_line_separator(text: &str) -> bool {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() < 3 {
        return false;
    }
    lines[1..lines.len() - 1]
        .iter()
        .any(|line| line.chars().all(char::is_whitespace))
}

/// Matches JS `/(?:^|\n)[ \t]*(?:#{1,6}\s+|```|~~~|>\s+|(?:[-*+]|\d+\.)\s+|\|.+\|)/`.
fn has_markdown_block(text: &str) -> bool {
    for raw_line in text.split('\n') {
        let line = raw_line.trim_start_matches([' ', '\t']);
        if line.is_empty() {
            continue;
        }
        // Fenced code blocks: ``` or ~~~
        if line.starts_with("```") || line.starts_with("~~~") {
            return true;
        }
        // ATX headings: #{1,6}\s+
        let hash_count = line.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hash_count)
            && line[hash_count..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace)
        {
            return true;
        }
        // Blockquote: >\s+
        if let Some(after_gt) = line.strip_prefix('>')
            && after_gt.chars().next().is_some_and(char::is_whitespace)
        {
            return true;
        }
        // Unordered list: [-*+]\s+
        if let Some(first) = line.as_bytes().first()
            && matches!(first, b'-' | b'*' | b'+')
            && line[1..].chars().next().is_some_and(char::is_whitespace)
        {
            return true;
        }
        // Ordered list: \d+\.\s+
        let digit_count = line.bytes().take_while(u8::is_ascii_digit).count();
        if digit_count > 0
            && let Some(after_dot) = line[digit_count..].strip_prefix('.')
            && after_dot.chars().next().is_some_and(char::is_whitespace)
        {
            return true;
        }
        // Pipe table row: \|.+\| (greedy across same line; `.` does not match `\r` or `\n`)
        if let Some(after_pipe) = line.strip_prefix('|') {
            let content = after_pipe.trim_end_matches('\r');
            if let Some(pos) = content.rfind('|')
                && pos >= 1
            {
                return true;
            }
        }
    }
    false
}

/// Determines whether an `assistant.message` appearing before a tool call is merely brief
/// transitional commentary (e.g. "Let me check the code first.") rather than substantive reply prose.
pub fn is_brief_pre_tool_commentary(
    text: &str,
    next_tool_name: Option<&str>,
    phase: Option<AssistantMessagePhase>,
) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    if is_user_interaction_tool(next_tool_name) {
        return false;
    }
    if phase == Some(AssistantMessagePhase::FinalAnswer) {
        return false;
    }
    if phase == Some(AssistantMessagePhase::Commentary) {
        return true;
    }
    if trimmed.encode_utf16().count() > BRIEF_COMMENTARY_MAX_CHARS {
        return false;
    }
    if has_blank_line_separator(trimmed) {
        return false;
    }
    if trimmed.split('\n').count() > 2 {
        return false;
    }
    if has_markdown_block(trimmed) {
        return false;
    }
    true
}

#[derive(Debug, Clone)]
struct PendingAssistantSegment {
    text: String,
    phase: Option<AssistantMessagePhase>,
}

/// Unified driver-layer reply segment collector matching `createReplySegmentTracker`.
#[derive(Debug, Clone, Default)]
pub struct ReplySegmentTracker {
    all_segments: Vec<PendingAssistantSegment>,
    retained_segments: Vec<PendingAssistantSegment>,
    pending_segments: Vec<PendingAssistantSegment>,
}

impl ReplySegmentTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_assistant_message(&mut self, text: &str, phase: Option<AssistantMessagePhase>) {
        let clean = text.trim();
        if clean.is_empty() {
            return;
        }
        let entry = PendingAssistantSegment {
            text: clean.to_owned(),
            phase,
        };
        self.all_segments.push(entry.clone());
        self.pending_segments.push(entry);
    }

    pub fn on_tool_call(&mut self, tool_name: Option<&str>) {
        if self.pending_segments.is_empty() {
            return;
        }
        for seg in self.pending_segments.drain(..) {
            if !is_brief_pre_tool_commentary(&seg.text, tool_name, seg.phase) {
                self.retained_segments.push(seg);
            }
        }
    }

    pub fn build_reply(&self) -> String {
        let has_explicit_final = self
            .retained_segments
            .iter()
            .any(|s| s.phase == Some(AssistantMessagePhase::FinalAnswer))
            || self
                .pending_segments
                .iter()
                .any(|s| s.phase == Some(AssistantMessagePhase::FinalAnswer));

        let mut parts: Vec<&str> = self
            .retained_segments
            .iter()
            .map(|s| s.text.as_str())
            .collect();
        for seg in &self.pending_segments {
            if !has_explicit_final || seg.phase != Some(AssistantMessagePhase::Commentary) {
                parts.push(seg.text.as_str());
            }
        }
        let combined = parts.join("\n\n");
        let trimmed = combined.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
        self.all_segments
            .last()
            .map(|s| s.text.trim().to_owned())
            .unwrap_or_default()
    }

    pub fn reset(&mut self) {
        self.all_segments.clear();
        self.retained_segments.clear();
        self.pending_segments.clear();
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PartitionedAssistantMessages {
    pub commentary_notes: Vec<String>,
    pub answer_segments: Vec<String>,
    pub all_assistant_messages: Vec<String>,
}

/// Partitions `assistant.message` trace events into commentary notes and formal answer segments
/// with exact conservation (`commentary_notes.len() + answer_segments.len() == all_assistant_messages.len()`).
pub fn partition_trace_assistant_messages(
    events: &[RunTraceEvent],
) -> PartitionedAssistantMessages {
    let mut commentary_notes = Vec::new();
    let mut retained_answers: Vec<PendingAssistantSegment> = Vec::new();
    let mut all_assistant_messages = Vec::new();
    let mut pending_msgs: Vec<PendingAssistantSegment> = Vec::new();

    for ev in events {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                let clean = text.trim();
                if !clean.is_empty() {
                    all_assistant_messages.push(clean.to_owned());
                    pending_msgs.push(PendingAssistantSegment {
                        text: clean.to_owned(),
                        phase: *phase,
                    });
                }
            }
            RunTraceEventPayload::ToolStart { tool_name, .. } if !pending_msgs.is_empty() => {
                for msg in pending_msgs.drain(..) {
                    if is_brief_pre_tool_commentary(&msg.text, Some(tool_name), msg.phase) {
                        commentary_notes.push(msg.text);
                    } else {
                        retained_answers.push(msg);
                    }
                }
            }
            _ => {}
        }
    }

    let has_explicit_final = retained_answers
        .iter()
        .any(|s| s.phase == Some(AssistantMessagePhase::FinalAnswer))
        || pending_msgs
            .iter()
            .any(|s| s.phase == Some(AssistantMessagePhase::FinalAnswer));

    let mut answer_segments: Vec<String> = retained_answers.into_iter().map(|s| s.text).collect();
    for seg in pending_msgs {
        if has_explicit_final && seg.phase == Some(AssistantMessagePhase::Commentary) {
            commentary_notes.push(seg.text);
        } else {
            answer_segments.push(seg.text);
        }
    }

    PartitionedAssistantMessages {
        commentary_notes,
        answer_segments,
        all_assistant_messages,
    }
}

/// Looks ahead in a chronological trace event array starting after `from_index`
/// to find the first `tool.start` tool name before any subsequent `assistant.message`.
pub fn find_next_tool_name_after(events: &[RunTraceEvent], from_index: usize) -> Option<&str> {
    for ev in events.iter().skip(from_index.saturating_add(1)) {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { .. } => return None,
            RunTraceEventPayload::ToolStart { tool_name, .. } => return Some(tool_name.as_str()),
            _ => {}
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedProsePrefixMatch {
    pub matched_all: bool,
    pub remaining: String,
}

/// Strictly matches and strips every leading inline prose block from a persisted `msg.text`.
pub fn match_rendered_prose_prefix<S: AsRef<str>>(
    full_text: &str,
    rendered_prose_texts: &[S],
) -> RenderedProsePrefixMatch {
    let trimmed_full = full_text.trim();
    if rendered_prose_texts.is_empty() {
        return RenderedProsePrefixMatch {
            matched_all: true,
            remaining: trimmed_full.to_owned(),
        };
    }

    let mut remaining = trimmed_full;
    for seg in rendered_prose_texts {
        let clean_seg = seg.as_ref().trim();
        if clean_seg.is_empty() {
            continue;
        }
        if remaining.is_empty() {
            return RenderedProsePrefixMatch {
                matched_all: false,
                remaining: trimmed_full.to_owned(),
            };
        }
        if remaining == clean_seg {
            remaining = "";
            continue;
        }
        if let Some(after) = remaining.strip_prefix(clean_seg)
            && (after.starts_with('\n') || after.trim().is_empty())
        {
            remaining = after.trim_start();
            continue;
        }
        return RenderedProsePrefixMatch {
            matched_all: false,
            remaining: trimmed_full.to_owned(),
        };
    }

    RenderedProsePrefixMatch {
        matched_all: true,
        remaining: remaining.to_owned(),
    }
}

/// Strips leading paragraphs from a persisted `msg.text` that were already rendered inline.
pub fn strip_rendered_prose_prefix<S: AsRef<str>>(
    full_text: &str,
    rendered_prose_texts: &[S],
) -> String {
    match_rendered_prose_prefix(full_text, rendered_prose_texts).remaining
}

/// Returns `true` when `reply_text` is purely the last commentary note returned as a fallback
/// after an interrupted run with no substantial prose or post-step assistant message.
pub fn is_fallback_commentary_reply<S: AsRef<str>>(
    reply_text: &str,
    has_substantial_inline_prose: bool,
    has_post_step_assistant_message: bool,
    emitted_commentary_texts: &[S],
) -> bool {
    if has_substantial_inline_prose || has_post_step_assistant_message {
        return false;
    }
    let trimmed = reply_text.trim();
    if trimmed.is_empty() {
        return false;
    }
    emitted_commentary_texts
        .last()
        .is_some_and(|last| last.as_ref().trim() == trimmed)
}
