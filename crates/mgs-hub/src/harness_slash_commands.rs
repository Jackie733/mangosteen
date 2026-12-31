//! Harness-native slash command policies, filtering, deduplication, and matching.
//!
//! Mirrors `src/hub/harness_slash_commands.ts`.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::types::{HarnessId, HarnessSlashCommand, HarnessSlashCommandSource};

/// Core slash commands owned by the Mangosteen control plane.
/// Never duplicated into harness-native lists or bypassed as raw pass-through commands.
pub const MGS_CORE_SLASH_COMMANDS: &[&str] = &["plan", "review", "check", "compact"];

/// Harness-native commands intentionally filtered out.
/// Kept empty by default so native agent capabilities (including `/swarm` and `/schedule`) remain available.
pub const BLOCKED_HARNESS_SLASH_COMMANDS: &[&str] = &[];

/// Zero-argument query commands (e.g. AGY `/usage`) that should not have a trailing
/// space auto-inserted and must be delivered without trailing context text.
pub const NO_ARG_HARNESS_SLASH_COMMANDS: &[&str] = &["usage"];

const MAX_SLASH_DESCRIPTION_CHARS: usize = 200;
const MAX_SLASH_INPUT_HINT_CHARS: usize = 80;

static VALID_SLASH_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9][a-z0-9_-]{0,47}$").expect("valid slash name re"));

static LEADING_SLASH_CMD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/([a-z0-9][a-z0-9_-]{0,47})(?:(?:\s+([\s\S]*))|$)")
        .expect("valid leading slash cmd re")
});

static WHITESPACE_RUN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid whitespace re"));

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawHarnessSlashCommand {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub input_hint: Option<String>,
    #[serde(default)]
    pub source: Option<HarnessSlashCommandSource>,
}

impl From<HarnessSlashCommand> for RawHarnessSlashCommand {
    fn from(cmd: HarnessSlashCommand) -> Self {
        Self {
            name: Some(cmd.name),
            description: Some(cmd.description),
            input_hint: cmd.input_hint,
            source: cmd.source,
        }
    }
}

impl From<&HarnessSlashCommand> for RawHarnessSlashCommand {
    fn from(cmd: &HarnessSlashCommand) -> Self {
        Self {
            name: Some(cmd.name.clone()),
            description: Some(cmd.description.clone()),
            input_hint: cmd.input_hint.clone(),
            source: cmd.source,
        }
    }
}

/// Lightweight cold-start seed for AGY before the first ACP session pushes
/// `available_commands_update`. Replaced authoritatively once live ACP commands arrive.
pub fn agy_builtin_slash_commands() -> Vec<HarnessSlashCommand> {
    const SEED: &[(&str, &str)] = &[
        ("goal", "持续执行直到指定目标彻底完成"),
        ("browser", "调用浏览器代理执行网页任务"),
        ("grill-me", "通过交互式追问对齐方案细节"),
        ("teamwork", "调用多代理协作处理复杂任务"),
        ("swarm", "启动多代理 Swarm 协同执行"),
        ("schedule", "创建定时提醒或周期任务"),
        ("learn", "复盘经验与纠偏，沉淀为可复用技能或规则"),
        ("boost", "启用 Boost 深度规划与多视角验证"),
        ("usage", "查看当前会话用量与账号配额"),
    ];
    SEED.iter()
        .map(|&(name, description)| HarnessSlashCommand {
            name: name.to_string(),
            description: description.to_string(),
            input_hint: None,
            source: Some(HarnessSlashCommandSource::Builtin),
        })
        .collect()
}

pub fn builtin_slash_commands_for_harness(
    harness_id: HarnessId,
) -> Option<Vec<HarnessSlashCommand>> {
    if harness_id == HarnessId::Agy {
        Some(agy_builtin_slash_commands())
    } else {
        None
    }
}

pub fn normalize_slash_command_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() || !VALID_SLASH_NAME_RE.is_match(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn filter_harness_slash_commands(
    _harness_id: HarnessId,
    raw_commands: &[RawHarnessSlashCommand],
    source: HarnessSlashCommandSource,
) -> Vec<HarnessSlashCommand> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw_commands {
        let Some(raw_name) = item.name.as_deref() else {
            continue;
        };
        let Some(name) = normalize_slash_command_name(raw_name) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if MGS_CORE_SLASH_COMMANDS.contains(&lower.as_str())
            || BLOCKED_HARNESS_SLASH_COMMANDS.contains(&lower.as_str())
        {
            continue;
        }
        if !seen.insert(lower) {
            continue;
        }
        let desc = item
            .description
            .as_deref()
            .map(|d| {
                let collapsed = WHITESPACE_RUN_RE.replace_all(d, " ");
                truncate_chars(collapsed.trim(), MAX_SLASH_DESCRIPTION_CHARS)
            })
            .unwrap_or_default();
        let input_hint = item.input_hint.as_deref().and_then(|h| {
            let trimmed = h.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(truncate_chars(trimmed, MAX_SLASH_INPUT_HINT_CHARS))
            }
        });
        out.push(HarnessSlashCommand {
            name,
            description: desc,
            input_hint,
            source: Some(item.source.unwrap_or(source)),
        });
    }
    out
}

pub fn are_harness_slash_commands_equal(
    a: Option<&[HarnessSlashCommand]>,
    b: Option<&[HarnessSlashCommand]>,
) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(left), None) => left.is_empty(),
        (None, Some(right)) => right.is_empty(),
        (Some(left), Some(right)) => {
            if left.len() != right.len() {
                return false;
            }
            left.iter().zip(right.iter()).all(|(l, r)| {
                l.name == r.name
                    && l.description == r.description
                    && l.input_hint.as_deref().unwrap_or("")
                        == r.input_hint.as_deref().unwrap_or("")
                    && l.source == r.source
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedNativeSlashCommand {
    pub command: String,
    pub raw_user_text: String,
    pub is_no_arg_command: bool,
}

/// Checks whether `raw_text` starts with an allowed native slash command for the active harness.
/// Core MGS commands and blocked commands always return `None`.
pub fn match_native_harness_slash_command(
    raw_text: &str,
    commands: Option<&[HarnessSlashCommand]>,
) -> Option<MatchedNativeSlashCommand> {
    let commands = commands?;
    if commands.is_empty() {
        return None;
    }
    let trimmed = raw_text.trim();
    let caps = LEADING_SLASH_CMD_RE.captures(trimmed)?;
    let candidate = caps.get(1)?.as_str().to_ascii_lowercase();
    if MGS_CORE_SLASH_COMMANDS.contains(&candidate.as_str())
        || BLOCKED_HARNESS_SLASH_COMMANDS.contains(&candidate.as_str())
    {
        return None;
    }
    let found = commands
        .iter()
        .find(|cmd| cmd.name.to_ascii_lowercase() == candidate)?;
    let rest = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("");
    Some(MatchedNativeSlashCommand {
        command: found.name.clone(),
        raw_user_text: trimmed.to_string(),
        is_no_arg_command: NO_ARG_HARNESS_SLASH_COMMANDS.contains(&candidate.as_str())
            && rest.is_empty(),
    })
}
