//! Unified diff observation, omitted/binary detection, incremental snapshot diffs,
//! immutable commit diffs, and fast `gix`-backed commit blob reads.
//!
//! Mirrors `src/core/git/diff.ts`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use mgs_protocol::{
    ChangedFile, CommitInfo, DiffEvidenceStatus, DiffFilesScope, GitObservation, MangosteenResult,
    TaskDiffStats,
};
use regex::Regex;

use crate::commands::{
    EXCLUDE_PATHSPECS, exec_git_default, parse_porcelain_z, resolve_git_toplevel, rev_parse_commit,
};
use crate::gix_fast;
use crate::snapshot::{SnapshotOptions, observe_git_snapshot_with_entries};
use crate::util::{
    canonical_root, is_full_oid, is_valid_oid, js_locale_cmp, now_ms, relative_posix_path,
    truncate_utf8,
};

pub const DEFAULT_MAX_DIFF_BYTES: usize = 512 * 1024;
pub const DEFAULT_INCREMENTAL_DIFF_BYTES: usize = 48 * 1024;
pub const DEFAULT_SNAPSHOT_INCREMENTAL_DIFF_BYTES: usize = 256 * 1024;
pub const EMPTY_TREE_HASH: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OmittedDiffContent {
    pub binary_files: Vec<String>,
    pub omitted_files: Vec<String>,
}

/// Files whose patch body the renderer deliberately omits (binary payloads, oversized untracked files).
pub fn detect_omitted_diff_content(diff: &str) -> OmittedDiffContent {
    static GIT_HEADER_RE: OnceLock<Regex> = OnceLock::new();
    static OMITTED_RE: OnceLock<Regex> = OnceLock::new();
    static BINARY_RE: OnceLock<Regex> = OnceLock::new();

    let git_header_re =
        GIT_HEADER_RE.get_or_init(|| Regex::new(r"^diff --git a/(\S+) b/(\S+)$").unwrap());
    let omitted_re =
        OMITTED_RE.get_or_init(|| Regex::new(r"^\+\[untracked file \d+ bytes omitted\]$").unwrap());
    let binary_re = BINARY_RE.get_or_init(|| {
        Regex::new(r"^Binary files (?:/dev/null|a/(\S+)) and (?:/dev/null|b/(\S+)) differ$")
            .unwrap()
    });

    let mut binary = BTreeSet::new();
    let mut omitted = BTreeSet::new();
    let mut current_file = String::new();

    for line in diff.split('\n') {
        if let Some(caps) = git_header_re.captures(line) {
            current_file = caps[2].to_string();
            continue;
        }
        if omitted_re.is_match(line) && !current_file.is_empty() {
            omitted.insert(current_file.clone());
            continue;
        }
        if let Some(caps) = binary_re.captures(line) {
            let file = caps
                .get(1)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str().to_string())
                .unwrap_or_else(|| current_file.clone());
            if !file.is_empty() {
                binary.insert(file);
            }
        }
    }

    OmittedDiffContent {
        binary_files: binary.into_iter().collect(),
        omitted_files: omitted.into_iter().collect(),
    }
}

struct NameStatusEntry {
    status: String,
    path: String,
}

fn parse_name_status_z(buf: &[u8]) -> Vec<NameStatusEntry> {
    let raw = String::from_utf8_lossy(buf);
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let status = tokens[i];
        i += 1;
        if status.is_empty() {
            continue;
        }
        let code = status.chars().next().unwrap();
        if code == 'R' || code == 'C' {
            let new_path = tokens.get(i + 1).copied().unwrap_or_default();
            i += 2;
            if !new_path.is_empty() {
                out.push(NameStatusEntry {
                    status: code.to_string(),
                    path: new_path.to_string(),
                });
            }
            continue;
        }
        let file_path = tokens.get(i).copied().unwrap_or_default();
        i += 1;
        if !file_path.is_empty() {
            out.push(NameStatusEntry {
                status: code.to_string(),
                path: file_path.to_string(),
            });
        }
    }
    out
}

#[derive(Default)]
struct NumstatTotals {
    additions: u64,
    deletions: u64,
}

#[derive(Default)]
struct ParsedNumstat {
    totals: NumstatTotals,
    per_file: HashMap<String, (Option<u64>, Option<u64>)>,
}

fn parse_numstat_z(buf: &[u8]) -> ParsedNumstat {
    let raw = String::from_utf8_lossy(buf);
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut parsed = ParsedNumstat::default();
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i];
        i += 1;
        if token.is_empty() {
            continue;
        }
        let Some(first_tab) = token.find('\t') else {
            continue;
        };
        let Some(rel_second) = token[first_tab + 1..].find('\t') else {
            continue;
        };
        let second_tab = first_tab + 1 + rel_second;
        let add_str = &token[..first_tab];
        let del_str = &token[first_tab + 1..second_tab];
        let mut file_path = &token[second_tab + 1..];
        if file_path.is_empty() {
            // Rename/copy format: `add\tdel\t\0oldPath\0newPath\0`
            file_path = tokens.get(i + 1).copied().unwrap_or_default();
            i += 2;
        }
        if file_path.is_empty() {
            continue;
        }
        let add_num = if add_str != "-" {
            add_str.parse::<u64>().ok()
        } else {
            None
        };
        let del_num = if del_str != "-" {
            del_str.parse::<u64>().ok()
        } else {
            None
        };
        if let Some(a) = add_num {
            parsed.totals.additions += a;
        }
        if let Some(d) = del_num {
            parsed.totals.deletions += d;
        }
        parsed
            .per_file
            .insert(file_path.to_string(), (add_num, del_num));
    }
    parsed
}

/// Creates a clean empty `GitObservation` matching TS `createEmptyGitObservation()`.
pub fn create_empty_git_observation() -> GitObservation {
    GitObservation {
        is_git_repo: true,
        head: String::new(),
        fingerprint: None,
        dirty: false,
        files: Vec::new(),
        files_scope: DiffFilesScope::None,
        diff: String::new(),
        diff_bytes: 0,
        diff_truncated: false,
        diff_status: DiffEvidenceStatus::Empty,
        diff_reason: None,
        binary_files: Vec::new(),
        omitted_files: Vec::new(),
        baseline_requested: None,
        baseline_head: None,
        baseline_available: true,
        commits: Vec::new(),
        captured_at: now_ms(),
    }
}

fn format_untracked_diff(base: &Path, rel_path: &str) -> String {
    let full = base.join(rel_path);
    let Ok(stat) = fs::symlink_metadata(&full) else {
        return String::new();
    };
    if !stat.file_type().is_file() || stat.file_type().is_symlink() {
        return String::new();
    }
    if stat.len() > 64 * 1024 {
        return format!(
            "diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1 @@\n+[untracked file {} bytes omitted]\n",
            stat.len()
        );
    }
    let Ok(bytes) = fs::read(&full) else {
        return String::new();
    };
    if bytes.contains(&0) {
        return format!(
            "diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\nBinary files /dev/null and b/{rel_path} differ\n"
        );
    }
    let content = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = content.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let line_count = lines.len().max(1);
    let body = lines
        .iter()
        .map(|l| format!("+{l}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{line_count} @@\n{body}\n"
    )
}

fn parse_commit_log_output(stdout: &[u8]) -> Vec<CommitInfo> {
    let mut commits = Vec::new();
    let raw = String::from_utf8_lossy(stdout);
    for line in raw.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.split('\0');
        let hash = parts.next().unwrap_or_default().to_string();
        let short_hash = parts.next().unwrap_or_default().to_string();
        let author = parts.next().unwrap_or_default().to_string();
        let ts: i64 = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
        let subject = parts.collect::<Vec<_>>().join("\0");
        commits.push(CommitInfo {
            hash,
            short_hash,
            author,
            at: ts.saturating_mul(1000),
            subject,
        });
    }
    commits
}

#[derive(Debug, Clone)]
pub struct ObserveGitChangesOptions {
    pub since_head: Option<String>,
    pub max_diff_bytes: usize,
    pub include_diff: bool,
    pub include_commits: bool,
}

impl Default for ObserveGitChangesOptions {
    fn default() -> Self {
        Self {
            since_head: None,
            max_diff_bytes: DEFAULT_MAX_DIFF_BYTES,
            include_diff: true,
            include_commits: true,
        }
    }
}

/// Collects current git snapshot, changed files, commits since baseline, and unified diff.
pub async fn observe_git_changes(
    root: impl AsRef<Path>,
    options: ObserveGitChangesOptions,
) -> MangosteenResult<GitObservation> {
    let base = canonical_root(root)?;
    let captured_at = now_ms();
    let max_diff_bytes = options.max_diff_bytes;
    let include_diff = options.include_diff;
    let include_commits = options.include_commits;

    let make_unavailable = |is_git_repo: bool,
                            head: String,
                            fingerprint: Option<String>,
                            dirty: bool,
                            reason: String| GitObservation {
        is_git_repo,
        head,
        fingerprint,
        dirty,
        files: Vec::new(),
        files_scope: DiffFilesScope::None,
        diff: String::new(),
        diff_bytes: 0,
        diff_truncated: false,
        diff_status: DiffEvidenceStatus::Unavailable,
        diff_reason: Some(reason),
        binary_files: Vec::new(),
        omitted_files: Vec::new(),
        baseline_requested: options.since_head.clone(),
        baseline_head: None,
        baseline_available: false,
        commits: Vec::new(),
        captured_at,
    };

    let Some(observed) =
        observe_git_snapshot_with_entries(&base, SnapshotOptions::default()).await?
    else {
        return Ok(make_unavailable(
            false,
            String::new(),
            None,
            false,
            "代码根目录不是 Git 仓库，无法采集 Diff".to_string(),
        ));
    };
    let snapshot = observed.snapshot;
    let entries = observed.entries;

    let since_head = options
        .since_head
        .as_deref()
        .filter(|s| is_valid_oid(s))
        .map(str::to_string);

    let valid_base_ref = if let Some(ref sh) = since_head {
        rev_parse_commit(&base, sh).await
    } else {
        None
    };

    if let Some(ref sh) = since_head
        && valid_base_ref.is_none()
    {
        let short = &sh[..sh.len().min(12)];
        return Ok(make_unavailable(
            true,
            snapshot.head,
            Some(snapshot.fingerprint),
            snapshot.dirty,
            format!("基线 {short} 在当前仓库中不可用，无法生成基线相对 Diff"),
        ));
    }

    let name_fut = async {
        if let Some(ref base_ref) = valid_base_ref {
            let mut args = vec!["diff", "--name-status", "-z", base_ref.as_str(), "--", "."];
            args.extend_from_slice(&EXCLUDE_PATHSPECS);
            exec_git_default(&base, &args).await.ok()
        } else {
            None
        }
    };

    let numstat_fut = async {
        let mut args = vec!["diff", "--numstat", "-z"];
        if let Some(ref base_ref) = valid_base_ref {
            args.push(base_ref.as_str());
        } else if !snapshot.head.is_empty() {
            args.push("HEAD");
        } else {
            args.push("--cached");
        }
        args.extend_from_slice(&["--", "."]);
        args.extend_from_slice(&EXCLUDE_PATHSPECS);
        exec_git_default(&base, &args).await.ok()
    };

    let diff_fut = async {
        if !include_diff {
            return None;
        }
        let mut args = vec!["diff"];
        if let Some(ref base_ref) = valid_base_ref {
            args.push(base_ref.as_str());
        } else if !snapshot.head.is_empty() {
            args.push("HEAD");
        } else {
            args.push("--cached");
        }
        args.extend_from_slice(&["--", "."]);
        args.extend_from_slice(&EXCLUDE_PATHSPECS);
        exec_git_default(&base, &args).await.ok()
    };

    let log_fut = async {
        if include_commits
            && let Some(ref base_ref) = valid_base_ref
            && !snapshot.head.is_empty()
            && base_ref != &snapshot.head
        {
            let range = format!("{base_ref}..HEAD");
            return exec_git_default(
                &base,
                &[
                    "log",
                    "--format=%H%x00%h%x00%an%x00%ct%x00%s",
                    "-n",
                    "30",
                    &range,
                ],
            )
            .await
            .ok();
        }
        None
    };

    let (name_res, numstat_res, diff_res, log_res) =
        tokio::join!(name_fut, numstat_fut, diff_fut, log_fut);

    let numstat = match numstat_res {
        Some(ref r) if r.code == 0 => parse_numstat_z(&r.stdout),
        _ => ParsedNumstat::default(),
    };
    let has_untracked = entries.iter().any(|e| e.xy == "??");
    let git_root_for_untracked = if has_untracked {
        resolve_git_toplevel(&base).await
    } else {
        base.clone()
    };

    let mut files: BTreeMap<String, ChangedFile> = BTreeMap::new();
    if let Some(ref nr) = name_res
        && nr.code == 0
    {
        for entry in parse_name_status_z(&nr.stdout) {
            let (additions, deletions) = numstat
                .per_file
                .get(&entry.path)
                .copied()
                .unwrap_or((None, None));
            files.insert(
                entry.path.clone(),
                ChangedFile {
                    path: entry.path,
                    status: entry.status,
                    staged: false,
                    unstaged: false,
                    additions,
                    deletions,
                },
            );
        }
    }

    for entry in &entries {
        let b0 = entry.xy.as_bytes().first().copied().unwrap_or(b' ');
        let b1 = entry.xy.as_bytes().get(1).copied().unwrap_or(b' ');
        let staged = b0 != b' ' && b0 != b'?';
        let unstaged = b1 != b' ';
        let counts = numstat.per_file.get(&entry.path).copied();

        if let Some(existing) = files.get_mut(&entry.path) {
            existing.staged = staged;
            existing.unstaged = unstaged;
            if let Some((add, del)) = counts {
                if add.is_some() {
                    existing.additions = add;
                }
                if del.is_some() {
                    existing.deletions = del;
                }
            }
        } else {
            let mut untracked_add = None;
            let mut untracked_del = None;
            if entry.xy == "??" && counts.is_none() {
                let full = git_root_for_untracked.join(&entry.path);
                if let Ok(st) = fs::symlink_metadata(&full)
                    && st.file_type().is_file()
                    && !st.file_type().is_symlink()
                    && st.len() <= 512 * 1024
                    && let Ok(buf) = fs::read(&full)
                    && !buf.contains(&0)
                {
                    let text = String::from_utf8_lossy(&buf);
                    let mut lines: Vec<&str> = text.split('\n').collect();
                    if lines.last() == Some(&"") {
                        lines.pop();
                    }
                    untracked_add = Some(lines.len() as u64);
                    untracked_del = Some(0);
                }
            }
            let status = if entry.xy == "??" {
                "??".to_string()
            } else {
                let trimmed = entry.xy.trim();
                if trimmed.is_empty() {
                    "M".to_string()
                } else {
                    trimmed.to_string()
                }
            };
            let (additions, deletions) = match counts {
                Some((a, d)) => (a.or(untracked_add), d.or(untracked_del)),
                None => (untracked_add, untracked_del),
            };
            files.insert(
                entry.path.clone(),
                ChangedFile {
                    path: entry.path.clone(),
                    status,
                    staged,
                    unstaged,
                    additions,
                    deletions,
                },
            );
        }
    }

    let mut file_list: Vec<ChangedFile> = files.into_values().collect();
    file_list.sort_by(|a, b| js_locale_cmp(&a.path, &b.path));

    let mut diff_chunks = Vec::new();
    let mut diff_reason: Option<String> = None;
    if include_diff {
        if let Some(ref dr) = diff_res {
            if dr.code == 0 {
                let text = dr.stdout_lossy();
                if !text.is_empty() {
                    diff_chunks.push(text);
                }
            } else if valid_base_ref.is_some() {
                diff_reason = Some("基线相对 diff 生成失败".to_string());
            } else if !snapshot.head.is_empty() {
                diff_reason = Some("工作区 diff 生成失败".to_string());
            } else {
                diff_reason = Some("暂存区 diff 生成失败".to_string());
            }
        }
        if has_untracked {
            for entry in &entries {
                if entry.xy == "??" {
                    let patch = format_untracked_diff(&git_root_for_untracked, &entry.path);
                    if !patch.is_empty() {
                        diff_chunks.push(patch);
                    }
                }
            }
        }
    }

    let combined_diff = if include_diff {
        if diff_chunks.len() > 1 {
            diff_chunks.join("\n")
        } else {
            diff_chunks.into_iter().next().unwrap_or_default()
        }
    } else {
        String::new()
    };

    let (bounded_text, bounded_truncated) = if include_diff {
        truncate_utf8(&combined_diff, max_diff_bytes)
    } else {
        (String::new(), false)
    };
    let omitted = if include_diff {
        detect_omitted_diff_content(&bounded_text)
    } else {
        OmittedDiffContent {
            binary_files: Vec::new(),
            omitted_files: Vec::new(),
        }
    };

    let commits = match log_res {
        Some(ref lr) if lr.code == 0 => parse_commit_log_output(&lr.stdout),
        _ => Vec::new(),
    };

    let diff_text = if diff_reason.is_some() {
        String::new()
    } else {
        bounded_text
    };
    let diff_status = if !include_diff {
        DiffEvidenceStatus::Empty
    } else if diff_reason.is_some() {
        DiffEvidenceStatus::Unavailable
    } else if !diff_text.is_empty() {
        DiffEvidenceStatus::Captured
    } else {
        DiffEvidenceStatus::Empty
    };

    let is_captured = diff_status == DiffEvidenceStatus::Captured;
    let diff_bytes = diff_text.len() as u64;
    let baseline_available = if since_head.is_some() {
        valid_base_ref.is_some()
    } else {
        true
    };

    Ok(GitObservation {
        is_git_repo: true,
        head: snapshot.head,
        fingerprint: Some(snapshot.fingerprint),
        dirty: snapshot.dirty,
        files: file_list,
        files_scope: if valid_base_ref.is_some() {
            DiffFilesScope::BaselineRelative
        } else {
            DiffFilesScope::Worktree
        },
        diff: diff_text,
        diff_bytes,
        diff_truncated: is_captured && bounded_truncated,
        diff_status,
        diff_reason,
        binary_files: if is_captured {
            omitted.binary_files
        } else {
            Vec::new()
        },
        omitted_files: if is_captured {
            omitted.omitted_files
        } else {
            Vec::new()
        },
        baseline_requested: since_head,
        baseline_head: valid_base_ref,
        baseline_available,
        commits,
        captured_at,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncrementalDiffResult {
    pub ok: bool,
    pub files: Vec<String>,
    pub diff: String,
    pub truncated: bool,
}

/// Captures an exact bounded incremental diff from `from_commit` to the current working tree
/// (excluding `.mangosteen`, `.omp/mangosteen`, and `node_modules`).
pub async fn observe_incremental_diff(
    root: impl AsRef<Path>,
    from_commit: &str,
    max_diff_bytes: usize,
) -> MangosteenResult<IncrementalDiffResult> {
    let base = canonical_root(root)?;
    let empty_fail = || IncrementalDiffResult {
        ok: false,
        files: Vec::new(),
        diff: String::new(),
        truncated: false,
    };
    if !is_valid_oid(from_commit) {
        return Ok(empty_fail());
    }
    if rev_parse_commit(&base, from_commit).await.is_none() {
        return Ok(empty_fail());
    }

    let mut name_args = vec!["diff", "--name-only", "-z", from_commit, "--", "."];
    name_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    name_args.push(":(exclude)node_modules");

    let mut diff_args = vec!["diff", "--no-color", from_commit, "--", "."];
    diff_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    diff_args.push(":(exclude)node_modules");

    let (name_res, diff_res) = tokio::join!(
        exec_git_default(&base, &name_args),
        exec_git_default(&base, &diff_args),
    );

    let Ok(diff_res) = diff_res else {
        return Ok(empty_fail());
    };
    if diff_res.code != 0 {
        return Ok(empty_fail());
    }

    let mut files = BTreeSet::new();
    if let Ok(nr) = name_res
        && nr.code == 0
    {
        for p in nr.stdout_lossy().split('\0') {
            if !p.is_empty() && p != "node_modules" && !p.starts_with("node_modules/") {
                files.insert(p.to_string());
            }
        }
    }

    let mut chunks = Vec::new();
    let base_diff = diff_res.stdout_lossy();
    if !base_diff.is_empty() {
        chunks.push(base_diff);
    }

    let mut status_args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    let entries = match exec_git_default(&base, &status_args).await {
        Ok(r) if r.code == 0 => parse_porcelain_z(&r.stdout),
        _ => Vec::new(),
    };
    let untracked: Vec<_> = entries
        .into_iter()
        .filter(|e| {
            e.xy == "??"
                && !e.path.is_empty()
                && e.path != "node_modules"
                && !e.path.starts_with("node_modules/")
        })
        .collect();
    if !untracked.is_empty() {
        let git_root = resolve_git_toplevel(&base).await;
        for entry in untracked {
            files.insert(entry.path.clone());
            let patch = format_untracked_diff(&git_root, &entry.path);
            if !patch.is_empty() {
                chunks.push(patch);
            }
        }
    }

    let combined = if chunks.len() > 1 {
        chunks.join("\n")
    } else {
        chunks.into_iter().next().unwrap_or_default()
    };
    let (diff, truncated) = truncate_utf8(&combined, max_diff_bytes);
    Ok(IncrementalDiffResult {
        ok: true,
        files: files.into_iter().collect(),
        diff,
        truncated,
    })
}

/// Resolves the real branch `HEAD` commit underlying a snapshot commit.
/// For synthetic working-tree snapshots (`mgs-wip-snapshot`), returns `commit_oid^1`;
/// for real branch commits, returns `commit_oid` itself.
pub async fn resolve_snapshot_parent_head(
    root: impl AsRef<Path>,
    commit_oid: &str,
) -> MangosteenResult<Option<String>> {
    let base = canonical_root(root)?;
    if !is_valid_oid(commit_oid) {
        return Ok(None);
    }
    if let Some(res) = gix_fast::resolve_snapshot_parent_head(&base, commit_oid) {
        return Ok(res);
    }
    let Ok(subj_res) = exec_git_default(&base, &["log", "-1", "--format=%s", commit_oid]).await
    else {
        return Ok(None);
    };
    if subj_res.code != 0 {
        return Ok(None);
    }
    let subject = subj_res.stdout_lossy().trim().to_string();
    if subject == "mgs-wip-snapshot" {
        let parent_spec = format!("{commit_oid}^1^{{commit}}");
        if let Ok(parent_res) =
            exec_git_default(&base, &["rev-parse", "--verify", &parent_spec]).await
            && parent_res.code == 0
        {
            let parent = parent_res.stdout_lossy().trim().to_string();
            if is_valid_oid(&parent) {
                return Ok(Some(parent));
            }
        }
    }
    Ok(rev_parse_commit(&base, commit_oid).await)
}

/// Exact snapshot-to-snapshot incremental diff between two working-tree snapshot commits.
pub async fn observe_snapshot_incremental_diff(
    root: impl AsRef<Path>,
    from_snapshot: &str,
    to_snapshot: &str,
    max_diff_bytes: usize,
) -> MangosteenResult<IncrementalDiffResult> {
    let base = canonical_root(root)?;
    let empty_fail = || IncrementalDiffResult {
        ok: false,
        files: Vec::new(),
        diff: String::new(),
        truncated: false,
    };
    if !is_valid_oid(from_snapshot) || !is_valid_oid(to_snapshot) {
        return Ok(empty_fail());
    }
    let (v_from, v_to) = tokio::join!(
        rev_parse_commit(&base, from_snapshot),
        rev_parse_commit(&base, to_snapshot),
    );
    if v_from.is_none() || v_to.is_none() {
        return Ok(empty_fail());
    }

    let mut name_args = vec![
        "diff",
        "--name-only",
        "-z",
        from_snapshot,
        to_snapshot,
        "--",
        ".",
    ];
    name_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    name_args.push(":(exclude)node_modules");

    let mut diff_args = vec!["diff", "--no-color", from_snapshot, to_snapshot, "--", "."];
    diff_args.extend_from_slice(&EXCLUDE_PATHSPECS);
    diff_args.push(":(exclude)node_modules");

    let (name_res, diff_res) = tokio::join!(
        exec_git_default(&base, &name_args),
        exec_git_default(&base, &diff_args),
    );
    let Ok(diff_res) = diff_res else {
        return Ok(empty_fail());
    };
    if diff_res.code != 0 {
        return Ok(empty_fail());
    }

    let mut files: Vec<String> = match name_res {
        Ok(nr) if nr.code == 0 => nr
            .stdout_lossy()
            .split('\0')
            .filter(|p| !p.is_empty() && *p != "node_modules" && !p.starts_with("node_modules/"))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    files.sort();
    let (diff, truncated) = truncate_utf8(&diff_res.stdout_lossy(), max_diff_bytes);
    Ok(IncrementalDiffResult {
        ok: true,
        files,
        diff,
        truncated,
    })
}

#[derive(Debug, Clone)]
pub struct ObserveCommitChangesOptions {
    pub max_diff_bytes: usize,
    pub include_diff: bool,
    pub include_commits: bool,
}

impl Default for ObserveCommitChangesOptions {
    fn default() -> Self {
        Self {
            max_diff_bytes: DEFAULT_MAX_DIFF_BYTES,
            include_diff: true,
            include_commits: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitChangesResult {
    pub found: bool,
    pub observation: GitObservation,
    pub diff_stats: TaskDiffStats,
}

/// Observes the immutable first-parent diff (`commit^1..commit`) of a specific landed commit
/// without reading the live working tree or index.
pub async fn observe_commit_changes(
    root: impl AsRef<Path>,
    commit_hash: &str,
    options: ObserveCommitChangesOptions,
) -> MangosteenResult<CommitChangesResult> {
    let base = canonical_root(root)?;
    let captured_at = now_ms();
    let max_diff_bytes = options.max_diff_bytes;
    let include_diff = options.include_diff;
    let include_commits = options.include_commits;
    let zero_stats = TaskDiffStats::default();

    let is_repo = if gix_fast::resolve_toplevel(&base).is_some() {
        true
    } else {
        matches!(
            exec_git_default(&base, &["rev-parse", "--is-inside-work-tree"]).await,
            Ok(r) if r.code == 0 && r.stdout_lossy().trim() == "true"
        )
    };
    if !is_repo {
        let mut obs = create_empty_git_observation();
        obs.is_git_repo = false;
        obs.diff_status = DiffEvidenceStatus::Unavailable;
        obs.diff_reason = Some("代码根目录不是 Git 仓库，无法采集 Diff".to_string());
        obs.baseline_available = false;
        obs.captured_at = captured_at;
        return Ok(CommitChangesResult {
            found: false,
            observation: obs,
            diff_stats: zero_stats,
        });
    }

    let normalized = commit_hash.trim();
    if !is_valid_oid(normalized) {
        let mut obs = create_empty_git_observation();
        obs.diff_status = DiffEvidenceStatus::Unavailable;
        obs.diff_reason = Some("无效的交付提交哈希，无法还原历史 Diff".to_string());
        obs.baseline_available = false;
        obs.captured_at = captured_at;
        return Ok(CommitChangesResult {
            found: false,
            observation: obs,
            diff_stats: zero_stats,
        });
    }

    let resolved_and_parent =
        if let Some(res) = gix_fast::resolve_commit_and_first_parent(&base, normalized) {
            res
        } else {
            let commit_spec = format!("{normalized}^{{commit}}");
            let verify = exec_git_default(&base, &["rev-parse", "--verify", &commit_spec])
                .await
                .ok();
            match verify {
                Some(r) if r.code == 0 => {
                    let resolved = r.stdout_lossy().trim().to_string();
                    let parent_spec = format!("{resolved}^1^{{commit}}");
                    let parent = exec_git_default(&base, &["rev-parse", "--verify", &parent_spec])
                        .await
                        .ok()
                        .filter(|pr| pr.code == 0)
                        .map(|pr| pr.stdout_lossy().trim().to_string());
                    Some((resolved, parent))
                }
                _ => None,
            }
        };

    let Some((resolved_hash, parent_hash)) = resolved_and_parent else {
        let mut obs = create_empty_git_observation();
        obs.diff_status = DiffEvidenceStatus::Unavailable;
        let short = &normalized[..normalized.len().min(8)];
        obs.diff_reason = Some(format!(
            "已交付提交 {short} 在当前仓库中不可用，无法还原历史 Diff"
        ));
        obs.baseline_available = false;
        obs.captured_at = captured_at;
        return Ok(CommitChangesResult {
            found: false,
            observation: obs,
            diff_stats: zero_stats,
        });
    };

    let from_tree = parent_hash.as_deref().unwrap_or(EMPTY_TREE_HASH);

    let mut name_args = vec![
        "diff",
        "--name-status",
        "-z",
        from_tree,
        &resolved_hash,
        "--",
        ".",
    ];
    name_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let mut numstat_args = vec![
        "diff",
        "--numstat",
        "-z",
        from_tree,
        &resolved_hash,
        "--",
        ".",
    ];
    numstat_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let mut diff_args = vec!["diff", from_tree, &resolved_hash, "--", "."];
    diff_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let diff_fut = async {
        if include_diff {
            exec_git_default(&base, &diff_args).await.ok()
        } else {
            None
        }
    };
    let log_fut = async {
        if include_commits {
            exec_git_default(
                &base,
                &[
                    "log",
                    "-1",
                    "--format=%H%x00%h%x00%an%x00%ct%x00%s",
                    &resolved_hash,
                ],
            )
            .await
            .ok()
        } else {
            None
        }
    };

    let (name_res, numstat_res, diff_res, log_res) = tokio::join!(
        exec_git_default(&base, &name_args),
        exec_git_default(&base, &numstat_args),
        diff_fut,
        log_fut,
    );

    let numstat = match numstat_res {
        Ok(ref r) if r.code == 0 => parse_numstat_z(&r.stdout),
        _ => ParsedNumstat::default(),
    };

    let mut files: BTreeMap<String, ChangedFile> = BTreeMap::new();
    if let Ok(ref nr) = name_res
        && nr.code == 0
    {
        for entry in parse_name_status_z(&nr.stdout) {
            let (additions, deletions) = numstat
                .per_file
                .get(&entry.path)
                .copied()
                .unwrap_or((None, None));
            files.insert(
                entry.path.clone(),
                ChangedFile {
                    path: entry.path,
                    status: entry.status,
                    staged: false,
                    unstaged: false,
                    additions,
                    deletions,
                },
            );
        }
    }
    let mut file_list: Vec<ChangedFile> = files.into_values().collect();
    file_list.sort_by(|a, b| js_locale_cmp(&a.path, &b.path));

    let mut diff_reason: Option<String> = None;
    let mut raw_diff = String::new();
    if include_diff && let Some(ref dr) = diff_res {
        if dr.code == 0 {
            raw_diff = dr.stdout_lossy();
        } else {
            diff_reason = Some("历史交付提交 diff 生成失败".to_string());
        }
    }

    let (bounded_text, bounded_truncated) = if include_diff {
        truncate_utf8(&raw_diff, max_diff_bytes)
    } else {
        (String::new(), false)
    };
    let omitted = if include_diff {
        detect_omitted_diff_content(&bounded_text)
    } else {
        OmittedDiffContent {
            binary_files: Vec::new(),
            omitted_files: Vec::new(),
        }
    };

    let commits = match log_res {
        Some(ref lr) if lr.code == 0 => parse_commit_log_output(&lr.stdout),
        _ => Vec::new(),
    };

    let diff_text = if diff_reason.is_some() {
        String::new()
    } else {
        bounded_text
    };
    let diff_status = if !include_diff {
        DiffEvidenceStatus::Empty
    } else if diff_reason.is_some() {
        DiffEvidenceStatus::Unavailable
    } else if !diff_text.is_empty() {
        DiffEvidenceStatus::Captured
    } else {
        DiffEvidenceStatus::Empty
    };
    let is_captured = diff_status == DiffEvidenceStatus::Captured;
    let diff_bytes = diff_text.len() as u64;
    let files_changed = file_list.len() as u64;

    Ok(CommitChangesResult {
        found: true,
        observation: GitObservation {
            is_git_repo: true,
            head: resolved_hash,
            fingerprint: None,
            dirty: false,
            files: file_list,
            files_scope: DiffFilesScope::BaselineRelative,
            diff: diff_text,
            diff_bytes,
            diff_truncated: is_captured && bounded_truncated,
            diff_status,
            diff_reason,
            binary_files: if is_captured {
                omitted.binary_files
            } else {
                Vec::new()
            },
            omitted_files: if is_captured {
                omitted.omitted_files
            } else {
                Vec::new()
            },
            baseline_requested: parent_hash.clone(),
            baseline_head: parent_hash,
            baseline_available: true,
            commits,
            captured_at,
        },
        diff_stats: TaskDiffStats {
            additions: numstat.totals.additions,
            deletions: numstat.totals.deletions,
            files_changed,
        },
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadGitCommitFileResult {
    Ok(Vec<u8>),
    CommitMissing,
    NotFound,
    Symlink,
    NotFile,
    TooLarge { size: u64 },
}

/// Reads an exact blob from a specific Git commit (`gix` fast path with `git ls-tree`/`cat-file` fallback).
/// Rejects symlinks (`120000`), non-blobs, and oversized objects.
pub async fn read_git_commit_file(
    root: impl AsRef<Path>,
    commit_hash: &str,
    rel_path: &str,
    max_bytes: usize,
) -> MangosteenResult<ReadGitCommitFileResult> {
    let base = canonical_root(root)?;
    let normalized = commit_hash.trim();
    if !is_valid_oid(normalized) {
        return Ok(ReadGitCommitFileResult::CommitMissing);
    }

    if let Some(res) = gix_fast::read_git_commit_file(&base, normalized, rel_path, max_bytes) {
        return Ok(res);
    }

    let Some(resolved_hash) = rev_parse_commit(&base, normalized).await else {
        return Ok(ReadGitCommitFileResult::CommitMissing);
    };
    let git_root = resolve_git_toplevel(&base).await;
    let sub_rel = relative_posix_path(&git_root, &base);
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

    let Ok(tree_res) = exec_git_default(
        &git_root,
        &["ls-tree", "-z", "-l", &resolved_hash, "--", &lookup_path],
    )
    .await
    else {
        return Ok(ReadGitCommitFileResult::NotFound);
    };
    if tree_res.code != 0 || tree_res.stdout.is_empty() {
        return Ok(ReadGitCommitFileResult::NotFound);
    }

    let stdout = tree_res.stdout_lossy();
    let mut matched_meta = None;
    for record in stdout.split('\0').filter(|s| !s.is_empty()) {
        if let Some(tab_idx) = record.find('\t')
            && record[tab_idx + 1..] == lookup_path
        {
            matched_meta = Some(&record[..tab_idx]);
            break;
        }
    }
    let Some(meta) = matched_meta else {
        return Ok(ReadGitCommitFileResult::NotFound);
    };

    let parts: Vec<&str> = meta.split_whitespace().collect();
    let mode = parts.first().copied().unwrap_or_default();
    let obj_type = parts.get(1).copied().unwrap_or_default();
    let object_hash = parts.get(2).copied().unwrap_or_default();
    let size_str = parts.get(3).copied().unwrap_or_default();

    if mode == "120000" {
        return Ok(ReadGitCommitFileResult::Symlink);
    }
    if obj_type != "blob" || !is_full_oid(object_hash) {
        return Ok(ReadGitCommitFileResult::NotFile);
    }
    let Ok(size) = size_str.parse::<u64>() else {
        return Ok(ReadGitCommitFileResult::NotFile);
    };
    if size > max_bytes as u64 {
        return Ok(ReadGitCommitFileResult::TooLarge { size });
    }

    let Ok(blob_res) = exec_git_default(&git_root, &["cat-file", "blob", object_hash]).await else {
        return Ok(ReadGitCommitFileResult::NotFound);
    };
    if blob_res.code != 0 {
        return Ok(ReadGitCommitFileResult::NotFound);
    }
    if blob_res.stdout.len() > max_bytes {
        return Ok(ReadGitCommitFileResult::TooLarge {
            size: blob_res.stdout.len() as u64,
        });
    }
    Ok(ReadGitCommitFileResult::Ok(blob_res.stdout))
}
