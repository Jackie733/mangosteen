//! High-speed Git status/diff (`gix`) and Git CLI fallback helpers for Mangosteen.
//!
//! 100% behavioral parity with `src/core/git.ts` and `src/core/git/{branches,commands,commits,diff,merge,snapshot,sync_detect}.ts`.

pub mod branches;
pub mod code_lock;
pub mod commands;
pub mod commits;
pub mod diff;
pub mod gix_fast;
pub mod merge;
pub mod snapshot;
pub mod sync_detect;
pub mod util;

// Re-export protocol Git types matching `src/core/git.ts`.
pub use mgs_protocol::{
    BaselineSnapshot, BranchCheckedOutIn, BranchRefSource, BranchSource, ChangedFile, CommitInfo,
    DiffEvidenceStatus, DiffFilesScope, GitObservation, ProjectBranchItem, ProjectBranchesResponse,
    TaskDiffStats,
};

// Re-export `commands`.
pub use commands::{
    EXCLUDE_PATHSPECS, ExecResult, GIT_MAX_BUFFER_BYTES, GIT_TIMEOUT_MS, GitExecError,
    PorcelainEntry, delete_git_refs_with_prefix_sync, exec_git, exec_git_default,
    is_excluded_git_path, parse_porcelain_z, resolve_git_commit_env, resolve_git_commit_env_async,
    resolve_git_toplevel, rev_parse_commit,
};

// Re-export `snapshot`.
pub use snapshot::{
    CaptureWorkingTreeOptions, GitDirtyStatus, GitSnapshotWithEntries, SnapshotOptions,
    capture_working_tree_tree_oid, compute_commit_content_tree_fingerprint,
    observe_git_dirty_status, observe_git_snapshot, observe_git_snapshot_with_entries,
};

// Re-export `diff`.
pub use diff::{
    CommitChangesResult, DEFAULT_INCREMENTAL_DIFF_BYTES, DEFAULT_MAX_DIFF_BYTES,
    DEFAULT_SNAPSHOT_INCREMENTAL_DIFF_BYTES, EMPTY_TREE_HASH, IncrementalDiffResult,
    ObserveCommitChangesOptions, ObserveGitChangesOptions, OmittedDiffContent,
    ReadGitCommitFileResult, create_empty_git_observation, detect_omitted_diff_content,
    observe_commit_changes, observe_git_changes, observe_incremental_diff,
    observe_snapshot_incremental_diff, read_git_commit_file, resolve_snapshot_parent_head,
};

// Re-export `commits`.
pub use commits::{
    HeadCommitInfo, SquashBranchResult, count_commits_between, get_head_commit_info,
    list_recent_commit_subjects, squash_branch_commits_to_single_commit,
};

// Re-export `branches`.
pub use branches::{
    CheckoutMainBranchInput, CheckoutMainBranchResult, CreateLocalBranchInput,
    CreateLocalBranchResult, GitWorktreeEntry, ListProjectBranchesOptions, PushBranchOptions,
    checkout_main_workspace_branch, create_local_branch_from_ref, fetch_project_branches,
    get_git_remote_url, list_git_worktrees, list_project_branches, push_branch_to_remote,
    read_current_git_branch, resolve_default_base_branch,
};

// Re-export `merge`.
pub use merge::{
    MergeIntoUncheckedOutBranchOptions, MergeTreeConflictOptions, MergeTreeConflictResult,
    UncheckedOutBranchMergeMode, UncheckedOutBranchMergeResult, has_merge_commits_between,
    inspect_merge_tree_conflict, is_ancestor_commit, is_branch_content_landed,
    merge_into_unchecked_out_branch,
};

// Re-export `sync_detect`.
pub use sync_detect::{
    GitSyncBaseline, capture_git_sync_baseline, compute_dirty_overlay_hash,
    is_pure_git_sync_after_turn,
};

// Re-export `code_lock` and validation utilities.
pub use code_lock::{
    CodeRootLockLease, CodeRootLockMode, CodeRootLockOwner, acquire_code_root_lock,
    with_code_root_lock,
};
pub use util::{
    MAX_GIT_BRANCH_BYTES, MAX_GIT_REF_BYTES, canonical_root, is_valid_git_branch_name,
    is_valid_git_ref_name, sanitize_output, truncate_utf8, validate_git_branch_name,
    validate_git_remote_name,
};
