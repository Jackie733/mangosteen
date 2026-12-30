//! Pure Git sync/navigation detection (fast-forward pull, checkout, reset to remote)
//! vs authored edits, with fail-closed dirty overlay hashing and reflog provenance checks.
//!
//! Mirrors `src/core/git/sync_detect.ts`.

use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use mgs_protocol::MangosteenResult;
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::commands::{
    EXCLUDE_PATHSPECS, exec_git_default, is_excluded_git_path, parse_porcelain_z,
    resolve_git_toplevel, rev_parse_commit,
};
use crate::util::{canonical_root, js_locale_cmp};

const MAX_OVERLAY_ENTRIES: usize = 1000;
const MAX_OVERLAY_FILE_HASH_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SYNC_REFLOG_DELTA: u64 = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitSyncBaseline {
    pub head: String,
    pub reflog_count: u64,
    pub dirty_overlay_hash: Option<String>,
}

fn hash_untracked_file(git_root: &Path, rel_path: &str) -> String {
    let full = git_root.join(rel_path);
    match fs::symlink_metadata(&full) {
        Ok(stat) => {
            let ft = stat.file_type();
            if ft.is_symlink() {
                let target = fs::read_link(&full)
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                format!("symlink:{target}")
            } else if ft.is_dir() {
                "dir".to_string()
            } else if !ft.is_file() {
                "other".to_string()
            } else if stat.len() > MAX_OVERLAY_FILE_HASH_BYTES {
                let mtime_ms = stat
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                format!("large:{}:{mtime_ms}", stat.len())
            } else if let Ok(bytes) = fs::read(&full) {
                hex::encode(Sha256::digest(&bytes))
            } else {
                "missing".to_string()
            }
        }
        Err(_) => "missing".to_string(),
    }
}

/// Computes a deterministic hash of uncommitted working-tree changes relative to HEAD
/// (staged/unstaged tracked diff + untracked file contents, excluding `.mangosteen/` and
/// `node_modules/`). Returns `Some("clean")` when there are no uncommitted changes, or `None`
/// on error/overflow (fail-closed).
pub async fn compute_dirty_overlay_hash(
    code_root: impl AsRef<Path>,
) -> MangosteenResult<Option<String>> {
    let base = canonical_root(code_root)?;
    let mut status_args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let Ok(status_res) = exec_git_default(&base, &status_args).await else {
        return Ok(None);
    };
    if status_res.code != 0 {
        return Ok(None);
    }

    let mut entries: Vec<_> = parse_porcelain_z(&status_res.stdout)
        .into_iter()
        .filter(|e| !is_excluded_git_path(&e.path, &[]))
        .collect();
    if entries.is_empty() {
        return Ok(Some("clean".to_string()));
    }
    if entries.len() > MAX_OVERLAY_ENTRIES {
        return Ok(None);
    }
    entries.sort_by(|a, b| js_locale_cmp(&a.path, &b.path));

    let has_tracked = entries.iter().any(|e| e.xy != "??");
    let has_staged = entries.iter().any(|e| {
        let b0 = e.xy.as_bytes().first().copied().unwrap_or(b' ');
        b0 != b' ' && b0 != b'?'
    });
    let has_untracked = entries.iter().any(|e| e.xy == "??");

    let git_root_fut = async {
        if has_untracked {
            resolve_git_toplevel(&base).await
        } else {
            base.clone()
        }
    };
    let diff_head_fut = async {
        if !has_tracked {
            return None;
        }
        let mut args = vec!["diff", "--binary", "HEAD", "--", "."];
        args.extend_from_slice(&EXCLUDE_PATHSPECS);
        Some(exec_git_default(&base, &args).await)
    };
    let diff_cached_fut = async {
        if !has_staged {
            return None;
        }
        let mut args = vec!["diff", "--binary", "--cached", "HEAD", "--", "."];
        args.extend_from_slice(&EXCLUDE_PATHSPECS);
        Some(exec_git_default(&base, &args).await)
    };

    let (git_root, diff_head_res, diff_cached_res) =
        tokio::join!(git_root_fut, diff_head_fut, diff_cached_fut);

    let diff_head_stdout = match diff_head_res {
        None => None,
        Some(Ok(r)) if r.code == 0 => Some(r.stdout),
        _ => return Ok(None),
    };
    let diff_cached_stdout = match diff_cached_res {
        None => None,
        Some(Ok(r)) if r.code == 0 => Some(r.stdout),
        _ => return Ok(None),
    };

    let mut hasher = Sha256::new();
    for entry in &entries {
        let orig = entry.orig_path.as_deref().unwrap_or("");
        hasher.update(format!("{}\0{}\0{orig}\0", entry.xy, entry.path).as_bytes());
        if entry.xy == "??" {
            let h = hash_untracked_file(&git_root, &entry.path);
            hasher.update(format!("untracked:{h}\0").as_bytes());
        }
    }
    if let Some(stdout) = diff_head_stdout {
        hasher.update(b"diff-head\0");
        hasher.update(&stdout);
        hasher.update(b"\0");
    }
    if let Some(stdout) = diff_cached_stdout {
        hasher.update(b"diff-cached\0");
        hasher.update(&stdout);
        hasher.update(b"\0");
    }

    Ok(Some(hex::encode(hasher.finalize())))
}

/// Captures lightweight pre-run Git HEAD, reflog depth, and uncommitted overlay fingerprint.
pub async fn capture_git_sync_baseline(
    code_root: impl AsRef<Path>,
) -> MangosteenResult<Option<GitSyncBaseline>> {
    let base = canonical_root(code_root)?;
    let (head, reflog_res, dirty_overlay_hash) = tokio::join!(
        rev_parse_commit(&base, "HEAD"),
        exec_git_default(&base, &["rev-list", "-g", "--count", "HEAD"]),
        compute_dirty_overlay_hash(&base),
    );
    let Some(head) = head else {
        return Ok(None);
    };
    let Ok(reflog_res) = reflog_res else {
        return Ok(None);
    };
    if reflog_res.code != 0 {
        return Ok(None);
    }
    let Ok(reflog_count) = reflog_res.stdout_lossy().trim().parse::<u64>() else {
        return Ok(None);
    };
    let dirty_overlay_hash = dirty_overlay_hash.ok().flatten();
    Ok(Some(GitSyncBaseline {
        head,
        reflog_count,
        dirty_overlay_hash,
    }))
}

/// Returns true ONLY when the turn's tree change came exclusively from a pure Git sync/navigation
/// operation (fast-forward `git pull`/`merge --ff-only`, `checkout`/`switch`, or `reset` to a
/// remote-tracking commit) with zero net working-tree edits and zero locally authored commits,
/// merges, or rebases in the HEAD reflog. Fails closed (`false`) whenever uncertain.
pub async fn is_pure_git_sync_after_turn(
    code_root: impl AsRef<Path>,
    before: Option<&GitSyncBaseline>,
    after_head: Option<&str>,
) -> MangosteenResult<bool> {
    static PURE_FF_RE: OnceLock<Regex> = OnceLock::new();
    static PURE_CHECKOUT_RE: OnceLock<Regex> = OnceLock::new();
    static PURE_RESET_RE: OnceLock<Regex> = OnceLock::new();

    let (Some(before), Some(after_head)) = (before, after_head) else {
        return Ok(false);
    };
    if after_head.is_empty() || after_head == before.head {
        return Ok(false);
    }
    let Some(ref before_overlay) = before.dirty_overlay_hash else {
        return Ok(false);
    };

    let base = canonical_root(code_root)?;
    let (dirty_after, reflog_res) = tokio::join!(
        compute_dirty_overlay_hash(&base),
        exec_git_default(&base, &["rev-list", "-g", "--count", "HEAD"]),
    );
    let Ok(Some(dirty_after)) = dirty_after else {
        return Ok(false);
    };
    if &dirty_after != before_overlay {
        return Ok(false);
    }
    let Ok(reflog_res) = reflog_res else {
        return Ok(false);
    };
    if reflog_res.code != 0 {
        return Ok(false);
    }
    let Ok(reflog_count_after) = reflog_res.stdout_lossy().trim().parse::<u64>() else {
        return Ok(false);
    };
    if reflog_count_after <= before.reflog_count {
        return Ok(false);
    }
    let delta = reflog_count_after - before.reflog_count;
    if delta == 0 || delta > MAX_SYNC_REFLOG_DELTA {
        return Ok(false);
    }

    let fetch_count = if before.reflog_count > 0 {
        delta + 1
    } else {
        delta
    };
    let fetch_str = fetch_count.to_string();
    let Ok(log_res) = exec_git_default(
        &base,
        &["log", "-g", "--format=%H%x00%gs", "-n", &fetch_str, "HEAD"],
    )
    .await
    else {
        return Ok(false);
    };
    if log_res.code != 0 {
        return Ok(false);
    }

    let stdout = log_res.stdout_lossy();
    let lines: Vec<&str> = stdout.lines().filter(|l| !l.is_empty()).collect();
    if lines.len() as u64 != fetch_count {
        return Ok(false);
    }

    let parsed: Vec<(&str, &str)> = lines
        .iter()
        .map(|line| match line.find('\0') {
            Some(sep) => (&line[..sep], &line[sep + 1..]),
            None => (*line, ""),
        })
        .collect();

    if parsed.first().map(|(h, _)| *h) != Some(after_head) {
        return Ok(false);
    }
    if before.reflog_count > 0
        && parsed.get(delta as usize).map(|(h, _)| *h) != Some(before.head.as_str())
    {
        return Ok(false);
    }

    let pure_ff = PURE_FF_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:pull|merge)\b[^:]*:\s*Fast-forward$").unwrap());
    let pure_checkout =
        PURE_CHECKOUT_RE.get_or_init(|| Regex::new(r"(?i)^checkout:\s*moving from\b").unwrap());
    let pure_reset =
        PURE_RESET_RE.get_or_init(|| Regex::new(r"(?i)^reset:\s*moving to\b").unwrap());

    let mut needs_remote_provenance = false;
    for (_, subject) in parsed.iter().take(delta as usize) {
        if pure_checkout.is_match(subject) {
            continue;
        }
        if pure_ff.is_match(subject) || pure_reset.is_match(subject) {
            needs_remote_provenance = true;
            continue;
        }
        return Ok(false);
    }

    if needs_remote_provenance {
        let Ok(remote_res) = exec_git_default(
            &base,
            &[
                "for-each-ref",
                "--contains",
                after_head,
                "--count=1",
                "refs/remotes/",
            ],
        )
        .await
        else {
            return Ok(false);
        };
        if remote_res.code != 0 || remote_res.stdout_lossy().trim().is_empty() {
            return Ok(false);
        }
    }

    Ok(true)
}
