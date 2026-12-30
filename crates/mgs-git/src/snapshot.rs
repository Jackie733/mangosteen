//! Deterministic content-tree workspace snapshots, dirty status checks, and ephemeral WIP
//! commit capture without touching the repository's real Git index.
//!
//! Mirrors `src/core/git/snapshot.ts`.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use mgs_protocol::{BaselineSnapshot, MangosteenError, MangosteenErrorCode, MangosteenResult};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::commands::{
    EXCLUDE_PATHSPECS, GIT_TIMEOUT_MS, PorcelainEntry, exec_git, exec_git_default,
    is_excluded_git_path, parse_porcelain_z, resolve_git_toplevel, rev_parse_commit,
};
use crate::gix_fast;
use crate::util::{canonical_root, is_valid_oid, js_locale_cmp, now_ms, relative_posix_path};

const MAX_HASHED_FILES: usize = 2000;
const MAX_SINGLE_FILE_HASH_BYTES: u64 = 2 * 1024 * 1024;
const TRACKED_EXCLUDED_CACHE_MAX: usize = 512;
const DIRTY_TREE_CACHE_MAX: usize = 256;
const WIP_COMMIT_CACHE_MAX: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitSnapshotWithEntries {
    pub snapshot: BaselineSnapshot,
    pub entries: Vec<PorcelainEntry>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SnapshotOptions {
    pub bypass_coalesce: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitDirtyStatus {
    pub dirty: bool,
    pub files_count: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CaptureWorkingTreeOptions {
    pub strict: bool,
    pub strip_excluded_dirs: bool,
}

/// Simple bounded LRU cache.
struct BoundedLru<V> {
    max: usize,
    map: HashMap<String, V>,
    order: VecDeque<String>,
}

impl<V: Clone> BoundedLru<V> {
    fn new(max: usize) -> Self {
        Self {
            max,
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<V> {
        let val = self.map.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(val)
    }

    fn set(&mut self, key: String, value: V) {
        if self.map.contains_key(&key)
            && let Some(pos) = self.order.iter().position(|k| k == &key)
        {
            self.order.remove(pos);
        }
        self.map.insert(key.clone(), value);
        self.order.push_back(key);
        while self.map.len() > self.max {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
    }

    fn remove(&mut self, key: &str) {
        if self.map.remove(key).is_some()
            && let Some(pos) = self.order.iter().position(|k| k == key)
        {
            self.order.remove(pos);
        }
    }
}

fn tracked_excluded_cache() -> &'static Mutex<BoundedLru<bool>> {
    static CACHE: OnceLock<Mutex<BoundedLru<bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BoundedLru::new(TRACKED_EXCLUDED_CACHE_MAX)))
}

fn dirty_tree_oid_cache() -> &'static Mutex<BoundedLru<String>> {
    static CACHE: OnceLock<Mutex<BoundedLru<String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BoundedLru::new(DIRTY_TREE_CACHE_MAX)))
}

fn wip_commit_oid_cache() -> &'static Mutex<BoundedLru<String>> {
    static CACHE: OnceLock<Mutex<BoundedLru<String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BoundedLru::new(WIP_COMMIT_CACHE_MAX)))
}

type InFlightRx = watch::Receiver<Option<Arc<Option<GitSnapshotWithEntries>>>>;

fn in_flight_snapshots() -> &'static Mutex<HashMap<PathBuf, InFlightRx>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, InFlightRx>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn stat_mtime_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[cfg(unix)]
fn stat_mode_and_ino(meta: &fs::Metadata) -> (u32, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.mode(), meta.ino())
}

#[cfg(not(unix))]
fn stat_mode_and_ino(_meta: &fs::Metadata) -> (u32, u64) {
    (0o644, 0)
}

fn build_dirty_paths_content_key(git_root: &Path, unique_dirty_paths: &[String]) -> Option<String> {
    if unique_dirty_paths.len() > 256 {
        return None;
    }
    let mut hasher = Sha256::new();
    for rel_path in unique_dirty_paths {
        let full = git_root.join(rel_path);
        match fs::symlink_metadata(&full) {
            Ok(stat) => {
                let ft = stat.file_type();
                if ft.is_symlink() {
                    let target = fs::read_link(&full)
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    hasher.update(format!("L:{rel_path}:{target}\0").as_bytes());
                } else if ft.is_dir() {
                    let mtime = stat_mtime_ms(&stat);
                    hasher.update(format!("D:{rel_path}:{mtime}\0").as_bytes());
                } else if !ft.is_file() {
                    let (mode, _) = stat_mode_and_ino(&stat);
                    hasher.update(format!("O:{rel_path}:{mode}\0").as_bytes());
                } else if stat.len() > 256 * 1024 {
                    let (mode, ino) = stat_mode_and_ino(&stat);
                    let mtime = stat_mtime_ms(&stat);
                    hasher.update(
                        format!(
                            "B:{rel_path}:{}:{mtime}:{ino}:{}\0",
                            stat.len(),
                            mode & 0o777
                        )
                        .as_bytes(),
                    );
                } else if let Ok(bytes) = fs::read(&full) {
                    let (mode, _) = stat_mode_and_ino(&stat);
                    let content_hash = hex::encode(Sha256::digest(&bytes));
                    hasher.update(
                        format!("F:{rel_path}:{}:{content_hash}\0", mode & 0o111).as_bytes(),
                    );
                } else {
                    hasher.update(format!("M:{rel_path}\0").as_bytes());
                }
            }
            Err(_) => {
                hasher.update(format!("M:{rel_path}\0").as_bytes());
            }
        }
    }
    Some(hex::encode(hasher.finalize()))
}

fn hash_working_entry(base: &Path, rel_path: &str) -> String {
    let full = base.join(rel_path);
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
            } else if stat.len() > MAX_SINGLE_FILE_HASH_BYTES {
                format!("large:{}:{}", stat.len(), stat_mtime_ms(&stat))
            } else if let Ok(bytes) = fs::read(&full) {
                hex::encode(Sha256::digest(&bytes))
            } else {
                "missing".to_string()
            }
        }
        Err(_) => "missing".to_string(),
    }
}

struct TempIndexTreeOpts<'a> {
    git_root: &'a Path,
    write_tree_cwd: Option<&'a Path>,
    base_ref: Option<&'a str>,
    unique_dirty_paths: &'a [String],
    strip_tracked_excluded_dirs: &'a [String],
    strict: bool,
    tmp_prefix: &'a str,
}

async fn build_temp_index_tree_oid(
    opts: TempIndexTreeOpts<'_>,
) -> MangosteenResult<Option<String>> {
    let tmp_dir = match tempfile::Builder::new().prefix(opts.tmp_prefix).tempdir() {
        Ok(d) => d,
        Err(e) => {
            if opts.strict {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建临时索引目录失败: {e}"),
                ));
            }
            return Ok(None);
        }
    };
    let tmp_index = tmp_dir.path().join("index");
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.insert(
        "GIT_INDEX_FILE".to_string(),
        tmp_index.to_string_lossy().into_owned(),
    );

    if let Some(base_ref) = opts.base_ref {
        let read_res = exec_git(
            opts.git_root,
            &["read-tree", base_ref],
            GIT_TIMEOUT_MS,
            None,
            Some(&env),
        )
        .await;
        if !matches!(read_res, Ok(ref r) if r.code == 0) {
            if opts.strict {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "初始化临时 Git 索引失败，已中止快照以防数据丢失",
                ));
            }
            return Ok(None);
        }
        if !opts.strip_tracked_excluded_dirs.is_empty() {
            let mut rm_args = vec!["rm", "-r", "--cached", "--ignore-unmatch", "--"];
            for dir in opts.strip_tracked_excluded_dirs {
                rm_args.push(dir.as_str());
            }
            let _ = exec_git(opts.git_root, &rm_args, GIT_TIMEOUT_MS, None, Some(&env)).await;
        }
    }

    for chunk in opts.unique_dirty_paths.chunks(100) {
        let mut add_args = vec!["--literal-pathspecs", "add", "-A", "--"];
        for p in chunk {
            add_args.push(p.as_str());
        }
        let add_res = exec_git(opts.git_root, &add_args, 30_000, None, Some(&env)).await;
        if !matches!(add_res, Ok(ref r) if r.code == 0) {
            for p in chunk {
                let exists_on_disk = fs::symlink_metadata(opts.git_root.join(p)).is_ok();
                if exists_on_disk {
                    let single_res = exec_git(
                        opts.git_root,
                        &["--literal-pathspecs", "add", "-A", "--", p.as_str()],
                        30_000,
                        None,
                        Some(&env),
                    )
                    .await;
                    if !matches!(single_res, Ok(ref r) if r.code == 0) {
                        let force_res = exec_git(
                            opts.git_root,
                            &["--literal-pathspecs", "add", "-f", "--", p.as_str()],
                            30_000,
                            None,
                            Some(&env),
                        )
                        .await;
                        if !matches!(force_res, Ok(ref r) if r.code == 0) {
                            if opts.strict {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::ExecutionFailed,
                                    format!("无法快照工作区文件 {p}，已中止回退以防数据丢失"),
                                ));
                            }
                            if !opts.strip_tracked_excluded_dirs.is_empty() {
                                return Ok(None);
                            }
                        }
                    }
                } else {
                    let rm_res = exec_git(
                        opts.git_root,
                        &[
                            "--literal-pathspecs",
                            "rm",
                            "--cached",
                            "--ignore-unmatch",
                            "--",
                            p.as_str(),
                        ],
                        30_000,
                        None,
                        Some(&env),
                    )
                    .await;
                    if !matches!(rm_res, Ok(ref r) if r.code == 0) {
                        if opts.strict {
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::ExecutionFailed,
                                format!("无法快照已删除文件 {p}，已中止回退以防数据丢失"),
                            ));
                        }
                        if !opts.strip_tracked_excluded_dirs.is_empty() {
                            return Ok(None);
                        }
                    }
                }
            }
        }
    }

    let write_cwd = opts.write_tree_cwd.unwrap_or(opts.git_root);
    let write_res = exec_git(write_cwd, &["write-tree"], GIT_TIMEOUT_MS, None, Some(&env)).await;
    let Ok(write_res) = write_res else {
        return Ok(None);
    };
    if write_res.code != 0 {
        return Ok(None);
    }
    let oid = write_res.stdout_lossy().trim().to_string();
    Ok(if is_valid_oid(&oid) { Some(oid) } else { None })
}

fn resolve_excluded_git_dirs(base: &Path, git_root: &Path) -> (Vec<String>, Vec<String>) {
    let rel_base = if base != git_root {
        relative_posix_path(git_root, base)
    } else {
        String::new()
    };
    let extra_excluded = if !rel_base.is_empty() && !rel_base.starts_with("..") {
        vec![
            format!("{rel_base}/.mangosteen"),
            format!("{rel_base}/.omp/mangosteen"),
        ]
    } else {
        Vec::new()
    };
    let mut excluded_dirs = vec![
        ".mangosteen".to_string(),
        ".omp/mangosteen".to_string(),
        "node_modules".to_string(),
    ];
    excluded_dirs.extend(extra_excluded.iter().cloned());
    (extra_excluded, excluded_dirs)
}

async fn compute_working_tree_content_tree_oid(
    base: &Path,
    git_root: &Path,
    head: &str,
    head_tree_oid: &str,
    entries: &[PorcelainEntry],
) -> Option<String> {
    let (extra_excluded, excluded_dirs) = resolve_excluded_git_dirs(base, git_root);

    let mut dirty_set = BTreeSet::new();
    for entry in entries {
        if !is_excluded_git_path(&entry.path, &extra_excluded) {
            dirty_set.insert(entry.path.clone());
        }
        if let Some(orig) = &entry.orig_path
            && !is_excluded_git_path(orig, &extra_excluded)
        {
            dirty_set.insert(orig.clone());
        }
    }
    let unique_dirty_paths: Vec<String> = dirty_set.into_iter().collect();
    let excluded_key = excluded_dirs.join("\0");

    // Fast path: clean working tree with valid HEAD and no tracked excluded dirs in HEAD.
    if !head.is_empty() && unique_dirty_paths.is_empty() {
        let excl_cache_key = format!("{}\0{head}\0{excluded_key}", git_root.display());
        let cached = tracked_excluded_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&excl_cache_key);
        let has_tracked_excluded = if let Some(val) = cached {
            Some(val)
        } else if let Some(val) = gix_fast::commit_has_excluded_dirs(git_root, head, &excluded_dirs)
        {
            tracked_excluded_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .set(excl_cache_key, val);
            Some(val)
        } else {
            let mut args = vec!["ls-tree", "-d", "--name-only", head, "--"];
            for d in &excluded_dirs {
                args.push(d.as_str());
            }
            match exec_git_default(git_root, &args).await {
                Ok(res) if res.code == 0 => {
                    let has_any = !res.stdout_lossy().trim().is_empty();
                    tracked_excluded_cache()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set(excl_cache_key, has_any);
                    Some(has_any)
                }
                _ => None,
            }
        };

        if has_tracked_excluded == Some(false) {
            if !head_tree_oid.is_empty() && is_valid_oid(head_tree_oid) {
                return Some(head_tree_oid.to_string());
            }
            if let Some(oid) = gix_fast::rev_parse_tree(git_root, head)
                && is_valid_oid(&oid)
            {
                return Some(oid);
            }
            let spec = format!("{head}^{{tree}}");
            if let Ok(tree_res) =
                exec_git_default(git_root, &["rev-parse", "--verify", &spec]).await
                && tree_res.code == 0
            {
                let oid = tree_res.stdout_lossy().trim().to_string();
                if is_valid_oid(&oid) {
                    return Some(oid);
                }
            }
        }
    }

    // Content-hashed dirty tree cache: skip temp index rebuild when dirty file bytes did not change.
    let dirty_cache_key = build_dirty_paths_content_key(git_root, &unique_dirty_paths)
        .map(|k| format!("{}\0{head}\0{excluded_key}\0{k}", git_root.display()));
    if let Some(ref key) = dirty_cache_key
        && let Some(cached_oid) = dirty_tree_oid_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
    {
        return Some(cached_oid);
    }

    let oid = build_temp_index_tree_oid(TempIndexTreeOpts {
        git_root,
        write_tree_cwd: None,
        base_ref: if head.is_empty() { None } else { Some(head) },
        unique_dirty_paths: &unique_dirty_paths,
        strip_tracked_excluded_dirs: &excluded_dirs,
        strict: false,
        tmp_prefix: "mgs-snap-idx-",
    })
    .await
    .ok()
    .flatten();

    if let (Some(oid_str), Some(key)) = (&oid, dirty_cache_key) {
        dirty_tree_oid_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set(key, oid_str.clone());
    }
    oid
}

async fn compute_git_snapshot_uncached(base: &Path) -> Option<GitSnapshotWithEntries> {
    let mut status_args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let (git_root, head, head_tree_oid, status_res) =
        if let Some(overview) = gix_fast::inspect_repo_head(base) {
            let status_res = exec_git_default(base, &status_args).await.ok()?;
            (
                overview.git_root,
                overview.head,
                overview.head_tree_oid,
                status_res,
            )
        } else {
            let (rev_res, head_res, status_res) = tokio::join!(
                exec_git_default(
                    base,
                    &["rev-parse", "--is-inside-work-tree", "--show-toplevel"]
                ),
                exec_git_default(base, &["rev-parse", "HEAD", "HEAD^{tree}"]),
                exec_git_default(base, &status_args),
            );
            let rev_res = rev_res.ok()?;
            let head_res = head_res.ok()?;
            let status_res = status_res.ok()?;
            if rev_res.code != 0 {
                return None;
            }
            let rev_out = rev_res.stdout_lossy();
            let mut rev_lines = rev_out.trim().lines();
            if rev_lines.next().map(str::trim) != Some("true") {
                return None;
            }
            let git_root = match rev_lines.next().map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw_top) => canonical_root(raw_top).unwrap_or_else(|_| base.to_path_buf()),
                None => resolve_git_toplevel(base).await,
            };
            let (head, head_tree_oid) = if head_res.code == 0 {
                let head_out = head_res.stdout_lossy();
                let mut head_lines = head_out.trim().lines();
                (
                    head_lines
                        .next()
                        .map(str::trim)
                        .unwrap_or_default()
                        .to_string(),
                    head_lines
                        .next()
                        .map(str::trim)
                        .unwrap_or_default()
                        .to_string(),
                )
            } else {
                (String::new(), String::new())
            };
            (git_root, head, head_tree_oid, status_res)
        };

    let mut entries = if status_res.code == 0 {
        parse_porcelain_z(&status_res.stdout)
    } else {
        Vec::new()
    };
    entries.sort_by(|a, b| js_locale_cmp(&a.path, &b.path));

    let tree_oid =
        compute_working_tree_content_tree_oid(base, &git_root, &head, &head_tree_oid, &entries)
            .await;

    let fingerprint = if let Some(tree_oid) = tree_oid {
        hex::encode(Sha256::digest(format!("tree:{tree_oid}\n").as_bytes()))
    } else {
        let mut hasher = Sha256::new();
        hasher.update(format!("head:{head}\n").as_bytes());
        for entry in entries.iter().take(MAX_HASHED_FILES) {
            let xy_bytes = entry.xy.as_bytes();
            let is_deleted = xy_bytes.get(1) == Some(&b'D') || xy_bytes.first() == Some(&b'D');
            let content_hash = if is_deleted {
                "deleted".to_string()
            } else {
                hash_working_entry(&git_root, &entry.path)
            };
            hasher.update(format!("{}:{}:{content_hash}\n", entry.xy, entry.path).as_bytes());
        }
        if entries.len() > MAX_HASHED_FILES {
            hasher.update(format!("truncated:{}", entries.len()).as_bytes());
        }
        hex::encode(hasher.finalize())
    };

    Some(GitSnapshotWithEntries {
        snapshot: BaselineSnapshot {
            head,
            dirty: !entries.is_empty(),
            fingerprint,
            captured_at: now_ms(),
        },
        entries,
    })
}

/// Computes the exact same `codeTreeHash` / `fingerprint` format as `observe_git_snapshot`
/// for a committed Git revision, excluding Mangosteen metadata and `node_modules`.
pub async fn compute_commit_content_tree_fingerprint(
    repo_dir: impl AsRef<Path>,
    commit_hash: &str,
) -> MangosteenResult<Option<String>> {
    let base = canonical_root(repo_dir)?;
    if commit_hash.is_empty() || commit_hash.starts_with('-') {
        return Ok(None);
    }
    let git_root = resolve_git_toplevel(&base).await;
    let head_tree_oid = if let Some(oid) = gix_fast::rev_parse_tree(&git_root, commit_hash) {
        oid
    } else {
        let spec = format!("{commit_hash}^{{tree}}");
        let Ok(tree_res) = exec_git_default(&git_root, &["rev-parse", "--verify", &spec]).await
        else {
            return Ok(None);
        };
        if tree_res.code != 0 {
            return Ok(None);
        }
        tree_res.stdout_lossy().trim().to_string()
    };
    let Some(tree_oid) =
        compute_working_tree_content_tree_oid(&base, &git_root, commit_hash, &head_tree_oid, &[])
            .await
    else {
        return Ok(None);
    };
    Ok(Some(hex::encode(Sha256::digest(
        format!("tree:{tree_oid}\n").as_bytes(),
    ))))
}

/// Captures a content-tree snapshot together with parsed porcelain status entries
/// (with optional in-flight coalescing).
pub async fn observe_git_snapshot_with_entries(
    root: impl AsRef<Path>,
    opts: SnapshotOptions,
) -> MangosteenResult<Option<GitSnapshotWithEntries>> {
    let base = canonical_root(root)?;
    if opts.bypass_coalesce {
        return Ok(compute_git_snapshot_uncached(&base).await);
    }

    let (tx_opt, mut rx) = {
        let mut guard = in_flight_snapshots()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&base) {
            (None, existing.clone())
        } else {
            let (tx, rx) = watch::channel(None);
            guard.insert(base.clone(), rx.clone());
            (Some(tx), rx)
        }
    };

    if let Some(tx) = tx_opt {
        let result = compute_git_snapshot_uncached(&base).await;
        let shared = Arc::new(result.clone());
        let _ = tx.send(Some(shared));
        in_flight_snapshots()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&base);
        return Ok(result);
    }

    loop {
        if let Some(val) = rx.borrow().as_ref() {
            return Ok((**val).clone());
        }
        if rx.changed().await.is_err() {
            return Ok(compute_git_snapshot_uncached(&base).await);
        }
    }
}

/// Captures a fast, deterministic content-tree workspace snapshot excluding `.mangosteen/`.
pub async fn observe_git_snapshot(
    root: impl AsRef<Path>,
    opts: SnapshotOptions,
) -> MangosteenResult<Option<BaselineSnapshot>> {
    Ok(observe_git_snapshot_with_entries(root, opts)
        .await?
        .map(|v| v.snapshot))
}

/// Lightweight read-only dirty check using the exact same filtered porcelain status as
/// `observe_git_snapshot`, without staging files or writing objects to `.git/objects`.
pub async fn observe_git_dirty_status(
    root: impl AsRef<Path>,
) -> MangosteenResult<Option<GitDirtyStatus>> {
    let base = canonical_root(root)?;
    let mut args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    args.extend_from_slice(&EXCLUDE_PATHSPECS);
    let Ok(status_res) = exec_git_default(&base, &args).await else {
        return Ok(None);
    };
    if status_res.code != 0 {
        return Ok(None);
    }
    let entries = parse_porcelain_z(&status_res.stdout);
    Ok(Some(GitDirtyStatus {
        dirty: !entries.is_empty(),
        files_count: entries.len() as u64,
    }))
}

/// Captures an ephemeral Git commit OID representing the worktree including uncommitted &
/// untracked edits (excluding `.mangosteen`, `.omp/mangosteen`, and `node_modules`) without
/// mutating the real index or working-tree files.
pub async fn capture_working_tree_tree_oid(
    wt_dir: impl AsRef<Path>,
    head_ref: &str,
    opts: CaptureWorkingTreeOptions,
) -> MangosteenResult<String> {
    let wt = canonical_root(wt_dir)?;
    let mut status_args = vec!["status", "--porcelain=v1", "-z", "-uall", "--", "."];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let (status_res, head_oid, git_root) = tokio::join!(
        exec_git_default(&wt, &status_args),
        rev_parse_commit(&wt, head_ref),
        resolve_git_toplevel(&wt),
    );

    let status_ok = matches!(status_res, Ok(ref r) if r.code == 0);
    if opts.strict && !status_ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "无法读取工作区状态，已中止快照以防数据丢失",
        ));
    }

    let (extra_excluded, excluded_dirs) = resolve_excluded_git_dirs(&wt, &git_root);
    let entries = match status_res {
        Ok(r) if r.code == 0 => parse_porcelain_z(&r.stdout),
        _ => Vec::new(),
    };
    let mut dirty_set = BTreeSet::new();
    for entry in &entries {
        if !is_excluded_git_path(&entry.path, &extra_excluded) {
            dirty_set.insert(entry.path.clone());
        }
        if let Some(orig) = &entry.orig_path
            && !is_excluded_git_path(orig, &extra_excluded)
        {
            dirty_set.insert(orig.clone());
        }
    }
    let unique_paths: Vec<String> = dirty_set.into_iter().collect();
    let fallback_ref = head_oid.as_deref().unwrap_or(head_ref).to_string();
    if unique_paths.is_empty() {
        return Ok(fallback_ref);
    }

    let wip_cache_key = if !opts.strict {
        build_dirty_paths_content_key(&git_root, &unique_paths).map(|dirty_key| {
            let strip_key = if opts.strip_excluded_dirs {
                excluded_dirs.join("\0")
            } else {
                String::new()
            };
            format!(
                "{}\0{fallback_ref}\0{strip_key}\0{dirty_key}",
                git_root.display()
            )
        })
    } else {
        None
    };

    if let Some(ref key) = wip_cache_key {
        let cached = wip_commit_oid_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key);
        if let Some(cached_commit) = cached {
            let spec = format!("{cached_commit}^{{commit}}");
            if matches!(
                exec_git_default(&wt, &["cat-file", "-e", &spec]).await,
                Ok(r) if r.code == 0
            ) {
                return Ok(cached_commit);
            }
            wip_commit_oid_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(key);
        }
    }

    let strip_slice: &[String] = if opts.strip_excluded_dirs {
        &excluded_dirs
    } else {
        &[]
    };
    let tree_oid = build_temp_index_tree_oid(TempIndexTreeOpts {
        git_root: &git_root,
        write_tree_cwd: Some(&wt),
        base_ref: Some(fallback_ref.as_str()),
        unique_dirty_paths: &unique_paths,
        strip_tracked_excluded_dirs: strip_slice,
        strict: opts.strict,
        tmp_prefix: "mgs-git-idx-",
    })
    .await?;

    if let Some(tree_oid) = tree_oid {
        let mut commit_env: HashMap<String, String> = std::env::vars().collect();
        for (k, default_val) in [
            ("GIT_AUTHOR_NAME", "Mangosteen"),
            ("GIT_AUTHOR_EMAIL", "mangosteen@local"),
            ("GIT_COMMITTER_NAME", "Mangosteen"),
            ("GIT_COMMITTER_EMAIL", "mangosteen@local"),
        ] {
            if commit_env.get(k).map(|v| v.is_empty()).unwrap_or(true) {
                commit_env.insert(k.to_string(), default_val.to_string());
            }
        }
        let commit_args: Vec<&str> = if let Some(ref ho) = head_oid {
            vec![
                "commit-tree",
                &tree_oid,
                "-p",
                ho.as_str(),
                "-m",
                "mgs-wip-snapshot",
            ]
        } else {
            vec!["commit-tree", &tree_oid, "-m", "mgs-wip-snapshot"]
        };
        if let Ok(commit_res) =
            exec_git(&wt, &commit_args, GIT_TIMEOUT_MS, None, Some(&commit_env)).await
            && commit_res.code == 0
        {
            let commit_oid = commit_res.stdout_lossy().trim().to_string();
            if is_valid_oid(&commit_oid) {
                if let Some(key) = wip_cache_key {
                    wip_commit_oid_cache()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .set(key, commit_oid.clone());
                }
                return Ok(commit_oid);
            }
        }
    }

    if opts.strict {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "生成工作区快照提交对象失败，已中止回退以防数据丢失",
        ));
    }
    Ok(fallback_ref)
}
