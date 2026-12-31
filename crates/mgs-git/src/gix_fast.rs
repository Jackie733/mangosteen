//! High-speed `gix`-backed read-only Git hot paths.
//!
//! All helpers here are strictly read-only, respect linked worktrees and monorepo
//! subdirectories, and match `git` CLI semantics 100%. Whenever an unsupported env override
//! (`GIT_DIR` / `GIT_WORK_TREE`) or exotic revspec is encountered, callers seamlessly fall
//! back to the async `git` CLI.

use std::path::{Path, PathBuf};

use gix::bstr::ByteSlice;
use gix::object::tree::EntryKind;
use gix::revision::walk::{CommitTimeOrder, Sorting};

use crate::diff::ReadGitCommitFileResult;
use crate::util::{canonical_root, is_valid_oid, relative_posix_path};

/// Lightweight snapshot of repo worktree root and HEAD commit/tree OIDs.
#[derive(Debug, Clone)]
pub struct GixHeadOverview {
    pub git_root: PathBuf,
    pub head: String,
    pub head_tree_oid: String,
}

/// Lightweight HEAD commit summary matching `getHeadCommitInfo`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GixHeadCommitInfo {
    pub commit_hash: String,
    pub short_hash: String,
    pub subject: String,
    pub branch: Option<String>,
}

fn has_git_dir_env_override() -> bool {
    std::env::var_os("GIT_DIR").is_some() || std::env::var_os("GIT_WORK_TREE").is_some()
}

/// Discovers a non-bare Git repository containing `dir` inside its worktree (not inside `.git`).
#[inline(never)]
fn open_worktree_repo(dir: &Path) -> Option<(gix::Repository, PathBuf)> {
    if has_git_dir_env_override() {
        return None;
    }
    let canon_dir = canonical_root(dir).ok()?;
    let repo = gix::discover(&canon_dir).ok()?;
    let workdir = repo.workdir()?;
    let canon_workdir = canonical_root(workdir).ok()?;

    // `git rev-parse --is-inside-work-tree` returns `false` when cwd is inside `.git/`.
    if let Ok(canon_git_dir) = std::fs::canonicalize(repo.git_dir())
        && (canon_dir == canon_git_dir || canon_dir.starts_with(&canon_git_dir))
    {
        return None;
    }
    if canon_dir != canon_workdir && !canon_dir.starts_with(&canon_workdir) {
        return None;
    }
    Some((repo, canon_workdir))
}

/// Opens any Git repository (including bare) discovered from `dir`.
#[inline(never)]
fn open_any_repo(dir: &Path) -> Option<gix::Repository> {
    if has_git_dir_env_override() {
        return None;
    }
    gix::discover(dir).ok()
}

/// Resolves the canonical worktree root if `dir` is inside a Git worktree.
pub fn resolve_toplevel(dir: &Path) -> Option<PathBuf> {
    open_worktree_repo(dir).map(|(_, root)| root)
}

/// Inspects worktree root, `HEAD` commit OID, and `HEAD^{tree}` OID in-process.
/// Returns `Some` with empty `head`/`head_tree_oid` for unborn repositories.
pub fn inspect_repo_head(dir: &Path) -> Option<GixHeadOverview> {
    let (repo, git_root) = open_worktree_repo(dir)?;
    let (head, head_tree_oid) = match repo.head_commit() {
        Ok(commit) => {
            let head = commit.id.to_hex().to_string();
            let tree = commit
                .tree_id()
                .ok()
                .map(|t| t.detach().to_hex().to_string())
                .unwrap_or_default();
            (head, tree)
        }
        Err(_) => (String::new(), String::new()),
    };
    Some(GixHeadOverview {
        git_root,
        head,
        head_tree_oid,
    })
}

/// Reads `user.name` and `user.email` from Git's full config hierarchy (system/global/local).
pub fn read_user_identity(dir: &Path) -> Option<(String, String)> {
    let repo = open_any_repo(dir)?;
    let cfg = repo.config_snapshot();
    let name = cfg
        .string("user.name")
        .map(|v| String::from_utf8_lossy(v.as_ref()).trim().to_string())
        .unwrap_or_default();
    let email = cfg
        .string("user.email")
        .map(|v| String::from_utf8_lossy(v.as_ref()).trim().to_string())
        .unwrap_or_default();
    Some((name, email))
}

/// Resolves `git_ref` to a commit OID (`<ref>^{commit}`) in-process.
pub fn rev_parse_commit(dir: &Path, git_ref: &str) -> Option<String> {
    if git_ref.is_empty() || git_ref.starts_with('-') {
        return None;
    }
    let repo = open_any_repo(dir)?;
    let id = repo.rev_parse_single(git_ref).ok()?;
    let commit = id.object().ok()?.peel_to_commit().ok()?;
    Some(commit.id.to_hex().to_string())
}

/// Resolves `git_ref` to a tree OID (`<ref>^{tree}`) in-process.
pub fn rev_parse_tree(dir: &Path, git_ref: &str) -> Option<String> {
    if git_ref.is_empty() || git_ref.starts_with('-') {
        return None;
    }
    let repo = open_any_repo(dir)?;
    let id = repo.rev_parse_single(git_ref).ok()?;
    let tree = id.object().ok()?.peel_to_tree().ok()?;
    Some(tree.id.to_hex().to_string())
}

/// Checks whether a commit's tree contains any entry at the given excluded directory paths.
pub fn commit_has_excluded_dirs(
    dir: &Path,
    commit_ref: &str,
    excluded_dirs: &[String],
) -> Option<bool> {
    let repo = open_any_repo(dir)?;
    let id = repo.rev_parse_single(commit_ref).ok()?;
    let tree = id.object().ok()?.peel_to_tree().ok()?;
    for excl in excluded_dirs {
        if let Ok(Some(entry)) = tree.lookup_entry_by_path(excl)
            && matches!(entry.mode().kind(), EntryKind::Tree | EntryKind::Commit)
        {
            return Some(true);
        }
    }
    Some(false)
}

/// Reads current checked-out branch name (including unborn repos), or `None` if detached/non-git.
/// Outer `Option`: `None` means fall back / couldn't open repo; inner `Option`: branch name or detached.
pub fn read_current_branch(dir: &Path) -> Option<Option<String>> {
    let (repo, _) = open_worktree_repo(dir)?;
    let branch = repo.head_name().ok()?.and_then(|full_name| {
        let full = String::from_utf8_lossy(full_name.as_bstr().as_bytes());
        let name = full.strip_prefix("refs/heads/").unwrap_or(&full).trim();
        if name.is_empty() || name == "HEAD" {
            None
        } else {
            Some(name.to_string())
        }
    });
    Some(branch)
}

/// Reads HEAD commit hash, auto-shortened hash, subject, and branch name in-process.
pub fn get_head_commit_info(dir: &Path) -> Option<Option<GixHeadCommitInfo>> {
    let (repo, _) = open_worktree_repo(dir)?;
    let commit = match repo.head_commit() {
        Ok(c) => c,
        Err(_) => return Some(None),
    };
    let commit_hash = commit.id.to_hex().to_string();
    let short_hash = commit
        .id()
        .shorten()
        .map(|p| p.to_string())
        .unwrap_or_else(|_| commit_hash[..commit_hash.len().min(7)].to_string());
    let subject = commit
        .message()
        .ok()
        .map(|m| {
            String::from_utf8_lossy(m.summary().as_bytes())
                .trim()
                .to_string()
        })
        .unwrap_or_default();
    let branch = repo.head_name().ok().flatten().and_then(|name| {
        let full = String::from_utf8_lossy(name.as_bstr().as_bytes());
        let short = full.strip_prefix("refs/heads/").unwrap_or(&full).trim();
        if short.is_empty() || short == "HEAD" {
            None
        } else {
            Some(short.to_string())
        }
    });
    Some(Some(GixHeadCommitInfo {
        commit_hash,
        short_hash,
        subject,
        branch,
    }))
}

/// Reads configured remote URL (applying `insteadOf` rewrites via `gix::Remote`).
/// Returns `Some(Some(url))` if found, `Some(None)` if remote is absent, or `None` to fall back.
pub fn get_remote_url(dir: &Path, remote_name: &str) -> Option<Option<String>> {
    let repo = open_any_repo(dir)?;
    match repo.try_find_remote(remote_name) {
        None => Some(None),
        Some(Ok(remote)) => {
            if remote.name().is_none() {
                return Some(None);
            }
            let url = remote
                .url(gix::remote::Direction::Fetch)
                .map(|u| {
                    String::from_utf8_lossy(u.to_bstring().as_bytes())
                        .trim()
                        .to_string()
                })
                .filter(|s| !s.is_empty());
            Some(url)
        }
        Some(Err(_)) => None,
    }
}

/// Resolves default base branch from `refs/remotes/<remote>/HEAD`, `main`/`master`, or current branch.
pub fn resolve_default_base_branch(
    dir: &Path,
    remote: &str,
    allow_current_branch: bool,
) -> Option<Option<String>> {
    let (repo, _) = open_worktree_repo(dir)?;

    // 1. Check `refs/remotes/<remote>/HEAD` symbolic ref.
    let remote_head_ref = format!("refs/remotes/{remote}/HEAD");
    if let Ok(r) = repo.find_reference(&remote_head_ref)
        && let gix::refs::TargetRef::Symbolic(target) = r.target()
    {
        let target_str = String::from_utf8_lossy(target.as_bstr().as_bytes());
        let prefix = format!("refs/remotes/{remote}/");
        if let Some(rest) = target_str.strip_prefix(&prefix) {
            let name = rest.trim();
            if !name.is_empty() {
                return Some(Some(name.to_string()));
            }
        }
    }

    // 2. Check `refs/remotes/<remote>/{main,master}` then `refs/heads/{main,master}`.
    for candidate in ["main", "master"] {
        let ref_name = format!("refs/remotes/{remote}/{candidate}");
        if repo.find_reference(&ref_name).is_ok() {
            return Some(Some(candidate.to_string()));
        }
    }
    for candidate in ["main", "master"] {
        let ref_name = format!("refs/heads/{candidate}");
        if repo.find_reference(&ref_name).is_ok() {
            return Some(Some(candidate.to_string()));
        }
    }

    if !allow_current_branch {
        return Some(None);
    }

    // 3. Fall back to current branch (excluding unborn without commit: matches `git rev-parse --abbrev-ref HEAD`).
    if repo.head_commit().is_ok()
        && let Some(Some(branch)) = read_current_branch(dir)
    {
        return Some(Some(branch));
    }
    Some(None)
}

/// Checks whether `ancestor` is an ancestor of `descendant` in-process using `gix::Repository::merge_base`.
pub fn is_ancestor_commit(dir: &Path, ancestor: &str, descendant: &str) -> Option<bool> {
    if ancestor.is_empty()
        || descendant.is_empty()
        || ancestor.starts_with('-')
        || descendant.starts_with('-')
    {
        return Some(false);
    }
    let repo = open_any_repo(dir)?;
    let anc_id = match repo
        .rev_parse_single(ancestor)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c.id,
        None => return Some(false),
    };
    let desc_id = match repo
        .rev_parse_single(descendant)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c.id,
        None => return Some(false),
    };
    if anc_id == desc_id {
        return Some(true);
    }
    let bases = repo.merge_bases_many(anc_id, &[desc_id]).ok()?;
    Some(bases.iter().any(|b| b.detach() == anc_id))
}

/// Counts commits reachable from `head_ref` that are not in `base_ref` (`base_ref..head_ref`).
pub fn count_commits_between(dir: &Path, base_ref: &str, head_ref: &str) -> Option<u64> {
    let repo = open_any_repo(dir)?;
    let base_id = match repo
        .rev_parse_single(base_ref)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c.id,
        None => return Some(0),
    };
    let head_id = match repo
        .rev_parse_single(head_ref)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c.id,
        None => return Some(0),
    };
    if base_id == head_id {
        return Some(0);
    }
    let walk = repo.rev_walk([head_id]).with_hidden([base_id]).all().ok()?;
    let mut count = 0u64;
    for item in walk {
        if item.is_err() {
            return None;
        }
        count += 1;
    }
    Some(count)
}

/// Returns true when merge commits exist in `from_ref..to_ref`.
pub fn has_merge_commits_between(dir: &Path, from_ref: &str, to_ref: &str) -> Option<bool> {
    let repo = open_any_repo(dir)?;
    let from_id = repo
        .rev_parse_single(from_ref)
        .ok()?
        .object()
        .ok()?
        .peel_to_commit()
        .ok()?
        .id;
    let to_id = repo
        .rev_parse_single(to_ref)
        .ok()?
        .object()
        .ok()?
        .peel_to_commit()
        .ok()?
        .id;
    if from_id == to_id {
        return Some(false);
    }
    let walk = repo.rev_walk([to_id]).with_hidden([from_id]).all().ok()?;
    for item in walk {
        let info = item.ok()?;
        if info.parent_ids.len() > 1 {
            return Some(true);
        }
    }
    Some(false)
}

/// Lists recent commit subjects on `git_ref`, filtering out empty lines, `wip(...)`, and `merge...`.
pub fn list_recent_commit_subjects(dir: &Path, git_ref: &str, limit: usize) -> Option<Vec<String>> {
    let repo = open_any_repo(dir)?;
    let start_id = match repo
        .rev_parse_single(git_ref)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c.id,
        None => return Some(Vec::new()),
    };
    let walk = repo
        .rev_walk([start_id])
        .sorting(Sorting::ByCommitTime(CommitTimeOrder::NewestFirst))
        .all()
        .ok()?;
    let mut subjects = Vec::new();
    for item in walk.take(limit) {
        let info = item.ok()?;
        let commit = info.object().ok()?;
        let subject = commit
            .message()
            .ok()
            .map(|m| {
                String::from_utf8_lossy(m.summary().as_bytes())
                    .trim()
                    .to_string()
            })
            .unwrap_or_default();
        if subject.is_empty() {
            continue;
        }
        let lower = subject.to_ascii_lowercase();
        if lower.starts_with("wip(") {
            continue;
        }
        if is_merge_subject(&lower) {
            continue;
        }
        subjects.push(subject);
    }
    Some(subjects)
}

pub(crate) fn is_merge_subject(lower: &str) -> bool {
    if !lower.starts_with("merge") {
        return false;
    }
    match lower.as_bytes().get(5) {
        None => true,
        Some(b) => !(b.is_ascii_alphanumeric() || *b == b'_'),
    }
}

/// Resolves the real branch HEAD underlying a snapshot commit (unwrapping `mgs-wip-snapshot` -> `^1`).
pub fn resolve_snapshot_parent_head(dir: &Path, commit_oid: &str) -> Option<Option<String>> {
    if !is_valid_oid(commit_oid) {
        return Some(None);
    }
    let repo = open_any_repo(dir)?;
    let commit = match repo
        .rev_parse_single(commit_oid)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c,
        None => return Some(None),
    };
    let subject = commit
        .message()
        .ok()
        .map(|m| {
            String::from_utf8_lossy(m.summary().as_bytes())
                .trim()
                .to_string()
        })
        .unwrap_or_default();
    if subject == "mgs-wip-snapshot"
        && let Some(parent_id) = commit.parent_ids().next()
    {
        return Some(Some(parent_id.detach().to_hex().to_string()));
    }
    Some(Some(commit.id.to_hex().to_string()))
}

/// Resolves a commit's full OID and optional first-parent OID in-process.
pub fn resolve_commit_and_first_parent(
    dir: &Path,
    commit_hash: &str,
) -> Option<Option<(String, Option<String>)>> {
    let repo = open_any_repo(dir)?;
    let commit = match repo
        .rev_parse_single(commit_hash)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c,
        None => return Some(None),
    };
    let resolved = commit.id.to_hex().to_string();
    let parent = commit
        .parent_ids()
        .next()
        .map(|p| p.detach().to_hex().to_string());
    Some(Some((resolved, parent)))
}

/// Reads an exact blob from a specific Git commit in-process using `gix`.
/// Rejects symlinks (`120000`), non-blobs, and objects exceeding `max_bytes` before reading body bytes.
pub fn read_git_commit_file(
    base: &Path,
    commit_hash: &str,
    rel_path: &str,
    max_bytes: usize,
) -> Option<ReadGitCommitFileResult> {
    let normalized = commit_hash.trim();
    if !is_valid_oid(normalized) {
        return Some(ReadGitCommitFileResult::CommitMissing);
    }
    let (repo, git_root) = open_worktree_repo(base)?;
    let commit = match repo
        .rev_parse_single(normalized)
        .ok()
        .and_then(|id| id.object().ok()?.peel_to_commit().ok())
    {
        Some(c) => c,
        None => return Some(ReadGitCommitFileResult::CommitMissing),
    };

    let sub_rel = relative_posix_path(&git_root, base);
    let has_sub_prefix = !sub_rel.is_empty() && sub_rel != "." && !sub_rel.starts_with("..");
    let lookup_path = if has_sub_prefix {
        if rel_path.starts_with(&format!("{sub_rel}/")) {
            rel_path.to_string()
        } else {
            format!("{sub_rel}/{rel_path}")
        }
    } else {
        rel_path.to_string()
    };

    if lookup_path.is_empty()
        || lookup_path.starts_with('/')
        || lookup_path.ends_with('/')
        || lookup_path
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Some(ReadGitCommitFileResult::NotFound);
    }

    let tree = commit.tree().ok()?;
    let entry = match tree.lookup_entry_by_path(&lookup_path) {
        Ok(Some(e)) => e,
        Ok(None) => return Some(ReadGitCommitFileResult::NotFound),
        Err(_) => return Some(ReadGitCommitFileResult::NotFound),
    };

    match entry.mode().kind() {
        EntryKind::Link => return Some(ReadGitCommitFileResult::Symlink),
        EntryKind::Blob | EntryKind::BlobExecutable => {}
        _ => return Some(ReadGitCommitFileResult::NotFile),
    }

    let obj_id = entry.object_id();
    let header = match repo.find_header(obj_id) {
        Ok(h) => h,
        Err(_) => return Some(ReadGitCommitFileResult::NotFound),
    };
    if header.kind() != gix::object::Kind::Blob {
        return Some(ReadGitCommitFileResult::NotFile);
    }
    let size = header.size();
    if size > max_bytes as u64 {
        return Some(ReadGitCommitFileResult::TooLarge { size });
    }

    let obj = match repo.find_object(obj_id) {
        Ok(o) => o,
        Err(_) => return Some(ReadGitCommitFileResult::NotFound),
    };
    let bytes = obj.detach().data;
    if bytes.len() > max_bytes {
        return Some(ReadGitCommitFileResult::TooLarge {
            size: bytes.len() as u64,
        });
    }
    Some(ReadGitCommitFileResult::Ok(bytes))
}
