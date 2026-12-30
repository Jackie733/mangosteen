//! Synchronous native permission approval policy for write, plan, and active_review runs.
//!
//! Mirrors `src/hub/approval_policy.ts`.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};

use mgs_protocol::ApprovalKind;
use regex::Regex;
use serde::{Deserialize, Serialize};

/// Permission mode for a run (standalone definition matching `src/hub/drivers/types.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunPermissionPolicy {
    Write,
    Plan,
    ActiveReview,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalProtocol {
    Acp,
    Codex,
}

#[derive(Debug, Clone)]
pub struct ApprovalRequestInput<'a> {
    pub protocol: ApprovalProtocol,
    pub kind: ApprovalKind,
    pub command: Option<&'a str>,
    pub target_paths: Option<&'a [String]>,
}

pub type RunApprovalHandler = Arc<dyn Fn(&ApprovalRequestInput<'_>) -> bool + Send + Sync>;

static SAFE_NULL_OR_FD_REDIRECT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\s)(?:[12]>&[12]|(?:[12]?)>\s*/dev/null)(?:\s|$)")
        .expect("valid safe redirect regex")
});

static SHELL_MUTATION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:\|\s*tee\b|\bsed\s+-i\b|\bfind\b.*\s-(?:delete|exec|execdir|ok|okdir)\b|\bsort\b.*\s-o\b|\bgit\b.*\s(?:--output(?:=|\s)|--ext-diff\b)|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\brmdir\b|\btouch\b|\bchmod\b|\bchown\b|\bln\b|\bdd\b|\btruncate\b|\bgit\s+(?:add|commit|push|checkout|switch|reset|clean|rebase|merge|cherry-pick|revert|stash|branch\s+-[dDmM]|tag\s+-[df]|config|init|apply|am)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|publish)\b|\bpip\s+install\b|\bcargo\s+(?:add|install|publish)\b)",
    )
    .expect("valid shell mutation regex")
});

// Case-sensitive: `git -c k=v` injects arbitrary config (unsafe), whereas `git -C dir` only changes cwd (safe).
static GIT_CONFIG_INJECTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgit\b.*\s-c(?:\s|$)").expect("valid git -c regex"));

static READ_ONLY_SEGMENT_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^\s*(?:(?:cd|pwd|ls|ll|la|tree|cat|head|tail|nl|wc|file|stat|readlink|realpath|which|type|uname|date|basename|dirname|rg|grep|egrep|fgrep|ag|fd|find|cut|sort|uniq|tr|jq|yq|diff|cmp|sed\s+-n|pytest|cargo\s+check|go\s+(?:test|vet)|(?:(?:bun|npx)\s+)?tsc\s+.*--noEmit|bun\s+(?:test|run\s+typecheck)|git(?:\s+(?:-C\s+\S+|--no-pager))*\s+(?:status|diff|log|show|rev-parse|ls-files|ls-tree|branch(?:\s+(?:--list|-a|-r|--show-current))?|describe|merge-base|blame|grep|shortlog|for-each-ref))(?:\s|$))",
    )
    .expect("valid read-only prefix regex")
});

/// Splits a shell command into unquoted segments while inspecting for unquoted
/// redirections or command substitutions.
fn parse_read_only_shell_segments(command: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = command.chars().collect();
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if quote == Some('\'') {
            if ch == '\'' {
                quote = None;
            }
            i += 1;
            continue;
        }

        if quote == Some('"') {
            if escaped {
                escaped = false;
                i += 1;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                i += 1;
                continue;
            }
            if ch == '`' || (ch == '$' && next == Some('(')) {
                return None;
            }
            if ch == '"' {
                quote = None;
            }
            i += 1;
            continue;
        }

        if escaped {
            escaped = false;
            current.push(ch);
            i += 1;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            current.push(ch);
            i += 1;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            current.push('_');
            i += 1;
            continue;
        }
        if ch == '`' || (ch == '$' && next == Some('(')) {
            return None;
        }
        if ch == ';' || ch == '\n' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                segments.push(trimmed.to_string());
            }
            current.clear();
            i += 1;
            continue;
        }
        if (ch == '&' && next == Some('&')) || (ch == '|' && next == Some('|')) {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                segments.push(trimmed.to_string());
            }
            current.clear();
            i += 2;
            continue;
        }
        if ch == '|' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                segments.push(trimmed.to_string());
            }
            current.clear();
            i += 1;
            continue;
        }
        if ch == '&' {
            let prev = i.checked_sub(1).and_then(|idx| chars.get(idx).copied());
            if prev == Some('>') {
                current.push(ch);
                i += 1;
                continue;
            }
            return None;
        }
        current.push(ch);
        i += 1;
    }

    if quote.is_some() {
        return None;
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        segments.push(trimmed.to_string());
    }
    Some(segments)
}

fn strip_safe_redirects(seg: &str) -> String {
    // Repeat replacement because consecutive safe redirects can share a boundary space.
    let mut cur = seg.to_string();
    loop {
        let next = SAFE_NULL_OR_FD_REDIRECT_RE
            .replace_all(&cur, " ")
            .into_owned();
        if next == cur {
            return cur;
        }
        cur = next;
    }
}

pub fn is_safe_read_only_shell_command(command: Option<&str>) -> bool {
    let trimmed = command.unwrap_or("").trim();
    if trimmed.is_empty() {
        return false;
    }
    let Some(segments) = parse_read_only_shell_segments(trimmed) else {
        return false;
    };
    if segments.is_empty() {
        return false;
    }

    for seg in &segments {
        let without_safe = strip_safe_redirects(seg);
        if without_safe.contains('<') || without_safe.contains('>') {
            return false;
        }
        if SHELL_MUTATION_RE.is_match(&without_safe)
            || GIT_CONFIG_INJECTION_RE.is_match(&without_safe)
        {
            return false;
        }
        if !READ_ONLY_SEGMENT_PREFIX_RE.is_match(&without_safe) {
            return false;
        }
    }
    true
}

fn normalize_lexical_path(raw: &str) -> PathBuf {
    let p = Path::new(raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn are_all_paths_allowed(
    target_paths: Option<&[String]>,
    allowed_write_paths: &HashSet<PathBuf>,
) -> bool {
    let Some(targets) = target_paths else {
        return false;
    };
    if targets.is_empty() || allowed_write_paths.is_empty() {
        return false;
    }
    targets
        .iter()
        .all(|p| allowed_write_paths.contains(&normalize_lexical_path(p)))
}

#[derive(Debug, Clone, Default)]
pub struct ApprovalPolicyOptions {
    pub allowed_write_paths: Vec<String>,
}

/// Answers native permission prompts synchronously without blocking on interactive approval modals.
/// - `Write`: permits standard developer workflow without artificial host restrictions.
/// - `Plan` / `ActiveReview`: denies file writes (except explicit `allowed_write_paths`), denies
///   Codex sandbox escape, and allows read-only ACP inspection & verification commands via
///   quote-aware segment validation.
pub fn create_run_approval_policy(
    policy: RunPermissionPolicy,
    _os_sandbox_active: bool,
    opts: ApprovalPolicyOptions,
) -> RunApprovalHandler {
    let allowed: HashSet<PathBuf> = opts
        .allowed_write_paths
        .iter()
        .map(|p| normalize_lexical_path(p))
        .collect();

    Arc::new(move |req: &ApprovalRequestInput<'_>| {
        if policy == RunPermissionPolicy::Write {
            return true;
        }
        if req.kind == ApprovalKind::FileWrite {
            return are_all_paths_allowed(req.target_paths, &allowed);
        }
        if req.protocol == ApprovalProtocol::Codex {
            return false;
        }
        if req.kind == ApprovalKind::Command {
            return is_safe_read_only_shell_command(req.command);
        }
        true
    })
}
