//! Git ref, branch, remote, and GitHub repo slug validation.
//!
//! Mirrors `src/core/validate/git.ts`.

use std::sync::LazyLock;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Map, Value, json};

pub static GIT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{7,64}$").expect("valid regex"));

pub static GITHUB_REPO_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$").expect("valid regex")
});

pub const MAX_GIT_BRANCH_BYTES: usize = 1024;
/// Accommodates any valid branch name plus `refs/remotes/<remote>/` prefix (up to 78 bytes).
pub const MAX_GIT_REF_BYTES: usize = 1280;

fn has_git_ref_forbidden_char(ref_name: &str) -> bool {
    ref_name.bytes().any(|b| {
        b <= 0x20
            || b == 0x7f
            || matches!(b, b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b']' | b'\\')
    })
}

/// Validates a Git ref or branch-like identifier strictly according to `git-check-ref-format(1)`
/// without artificially restricting names to ASCII (so Unicode / Chinese branch names work natively).
/// Also rejects leading `-` so refs can never be parsed as CLI flags by `git` subcommands.
pub fn is_valid_git_ref_name(ref_name: &str) -> bool {
    if ref_name.is_empty() || ref_name.len() > MAX_GIT_REF_BYTES {
        return false;
    }
    if ref_name == "@" {
        return false;
    }
    if ref_name.starts_with('-')
        || ref_name.starts_with('/')
        || ref_name.ends_with('/')
        || ref_name.ends_with('.')
    {
        return false;
    }
    if ref_name.contains("..") || ref_name.contains("//") || ref_name.contains("@{") {
        return false;
    }
    if has_git_ref_forbidden_char(ref_name) {
        return false;
    }
    for component in ref_name.split('/') {
        if component.is_empty() || component.starts_with('.') || component.ends_with(".lock") {
            return false;
        }
    }
    true
}

/// Validates a Git branch name according to `git check-ref-format --branch` (native Unicode supported).
pub fn is_valid_git_branch_name(branch: &str) -> bool {
    if branch == "HEAD" || branch.len() > MAX_GIT_BRANCH_BYTES {
        return false;
    }
    is_valid_git_ref_name(branch)
}

/// Validates a Git remote name matching TS `GIT_REMOTE_RE`.
pub fn is_valid_git_remote_name(remote: &str) -> bool {
    if remote.is_empty() || remote.len() > 64 {
        return false;
    }
    if remote.starts_with('-') || remote.starts_with('.') {
        return false;
    }
    if remote.ends_with(".lock") || remote.ends_with('.') {
        return false;
    }
    if remote.contains("..") || remote.contains("@{") {
        return false;
    }
    remote
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn validate_github_repo_slug(repo: &str) -> MangosteenResult<String> {
    let trimmed = repo.trim();
    if !GITHUB_REPO_RE.is_match(trimmed) {
        let mut details = Map::new();
        details.insert(
            "messageKey".into(),
            Value::String("github.errInvalidRepo".into()),
        );
        details.insert("messageParams".into(), json!({ "repo": repo }));
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 GitHub 仓库标识（应为 owner/repo）: {repo}"),
            details,
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_git_branch_name(branch: &str) -> MangosteenResult<String> {
    let trimmed = branch.trim();
    if !is_valid_git_branch_name(trimmed) {
        let mut details = Map::new();
        details.insert(
            "messageKey".into(),
            Value::String("git.errInvalidBranch".into()),
        );
        details.insert("messageParams".into(), json!({ "branch": branch }));
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::InvalidInput,
            format!("非法的 Git 分支名: {branch}"),
            details,
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_git_remote_name(remote: &str) -> MangosteenResult<String> {
    let trimmed = remote.trim();
    if !is_valid_git_remote_name(trimmed) || trimmed == "HEAD" {
        let mut details = Map::new();
        details.insert(
            "messageKey".into(),
            Value::String("git.errInvalidRemote".into()),
        );
        details.insert("messageParams".into(), json!({ "remote": remote }));
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::InvalidInput,
            format!("非法的 Git 远程仓库名称: {remote}"),
            details,
        ));
    }
    Ok(trimmed.to_string())
}
