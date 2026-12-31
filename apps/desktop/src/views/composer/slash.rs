//! Pure-Rust slash command parsing, popup filtering, and `SKILL.md` skill merging for Composer.
//!
//! Supports core commands (`/plan`, `/review`, `/check`, `/ask`, `/compact`, `/clear`) plus
//! discovered project & global `SKILL.md` skills (`DiscoveredSkill`).

use mgs_protocol::task::{DiscoveredSkill, SkillSource, SlashCommandKind};
use serde::{Deserialize, Serialize};

/// Kind of slash popup entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlashEntryKind {
    CoreCommand,
    LocalClear,
    Skill,
}

/// A single selectable item in the slash command autocomplete popup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandEntry {
    pub kind: SlashEntryKind,
    pub id: String,
    pub label: String,
    pub description: String,
    pub insert_text: String,
    pub badge: Option<String>,
}

/// Active `/query` token detected at the user's caret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlashTrigger {
    pub start_byte: usize,
    pub end_byte: usize,
    pub query: String,
}

/// Result of parsing a submitted composer string for leading slash commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedSlashInvocation {
    /// `/clear` — clears composer draft locally without sending a turn.
    ClearDraft,
    /// Built-in core slash command (`/plan`, `/review`, `/check`, `/ask`, `/compact`).
    Core {
        command: SlashCommandKind,
        remainder: String,
    },
    /// Discovered `SKILL.md` skill invocation (`/skill-name ...`).
    Skill {
        skill_name: String,
        remainder: String,
    },
    /// Regular user prompt text.
    PlainText(String),
}

const PROJECT_CORE_COMMANDS: &[(&str, &str, &str, SlashEntryKind)] = &[
    (
        "plan",
        "Discuss or refine implementation plan",
        "/plan ",
        SlashEntryKind::CoreCommand,
    ),
    (
        "review",
        "Review current task diff",
        "/review",
        SlashEntryKind::CoreCommand,
    ),
    (
        "check",
        "Run configured project checks",
        "/check",
        SlashEntryKind::CoreCommand,
    ),
    (
        "ask",
        "Cross-model read-only consultation",
        "/ask ",
        SlashEntryKind::CoreCommand,
    ),
    (
        "compact",
        "Compact conversation context",
        "/compact",
        SlashEntryKind::CoreCommand,
    ),
    (
        "clear",
        "Clear current composer draft",
        "/clear",
        SlashEntryKind::LocalClear,
    ),
];

const GENERAL_CORE_COMMANDS: &[(&str, &str, &str, SlashEntryKind)] = &[
    (
        "plan",
        "Discuss or refine implementation plan",
        "/plan ",
        SlashEntryKind::CoreCommand,
    ),
    (
        "ask",
        "Cross-model read-only consultation",
        "/ask ",
        SlashEntryKind::CoreCommand,
    ),
    (
        "compact",
        "Compact conversation context",
        "/compact",
        SlashEntryKind::CoreCommand,
    ),
    (
        "clear",
        "Clear current composer draft",
        "/clear",
        SlashEntryKind::LocalClear,
    ),
];

/// Detects an active leading `/` slash command trigger at `caret_byte` (UTF-8 safe).
///
/// Only triggers at the start of the composer input (ignoring leading whitespace) and before the
/// first whitespace after `/`.
#[must_use]
pub fn detect_slash_trigger(text: &str, caret_byte: usize) -> Option<SlashTrigger> {
    let clamped = clamp_char_boundary(text, caret_byte);
    let prefix = &text[..clamped];
    let trimmed_start = prefix.trim_start();
    let leading_ws = prefix.len() - trimmed_start.len();
    if !trimmed_start.starts_with('/') {
        return None;
    }
    let after_slash = &trimmed_start[1..];
    // Once user types whitespace or newline, slash autocomplete closes.
    if after_slash.chars().any(char::is_whitespace) {
        return None;
    }
    Some(SlashTrigger {
        start_byte: leading_ws,
        end_byte: clamped,
        query: after_slash.to_string(),
    })
}

/// Builds and filters the slash command popup entries combining built-in commands with
/// discovered `SKILL.md` skills (deduplicating reserved names).
#[must_use]
pub fn filter_slash_commands(
    is_general: bool,
    skills: &[DiscoveredSkill],
    query: &str,
) -> Vec<SlashCommandEntry> {
    let base = if is_general {
        GENERAL_CORE_COMMANDS
    } else {
        PROJECT_CORE_COMMANDS
    };

    let mut entries = Vec::with_capacity(base.len() + skills.len());
    let mut seen = std::collections::HashSet::new();

    for &(id, desc, insert_text, kind) in base {
        seen.insert(id.to_ascii_lowercase());
        entries.push(SlashCommandEntry {
            kind,
            id: id.to_string(),
            label: format!("/{id}"),
            description: desc.to_string(),
            insert_text: insert_text.to_string(),
            badge: None,
        });
    }

    for skill in skills {
        let lower = skill.name.to_ascii_lowercase();
        if lower.is_empty() || !seen.insert(lower) {
            continue;
        }
        let source_label = match skill.source {
            SkillSource::Project => "Project Skill",
            SkillSource::User => "Global Skill",
        };
        let description = if skill.description.trim().is_empty() {
            source_label.to_string()
        } else {
            skill.description.trim().to_string()
        };
        entries.push(SlashCommandEntry {
            kind: SlashEntryKind::Skill,
            id: skill.name.clone(),
            label: format!("/{}", skill.name),
            description,
            insert_text: format!("/{} ", skill.name),
            badge: Some(match skill.source {
                SkillSource::Project => "Project".to_string(),
                SkillSource::User => "Global".to_string(),
            }),
        });
    }

    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return entries;
    }

    let mut scored: Vec<(u8, SlashCommandEntry)> = entries
        .into_iter()
        .filter_map(|entry| {
            let id_lower = entry.id.to_ascii_lowercase();
            let desc_lower = entry.description.to_ascii_lowercase();
            if id_lower == q {
                Some((0, entry))
            } else if id_lower.starts_with(&q) {
                Some((1, entry))
            } else if id_lower.contains(&q) {
                Some((2, entry))
            } else if desc_lower.contains(&q) {
                Some((3, entry))
            } else {
                None
            }
        })
        .collect();

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));
    scored.into_iter().map(|(_, e)| e).collect()
}

/// Applies a selected [`SlashCommandEntry`] onto `text` at `trigger`, returning
/// `(next_text, selected_skill_name)`.
#[must_use]
pub fn apply_slash_selection(
    text: &str,
    trigger: &SlashTrigger,
    entry: &SlashCommandEntry,
) -> (String, Option<String>) {
    let start = clamp_char_boundary(text, trigger.start_byte);
    let end = clamp_char_boundary(text, trigger.end_byte);
    let mut next = String::with_capacity(text.len() + entry.insert_text.len());
    next.push_str(&text[..start]);
    next.push_str(&entry.insert_text);
    next.push_str(&text[end..]);

    let skill_name = match entry.kind {
        SlashEntryKind::Skill => Some(entry.id.clone()),
        _ => None,
    };
    (next, skill_name)
}

/// Parses a submitted composer prompt into a structured [`ParsedSlashInvocation`].
#[must_use]
pub fn parse_submitted_slash_command(
    raw_text: &str,
    is_general: bool,
    skills: &[DiscoveredSkill],
) -> ParsedSlashInvocation {
    let trimmed = raw_text.trim();
    if !trimmed.starts_with('/') {
        return ParsedSlashInvocation::PlainText(trimmed.to_string());
    }
    let after_slash = &trimmed[1..];
    let (token, remainder) = match after_slash.find(char::is_whitespace) {
        Some(idx) => (&after_slash[..idx], after_slash[idx..].trim().to_string()),
        None => (after_slash, String::new()),
    };
    let lower = token.to_ascii_lowercase();
    match lower.as_str() {
        "clear" => ParsedSlashInvocation::ClearDraft,
        "plan" => ParsedSlashInvocation::Core {
            command: SlashCommandKind::Plan,
            remainder,
        },
        "ask" => ParsedSlashInvocation::Core {
            command: SlashCommandKind::Ask,
            remainder,
        },
        "compact" => ParsedSlashInvocation::Core {
            command: SlashCommandKind::Compact,
            remainder,
        },
        "review" if !is_general => ParsedSlashInvocation::Core {
            command: SlashCommandKind::Review,
            remainder,
        },
        "check" if !is_general => ParsedSlashInvocation::Core {
            command: SlashCommandKind::Check,
            remainder,
        },
        _ => {
            if let Some(skill) = skills.iter().find(|s| s.name.eq_ignore_ascii_case(token)) {
                ParsedSlashInvocation::Skill {
                    skill_name: skill.name.clone(),
                    remainder,
                }
            } else {
                ParsedSlashInvocation::PlainText(trimmed.to_string())
            }
        }
    }
}

/// Parses discovered skills returned by `DesktopAppController::list_skills` JSON payload.
#[must_use]
pub fn parse_skills_json(payload: &serde_json::Value) -> Vec<DiscoveredSkill> {
    let arr = payload
        .get("skills")
        .and_then(serde_json::Value::as_array)
        .or_else(|| payload.as_array());
    let Some(items) = arr else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|v| serde_json::from_value::<DiscoveredSkill>(v.clone()).ok())
        .collect()
}

fn clamp_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}
