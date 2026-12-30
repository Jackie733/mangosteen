//! In-process read/write lock scoped to a canonical `codeRoot`.
//!
//! Mirrors `src/core/code_lock.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use uuid::Uuid;

use crate::util::{canonical_root, now_ms};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeRootLockMode {
    Read,
    Write,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeRootLockOwner {
    pub kind: String,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
}

impl CodeRootLockOwner {
    pub fn kind_only(kind: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            task_id: None,
            run_id: None,
        }
    }

    fn format(&self) -> String {
        match (&self.task_id, self.kind.is_empty()) {
            (Some(tid), false) if !tid.is_empty() => format!("{tid} / {}", self.kind),
            (Some(tid), true) if !tid.is_empty() => tid.clone(),
            (_, false) => self.kind.clone(),
            _ => "unknown".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
struct ActiveLeaseRecord {
    id: String,
    owner: CodeRootLockOwner,
    #[allow(dead_code)]
    acquired_at: i64,
}

#[derive(Default)]
struct RootLockBucket {
    readers: HashMap<String, ActiveLeaseRecord>,
    writer: Option<ActiveLeaseRecord>,
}

fn root_buckets() -> &'static Mutex<HashMap<PathBuf, RootLockBucket>> {
    static BUCKETS: OnceLock<Mutex<HashMap<PathBuf, RootLockBucket>>> = OnceLock::new();
    BUCKETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_lock_key(code_root: &Path) -> PathBuf {
    if let Ok(c) = canonical_root(code_root) {
        return c;
    }
    let resolved = if code_root.is_absolute() {
        code_root.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(code_root))
            .unwrap_or_else(|_| code_root.to_path_buf())
    };
    if let (Some(parent), Some(name)) = (resolved.parent(), resolved.file_name())
        && let Ok(canon_parent) = canonical_root(parent)
    {
        return canon_parent.join(name);
    }
    resolved
}

/// Active lease on a canonical `codeRoot`. Automatically releases on drop.
#[derive(Debug)]
pub struct CodeRootLockLease {
    pub id: String,
    pub code_root: PathBuf,
    pub mode: CodeRootLockMode,
    pub owner: CodeRootLockOwner,
    reentrant: bool,
    released: bool,
}

impl CodeRootLockLease {
    pub fn release(&mut self) {
        if self.released || self.reentrant {
            self.released = true;
            return;
        }
        self.released = true;
        let mut guard = root_buckets().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(bucket) = guard.get_mut(&self.code_root) {
            match self.mode {
                CodeRootLockMode::Read => {
                    bucket.readers.remove(&self.id);
                }
                CodeRootLockMode::Write => {
                    if bucket.writer.as_ref().map(|w| w.id.as_str()) == Some(self.id.as_str()) {
                        bucket.writer = None;
                    }
                }
            }
            if bucket.writer.is_none() && bucket.readers.is_empty() {
                guard.remove(&self.code_root);
            }
        }
    }
}

impl Drop for CodeRootLockLease {
    fn drop(&mut self) {
        self.release();
    }
}

pub fn acquire_code_root_lock(
    code_root: impl AsRef<Path>,
    mode: CodeRootLockMode,
    owner: CodeRootLockOwner,
    parent_lease_id: Option<&str>,
) -> MangosteenResult<CodeRootLockLease> {
    let canonical_dir = normalize_lock_key(code_root.as_ref());
    let mut guard = root_buckets().lock().unwrap_or_else(|e| e.into_inner());
    let bucket = guard.entry(canonical_dir.clone()).or_default();

    if let Some(pid) = parent_lease_id
        && let Some(writer) = &bucket.writer
        && writer.id == pid
    {
        return Ok(CodeRootLockLease {
            id: writer.id.clone(),
            code_root: canonical_dir,
            mode,
            owner,
            reentrant: true,
            released: false,
        });
    }

    match mode {
        CodeRootLockMode::Read => {
            if let Some(writer) = &bucket.writer {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!(
                        "目录 {} 当前正被写任务（{}）占用，请等待其完成后再执行只读任务",
                        canonical_dir.display(),
                        writer.owner.format()
                    ),
                ));
            }
            let raw_id = Uuid::new_v4().to_string();
            let id = format!("CRL-{}", &raw_id[..12]);
            let record = ActiveLeaseRecord {
                id: id.clone(),
                owner: owner.clone(),
                acquired_at: now_ms(),
            };
            bucket.readers.insert(id.clone(), record);
            Ok(CodeRootLockLease {
                id,
                code_root: canonical_dir,
                mode,
                owner,
                reentrant: false,
                released: false,
            })
        }
        CodeRootLockMode::Write => {
            if let Some(writer) = &bucket.writer {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!(
                        "目录 {} 当前正被写任务（{}）占用，禁止并发写入同一工作区",
                        canonical_dir.display(),
                        writer.owner.format()
                    ),
                ));
            }
            if !bucket.readers.is_empty() {
                let reader_desc = bucket
                    .readers
                    .values()
                    .map(|r| r.owner.format())
                    .take(3)
                    .collect::<Vec<_>>()
                    .join("、");
                return Err(MangosteenError::new(
                    MangosteenErrorCode::RevisionConflict,
                    format!(
                        "目录 {} 当前有只读任务（{}）正在执行，请等待其完成后再写入",
                        canonical_dir.display(),
                        reader_desc
                    ),
                ));
            }
            let raw_id = Uuid::new_v4().to_string();
            let id = format!("CRL-{}", &raw_id[..12]);
            let record = ActiveLeaseRecord {
                id: id.clone(),
                owner: owner.clone(),
                acquired_at: now_ms(),
            };
            bucket.writer = Some(record);
            Ok(CodeRootLockLease {
                id,
                code_root: canonical_dir,
                mode,
                owner,
                reentrant: false,
                released: false,
            })
        }
    }
}

pub async fn with_code_root_lock<T, F, Fut>(
    code_root: impl AsRef<Path>,
    mode: CodeRootLockMode,
    owner: CodeRootLockOwner,
    parent_lease_id: Option<&str>,
    f: F,
) -> MangosteenResult<T>
where
    F: FnOnce(&CodeRootLockLease) -> Fut,
    Fut: Future<Output = MangosteenResult<T>>,
{
    let mut lease = acquire_code_root_lock(code_root, mode, owner, parent_lease_id)?;
    let res = f(&lease).await;
    lease.release();
    res
}
