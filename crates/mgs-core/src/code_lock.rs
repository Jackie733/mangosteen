//! In-process read/write lock scoped to a canonical `codeRoot`.
//!
//! Re-exports `mgs_git::code_lock` so core domain operations and Git operations
//! coordinate against the exact same process-wide lock table (`src/core/code_lock.ts`).

use std::path::Path;

use mgs_protocol::MangosteenResult;

pub use mgs_git::code_lock::{
    CodeRootLockLease, CodeRootLockMode, CodeRootLockOwner, acquire_code_root_lock,
    with_code_root_lock,
};

/// Synchronous variant of [`with_code_root_lock`] for non-async callers.
pub fn with_code_root_lock_sync<T, F>(
    code_root: impl AsRef<Path>,
    mode: CodeRootLockMode,
    owner: CodeRootLockOwner,
    parent_lease_id: Option<&str>,
    f: F,
) -> MangosteenResult<T>
where
    F: FnOnce(&CodeRootLockLease) -> MangosteenResult<T>,
{
    let mut lease = acquire_code_root_lock(code_root, mode, owner, parent_lease_id)?;
    let res = f(&lease);
    lease.release();
    res
}
