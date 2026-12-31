//! Pure-Rust `@` code-root file mention trigger detection, fuzzy/prefix ranking, and insertion.

use std::fs;
use std::path::Path;

use mgs_protocol::task::TaskFileMention;

/// Active `@query` token detected at the caret in the composer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AtMentionTrigger {
    pub start_byte: usize,
    pub end_byte: usize,
    pub query: String,
}

/// Scored file mention candidate for the `@` autocomplete popup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileMentionCandidate {
    pub path: String,
    pub basename: String,
    pub score: u32,
}

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".mangosteen",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".venv",
    "__pycache__",
];

/// Detects an active `@file-query` mention immediately before `caret_byte`.
///
/// Ignores email-like tokens (`foo@bar`) where the character immediately before `@` is
/// alphanumeric or `_`.
#[must_use]
pub fn detect_at_mention_trigger(text: &str, caret_byte: usize) -> Option<AtMentionTrigger> {
    let clamped = clamp_char_boundary(text, caret_byte);
    let prefix = &text[..clamped];

    // Walk backward to the start of the current whitespace-delimited token.
    let token_start = prefix
        .rfind(char::is_whitespace)
        .map(|i| i + prefix[i..].chars().next().map_or(1, char::len_utf8))
        .unwrap_or(0);
    let token = &prefix[token_start..];
    let at_rel = token.rfind('@')?;
    let at_abs = token_start + at_rel;

    // Ensure `@` is either at token start or preceded by punctuation/bracket, NOT alphanumeric.
    if at_rel > 0 {
        let prev_char = token[..at_rel].chars().next_back()?;
        if prev_char.is_alphanumeric() || prev_char == '_' {
            return None;
        }
    }

    let query = &token[at_rel + 1..];
    if query.chars().any(char::is_whitespace) {
        return None;
    }

    Some(AtMentionTrigger {
        start_byte: at_abs,
        end_byte: clamped,
        query: query.to_string(),
    })
}

/// Ranks code-root relative file paths against a `@` mention `query`.
///
/// Scoring priority:
/// 1. Exact basename match (1000)
/// 2. Basename starts with query (800)
/// 3. Full path starts with query (700)
/// 4. Basename contains query (550)
/// 5. Path segment starts with query (450)
/// 6. Full path contains query (300)
/// 7. Ordered subsequence fuzzy match (100..250)
#[must_use]
pub fn match_file_mentions(
    files: &[String],
    query: &str,
    limit: usize,
) -> Vec<FileMentionCandidate> {
    if limit == 0 {
        return Vec::new();
    }
    let clean_q = query.trim().replace('\\', "/").to_ascii_lowercase();
    let mut results: Vec<FileMentionCandidate> = files
        .iter()
        .filter_map(|raw| {
            let normalized = raw.replace('\\', "/");
            let path = normalized.strip_prefix("./").unwrap_or(&normalized);
            if path.is_empty() {
                return None;
            }
            let basename = path.rsplit('/').next().unwrap_or(path).to_string();
            let score = if clean_q.is_empty() {
                100
            } else {
                score_path_match(path, &basename, &clean_q)?
            };
            Some(FileMentionCandidate {
                path: path.to_string(),
                basename,
                score,
            })
        })
        .collect();

    results.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.path.len().cmp(&b.path.len()))
            .then_with(|| a.path.cmp(&b.path))
    });
    results.truncate(limit);
    results
}

fn score_path_match(path: &str, basename: &str, query_lower: &str) -> Option<u32> {
    let path_lower = path.to_ascii_lowercase();
    let base_lower = basename.to_ascii_lowercase();

    if base_lower == query_lower || path_lower == query_lower {
        return Some(1000);
    }
    if base_lower.starts_with(query_lower) {
        return Some(850 - (base_lower.len().saturating_sub(query_lower.len())).min(100) as u32);
    }
    if path_lower.starts_with(query_lower) {
        return Some(720);
    }
    if let Some(pos) = base_lower.find(query_lower) {
        return Some(600 - pos.min(80) as u32);
    }
    if path_lower
        .split('/')
        .any(|seg| seg.starts_with(query_lower))
    {
        return Some(480);
    }
    if let Some(pos) = path_lower.find(query_lower) {
        return Some(350 - pos.min(100) as u32);
    }

    // Subsequence fuzzy match (e.g. `te.rs` -> `task_engine.rs`)
    let mut q_chars = query_lower.chars().peekable();
    let mut consecutive = 0u32;
    let mut bonus = 0u32;
    for ch in path_lower.chars() {
        if q_chars.peek() == Some(&ch) {
            q_chars.next();
            consecutive += 1;
            bonus = bonus.saturating_add(consecutive.min(5) * 4);
        } else {
            consecutive = 0;
        }
    }
    if q_chars.peek().is_none() {
        Some(120 + bonus.min(130))
    } else {
        None
    }
}

/// Replaces the active `@query` span with `@<selected_path> ` and produces a [`TaskFileMention`].
#[must_use]
pub fn apply_at_mention(
    text: &str,
    trigger: &AtMentionTrigger,
    selected_path: &str,
) -> (String, TaskFileMention) {
    let start = clamp_char_boundary(text, trigger.start_byte);
    let end = clamp_char_boundary(text, trigger.end_byte);
    let clean_path = selected_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();

    let mut next = String::with_capacity(text.len() + clean_path.len() + 3);
    next.push_str(&text[..start]);
    next.push('@');
    next.push_str(&clean_path);
    next.push(' ');
    next.push_str(&text[end..]);

    let mention = TaskFileMention {
        path: clean_path,
        start_line: None,
        end_line: None,
    };
    (next, mention)
}

/// Walks a code root directory bounded by `max_files`, skipping VCS & build directories.
#[must_use]
pub fn collect_code_root_files(root: &Path, max_files: usize) -> Vec<String> {
    let mut files = Vec::new();
    if max_files == 0 || !root.is_dir() {
        return files;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if files.len() >= max_files {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            if files.len() >= max_files {
                break;
            }
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if IGNORED_DIRS.contains(&name.as_ref()) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                subdirs.push(path);
            } else if ft.is_file()
                && let Ok(rel) = path.strip_prefix(root)
            {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !rel_str.is_empty() {
                    files.push(rel_str);
                }
            }
        }
        subdirs.sort();
        for sub in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
    files.sort();
    files
}

fn clamp_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}
