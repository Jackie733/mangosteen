//! Branch topology, worktree listing, remote fetch/push, branch creation, and safe main checkout.
//!
//! Mirrors `src/core/git/branches.ts`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use mgs_protocol::{
    BranchCheckedOutIn, BranchRefSource, BranchSource, MangosteenError, MangosteenErrorCode,
    MangosteenResult, ProjectBranchItem, ProjectBranchesResponse,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use tokio::sync::watch;

use crate::code_lock::{CodeRootLockMode, CodeRootLockOwner, with_code_root_lock};
use crate::commands::{exec_git, exec_git_default, resolve_git_commit_env, rev_parse_commit};
use crate::gix_fast;
use crate::snapshot::observe_git_dirty_status;
use crate::util::{
    canonical_root, is_general_workspace, is_valid_oid, read_project_meta_or_null,
    read_task_worktree_map, sanitize_output, validate_git_branch_name, validate_git_remote_name,
};

/// Reads the configured URL of a Git remote (defaults to `"origin"`), or `None` if unavailable.
pub async fn get_git_remote_url(
    root: impl AsRef<Path>,
    remote: &str,
) -> MangosteenResult<Option<String>> {
    let base = canonical_root(root)?;
    let safe_remote = validate_git_remote_name(remote)?;
    if let Some(url_opt) = gix_fast::get_remote_url(&base, &safe_remote) {
        return Ok(url_opt);
    }
    match exec_git_default(&base, &["remote", "get-url", "--", &safe_remote]).await {
        Ok(res) if res.code == 0 => {
            let url = res.stdout_lossy().trim().to_string();
            Ok(if url.is_empty() { None } else { Some(url) })
        }
        _ => Ok(None),
    }
}

/// Reads the currently checked-out branch name in `root` (including unborn repos),
/// or `None` if detached or non-Git (`gix`-accelerated).
pub async fn read_current_git_branch(root: impl AsRef<Path>) -> MangosteenResult<Option<String>> {
    let base = canonical_root(root)?;
    if let Some(branch_opt) = gix_fast::read_current_branch(&base) {
        return Ok(branch_opt);
    }
    if let Ok(sym) = exec_git_default(&base, &["symbolic-ref", "--short", "HEAD"]).await
        && sym.code == 0
    {
        let name = sym.stdout_lossy().trim().to_string();
        if !name.is_empty() {
            return Ok(Some(name));
        }
    }
    if let Ok(cur) = exec_git_default(&base, &["rev-parse", "--abbrev-ref", "HEAD"]).await
        && cur.code == 0
    {
        let name = cur.stdout_lossy().trim().to_string();
        if !name.is_empty() && name != "HEAD" {
            return Ok(Some(name));
        }
    }
    Ok(None)
}

/// Resolves the repository's default base branch from `<remote>/HEAD`, `main`/`master`,
/// or current branch (`gix`-accelerated).
pub async fn resolve_default_base_branch(
    root: impl AsRef<Path>,
    remote: &str,
    allow_current_branch: bool,
) -> MangosteenResult<Option<String>> {
    let base = canonical_root(root)?;
    let safe_remote = validate_git_remote_name(remote)?;
    if let Some(branch_opt) =
        gix_fast::resolve_default_base_branch(&base, &safe_remote, allow_current_branch)
    {
        return Ok(branch_opt);
    }

    let remote_head_ref = format!("refs/remotes/{safe_remote}/HEAD");
    let remote_main = format!("refs/remotes/{safe_remote}/main");
    let remote_master = format!("refs/remotes/{safe_remote}/master");
    let cur_fut = async {
        if allow_current_branch {
            exec_git_default(&base, &["rev-parse", "--abbrev-ref", "HEAD"])
                .await
                .ok()
        } else {
            None
        }
    };
    let sym_args = ["symbolic-ref", remote_head_ref.as_str()];
    let refs_args = [
        "for-each-ref",
        "--format=%(refname)",
        remote_main.as_str(),
        remote_master.as_str(),
        "refs/heads/main",
        "refs/heads/master",
    ];
    let (sym, refs_res, cur) = tokio::join!(
        exec_git_default(&base, &sym_args),
        exec_git_default(&base, &refs_args),
        cur_fut,
    );

    if let Ok(sym) = sym
        && sym.code == 0
    {
        let full = sym.stdout_lossy();
        let trimmed = full.trim();
        let prefix = format!("refs/remotes/{safe_remote}/");
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            let name = rest.trim();
            if !name.is_empty() {
                return Ok(Some(name.to_string()));
            }
        }
    }

    if let Ok(refs_res) = refs_res
        && refs_res.code == 0
    {
        let stdout = refs_res.stdout_lossy();
        let present: std::collections::HashSet<&str> = stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        for candidate in ["main", "master"] {
            let remote_cand = format!("refs/remotes/{safe_remote}/{candidate}");
            if present.contains(remote_cand.as_str()) {
                return Ok(Some(candidate.to_string()));
            }
        }
        for candidate in ["main", "master"] {
            let local_cand = format!("refs/heads/{candidate}");
            if present.contains(local_cand.as_str()) {
                return Ok(Some(candidate.to_string()));
            }
        }
    }

    if !allow_current_branch {
        return Ok(None);
    }
    if let Some(cur) = cur
        && cur.code == 0
    {
        let name = cur.stdout_lossy().trim().to_string();
        if !name.is_empty() && name != "HEAD" {
            return Ok(Some(name));
        }
    }
    Ok(None)
}

#[derive(Debug, Clone, Default)]
pub struct PushBranchOptions {
    pub force_with_lease: bool,
    pub commit_hash: Option<String>,
}

/// Pushes `branch_name` (or an exact pinned `commit_hash` onto `refs/heads/<branch_name>`)
/// to `remote` with upstream tracking. Uses full refspecs so branch names like `+main`
/// can never force-push `main`.
pub async fn push_branch_to_remote(
    root: impl AsRef<Path>,
    branch_name: &str,
    remote: &str,
    options: PushBranchOptions,
) -> MangosteenResult<()> {
    let base = canonical_root(root)?;
    let safe_remote = validate_git_remote_name(remote)?;
    let safe_branch = validate_git_branch_name(branch_name)?;
    let remote_url = get_git_remote_url(&base, &safe_remote).await?;
    if remote_url.is_none() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("未配置远程仓库 {safe_remote}，无法执行推送"),
        ));
    }

    let pinned_commit = options
        .commit_hash
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(commit) = pinned_commit
        && !is_valid_oid(commit)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的提交哈希: {commit}"),
        ));
    }

    let refspec = match pinned_commit {
        Some(commit) => format!("{commit}:refs/heads/{safe_branch}"),
        None => format!("refs/heads/{safe_branch}:refs/heads/{safe_branch}"),
    };

    let args: Vec<&str> = match (pinned_commit.is_some(), options.force_with_lease) {
        (true, true) => vec!["push", "--force-with-lease", "--", &safe_remote, &refspec],
        (true, false) => vec!["push", "--", &safe_remote, &refspec],
        (false, true) => vec![
            "push",
            "--force-with-lease",
            "-u",
            "--",
            &safe_remote,
            &refspec,
        ],
        (false, false) => vec!["push", "-u", "--", &safe_remote, &refspec],
    };

    let res = exec_git(&base, &args, 60_000, None, None)
        .await
        .map_err(|e| {
            let mut details = Map::new();
            details.insert(
                "messageKey".into(),
                Value::String("git.errPushFailedDetail".into()),
            );
            details.insert(
                "messageParams".into(),
                json!({ "branch": safe_branch, "remote": safe_remote, "detail": e.to_string() }),
            );
            MangosteenError::with_details(
                MangosteenErrorCode::ExecutionFailed,
                format!("推送分支 {safe_branch} 至 {safe_remote} 失败: {e}"),
                details,
            )
        })?;

    if res.code != 0 {
        let stderr = res.stderr_lossy();
        let stdout = res.stdout_lossy();
        let raw = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        let (msg, _) = sanitize_output(raw, 800);
        let mut details = Map::new();
        if !msg.is_empty() {
            details.insert(
                "messageKey".into(),
                Value::String("git.errPushFailedDetail".into()),
            );
            details.insert(
                "messageParams".into(),
                json!({ "branch": safe_branch, "remote": safe_remote, "detail": msg }),
            );
        } else {
            details.insert(
                "messageKey".into(),
                Value::String("git.errPushFailed".into()),
            );
            details.insert(
                "messageParams".into(),
                json!({ "branch": safe_branch, "remote": safe_remote }),
            );
        }
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "推送分支 {safe_branch} 至 {safe_remote} 失败: {}",
                if msg.is_empty() {
                    "git push 返回非零"
                } else {
                    &msg
                }
            ),
            details,
        ));
    }

    if pinned_commit.is_some() {
        let upstream_flag = format!("--set-upstream-to={safe_remote}/{safe_branch}");
        let _ = exec_git(
            &base,
            &["branch", &upstream_flag, &safe_branch],
            10_000,
            None,
            None,
        )
        .await;
    }

    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitWorktreeEntry {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub is_main: bool,
    pub detached: bool,
    pub bare: bool,
    pub prunable: bool,
    pub missing: bool,
}

/// Parses `git worktree list --porcelain` into normalized worktree entries.
/// Resilient to stale/prunable worktree registrations whose directory was manually deleted.
/// When `strict` is `true`, fails closed by returning `Err` if `git worktree list` fails.
pub async fn list_git_worktrees(
    root: impl AsRef<Path>,
    strict: bool,
) -> MangosteenResult<Vec<GitWorktreeEntry>> {
    let base = canonical_root(root)?;
    let base_str = base.to_string_lossy().into_owned();

    let res = match exec_git_default(&base, &["worktree", "list", "--porcelain"]).await {
        Ok(r) => r,
        Err(err) => {
            if strict {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("无法读取 Git Worktree 拓扑状态：{err}"),
                ));
            }
            return Ok(Vec::new());
        }
    };

    if res.code != 0 {
        if strict {
            let stderr = res.stderr_lossy();
            let stdout = res.stdout_lossy();
            let raw = if !stderr.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            let (detail, _) = sanitize_output(raw, 400);
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "无法读取 Git Worktree 拓扑状态{}",
                    if detail.is_empty() {
                        String::new()
                    } else {
                        format!("：{detail}")
                    }
                ),
            ));
        }
        return Ok(Vec::new());
    }

    let raw = res.stdout_lossy();
    let mut entries = Vec::new();
    let normalized = raw.replace("\r\n", "\n");
    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let mut wt_path: Option<String> = None;
        let mut head: Option<String> = None;
        let mut branch: Option<String> = None;
        let mut detached = false;
        let mut bare = false;
        let mut prunable = false;
        let mut missing = false;

        for line in lines {
            if let Some(raw_path) = line.strip_prefix("worktree ") {
                let raw_path = raw_path.trim();
                if !raw_path.is_empty() {
                    let p = PathBuf::from(raw_path);
                    if p.exists() {
                        match canonical_root(&p) {
                            Ok(canon) => {
                                wt_path = Some(canon.to_string_lossy().into_owned());
                            }
                            Err(_) => {
                                wt_path = Some(p.to_string_lossy().into_owned());
                                missing = true;
                            }
                        }
                    } else {
                        wt_path = Some(p.to_string_lossy().into_owned());
                        missing = true;
                    }
                }
            } else if let Some(sha) = line.strip_prefix("HEAD ") {
                let sha = sha.trim();
                head = if is_valid_oid(sha) {
                    Some(sha.to_string())
                } else {
                    None
                };
            } else if let Some(ref_val) = line.strip_prefix("branch ") {
                let ref_val = ref_val.trim();
                branch = if let Some(short) = ref_val.strip_prefix("refs/heads/") {
                    Some(short.to_string())
                } else if !ref_val.is_empty() {
                    Some(ref_val.to_string())
                } else {
                    None
                };
            } else if line == "detached" {
                detached = true;
            } else if line == "bare" {
                bare = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                prunable = true;
            }
        }

        if let Some(wt_path) = wt_path {
            let is_main = wt_path == base_str;
            entries.push(GitWorktreeEntry {
                path: wt_path,
                head,
                branch,
                is_main,
                detached,
                bare,
                prunable,
                missing,
            });
        }
    }

    Ok(entries)
}

#[derive(Debug, Clone)]
struct ParsedRefRow {
    ref_name: String,
    oid: String,
    short_oid: String,
    committed_at: i64,
    upstream: Option<String>,
    track: String,
    subject: String,
}

fn parse_for_each_ref_output(raw: &str) -> Vec<ParsedRefRow> {
    let mut rows = Vec::new();
    for record in raw.split('\x1e') {
        let trimmed = record
            .strip_prefix("\r\n")
            .or_else(|| record.strip_prefix('\n'))
            .unwrap_or(record);
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split('\x1f').collect();
        if parts.len() < 7 {
            continue;
        }
        let ref_name = parts[0];
        let oid = parts[1];
        if ref_name.is_empty() || oid.is_empty() {
            continue;
        }
        let short_oid = if parts[2].is_empty() {
            &oid[..oid.len().min(8)]
        } else {
            parts[2]
        };
        let unix_sec = parts[3].parse::<i64>().unwrap_or(0);
        let committed_at = if unix_sec > 0 {
            unix_sec.saturating_mul(1000)
        } else {
            0
        };
        let upstream = {
            let u = parts[4].trim();
            if u.is_empty() {
                None
            } else {
                Some(u.to_string())
            }
        };
        let track = parts[5].trim().to_string();
        let subject = parts[6..].join("\x1f").trim().to_string();
        rows.push(ParsedRefRow {
            ref_name: ref_name.to_string(),
            oid: oid.to_string(),
            short_oid: short_oid.to_string(),
            committed_at,
            upstream,
            track,
            subject,
        });
    }
    rows
}

fn parse_ahead_behind_track(track: &str) -> (u64, u64) {
    static AHEAD_RE: OnceLock<Regex> = OnceLock::new();
    static BEHIND_RE: OnceLock<Regex> = OnceLock::new();
    let ahead_re = AHEAD_RE.get_or_init(|| Regex::new(r"(?i)\bahead\s+(\d+)\b").unwrap());
    let behind_re = BEHIND_RE.get_or_init(|| Regex::new(r"(?i)\bbehind\s+(\d+)\b").unwrap());
    let ahead = ahead_re
        .captures(track)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .unwrap_or(0);
    let behind = behind_re
        .captures(track)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .unwrap_or(0);
    (ahead, behind)
}

#[derive(Debug, Clone, Default)]
pub struct ListProjectBranchesOptions {
    pub remote: Option<String>,
    pub include_task_branches: bool,
}

/// Enumerates local and remote branches for a Git repository together with worktree checkout
/// ownership and ahead/behind counts relative to remote tracking refs.
pub async fn list_project_branches(
    project_root: impl AsRef<Path>,
    opts: ListProjectBranchesOptions,
) -> MangosteenResult<ProjectBranchesResponse> {
    let base = canonical_root(project_root)?;
    let empty = || ProjectBranchesResponse {
        is_git_repo: false,
        current_branch: None,
        default_branch: None,
        main_dirty: false,
        main_dirty_files_count: 0,
        has_origin_remote: false,
        local: Vec::new(),
        remote: Vec::new(),
    };
    if is_general_workspace(&base) || !base.exists() {
        return Ok(empty());
    }

    let remote_name = opts
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_name)?;

    let is_repo = if gix_fast::resolve_toplevel(&base).is_some() {
        true
    } else {
        matches!(
            exec_git_default(&base, &["rev-parse", "--is-inside-work-tree"]).await,
            Ok(r) if r.code == 0 && r.stdout_lossy().trim() == "true"
        )
    };
    if !is_repo {
        return Ok(empty());
    }

    let ref_format = "%(refname)%1f%(objectname)%1f%(objectname:short=8)%1f%(committerdate:unix)%1f%(upstream:short)%1f%(upstream:track)%1f%(contents:subject)%1e";
    let format_arg = format!("--format={ref_format}");
    let remote_refs = format!("refs/remotes/{safe_remote}");

    let for_each_args = [
        "for-each-ref",
        "--sort=-committerdate",
        format_arg.as_str(),
        "refs/heads",
        remote_refs.as_str(),
    ];

    let (refs_res, worktrees, dirty_status, current_branch, resolved_default_branch, remote_url) = tokio::join!(
        exec_git_default(&base, &for_each_args),
        list_git_worktrees(&base, false),
        observe_git_dirty_status(&base),
        read_current_git_branch(&base),
        resolve_default_base_branch(&base, &safe_remote, true),
        get_git_remote_url(&base, &safe_remote),
    );

    let worktrees = worktrees.unwrap_or_default();
    let dirty_status = dirty_status.ok().flatten();
    let current_branch = current_branch.ok().flatten();
    let resolved_default_branch = resolved_default_branch.ok().flatten();
    let remote_url = remote_url.ok().flatten();

    let project_meta = read_project_meta_or_null(&base);
    let configured_default = project_meta
        .as_ref()
        .and_then(|m| m.github.as_ref())
        .and_then(|g| g.default_base_branch.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let default_branch = configured_default
        .or(resolved_default_branch)
        .or_else(|| current_branch.clone());

    let task_by_worktree_path = read_task_worktree_map(&base);

    let mut worktree_by_branch: HashMap<String, GitWorktreeEntry> = HashMap::new();
    for wt in worktrees {
        if let Some(ref b) = wt.branch
            && !(wt.prunable && wt.missing)
        {
            worktree_by_branch.insert(b.clone(), wt);
        }
    }

    let rows = match refs_res {
        Ok(r) if r.code == 0 => parse_for_each_ref_output(&r.stdout_lossy()),
        _ => Vec::new(),
    };
    let local_prefix = "refs/heads/";
    let remote_prefix = format!("refs/remotes/{safe_remote}/");

    let mut local_rows: Vec<(String, ParsedRefRow)> = Vec::new();
    let mut remote_rows: Vec<(String, ParsedRefRow)> = Vec::new();
    let mut remote_row_by_name: HashMap<String, ParsedRefRow> = HashMap::new();
    let mut local_row_by_name: HashMap<String, ParsedRefRow> = HashMap::new();

    for row in rows {
        if let Some(name) = row.ref_name.strip_prefix(local_prefix) {
            if name.is_empty() {
                continue;
            }
            if !opts.include_task_branches
                && name.starts_with("task/")
                && current_branch.as_deref() != Some(name)
            {
                continue;
            }
            let name_s = name.to_string();
            local_row_by_name.insert(name_s.clone(), row.clone());
            local_rows.push((name_s, row));
        } else if let Some(name) = row.ref_name.strip_prefix(&remote_prefix) {
            if name.is_empty() || name == "HEAD" {
                continue;
            }
            if !opts.include_task_branches && name.starts_with("task/") {
                continue;
            }
            let name_s = name.to_string();
            remote_row_by_name.insert(name_s.clone(), row.clone());
            remote_rows.push((name_s, row));
        }
    }

    // Fill accurate ahead/behind counts when a local branch has no explicit upstream configured
    // but shares the same name as `<remote>/<name>` with a different OID.
    let expected_upstream_prefix = format!("{safe_remote}/");
    let diverged_needing_counts: Vec<(String, String, String)> = local_rows
        .iter()
        .filter_map(|(name, row)| {
            let matching_remote = remote_row_by_name.get(name)?;
            if matching_remote.oid == row.oid {
                return None;
            }
            let expected_up = format!("{expected_upstream_prefix}{name}");
            if row.upstream.as_deref() == Some(expected_up.as_str()) {
                return None;
            }
            Some((name.clone(), row.oid.clone(), matching_remote.oid.clone()))
        })
        .take(25)
        .collect();

    let mut computed_counts: HashMap<String, (u64, u64)> = HashMap::new();
    if !diverged_needing_counts.is_empty() {
        let mut handles = Vec::with_capacity(diverged_needing_counts.len());
        for (name, local_oid, remote_oid) in diverged_needing_counts {
            let base_ref = base.clone();
            handles.push(async move {
                let range = format!("{local_oid}...{remote_oid}");
                let res =
                    exec_git_default(&base_ref, &["rev-list", "--left-right", "--count", &range])
                        .await
                        .ok();
                (name, res)
            });
        }
        for (name, res) in futures_join_all(handles).await {
            if let Some(r) = res
                && r.code == 0
            {
                let out = r.stdout_lossy();
                let mut parts = out.split_whitespace();
                let ahead = parts
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                let behind = parts
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                computed_counts.insert(name, (ahead, behind));
            }
        }
    }

    let mut local: Vec<ProjectBranchItem> = local_rows
        .into_iter()
        .map(|(name, row)| {
            let wt = worktree_by_branch.get(&name);
            let owner_task = wt.and_then(|w| {
                if w.is_main {
                    None
                } else {
                    task_by_worktree_path.get(&PathBuf::from(&w.path))
                }
            });
            let (parsed_ahead, parsed_behind) = parse_ahead_behind_track(&row.track);
            let (ahead_remote, behind_remote) = computed_counts
                .get(&name)
                .copied()
                .unwrap_or((parsed_ahead, parsed_behind));
            ProjectBranchItem {
                is_current: current_branch.as_deref() == Some(name.as_str()),
                is_default: default_branch.as_deref() == Some(name.as_str()),
                name,
                ref_name: row.ref_name,
                source: BranchSource::Local,
                remote_name: None,
                remote_only: None,
                same_as_local: None,
                head: row.oid,
                short_head: row.short_oid,
                subject: row.subject,
                committed_at: row.committed_at,
                upstream: row.upstream,
                ahead_remote,
                behind_remote,
                checked_out_in: wt.map(|w| {
                    if w.is_main {
                        BranchCheckedOutIn::Main
                    } else {
                        BranchCheckedOutIn::Worktree
                    }
                }),
                checked_out_path: wt.map(|w| w.path.clone()),
                checked_out_task_id: owner_task.map(|(id, _)| id.clone()),
                checked_out_task_title: owner_task.map(|(_, title)| title.clone()),
            }
        })
        .collect();

    local.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then_with(|| b.is_default.cmp(&a.is_default))
            .then_with(|| b.committed_at.cmp(&a.committed_at))
    });

    let remote: Vec<ProjectBranchItem> = remote_rows
        .into_iter()
        .map(|(name, row)| {
            let matching_local = local_row_by_name.get(&name);
            let same_as_local = matching_local.map(|m| m.oid == row.oid).unwrap_or(false);
            let remote_only = matching_local.is_none();
            ProjectBranchItem {
                is_default: default_branch.as_deref() == Some(name.as_str()),
                upstream: Some(format!("{safe_remote}/{name}")),
                name,
                ref_name: row.ref_name,
                source: BranchSource::Remote,
                remote_name: Some(safe_remote.clone()),
                remote_only: Some(remote_only),
                same_as_local: Some(same_as_local),
                head: row.oid,
                short_head: row.short_oid,
                subject: row.subject,
                committed_at: row.committed_at,
                is_current: false,
                ahead_remote: 0,
                behind_remote: 0,
                checked_out_in: None,
                checked_out_path: None,
                checked_out_task_id: None,
                checked_out_task_title: None,
            }
        })
        .collect();

    Ok(ProjectBranchesResponse {
        is_git_repo: true,
        current_branch,
        default_branch,
        main_dirty: dirty_status.map(|d| d.dirty).unwrap_or(false),
        main_dirty_files_count: dirty_status.map(|d| d.files_count).unwrap_or(0),
        has_origin_remote: remote_url.is_some(),
        local,
        remote,
    })
}

async fn futures_join_all<F, T>(futs: Vec<F>) -> Vec<T>
where
    F: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let mut handles = Vec::with_capacity(futs.len());
    for fut in futs {
        handles.push(tokio::spawn(fut));
    }
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(val) = h.await {
            out.push(val);
        }
    }
    out
}

type FetchRx = watch::Receiver<Option<Arc<MangosteenResult<ProjectBranchesResponse>>>>;

fn in_flight_fetches() -> &'static Mutex<HashMap<String, FetchRx>> {
    static MAP: OnceLock<Mutex<HashMap<String, FetchRx>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Fetches & prunes `<remote>` with single-flight deduplication and returns the refreshed branch list.
pub async fn fetch_project_branches(
    project_root: impl AsRef<Path>,
    remote: &str,
) -> MangosteenResult<ProjectBranchesResponse> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码仓库，不支持刷新远端分支",
        ));
    }
    let remote_trimmed = remote.trim();
    let safe_remote = validate_git_remote_name(if remote_trimmed.is_empty() {
        "origin"
    } else {
        remote_trimmed
    })?;
    let key = format!("{}\0{safe_remote}", base.display());

    let (tx_opt, mut rx) = {
        let mut guard = in_flight_fetches()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&key) {
            (None, existing.clone())
        } else {
            let (tx, rx) = watch::channel(None);
            guard.insert(key.clone(), rx.clone());
            (Some(tx), rx)
        }
    };

    if let Some(tx) = tx_opt {
        let result = async {
            let remote_url = get_git_remote_url(&base, &safe_remote).await?;
            if remote_url.is_none() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("未配置远程仓库 {safe_remote}，无法刷新远端分支"),
                ));
            }
            let res = exec_git(
                &base,
                &["fetch", "--prune", "--", &safe_remote],
                30_000,
                None,
                None,
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("刷新远端分支失败: {e}"),
                )
            })?;
            if res.code != 0 {
                let stderr = res.stderr_lossy();
                let stdout = res.stdout_lossy();
                let raw = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                let (msg, _) = sanitize_output(raw, 500);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "刷新远端分支失败: {}",
                        if msg.is_empty() {
                            "git fetch 返回非零"
                        } else {
                            &msg
                        }
                    ),
                ));
            }
            list_project_branches(
                &base,
                ListProjectBranchesOptions {
                    remote: Some(safe_remote.clone()),
                    include_task_branches: false,
                },
            )
            .await
        }
        .await;

        let shared = Arc::new(result.clone());
        let _ = tx.send(Some(shared));
        in_flight_fetches()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        return result;
    }

    loop {
        if let Some(val) = rx.borrow().as_ref() {
            return (**val).clone();
        }
        if rx.changed().await.is_err() {
            return list_project_branches(
                &base,
                ListProjectBranchesOptions {
                    remote: Some(safe_remote),
                    include_task_branches: false,
                },
            )
            .await;
        }
    }
}

#[derive(Debug, Clone)]
pub struct CreateLocalBranchInput {
    pub new_branch: String,
    pub from_branch: String,
    pub from_source: Option<BranchRefSource>,
    pub remote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateLocalBranchResult {
    pub branch: ProjectBranchItem,
    pub branches: ProjectBranchesResponse,
}

/// Creates a new local branch from an exact local or remote ref without touching the main working tree.
pub async fn create_local_branch_from_ref(
    project_root: impl AsRef<Path>,
    input: CreateLocalBranchInput,
) -> MangosteenResult<CreateLocalBranchResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码仓库，无法新建分支",
        ));
    }
    let safe_new_branch = validate_git_branch_name(&input.new_branch)?;
    if safe_new_branch.starts_with("task/") {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "分支名不能以保留前缀 task/ 开头",
        ));
    }
    let safe_from_branch = validate_git_branch_name(&input.from_branch)?;
    let remote_raw = input
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_raw)?;
    let source = input.from_source.unwrap_or(BranchRefSource::Local);

    with_code_root_lock(
        &base,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("project:branch-create"),
        None,
        |_| async {
            let new_ref = format!("refs/heads/{safe_new_branch}");
            if let Ok(exists_res) =
                exec_git_default(&base, &["rev-parse", "--verify", &new_ref]).await
                && exists_res.code == 0
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!("本地分支 {safe_new_branch} 已存在"),
                ));
            }

            let start_ref = match source {
                BranchRefSource::Remote => format!("refs/remotes/{safe_remote}/{safe_from_branch}"),
                BranchRefSource::Local => format!("refs/heads/{safe_from_branch}"),
            };
            let Some(start_oid) = rev_parse_commit(&base, &start_ref).await else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到起点分支引用 {start_ref}"),
                ));
            };

            let env = resolve_git_commit_env(&base);
            let res = exec_git(
                &base,
                &["branch", "--no-track", "--", &safe_new_branch, &start_oid],
                15_000,
                None,
                Some(&env),
            )
            .await
            .map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("新建分支 {safe_new_branch} 失败: {e}"),
                )
            })?;
            if res.code != 0 {
                let stderr = res.stderr_lossy();
                let stdout = res.stdout_lossy();
                let raw = if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                };
                let (msg, _) = sanitize_output(raw, 500);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "新建分支 {safe_new_branch} 失败: {}",
                        if msg.is_empty() {
                            "git branch 返回非零"
                        } else {
                            &msg
                        }
                    ),
                ));
            }
            Ok(())
        },
    )
    .await?;

    let branches = list_project_branches(
        &base,
        ListProjectBranchesOptions {
            remote: Some(safe_remote),
            include_task_branches: false,
        },
    )
    .await?;
    let Some(created) = branches
        .local
        .iter()
        .find(|b| b.name == safe_new_branch)
        .cloned()
    else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("分支 {safe_new_branch} 已创建但未能读取分支信息"),
        ));
    };
    Ok(CreateLocalBranchResult {
        branch: created,
        branches,
    })
}

#[derive(Debug, Clone)]
pub struct CheckoutMainBranchInput {
    pub branch: String,
    pub source: Option<BranchRefSource>,
    pub remote: Option<String>,
    pub has_active_main_dir_task: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutMainBranchResult {
    pub branch: String,
    pub head: Option<String>,
    pub switched: bool,
    pub branches: ProjectBranchesResponse,
}

/// Safely switches the main project checkout to a local or remote-tracked branch.
/// Refuses when main directory is dirty, has active non-worktree tasks, or target is checked out
/// in another worktree.
pub async fn checkout_main_workspace_branch(
    project_root: impl AsRef<Path>,
    input: CheckoutMainBranchInput,
) -> MangosteenResult<CheckoutMainBranchResult> {
    let base = canonical_root(project_root)?;
    if is_general_workspace(&base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "通用会话未绑定代码仓库，不支持切换分支",
        ));
    }
    let safe_branch = validate_git_branch_name(&input.branch)?;
    let remote_raw = input
        .remote
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("origin");
    let safe_remote = validate_git_remote_name(remote_raw)?;
    let source = input.source.unwrap_or(BranchRefSource::Local);

    let (switched, head) = with_code_root_lock(
        &base,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("project:checkout"),
        None,
        |_| async {
            if input.has_active_main_dir_task {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "主目录当前有任务正在运行，无法切换分支；请等待完成或改用独立 Worktree 模式",
                ));
            }
            let (current_branch, dirty_status, worktrees) = tokio::join!(
                read_current_git_branch(&base),
                observe_git_dirty_status(&base),
                list_git_worktrees(&base, true),
            );
            let current_branch = current_branch?;
            let dirty_status = dirty_status?;
            let worktrees = worktrees?;

            if source == BranchRefSource::Local
                && current_branch.as_deref() == Some(safe_branch.as_str())
            {
                let head = rev_parse_commit(&base, "HEAD").await;
                return Ok((false, head));
            }

            if dirty_status.map(|d| d.dirty).unwrap_or(false) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "主仓库存在未提交改动，无法直接切换分支；请先提交/暂存，或改用独立 Worktree 模式",
                ));
            }

            if let Some(existing_wt) = worktrees.iter().find(|wt| {
                !wt.is_main
                    && !(wt.prunable && wt.missing)
                    && wt.branch.as_deref() == Some(safe_branch.as_str())
            }) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    format!(
                        "分支 {safe_branch} 已被独立 Worktree（{}）检出，无法在主目录同时检出",
                        existing_wt.path
                    ),
                ));
            }

            let env = resolve_git_commit_env(&base);
            match source {
                BranchRefSource::Remote => {
                    let local_ref = format!("refs/heads/{safe_branch}");
                    if rev_parse_commit(&base, &local_ref).await.is_some() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::RevisionConflict,
                            format!(
                                "本地已存在同名分支 {safe_branch}，请直接选择本地分支，或使用「新建 Worktree」基于 {safe_remote}/{safe_branch} 派生"
                            ),
                        ));
                    }
                    let remote_ref = format!("refs/remotes/{safe_remote}/{safe_branch}");
                    if rev_parse_commit(&base, &remote_ref).await.is_none() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("未找到远端分支 {safe_remote}/{safe_branch}"),
                        ));
                    }
                    let res = exec_git(
                        &base,
                        &["checkout", "--track", "-b", &safe_branch, &remote_ref],
                        20_000,
                        None,
                        Some(&env),
                    )
                    .await
                    .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("切换至远端分支 {safe_branch} 失败: {e}"),
                        )
                    })?;
                    if res.code != 0 {
                        let stderr = res.stderr_lossy();
                        let stdout = res.stdout_lossy();
                        let raw = if !stderr.trim().is_empty() {
                            stderr.trim()
                        } else {
                            stdout.trim()
                        };
                        let (msg, _) = sanitize_output(raw, 500);
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!(
                                "切换至远端分支 {safe_branch} 失败: {}",
                                if msg.is_empty() {
                                    "git checkout 失败"
                                } else {
                                    &msg
                                }
                            ),
                        ));
                    }
                }
                BranchRefSource::Local => {
                    let local_ref = format!("refs/heads/{safe_branch}");
                    if rev_parse_commit(&base, &local_ref).await.is_none() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::NotFound,
                            format!("本地分支 {safe_branch} 不存在"),
                        ));
                    }
                    let res = exec_git(&base, &["checkout", &safe_branch], 20_000, None, Some(&env))
                        .await
                        .map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::ExecutionFailed,
                                format!("切换至分支 {safe_branch} 失败: {e}"),
                            )
                        })?;
                    if res.code != 0 {
                        let stderr = res.stderr_lossy();
                        let stdout = res.stdout_lossy();
                        let raw = if !stderr.trim().is_empty() {
                            stderr.trim()
                        } else {
                            stdout.trim()
                        };
                        let (msg, _) = sanitize_output(raw, 500);
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!(
                                "切换至分支 {safe_branch} 失败: {}",
                                if msg.is_empty() {
                                    "git checkout 失败"
                                } else {
                                    &msg
                                }
                            ),
                        ));
                    }
                }
            }

            let head = rev_parse_commit(&base, "HEAD").await;
            Ok((true, head))
        },
    )
    .await?;

    let branches = list_project_branches(
        &base,
        ListProjectBranchesOptions {
            remote: Some(safe_remote),
            include_task_branches: false,
        },
    )
    .await?;

    Ok(CheckoutMainBranchResult {
        branch: safe_branch,
        head,
        switched,
        branches,
    })
}
