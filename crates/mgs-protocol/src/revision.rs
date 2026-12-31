//! Git source revision inspection helpers.
//!
//! Mirrors `src/core/revision.ts`.

use std::path::Path;
use std::process::{Command, Stdio};

/// Returns `true` when `revision` is a valid 40-char (SHA-1) or 64-char (SHA-256) hex commit OID.
pub fn is_valid_git_revision(revision: &str) -> bool {
    matches!(revision.len(), 40 | 64) && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Parses the stdout of `git rev-parse --show-prefix --verify HEAD`.
///
/// Only accepts an empty prefix (`""`) so a source snapshot nested inside an unrelated checkout
/// is never attributed to that outer repository.
pub fn parse_source_revision_output(output: &str) -> Option<String> {
    let trimmed = output.trim_end();
    let mut lines = trimmed.split('\n');
    let prefix = lines.next()?;
    let revision = lines.next()?.trim_end_matches('\r');
    if prefix.trim_end_matches('\r').is_empty() && is_valid_git_revision(revision) {
        Some(revision.to_ascii_lowercase())
    } else {
        None
    }
}

/// Returns the first 12 characters of a revision string (or the entire string if shorter),
/// slicing safely on a UTF-8 char boundary.
pub fn short_revision(revision: &str) -> &str {
    revision
        .char_indices()
        .nth(12)
        .map_or(revision, |(i, _)| &revision[..i])
}

/// Reads the Git HEAD revision of `source_root`, clearing `GIT_DIR` and `GIT_WORK_TREE`
/// so parent process git environment variables cannot hijack resolution.
pub fn read_source_revision(source_root: &Path) -> Option<String> {
    let output = Command::new("git")
        .args(["rev-parse", "--show-prefix", "--verify", "HEAD"])
        .current_dir(source_root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8(output.stdout).ok()?;
    parse_source_revision_output(&stdout)
}
