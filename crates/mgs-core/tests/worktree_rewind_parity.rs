//! Comprehensive integration & TS-vs-Rust interop tests for `mgs_core::task_worktree`
//! and `mgs_core::task_rewind` (mirroring `src/core/task_worktree.ts` and `src/core/task_rewind.ts`).

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use mgs_core::code_lock::{CodeRootLockMode, CodeRootLockOwner, acquire_code_root_lock};
use mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub;
use mgs_core::review_evidence::review_keys;
use mgs_core::task_engine::{
    AppendTaskMessageInput, CreateTaskInput, InitProjectInput, ProjectWorktreePatch,
    UpdateProjectConfigPatch, append_task_message, clear_task_provider_sessions, close_task,
    create_task, enqueue_turn, init_project, save_task_plan, update_project_config,
    update_task_provider_session, upsert_task_run,
};
use mgs_core::task_rewind::{
    RewindTaskToMessageInput, TASK_REWIND_MODES, capture_task_message_checkpoint,
    execute_task_rewind, preview_task_rewind, rewind_task_to_message, undo_task_rewind,
};
use mgs_core::task_store::{
    TaskMutationOutput, mutate_task, read_task_plan_markdown, read_task_state, task_plan_path,
    task_rewind_backups_dir, write_task_plan_markdown,
};
use mgs_core::task_worktree::{
    CaptureTaskReviewSnapshotOptions, CaptureTaskRunCheckpointOptions,
    CaptureTaskWorktreeCheckpointOptions, CascadeFastForwardOptions, CleanupTaskWorktreeOptions,
    CommitTaskWipCheckpointOptions, CreateTaskWorktreeOptions, DetectWorktreeFileOverlapsOptions,
    EnsureTaskWorktreeMountedOptions, InspectTaskWorktreeOptions, RecycleIdleCleanWorktreesOptions,
    ResolveTaskCodeRootOptions, SetupTaskWorktreeOptions, apply_snapshot_tree_to_worktree,
    capture_task_review_snapshot, capture_task_run_checkpoint,
    cascade_fast_forward_clean_worktrees, cleanup_task_worktree, commit_task_wip_checkpoint,
    create_task_worktree, delete_ephemeral_task_snapshot_refs, detect_worktree_file_overlaps,
    ensure_task_worktree, ensure_task_worktree_mounted, inspect_task_worktree,
    is_task_owned_ephemeral_branch, list_task_wip_checkpoints, list_upstream_changed_files,
    prune_task_review_refs, recycle_idle_clean_worktrees, resolve_base_branch_tip_async,
    resolve_task_branch_mode, resolve_task_code_root, review_ref_name,
    rollback_task_to_wip_checkpoint, setup_task_worktree, sync_task_worktree_with_main,
};
use mgs_git::{
    CaptureWorkingTreeOptions, capture_working_tree_tree_oid, fetch_project_branches,
    is_ancestor_commit,
};
use mgs_protocol::{
    AgentAction, AgentRunRecord, BranchRefSource, CascadeSyncStatus, CheckpointKind,
    MangosteenErrorCode, ProviderSessionCursor, ReviewEvidence, ReviewEvidenceCoverage,
    ReviewReport, ReviewVerdict, RunReviewInput, RunStatus, SlashCommandKind, TaskBranchMode,
    TaskDiffStats, TaskInteractionMode, TaskMessage, TaskMessageDelegation, TaskMessageRole,
    TaskRewindMode, TaskWorktreeSetupStatus, TaskWorktreeState,
};
use serde_json::Value;
use tempfile::TempDir;

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .output()
        .unwrap_or_else(|e| panic!("failed to run git {:?}: {e}", args));
    assert!(
        out.status.success(),
        "git {:?} failed in {}:\nstdout: {}\nstderr: {}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct TestRepo {
    _root: TempDir,
    repo: PathBuf,
    hub: PathBuf,
}

impl TestRepo {
    fn new() -> Self {
        let root = TempDir::new().expect("tempdir");
        let repo = root.path().join("repo");
        let hub = root.path().join("hub");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&hub).unwrap();

        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Tester"]);
        git(&repo, &["config", "user.email", "tester@example.com"]);
        fs::write(repo.join("app.ts"), "export const version = 1;\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "init"]);

        Self {
            _root: root,
            repo,
            hub,
        }
    }

    fn worktree_opts(&self) -> CreateTaskWorktreeOptions {
        CreateTaskWorktreeOptions {
            hub_dir: Some(self.hub.clone()),
            ..Default::default()
        }
    }
}

struct MultiBranchRepo {
    _root: TempDir,
    repo: PathBuf,
    remote: PathBuf,
    hub: PathBuf,
    main_head: String,
    rel2_head: String,
    feat_head: String,
}

impl MultiBranchRepo {
    fn new() -> Self {
        let root = TempDir::new().expect("tempdir");
        let remote = root.path().join("remote.git");
        let repo = root.path().join("repo");
        let hub = root.path().join("hub");
        fs::create_dir_all(&remote).unwrap();
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&hub).unwrap();

        git(&remote, &["init", "--bare"]);
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Tester"]);
        git(&repo, &["config", "user.email", "tester@example.com"]);
        fs::write(repo.join("shared.txt"), "main-v1\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "main init"]);
        git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&repo, &["push", "-u", "origin", "main"]);
        let main_head = git(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["checkout", "-b", "release/2.x"]);
        fs::write(repo.join("release.txt"), "v2-base\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "release 2.x base"]);
        git(&repo, &["push", "-u", "origin", "release/2.x"]);
        let rel2_head = git(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["checkout", "-b", "feat/pay", "main"]);
        fs::write(repo.join("pay.txt"), "step 1\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "pay history 1"]);
        fs::write(repo.join("pay.txt"), "step 1\nstep 2\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "pay history 2"]);
        git(&repo, &["push", "-u", "origin", "feat/pay"]);
        let feat_head = git(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["checkout", "main"]);

        Self {
            _root: root,
            repo,
            remote,
            hub,
            main_head,
            rel2_head,
            feat_head,
        }
    }
}

fn empty_wt_state() -> TaskWorktreeState {
    TaskWorktreeState {
        enabled: false,
        branch_mode: None,
        branch_owned: None,
        path: None,
        branch: None,
        base_branch: None,
        base_ref: None,
        base_head: None,
        setup_status: None,
        setup_error: None,
        copied_files: None,
        recycled_at: None,
    }
}

async fn append_user_msg(
    repo: &Path,
    task_id: &str,
    id: &str,
    text: &str,
    checkpoint: Option<mgs_protocol::TaskMessageCheckpoint>,
    slash_command: Option<SlashCommandKind>,
) -> TaskMessage {
    let mut input = AppendTaskMessageInput::new(TaskMessageRole::User, text);
    input.id = Some(id.to_string());
    input.checkpoint = checkpoint;
    input.slash_command = slash_command;
    append_task_message(repo, task_id, input, None)
        .await
        .unwrap()
        .message
}

async fn append_asst_msg(
    repo: &Path,
    task_id: &str,
    id: &str,
    text: &str,
    run_id: Option<&str>,
) -> TaskMessage {
    let mut input = AppendTaskMessageInput::new(TaskMessageRole::Assistant, text);
    input.id = Some(id.to_string());
    input.run_id = run_id.map(ToString::to_string);
    append_task_message(repo, task_id, input, None)
        .await
        .unwrap()
        .message
}

// ---------------------------------------------------------------------------
// 1. Branch mode & ephemeral guardrails
// ---------------------------------------------------------------------------

#[test]
fn test_branch_mode_and_ephemeral_guardrails() {
    let mut wt = empty_wt_state();
    assert_eq!(resolve_task_branch_mode(&wt), TaskBranchMode::MainDir);
    assert!(!is_task_owned_ephemeral_branch(&wt));

    wt.enabled = true;
    wt.branch = Some("task/abc123".to_string());
    assert_eq!(resolve_task_branch_mode(&wt), TaskBranchMode::Spawn);
    assert!(is_task_owned_ephemeral_branch(&wt));

    // Attach mode is NEVER ephemeral even if branch starts with `task/` and branch_owned is true.
    let mut attach = wt.clone();
    attach.branch_mode = Some(TaskBranchMode::Attach);
    attach.branch_owned = Some(true);
    assert_eq!(resolve_task_branch_mode(&attach), TaskBranchMode::Attach);
    assert!(!is_task_owned_ephemeral_branch(&attach));

    // MainDir mode is NEVER ephemeral.
    let mut main_dir = wt.clone();
    main_dir.branch_mode = Some(TaskBranchMode::MainDir);
    main_dir.branch_owned = Some(true);
    assert_eq!(resolve_task_branch_mode(&main_dir), TaskBranchMode::MainDir);
    assert!(!is_task_owned_ephemeral_branch(&main_dir));

    // Explicit branch_owned=false blocks ephemeral status in spawn mode.
    let mut unowned = wt.clone();
    unowned.branch_owned = Some(false);
    assert!(!is_task_owned_ephemeral_branch(&unowned));

    // Non-task branch name without branch_owned=true is NOT ephemeral.
    let mut custom = wt.clone();
    custom.branch = Some("feat/user-owned".to_string());
    custom.branch_owned = None;
    assert!(!is_task_owned_ephemeral_branch(&custom));

    // Verify TASK_REWIND_MODES parity.
    assert_eq!(
        TASK_REWIND_MODES,
        &[
            TaskRewindMode::ConversationAndCode,
            TaskRewindMode::ConversationOnly,
            TaskRewindMode::CodeOnly
        ]
    );
}

// ---------------------------------------------------------------------------
// 2. Strategy A strict local/remote ref & Unicode/long Chinese branches
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_spawn_strict_local_vs_remote_ref_and_unicode_long_branches() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Advance origin/release/2.x in a separate clone while local release/2.x stays at rel2_head.
    let clone_dir = mb._root.path().join("clone");
    let clone_out = Command::new("git")
        .args([
            "clone",
            mb.remote.to_str().unwrap(),
            clone_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(clone_out.status.success());
    git(&clone_dir, &["checkout", "release/2.x"]);
    fs::write(clone_dir.join("release.txt"), "v2-remote-newer\n").unwrap();
    git(&clone_dir, &["add", "-A"]);
    git(&clone_dir, &["commit", "-m", "remote advance"]);
    git(&clone_dir, &["push", "origin", "release/2.x"]);
    let remote_rel2_head = git(&clone_dir, &["rev-parse", "HEAD"]);
    fetch_project_branches(&mb.repo, "origin").await.unwrap();

    // Missing declared baseBranch never falls back to HEAD.
    assert_eq!(
        resolve_base_branch_tip_async(&mb.repo, Some("nonexistent-branch"), None).await,
        None
    );

    // 1. Local release/2.x -> MUST start at local rel2_head.
    let t_local = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Local release task".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_local = create_task_worktree(
        &mb.repo,
        &t_local.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some("release/2.x".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(wt_local.branch_mode, Some(TaskBranchMode::Spawn));
    assert_eq!(wt_local.branch_owned, Some(true));
    assert_eq!(wt_local.base_branch.as_deref(), Some("release/2.x"));
    assert_eq!(wt_local.base_ref.as_deref(), Some("refs/heads/release/2.x"));
    assert_eq!(wt_local.base_head.as_deref(), Some(mb.rel2_head.as_str()));
    assert_ne!(wt_local.base_head.as_deref(), Some(mb.main_head.as_str()));
    let local_wt_path = PathBuf::from(wt_local.path.as_deref().unwrap());
    assert_eq!(git(&local_wt_path, &["rev-parse", "HEAD"]), mb.rel2_head);
    assert_eq!(
        fs::read_to_string(local_wt_path.join("release.txt")).unwrap(),
        "v2-base\n"
    );

    // 2. Remote origin/release/2.x -> MUST start at remote_rel2_head.
    let t_remote = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Remote release task".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_remote = create_task_worktree(
        &mb.repo,
        &t_remote.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some("release/2.x".into()),
            branch_source: Some(BranchRefSource::Remote),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        wt_remote.base_ref.as_deref(),
        Some("refs/remotes/origin/release/2.x")
    );
    assert_eq!(
        wt_remote.base_head.as_deref(),
        Some(remote_rel2_head.as_str())
    );
    let remote_wt_path = PathBuf::from(wt_remote.path.as_deref().unwrap());
    assert_eq!(
        fs::read_to_string(remote_wt_path.join("release.txt")).unwrap(),
        "v2-remote-newer\n"
    );

    // 3. Long multi-segment Chinese branch (> 512 bytes full ref).
    let seg = "分".repeat(56);
    let long_cn = format!("{seg}/{seg}/{seg}");
    assert_eq!(long_cn.len(), 506);
    assert_eq!(format!("refs/heads/{long_cn}").len(), 517);
    git(&mb.repo, &["checkout", "-b", &long_cn]);
    fs::write(mb.repo.join("long-cn.txt"), "long cn base\n").unwrap();
    git(&mb.repo, &["add", "-A"]);
    git(&mb.repo, &["commit", "-m", "feat: 超长中文基线分支"]);
    let long_head = git(&mb.repo, &["rev-parse", "HEAD"]);
    git(&mb.repo, &["checkout", "main"]);

    let t_cn = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("超长中文基线任务".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_cn = create_task_worktree(
        &mb.repo,
        &t_cn.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some(long_cn.clone()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(wt_cn.base_branch.as_deref(), Some(long_cn.as_str()));
    assert_eq!(
        wt_cn.base_ref.as_deref(),
        Some(format!("refs/heads/{long_cn}").as_str())
    );
    assert_eq!(
        git(
            Path::new(wt_cn.path.as_deref().unwrap()),
            &["rev-parse", "HEAD"]
        ),
        long_head
    );
    let persisted = read_task_state(&mb.repo, &t_cn.id).unwrap();
    assert_eq!(
        persisted.worktree.base_branch.as_deref(),
        Some(long_cn.as_str())
    );
}

// ---------------------------------------------------------------------------
// 3. Attach mode, single-checkout guard, and branch ref preservation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_attach_mode_single_checkout_guard_and_cleanup_preservation() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Attaching branch checked out in main dir must fail with Conflict.
    let t_main = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Attach main".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let err = create_task_worktree(
        &mb.repo,
        &t_main.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("main".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::Conflict);

    // Attach feat/pay cleanly.
    let t_attach = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Continue feat/pay".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(
        &mb.repo,
        &t_attach.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/pay".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(wt.branch_mode, Some(TaskBranchMode::Attach));
    assert_eq!(wt.branch_owned, Some(false));
    assert!(!is_task_owned_ephemeral_branch(&wt));
    assert_eq!(wt.branch.as_deref(), Some("feat/pay"));
    assert_eq!(wt.base_head.as_deref(), Some(mb.feat_head.as_str()));
    assert_eq!(wt.base_branch.as_deref(), Some("main"));

    let initial_insp = inspect_task_worktree(
        &mb.repo,
        &t_attach.id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(initial_insp.ahead_commits, 0);
    assert_eq!(initial_insp.diff_stats.files_changed, 0);

    // Second task attaching same branch fails with Conflict.
    let t_dup = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Dup attach".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let dup_err = create_task_worktree(
        &mb.repo,
        &t_dup.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/pay".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(dup_err.code, MangosteenErrorCode::Conflict);
    assert!(dup_err.message.contains("占用"));

    // Make a committed edit on feat/pay.
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
    fs::write(wt_path.join("pay-new.txt"), "new work\n").unwrap();
    git(&wt_path, &["add", "-A"]);
    git(&wt_path, &["commit", "-m", "feat: new pay work"]);
    let after_commit_head = git(&wt_path, &["rev-parse", "HEAD"]);

    // Dry run sees committed work on attached branch as safe (had_unsaved_work == false).
    let dry = cleanup_task_worktree(
        &mb.repo,
        &t_attach.id,
        CleanupTaskWorktreeOptions {
            dry_run: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!dry.had_unsaved_work);

    // Cleanup with delete_branch=true MUST NOT delete user-owned feat/pay ref!
    let cleaned = cleanup_task_worktree(
        &mb.repo,
        &t_attach.id,
        CleanupTaskWorktreeOptions {
            force: true,
            delete_branch: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(cleaned.cleaned);
    assert!(!wt_path.exists());
    assert_eq!(
        git(&mb.repo, &["rev-parse", "refs/heads/feat/pay"]),
        after_commit_head
    );

    // Transparent remount restores feat/pay at exact commit.
    let remounted = ensure_task_worktree(
        &mb.repo,
        &t_attach.id,
        EnsureTaskWorktreeMountedOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(remounted.remounted);
    assert_eq!(remounted.worktree.branch_mode, Some(TaskBranchMode::Attach));
    assert_eq!(remounted.worktree.branch.as_deref(), Some("feat/pay"));
    assert_eq!(
        git(&remounted.code_root, &["rev-parse", "HEAD"]),
        after_commit_head
    );

    // Remote attach when local branch already exists fails with RevisionConflict.
    let t_rem_dup = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Remote dup".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rem_err = create_task_worktree(
        &mb.repo,
        &t_rem_dup.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("release/2.x".into()),
            branch_source: Some(BranchRefSource::Remote),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(rem_err.code, MangosteenErrorCode::RevisionConflict);
}

// ---------------------------------------------------------------------------
// 4. Setup script, copyFiles, env sanitization, failure & timeout kill
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_setup_worktree_copy_files_env_sanitization_failure_and_timeout_kill() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Create .gitignore, gitignored secrets file, tracked file, and .worktreeinclude.
    fs::write(tr.repo.join(".gitignore"), ".env.local\nlocal.secret\n").unwrap();
    fs::write(
        tr.repo.join(".worktreeinclude"),
        ".env.local\n# comment\napp.ts\n",
    )
    .unwrap();
    fs::write(tr.repo.join(".env.local"), "API_KEY=local\n").unwrap();
    fs::write(tr.repo.join("local.secret"), "TOP=1\n").unwrap();
    git(&tr.repo, &["add", ".gitignore", ".worktreeinclude"]);
    git(
        &tr.repo,
        &["commit", "-m", "add gitignore & worktreeinclude"],
    );

    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            worktree: Some(ProjectWorktreePatch {
                copy_files: Some(Some(vec!["local.secret".into()])),
                setup_script: Some(Some(
                    "echo \"$MANGOSTEEN_PROJECT_ROOT|$MANGOSTEEN_WORKTREE_PATH|$MANGOSTEEN_AUTH_TOKEN\" > setup_env.txt"
                        .into(),
                )),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Setup test".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // 1. skip_setup leaves Pending.
    let pending_wt = create_task_worktree(
        &tr.repo,
        &task.id,
        CreateTaskWorktreeOptions {
            skip_setup: true,
            hub_dir: Some(tr.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        pending_wt.setup_status,
        Some(TaskWorktreeSetupStatus::Pending)
    );

    // 2. ensure_task_worktree_mounted runs setup and copies ONLY gitignored configs.
    let mounted = ensure_task_worktree_mounted(
        &tr.repo,
        &task.id,
        EnsureTaskWorktreeMountedOptions {
            hub_dir: Some(tr.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!mounted.remounted);
    assert_eq!(
        mounted.worktree.setup_status,
        Some(TaskWorktreeSetupStatus::Ok)
    );
    let copied = mounted.worktree.copied_files.clone().unwrap_or_default();
    assert!(copied.contains(&".env.local".to_string()));
    assert!(copied.contains(&"local.secret".to_string()));
    assert!(!copied.contains(&"app.ts".to_string())); // tracked file must NOT be copied
    assert_eq!(
        fs::read_to_string(mounted.code_root.join(".env.local")).unwrap(),
        "API_KEY=local\n"
    );
    let env_dump = fs::read_to_string(mounted.code_root.join("setup_env.txt")).unwrap();
    assert!(env_dump.contains(&mounted.code_root.to_string_lossy().to_string()));
    assert!(env_dump.trim().ends_with('|')); // MANGOSTEEN_AUTH_TOKEN stripped

    // 3. Explicit failing setup_commands records Failed + error output.
    let failed_wt = setup_task_worktree(
        &tr.repo,
        &task.id,
        SetupTaskWorktreeOptions {
            setup_commands: Some(vec!["echo boom-setup >&2; exit 2".into()]),
            timeout_ms: Some(5_000),
            shell_preference: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        failed_wt.setup_status,
        Some(TaskWorktreeSetupStatus::Failed)
    );
    assert!(
        failed_wt
            .setup_error
            .as_deref()
            .unwrap_or("")
            .contains("boom-setup")
    );

    // 4. Timeout kills child process tree and records timeout error.
    let timed_out_wt = setup_task_worktree(
        &tr.repo,
        &task.id,
        SetupTaskWorktreeOptions {
            setup_commands: Some(vec!["sleep 30".into()]),
            timeout_ms: Some(250),
            shell_preference: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        timed_out_wt.setup_status,
        Some(TaskWorktreeSetupStatus::Failed)
    );
    assert_eq!(
        timed_out_wt.setup_error.as_deref(),
        Some("Worktree 初始化脚本执行超时")
    );
}

// ---------------------------------------------------------------------------
// 5. 4-level lifecycle: cleanup protection, landed content, idle recycling, closed refusal
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_four_level_worktree_lifecycle_cleanup_and_idle_recycling() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Task A: dirty edit blocks non-force cleanup; once squash-landed on main, cleanup succeeds.
    let t_a = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Task A".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_a = create_task_worktree(&tr.repo, &t_a.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_a_path = PathBuf::from(wt_a.path.as_deref().unwrap());

    // Local git exclude should contain /.mangosteen/ and /.omp/mangosteen/.
    let wt_git_dir = git(&wt_a_path, &["rev-parse", "--git-dir"]);
    let exclude_path = if Path::new(&wt_git_dir).is_absolute() {
        PathBuf::from(&wt_git_dir).join("info/exclude")
    } else {
        wt_a_path.join(&wt_git_dir).join("info/exclude")
    };
    let exclude_content = fs::read_to_string(&exclude_path).unwrap();
    assert!(exclude_content.contains("/.mangosteen/"));
    assert!(exclude_content.contains("/.omp/mangosteen/"));

    fs::write(wt_a_path.join("a.txt"), "hello a\n").unwrap();
    let dry_dirty = cleanup_task_worktree(
        &tr.repo,
        &t_a.id,
        CleanupTaskWorktreeOptions {
            dry_run: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!dry_dirty.cleaned);
    assert!(dry_dirty.had_unsaved_work);
    assert_eq!(dry_dirty.reason.as_deref(), Some("unsaved_work"));

    let non_force = cleanup_task_worktree(
        &tr.repo,
        &t_a.id,
        CleanupTaskWorktreeOptions {
            force: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!non_force.cleaned);
    assert!(wt_a_path.exists());

    // Commit on task branch AND land identical content directly on main (simulating squash merge).
    git(&wt_a_path, &["add", "a.txt"]);
    git(&wt_a_path, &["commit", "-m", "feat: add a"]);
    fs::write(tr.repo.join("a.txt"), "hello a\n").unwrap();
    git(&tr.repo, &["add", "a.txt"]);
    git(&tr.repo, &["commit", "-m", "squash: add a"]);

    let landed_clean = cleanup_task_worktree(
        &tr.repo,
        &t_a.id,
        CleanupTaskWorktreeOptions {
            force: false,
            delete_branch: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(landed_clean.cleaned);
    assert!(!landed_clean.had_unsaved_work);
    assert_eq!(landed_clean.content_already_landed, Some(true));
    assert!(!wt_a_path.exists());

    // Closed task refuses ensure_task_worktree_mounted.
    close_task(&tr.repo, &t_a.id).await.unwrap();
    let closed_err = ensure_task_worktree_mounted(
        &tr.repo,
        &t_a.id,
        EnsureTaskWorktreeMountedOptions {
            hub_dir: Some(tr.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(closed_err.code, MangosteenErrorCode::InvalidTransition);

    // Task B (clean idle), Task C (has queued turn -> must be skipped), Task D (retryable failed review -> skipped).
    let t_b = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Idle clean".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t_b.id, tr.worktree_opts())
        .await
        .unwrap();

    let t_c = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Queued task".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t_c.id, tr.worktree_opts())
        .await
        .unwrap();
    enqueue_turn(
        &tr.repo,
        &t_c.id,
        mgs_core::task_engine::EnqueueTurnInput {
            text: "queued".into(),
            mode: TaskInteractionMode::Auto,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            paste_block_hints: None,
            runner_override: None,
            slash_command: None,
            skill_name: None,
        },
    )
    .await
    .unwrap();

    let t_d = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Retryable review".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t_d.id, tr.worktree_opts())
        .await
        .unwrap();
    upsert_task_run(
        &tr.repo,
        &t_d.id,
        AgentRunRecord {
            review_input: Some(RunReviewInput {
                source_message_id: "msg-1".into(),
                code_tree_hash: "a".repeat(64),
                baseline_head: "b".repeat(40),
                base_branch_head: "b".repeat(40),
                native_read_only: true,
                snapshot: None,
            }),
            review_retry: None,
            id: "run-rev-fail".into(),
            task_id: t_d.id.clone(),
            action: AgentAction::Review,
            harness: "codex".into(),
            model: "gpt-5".into(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: None,
            native_session_id: None,
            hub_pid: None,
            child_pid: None,
            child_identity: None,
            status: RunStatus::Failed,
            started_at: 1000,
            ended_at: Some(2000),
            exit_code: Some(1),
            duration_ms: 1000,
            rate_limited: None,
            handshake_failed: None,
            failure_category: None,
            error_summary: Some("failed".into()),
            log_path: "runs/run-rev-fail.log".into(),
            quota_pool: None,
            billing_mode: None,
            dispatch_reason: None,
            handoff_mode: None,
            parent_run_id: None,
            usage: None,
            usage_source: None,
            cost: None,
            turns_count: None,
            tool_calls_count: None,
            tool_error_count: None,
            compaction_count: None,
            peak_context_tokens: None,
            context_window: None,
            llm_duration_ms: None,
            tool_duration_ms: None,
            ttft_ms: None,
            code_changed: Some(false),
            wip_commit_hash: None,
            trace_path: None,
            context_path: None,
            trace_truncated: None,
            rewound: None,
            health_warnings: None,
        },
        Default::default(),
    )
    .await
    .unwrap();

    let before_calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let before_calls_c = Arc::clone(&before_calls);
    let recycled = recycle_idle_clean_worktrees(
        &tr.repo,
        RecycleIdleCleanWorktreesOptions {
            override_idle_hours: Some(0.000001),
            now: Some(i64::MAX / 2),
            on_before_recycle_task: Some(Arc::new(move |tid| {
                before_calls_c.lock().unwrap().push(tid.to_string());
            })),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(recycled, vec![t_b.id.clone()]);
    assert_eq!(*before_calls.lock().unwrap(), vec![t_b.id.clone()]);
    assert!(
        read_task_state(&tr.repo, &t_b.id)
            .unwrap()
            .worktree
            .recycled_at
            .is_some()
    );

    // Remounting recycled task succeeds transparently.
    let remounted_b = ensure_task_worktree_mounted(
        &tr.repo,
        &t_b.id,
        EnsureTaskWorktreeMountedOptions {
            hub_dir: Some(tr.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(remounted_b.remounted);
    assert!(remounted_b.code_root.exists());
}

// ---------------------------------------------------------------------------
// 6. WIP checkpoints, run checkpoints, review snapshots, rollback & snapshot apply
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_wip_checkpoints_run_checkpoints_review_snapshot_and_apply_tree() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Checkpoints test".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());

    // 1. Real WIP commit.
    fs::write(wt_path.join("app.ts"), "export const version = 2;\n").unwrap();
    let wip1 = commit_task_wip_checkpoint(
        &tr.repo,
        &task.id,
        "turn1",
        CommitTaskWipCheckpointOptions::default(),
    )
    .await
    .unwrap();
    assert!(wip1.committed);
    let wip1_sha = wip1.commit_hash.unwrap();

    // 2. Non-intrusive run checkpoint capturing staged + unstaged split.
    fs::write(wt_path.join("app.ts"), "export const version = 'staged';\n").unwrap();
    git(&wt_path, &["add", "app.ts"]);
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'working';\n",
    )
    .unwrap();
    let run_cp = capture_task_run_checkpoint(
        &tr.repo,
        &task.id,
        "run-snap-1",
        CaptureTaskRunCheckpointOptions::default(),
    )
    .await
    .unwrap();
    assert!(run_cp.captured);
    let snap_oid = run_cp.commit_oid.clone().unwrap();
    assert_eq!(run_cp.base_head.as_deref(), Some(wip1_sha.as_str()));
    assert!(run_cp.index_tree.is_some());

    // 3. list_task_wip_checkpoints includes both real WIP commit and hidden run checkpoint.
    let checkpoints = list_task_wip_checkpoints(&tr.repo, &task.id).unwrap();
    assert!(checkpoints.iter().any(|c| c.hash == wip1_sha));
    assert!(checkpoints.iter().any(|c| c.hash == snap_oid));

    // Mutate worktree further, then rollback to synthetic run checkpoint -> HEAD stays at wip1_sha (NOT snap_oid!),
    // staged index + working tree both restored!
    fs::write(wt_path.join("app.ts"), "export const version = 'broken';\n").unwrap();
    fs::write(wt_path.join("junk.txt"), "junk\n").unwrap();
    let rolled = rollback_task_to_wip_checkpoint(&tr.repo, &task.id, &snap_oid)
        .await
        .unwrap();
    assert_eq!(rolled.head, wip1_sha);
    assert_eq!(
        git(&wt_path, &["show", ":app.ts"]),
        "export const version = 'staged';"
    );
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 'working';\n"
    );
    assert!(!wt_path.join("junk.txt").exists());

    // 4. Review snapshot & ref pruning.
    let rev_snap = capture_task_review_snapshot(
        &tr.repo,
        &task.id,
        "run-rev-1",
        CaptureTaskReviewSnapshotOptions::default(),
    )
    .await
    .unwrap();
    let rev_ref = review_ref_name(&task.id, "run-rev-1").unwrap();
    assert_eq!(rev_snap.ref_name.as_deref(), Some(rev_ref.as_str()));
    assert_eq!(
        git(&tr.repo, &["rev-parse", "--verify", &rev_ref]),
        rev_snap.commit_oid.unwrap()
    );

    prune_task_review_refs(&tr.repo, &task.id, &HashSet::new());
    let remaining_rev = git(
        &tr.repo,
        &[
            "for-each-ref",
            &format!("refs/mangosteen/reviews/{}/", task.id),
        ],
    );
    assert!(remaining_rev.is_empty());

    delete_ephemeral_task_snapshot_refs(&tr.repo, &task.id);
    let remaining_run = git(
        &tr.repo,
        &[
            "for-each-ref",
            &format!("refs/mangosteen/run-checkpoints/{}/", task.id),
        ],
    );
    assert!(remaining_run.is_empty());

    // 5. apply_snapshot_tree_to_worktree preserves binary files as unstaged edits in a second worktree.
    fs::write(wt_path.join("bin.dat"), [0u8, 1, 2, 255, 0, 42]).unwrap();
    let tree_oid = capture_working_tree_tree_oid(
        &wt_path,
        "HEAD",
        CaptureWorkingTreeOptions {
            strict: true,
            strip_excluded_dirs: false,
        },
    )
    .await
    .unwrap();

    let task2 = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Target WT".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt2 = create_task_worktree(&tr.repo, &task2.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt2_path = PathBuf::from(wt2.path.as_deref().unwrap());
    apply_snapshot_tree_to_worktree(&wt2_path, &tree_oid, Some(&task2.id))
        .await
        .unwrap();
    assert_eq!(
        fs::read(wt2_path.join("bin.dat")).unwrap(),
        vec![0u8, 1, 2, 255, 0, 42]
    );
    assert_eq!(
        fs::read_to_string(wt2_path.join("app.ts")).unwrap(),
        "export const version = 'working';\n"
    );
}

// ---------------------------------------------------------------------------
// 7. Cascade fast-forward & file overlap detection isolation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_cascade_fast_forward_and_file_overlap_isolation() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    let t_main1 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Main 1".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_main1 = create_task_worktree(
        &mb.repo,
        &t_main1.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some("main".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t_main2 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Main 2".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_main2 = create_task_worktree(
        &mb.repo,
        &t_main2.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some("main".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t_rel = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Release 2".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_rel = create_task_worktree(
        &mb.repo,
        &t_rel.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: Some("release/2.x".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let wt_m1 = PathBuf::from(wt_main1.path.as_deref().unwrap());
    let wt_m2 = PathBuf::from(wt_main2.path.as_deref().unwrap());
    let wt_r = PathBuf::from(wt_rel.path.as_deref().unwrap());

    // Different baseBranch -> NO overlap!
    fs::write(wt_m1.join("shared.txt"), "m1\n").unwrap();
    fs::write(wt_r.join("shared.txt"), "rel\n").unwrap();
    let overlaps_diff =
        detect_worktree_file_overlaps(&mb.repo, DetectWorktreeFileOverlapsOptions::default())
            .await
            .unwrap();
    assert!(!overlaps_diff.contains_key(&t_main1.id));
    assert!(!overlaps_diff.contains_key(&t_rel.id));

    // Same baseBranch -> overlap detected!
    fs::write(wt_m2.join("shared.txt"), "m2\n").unwrap();
    let overlaps_same =
        detect_worktree_file_overlaps(&mb.repo, DetectWorktreeFileOverlapsOptions::default())
            .await
            .unwrap();
    assert!(overlaps_same.get(&t_main1.id).is_some_and(|list| {
        list.iter()
            .any(|p| p.task_id == t_main2.id && p.files.contains(&"shared.txt".to_string()))
    }));

    // Clean wt_m2 and wt_r, leave wt_m1 dirty, advance main, then run cascade fast-forward.
    git(&wt_m2, &["checkout", "--", "shared.txt"]);
    git(&wt_r, &["checkout", "--", "shared.txt"]);
    fs::write(mb.repo.join("main-new.txt"), "advanced\n").unwrap();
    git(&mb.repo, &["add", "main-new.txt"]);
    git(&mb.repo, &["commit", "-m", "advance main"]);
    let new_main_head = git(&mb.repo, &["rev-parse", "main"]);

    let cascade = cascade_fast_forward_clean_worktrees(
        &mb.repo,
        CascadeFastForwardOptions {
            target_branch: Some("main".into()),
            target_ref: Some("refs/heads/main".into()),
            target_head: Some(new_main_head.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Clean sibling on main -> Synced; dirty sibling on main -> Drifted; task on release/2.x -> untouched!
    assert_eq!(
        cascade
            .iter()
            .find(|r| r.task_id == t_main2.id)
            .map(|r| r.status),
        Some(CascadeSyncStatus::Synced)
    );
    assert_eq!(git(&wt_m2, &["rev-parse", "HEAD"]), new_main_head);
    assert_eq!(
        cascade
            .iter()
            .find(|r| r.task_id == t_main1.id)
            .map(|r| r.status),
        Some(CascadeSyncStatus::Drifted)
    );
    assert!(!cascade.iter().any(|r| r.task_id == t_rel.id));
    assert_eq!(git(&wt_r, &["rev-parse", "HEAD"]), mb.rel2_head);
}

// ---------------------------------------------------------------------------
// 8. Sync task worktree with main (spawn clean/dirty/conflict & attach merge)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_sync_task_worktree_with_main_spawn_attach_and_conflict() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    let t_clean = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Clean spawn".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_clean = create_task_worktree(
        &mb.repo,
        &t_clean.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t_dirty = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Dirty spawn".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_dirty = create_task_worktree(
        &mb.repo,
        &t_dirty.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t_conflict = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Conflict spawn".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_conflict = create_task_worktree(
        &mb.repo,
        &t_conflict.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t_attach = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Attach sync".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_attach = create_task_worktree(
        &mb.repo,
        &t_attach.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/pay".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Edits in dirty & conflict worktrees.
    let wt_dirty_path = PathBuf::from(wt_dirty.path.as_deref().unwrap());
    let wt_conflict_path = PathBuf::from(wt_conflict.path.as_deref().unwrap());
    let wt_attach_path = PathBuf::from(wt_attach.path.as_deref().unwrap());
    fs::write(wt_dirty_path.join("task-only.txt"), "dirty edit\n").unwrap();
    fs::write(wt_conflict_path.join("shared.txt"), "conflict-from-task\n").unwrap();

    // Advance main touching both upstream.txt and shared.txt.
    let old_main = git(&mb.repo, &["rev-parse", "main"]);
    fs::write(mb.repo.join("upstream.txt"), "from main\n").unwrap();
    fs::write(mb.repo.join("shared.txt"), "conflict-from-main\n").unwrap();
    git(&mb.repo, &["add", "-A"]);
    git(&mb.repo, &["commit", "-m", "main advance"]);
    let new_main = git(&mb.repo, &["rev-parse", "main"]);

    let upstream_files = list_upstream_changed_files(&mb.repo, &old_main, &new_main, 20).await;
    assert!(upstream_files.contains(&"upstream.txt".to_string()));
    assert!(upstream_files.contains(&"shared.txt".to_string()));

    // 1. Clean spawn fast-forwards.
    let r_clean = sync_task_worktree_with_main(&mb.repo, &t_clean.id)
        .await
        .unwrap();
    assert!(r_clean.synced && !r_clean.conflict);
    assert_eq!(r_clean.head, new_main);
    assert_eq!(
        git(
            Path::new(wt_clean.path.as_deref().unwrap()),
            &["rev-parse", "HEAD"]
        ),
        new_main
    );

    // 2. Dirty non-conflicting spawn merges & keeps upstream files out of task diff.
    let r_dirty = sync_task_worktree_with_main(&mb.repo, &t_dirty.id)
        .await
        .unwrap();
    assert!(r_dirty.synced && !r_dirty.conflict);
    let insp_dirty = inspect_task_worktree(
        &mb.repo,
        &t_dirty.id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await
    .unwrap();
    let changed = insp_dirty.changed_files.unwrap_or_default();
    assert!(changed.contains(&"task-only.txt".to_string()));
    assert!(!changed.contains(&"upstream.txt".to_string()));

    // 3. Conflicting dirty spawn reports conflict WITHOUT mutating HEAD or leaving MERGE_HEAD.
    let head_before_conflict = git(&wt_conflict_path, &["rev-parse", "HEAD"]);
    let r_conflict = sync_task_worktree_with_main(&mb.repo, &t_conflict.id)
        .await
        .unwrap();
    assert!(!r_conflict.synced && r_conflict.conflict);
    assert_eq!(
        git(&wt_conflict_path, &["rev-parse", "HEAD"]),
        head_before_conflict
    );
    let wt_git_dir = git(&wt_conflict_path, &["rev-parse", "--git-dir"]);
    let merge_head = PathBuf::from(&wt_git_dir).join("MERGE_HEAD");
    assert!(!merge_head.exists());

    // 4. Attach mode merges upstream preserving pre-existing feat/pay commits.
    let r_attach = sync_task_worktree_with_main(&mb.repo, &t_attach.id)
        .await
        .unwrap();
    assert!(r_attach.synced && !r_attach.conflict);
    assert!(is_ancestor_commit(&wt_attach_path, &mb.feat_head, "HEAD").await);
    let log = git(&wt_attach_path, &["log", "--format=%s", "-n", "10"]);
    assert!(log.contains("pay history 2"));
    assert!(log.contains("main advance"));
}

// ---------------------------------------------------------------------------
// 9. General workspace scratch bypass
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_general_workspace_scratch_bypass() {
    let tmp = TempDir::new().unwrap();
    let hub = tmp.path().join("hub");
    let gw = ensure_general_workspace_initialized_sync_in_hub(&hub).unwrap();
    let task = create_task(
        &gw.root,
        CreateTaskInput {
            title: Some("General Q&A".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let wt = create_task_worktree(
        &gw.root,
        &task.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!wt.enabled);
    assert_eq!(wt.branch_mode, Some(TaskBranchMode::MainDir));

    let scratch = resolve_task_code_root(
        &gw.root,
        &wt,
        Some(&task.id),
        ResolveTaskCodeRootOptions {
            create_scratch: true,
            hub_dir: Some(hub.clone()),
        },
    )
    .unwrap();
    assert!(scratch.exists());
    assert!(scratch.ends_with(&task.id));

    let mounted = ensure_task_worktree_mounted(
        &gw.root,
        &task.id,
        EnsureTaskWorktreeMountedOptions {
            hub_dir: Some(hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(mounted.code_root, scratch);
    assert!(!mounted.remounted);

    let insp = inspect_task_worktree(&gw.root, &task.id, InspectTaskWorktreeOptions::default())
        .await
        .unwrap();
    assert!(!insp.exists);
    assert!(!insp.is_git_repo);

    assert!(
        list_task_wip_checkpoints(&gw.root, &task.id)
            .unwrap()
            .is_empty()
    );
    let sync_err = sync_task_worktree_with_main(&gw.root, &task.id)
        .await
        .unwrap_err();
    assert_eq!(sync_err.code, MangosteenErrorCode::InvalidInput);
}

// ---------------------------------------------------------------------------
// 10. Full rewind roundtrip: dirty edits, staged index, node_modules, plan.md & undo
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_rewind_full_roundtrip_staged_index_node_modules_plan_and_modes() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    let created = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Rewind roundtrip".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &created.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());

    // Untracked node_modules inside worktree MUST survive rewind & undo.
    let nm_file = wt_path.join("node_modules/demo-pkg/index.js");
    fs::create_dir_all(nm_file.parent().unwrap()).unwrap();
    fs::write(&nm_file, "module.exports = 42;\n").unwrap();

    // Turn 1.
    let cp1 = capture_task_message_checkpoint(
        &tr.repo,
        &created.id,
        "msg-turn1",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    let u1 = append_user_msg(
        &tr.repo,
        &created.id,
        "msg-turn1",
        "First request",
        Some(cp1),
        None,
    )
    .await;

    fs::write(wt_path.join("app.ts"), "export const version = 2;\n").unwrap();
    save_task_plan(&tr.repo, &created.id, "# Plan v1\n- Step 1\n")
        .await
        .unwrap();
    let wip1 = commit_task_wip_checkpoint(
        &tr.repo,
        &created.id,
        "turn1",
        CommitTaskWipCheckpointOptions::default(),
    )
    .await
    .unwrap();
    let wip1_sha = wip1.commit_hash.unwrap();

    upsert_task_run(
        &tr.repo,
        &created.id,
        AgentRunRecord {
            review_input: None,
            review_retry: None,
            id: "run-1".into(),
            task_id: created.id.clone(),
            action: AgentAction::Turn,
            harness: "codex".into(),
            model: "gpt-5".into(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: None,
            native_session_id: None,
            hub_pid: None,
            child_pid: None,
            child_identity: None,
            status: RunStatus::Succeeded,
            started_at: u1.at + 1,
            ended_at: Some(u1.at + 50),
            exit_code: Some(0),
            duration_ms: 49,
            rate_limited: None,
            handshake_failed: None,
            failure_category: None,
            error_summary: None,
            log_path: "runs/run-1.log".into(),
            quota_pool: None,
            billing_mode: None,
            dispatch_reason: None,
            handoff_mode: None,
            parent_run_id: None,
            usage: None,
            usage_source: None,
            cost: None,
            turns_count: None,
            tool_calls_count: None,
            tool_error_count: None,
            compaction_count: None,
            peak_context_tokens: None,
            context_window: None,
            llm_duration_ms: None,
            tool_duration_ms: None,
            ttft_ms: None,
            code_changed: Some(true),
            wip_commit_hash: Some(wip1_sha.clone()),
            trace_path: None,
            context_path: None,
            trace_truncated: None,
            rewound: None,
            health_warnings: None,
        },
        Default::default(),
    )
    .await
    .unwrap();
    append_asst_msg(
        &tr.repo,
        &created.id,
        "msg-asst1",
        "Updated to v2",
        Some("run-1"),
    )
    .await;

    // Stage A + unstaged B before Turn 2!
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'staged-A';\n",
    )
    .unwrap();
    git(&wt_path, &["add", "app.ts"]);
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'working-B';\n",
    )
    .unwrap();

    let cp2 = capture_task_message_checkpoint(
        &tr.repo,
        &created.id,
        "msg-turn2",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    assert!(cp2.git_commit.is_some());
    assert!(cp2.index_tree.is_some());
    assert_ne!(cp2.git_commit, cp2.base_head);
    assert!(cp2.plan_hash.is_some());

    let u2 = append_user_msg(
        &tr.repo,
        &created.id,
        "msg-turn2",
        "Second request that goes wrong",
        Some(cp2),
        None,
    )
    .await;

    // After Turn 2: stage C + unstaged D + extra.ts + Plan v2 + compaction anchor + queued turn.
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'staged-C';\n",
    )
    .unwrap();
    git(&wt_path, &["add", "app.ts"]);
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'working-D';\n",
    )
    .unwrap();
    fs::write(wt_path.join("extra.ts"), "export const extra = true;\n").unwrap();
    save_task_plan(&tr.repo, &created.id, "# Plan v2 (broken)\n")
        .await
        .unwrap();
    append_asst_msg(&tr.repo, &created.id, "msg-asst2", "Broke everything", None).await;
    clear_task_provider_sessions(
        &tr.repo,
        &created.id,
        "Compact summary",
        mgs_core::task_engine::ClearProviderSessionsOptions {
            compacted_up_to_message_id: Some(Some("msg-asst2".into())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    enqueue_turn(
        &tr.repo,
        &created.id,
        mgs_core::task_engine::EnqueueTurnInput {
            text: "Pending queued turn".into(),
            mode: TaskInteractionMode::Auto,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            paste_block_hints: None,
            runner_override: None,
            slash_command: None,
            skill_name: None,
        },
    )
    .await
    .unwrap();

    // Preview rewind to Turn 2.
    let preview = preview_task_rewind(&tr.repo, &created.id, &u2.id)
        .await
        .unwrap();
    assert_eq!(preview.messages_to_remove, 2);
    assert!(preview.can_restore_code);
    assert!(preview.code_changes_detected);
    assert!(preview.plan_changes_detected);
    assert_eq!(preview.checkpoint_kind, CheckpointKind::Exact);
    let mut aff_paths: Vec<String> = preview
        .affected_files
        .iter()
        .map(|f| f.path.clone())
        .collect();
    aff_paths.sort();
    assert_eq!(aff_paths, vec!["app.ts", "extra.ts"]);

    // Execute rewind: conversation_and_code.
    let rewound = execute_task_rewind(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: u2.id.clone(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();
    assert_eq!(rewound.removed_messages, 2);
    assert!(rewound.restored_code);
    assert!(rewound.restored_plan);

    // Verify exact staged A, working B, node_modules preserved, extra.ts removed, HEAD back at wip1, Plan v1 restored.
    assert!(nm_file.exists());
    assert!(!wt_path.join("extra.ts").exists());
    assert_eq!(git(&wt_path, &["rev-parse", "HEAD"]), wip1_sha);
    assert_eq!(
        git(&wt_path, &["show", ":app.ts"]),
        "export const version = 'staged-A';"
    );
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 'working-B';\n"
    );
    assert_eq!(
        read_task_plan_markdown(&tr.repo, &created.id)
            .unwrap()
            .as_deref(),
        Some("# Plan v1\n- Step 1\n")
    );
    let after = read_task_state(&tr.repo, &created.id).unwrap();
    assert_eq!(
        after
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["msg-turn1", "msg-asst1"]
    );
    assert!(after.queued_turns.is_empty());
    assert!(after.compacted_summary.is_none());
    assert!(after.compacted_up_to_message_id.is_none());

    // Undo rewind -> restores staged C, working D, extra.ts, Plan v2, node_modules still intact!
    let undone = undo_task_rewind(&tr.repo, &created.id, &rewound.backup_id)
        .await
        .unwrap();
    assert!(undone.restored_code);
    assert!(undone.restored_plan);
    assert!(nm_file.exists());
    assert!(wt_path.join("extra.ts").exists());
    assert_eq!(
        git(&wt_path, &["show", ":app.ts"]),
        "export const version = 'staged-C';"
    );
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 'working-D';\n"
    );
    assert_eq!(
        read_task_plan_markdown(&tr.repo, &created.id)
            .unwrap()
            .as_deref(),
        Some("# Plan v2 (broken)\n")
    );

    // Code-only mode keeps conversation & appends system note.
    let code_only = rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: "msg-turn1".into(),
            mode: TaskRewindMode::CodeOnly,
        },
    )
    .await
    .unwrap();
    assert!(code_only.restored_code);
    assert_eq!(code_only.removed_messages, 0);
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 1;\n"
    );
    // Plan.md did not exist at turn1 -> deleted!
    assert_eq!(
        read_task_plan_markdown(&tr.repo, &created.id).unwrap(),
        None
    );
    let after_code_only = read_task_state(&tr.repo, &created.id).unwrap();
    assert_eq!(
        after_code_only.messages.last().unwrap().role,
        TaskMessageRole::System
    );

    // Conversation-only mode keeps current code while removing messages.
    fs::write(wt_path.join("app.ts"), "export const version = 42;\n").unwrap();
    let conv_only = rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: "msg-turn1".into(),
            mode: TaskRewindMode::ConversationOnly,
        },
    )
    .await
    .unwrap();
    assert!(!conv_only.restored_code);
    assert_eq!(conv_only.removed_messages, 5);
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 42;\n"
    );
    assert!(
        read_task_state(&tr.repo, &created.id)
            .unwrap()
            .messages
            .is_empty()
    );
}

// ---------------------------------------------------------------------------
// 11. Rewind safety guards: backup ref failure, stale undo, delegation guard, review selection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_rewind_safety_guards_stale_undo_and_review_recomputation() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    let created = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Safety guards".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &created.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());

    save_task_plan(&tr.repo, &created.id, "# Plan v1\n")
        .await
        .unwrap();
    let cp1 = capture_task_message_checkpoint(
        &tr.repo,
        &created.id,
        "msg-s1",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    let u1 = append_user_msg(
        &tr.repo,
        &created.id,
        "msg-s1",
        "Turn 1",
        Some(cp1.clone()),
        None,
    )
    .await;
    fs::write(wt_path.join("app.ts"), "export const version = 777;\n").unwrap();
    save_task_plan(&tr.repo, &created.id, "# Plan v2\n")
        .await
        .unwrap();

    // 1. Block refs/mangosteen/rewind-backups/<taskId> with a plain file -> rewind aborts safely!
    let common_git_dir = git(&wt_path, &["rev-parse", "--git-common-dir"]);
    let resolved_git_dir = if Path::new(&common_git_dir).is_absolute() {
        PathBuf::from(&common_git_dir)
    } else {
        wt_path.join(&common_git_dir)
    };
    let blocker = resolved_git_dir
        .join("refs/mangosteen/rewind-backups")
        .join(&created.id);
    fs::create_dir_all(blocker.parent().unwrap()).unwrap();
    fs::write(&blocker, "not-a-directory").unwrap();

    let backup_fail = rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: u1.id.clone(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(backup_fail.code, MangosteenErrorCode::ExecutionFailed);
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 777;\n"
    );
    assert_eq!(
        read_task_state(&tr.repo, &created.id)
            .unwrap()
            .messages
            .len(),
        1
    );
    fs::remove_file(&blocker).unwrap();

    // 2. Running delegation blocks rewind until settled.
    mutate_task(&tr.repo, &created.id, None, |mut cur, now| async move {
        cur.messages.push(TaskMessage {
            delegation: Some(TaskMessageDelegation {
                kind: mgs_protocol::TaskDelegationKind::Research,
                status: RunStatus::Running,
                delegated_by_run_id: "run-p1".into(),
                source_message_id: "msg-s1".into(),
                dispatch_seq: 1,
                commit: "0".repeat(40),
                tree: "a".repeat(64),
                baseline: "0".repeat(40),
                tip: "0".repeat(40),
                files: vec!["app.ts".into()],
                objective: "inspect".into(),
                evidence: None,
                decision: None,
                delivered_to_run_id: None,
                delivery_attempt_run_id: None,
                hub_pid: None,
                hub_boot_id: None,
                needs_verification: None,
            }),
            id: "msg-del".into(),
            role: TaskMessageRole::System,
            at: now,
            text: "running".into(),
            mode: None,
            run_id: Some("run-del".into()),
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: None,
            review_report: None,
            consultation: None,
            checks_snapshot: None,
            questions: None,
        });
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();
    let del_err = rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: "msg-s1".into(),
            mode: TaskRewindMode::ConversationOnly,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(del_err.code, MangosteenErrorCode::Conflict);

    // Settle delegation.
    mutate_task(&tr.repo, &created.id, None, |mut cur, _now| async move {
        for m in &mut cur.messages {
            if let Some(ref mut d) = m.delegation {
                d.status = RunStatus::Cancelled;
            }
        }
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();

    // 3. Rewind cleanly, then verify stale-undo guards (worktree edit, plan edit, tampered backup, revision bump).
    let rewound = rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: "msg-s1".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();

    // Case A: manual worktree edit blocks undo without clobbering edit.
    fs::write(wt_path.join("app.ts"), "export const version = 99;\n").unwrap();
    let err_wt = undo_task_rewind(&tr.repo, &created.id, &rewound.backup_id)
        .await
        .unwrap_err();
    assert_eq!(err_wt.code, MangosteenErrorCode::Conflict);
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 99;\n"
    );

    // Restore file, then Case B: manual plan.md edit blocks undo.
    fs::write(wt_path.join("app.ts"), "export const version = 1;\n").unwrap();
    write_task_plan_markdown(&tr.repo, &created.id, "# Plan edited manually\n").unwrap();
    let err_plan = undo_task_rewind(&tr.repo, &created.id, &rewound.backup_id)
        .await
        .unwrap_err();
    assert_eq!(err_plan.code, MangosteenErrorCode::Conflict);
    assert_eq!(
        read_task_plan_markdown(&tr.repo, &created.id)
            .unwrap()
            .as_deref(),
        Some("# Plan edited manually\n")
    );

    // Restore plan.md, then Case C: tampered backup (missing postRewindCodeTreeHash) fails closed!
    fs::write(
        task_plan_path(&tr.repo, &created.id).unwrap(),
        "# Plan v1\n",
    )
    .unwrap();
    let backup_path = task_rewind_backups_dir(&tr.repo, &created.id)
        .unwrap()
        .join(format!("{}.json", rewound.backup_id));
    let orig_backup_raw = fs::read_to_string(&backup_path).unwrap();
    let mut tampered: Value = serde_json::from_str(&orig_backup_raw).unwrap();
    tampered
        .as_object_mut()
        .unwrap()
        .remove("postRewindCodeTreeHash");
    fs::write(
        &backup_path,
        serde_json::to_string_pretty(&tampered).unwrap(),
    )
    .unwrap();
    let err_tamper = undo_task_rewind(&tr.repo, &created.id, &rewound.backup_id)
        .await
        .unwrap_err();
    assert_eq!(err_tamper.code, MangosteenErrorCode::Conflict);

    // Restore backup, then Case D: new message bumps revision -> RevisionConflict!
    fs::write(&backup_path, &orig_backup_raw).unwrap();
    append_user_msg(&tr.repo, &created.id, "msg-new", "New turn", None, None).await;
    let err_rev = undo_task_rewind(&tr.repo, &created.id, &rewound.backup_id)
        .await
        .unwrap_err();
    assert_eq!(err_rev.code, MangosteenErrorCode::RevisionConflict);

    // 4. Verify select_review recomputation on rewind (valid evidence survives; later review removed).
    let tree_hash = cp1.code_tree_hash.unwrap();
    let base_head = read_task_state(&tr.repo, &created.id)
        .unwrap()
        .worktree
        .base_head
        .unwrap();
    let keys = review_keys(&read_task_state(&tr.repo, &created.id).unwrap(), "");
    mutate_task(&tr.repo, &created.id, None, |mut cur, now| async move {
        let rep1 = ReviewReport {
            evidence: Some(ReviewEvidence {
                dispatch_seq: 1,
                baseline_head: base_head.clone(),
                requirements: keys.requirements.clone(),
                scope: keys.scope.clone(),
                coverage: ReviewEvidenceCoverage::Full,
            }),
            id: "rev-1".into(),
            reviewer_harness: "codex".into(),
            reviewer_model: "gpt-5".into(),
            verdict: ReviewVerdict::Pass,
            summary: "good".into(),
            markdown: "good".into(),
            verification_note: None,
            findings: None,
            verified_checks: None,
            reviewed_code_tree_hash: Some(tree_hash.clone()),
            reviewed_base_branch_head: Some(base_head.clone()),
            reviewed_commit: Some(base_head.clone()),
            reviewer_session_id: None,
            reviewed_at: now,
        };
        cur.latest_review = Some(rep1.clone());
        cur.messages.push(TaskMessage {
            delegation: None,
            id: "msg-rev1".into(),
            role: TaskMessageRole::Reviewer,
            at: now,
            text: "good".into(),
            mode: None,
            run_id: Some("rev-1".into()),
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: None,
            review_report: Some(rep1),
            consultation: None,
            checks_snapshot: None,
            questions: None,
        });
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();

    // Add Turn 2 + rewind Turn 2 -> rev-1 MUST still be selected via select_review!
    let cp_t2 = capture_task_message_checkpoint(
        &tr.repo,
        &created.id,
        "msg-t2",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    append_user_msg(&tr.repo, &created.id, "msg-t2", "Turn 2", Some(cp_t2), None).await;
    rewind_task_to_message(
        &tr.repo,
        &created.id,
        RewindTaskToMessageInput {
            message_id: "msg-t2".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        read_task_state(&tr.repo, &created.id)
            .unwrap()
            .latest_review
            .as_ref()
            .map(|r| r.id.as_str()),
        Some("rev-1")
    );
}

// ---------------------------------------------------------------------------
// 12. Rewind across sync + legacy baseline guard + selective provider sessions
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_rewind_across_sync_legacy_guard_and_selective_provider_sessions() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Part A: Rewind across sync_task_worktree_with_main reverts worktree.baseHead, undo restores it.
    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Rewind across sync".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
    let initial_base = wt.base_head.clone().unwrap();

    let cp1 = capture_task_message_checkpoint(
        &tr.repo,
        &task.id,
        "msg-pre-sync",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        cp1.worktree_base_head.as_deref(),
        Some(initial_base.as_str())
    );
    append_user_msg(
        &tr.repo,
        &task.id,
        "msg-pre-sync",
        "Before sync",
        Some(cp1),
        None,
    )
    .await;

    fs::write(tr.repo.join("upstream.ts"), "export const u = 1;\n").unwrap();
    git(&tr.repo, &["add", "upstream.ts"]);
    git(&tr.repo, &["commit", "-m", "upstream advance"]);
    let synced = sync_task_worktree_with_main(&tr.repo, &task.id)
        .await
        .unwrap();
    assert!(synced.synced);
    let synced_base = read_task_state(&tr.repo, &task.id)
        .unwrap()
        .worktree
        .base_head
        .unwrap();
    assert_ne!(synced_base, initial_base);
    assert!(wt_path.join("upstream.ts").exists());

    let rw = rewind_task_to_message(
        &tr.repo,
        &task.id,
        RewindTaskToMessageInput {
            message_id: "msg-pre-sync".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        read_task_state(&tr.repo, &task.id)
            .unwrap()
            .worktree
            .base_head
            .as_deref(),
        Some(initial_base.as_str())
    );
    assert!(!wt_path.join("upstream.ts").exists());

    undo_task_rewind(&tr.repo, &task.id, &rw.backup_id)
        .await
        .unwrap();
    assert_eq!(
        read_task_state(&tr.repo, &task.id)
            .unwrap()
            .worktree
            .base_head
            .as_deref(),
        Some(synced_base.as_str())
    );
    assert!(wt_path.join("upstream.ts").exists());

    // Part B: Selective providerSessions preservation on pre-dispatch handshake failure vs dispatched run.
    let t_sess = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Hot session".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t_sess.id, tr.worktree_opts())
        .await
        .unwrap();
    let cp_u1 = capture_task_message_checkpoint(
        &tr.repo,
        &t_sess.id,
        "msg-u1",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    append_user_msg(&tr.repo, &t_sess.id, "msg-u1", "Turn 1", Some(cp_u1), None).await;
    append_asst_msg(&tr.repo, &t_sess.id, "msg-a1", "Done 1", Some("run-1")).await;
    let cp_u2 = capture_task_message_checkpoint(
        &tr.repo,
        &t_sess.id,
        "msg-u2",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    update_task_provider_session(
        &tr.repo,
        &t_sess.id,
        "lead::agy::gemini-4-neon",
        ProviderSessionCursor {
            harness: "agy".into(),
            model: "gemini-4-neon".into(),
            session_id: "agy-hot-sess".into(),
            last_synced_message_id: Some("msg-a1".into()),
            last_synced_run_id: Some("run-1".into()),
            last_synced_at: 1000,
            last_dispatch_id: "run-1".into(),
            dispatch_seq: Some(1),
            healthy: true,
            last_synced_plan_hash: None,
            last_synced_code_tree_hash: cp_u2.code_tree_hash.clone(),
            last_synced_head: None,
            last_synced_base_branch_head: None,
            last_synced_mode: None,
            last_synced_output_language: None,
            last_synced_mcp_signature: None,
            reuse_key: None,
        },
    )
    .await
    .unwrap();

    // Pre-dispatch handshake failure -> cursor MUST be preserved!
    let u2 = append_user_msg(
        &tr.repo,
        &t_sess.id,
        "msg-u2",
        "Turn 2 handshake fail",
        Some(cp_u2.clone()),
        None,
    )
    .await;
    upsert_task_run(
        &tr.repo,
        &t_sess.id,
        AgentRunRecord {
            review_input: None,
            review_retry: None,
            id: "run-2-hs".into(),
            task_id: t_sess.id.clone(),
            action: AgentAction::Turn,
            harness: "agy".into(),
            model: "gemini-4-neon".into(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: None,
            native_session_id: Some("agy-hot-sess".into()),
            hub_pid: None,
            child_pid: None,
            child_identity: None,
            status: RunStatus::Failed,
            started_at: u2.at + 10,
            ended_at: Some(u2.at + 100),
            exit_code: Some(1),
            duration_ms: 90,
            rate_limited: None,
            handshake_failed: Some(true),
            failure_category: None,
            error_summary: Some("handshake error".into()),
            log_path: "runs/run-2-hs.log".into(),
            quota_pool: None,
            billing_mode: None,
            dispatch_reason: None,
            handoff_mode: None,
            parent_run_id: None,
            usage: None,
            usage_source: None,
            cost: None,
            turns_count: None,
            tool_calls_count: None,
            tool_error_count: None,
            compaction_count: None,
            peak_context_tokens: None,
            context_window: None,
            llm_duration_ms: None,
            tool_duration_ms: None,
            ttft_ms: None,
            code_changed: Some(false),
            wip_commit_hash: None,
            trace_path: None,
            context_path: None,
            trace_truncated: None,
            rewound: None,
            health_warnings: None,
        },
        Default::default(),
    )
    .await
    .unwrap();
    rewind_task_to_message(
        &tr.repo,
        &t_sess.id,
        RewindTaskToMessageInput {
            message_id: u2.id,
            mode: TaskRewindMode::ConversationOnly,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        read_task_state(&tr.repo, &t_sess.id)
            .unwrap()
            .provider_sessions
            .get("lead::agy::gemini-4-neon")
            .map(|c| c.session_id.as_str()),
        Some("agy-hot-sess")
    );

    // Rewinding across a `/compact` message MUST invalidate the cursor.
    let u_compact = append_user_msg(
        &tr.repo,
        &t_sess.id,
        "msg-compact",
        "/compact",
        Some(cp_u2),
        Some(SlashCommandKind::Compact),
    )
    .await;
    rewind_task_to_message(
        &tr.repo,
        &t_sess.id,
        RewindTaskToMessageInput {
            message_id: u_compact.id,
            mode: TaskRewindMode::ConversationOnly,
        },
    )
    .await
    .unwrap();
    assert!(
        read_task_state(&tr.repo, &t_sess.id)
            .unwrap()
            .provider_sessions
            .is_empty()
    );

    // Verify worktree write lock rejects concurrent rewind preview cleanly.
    let _lease = acquire_code_root_lock(
        &wt_path,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("test-lock"),
        None,
    )
    .unwrap();
    let lock_err = preview_task_rewind(&tr.repo, &task.id, "msg-pre-sync")
        .await
        .unwrap_err();
    assert_eq!(lock_err.code, MangosteenErrorCode::RevisionConflict);
}

// ---------------------------------------------------------------------------
// 13. Live `bun` TS-vs-Rust interop test (worktree + checkpoint + rewind + undo)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_live_bun_ts_vs_rust_worktree_checkpoint_and_rewind_interop() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    if !repo_root.join("src/core/engine.ts").exists() {
        return;
    }
    let Ok(bun_ver) = Command::new("bun").arg("--version").output() else {
        return;
    };
    if !bun_ver.status.success() {
        return;
    }

    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Phase 1 (Rust): Create task + worktree + Turn 1 + WIP + Plan v1 + Turn 2 checkpoint.
    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("TS-Rust Rewind Interop".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.worktree_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());

    let cp1 = capture_task_message_checkpoint(
        &tr.repo,
        &task.id,
        "msg-rust-1",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    append_user_msg(
        &tr.repo,
        &task.id,
        "msg-rust-1",
        "Rust turn 1",
        Some(cp1),
        None,
    )
    .await;

    fs::write(wt_path.join("app.ts"), "export const version = 2;\n").unwrap();
    save_task_plan(&tr.repo, &task.id, "# Plan v1 from Rust\n")
        .await
        .unwrap();
    let wip1 = commit_task_wip_checkpoint(
        &tr.repo,
        &task.id,
        "rust-turn1",
        CommitTaskWipCheckpointOptions::default(),
    )
    .await
    .unwrap();
    assert!(wip1.committed);

    // Stage + unstaged split before Turn 2.
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'rust-staged';\n",
    )
    .unwrap();
    git(&wt_path, &["add", "app.ts"]);
    fs::write(
        wt_path.join("app.ts"),
        "export const version = 'rust-working';\n",
    )
    .unwrap();

    let cp2 = capture_task_message_checkpoint(
        &tr.repo,
        &task.id,
        "msg-rust-2",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    append_user_msg(
        &tr.repo,
        &task.id,
        "msg-rust-2",
        "Rust turn 2",
        Some(cp2),
        None,
    )
    .await;

    fs::write(wt_path.join("app.ts"), "export const version = 999;\n").unwrap();
    fs::write(wt_path.join("ts_extra.ts"), "export const x = 1;\n").unwrap();
    save_task_plan(&tr.repo, &task.id, "# Plan v2 broken\n")
        .await
        .unwrap();

    // Phase 2 (TS via bun): Inspect Rust worktree, list Rust WIP checkpoints, preview & execute rewind
    // using Rust's checkpoint, leaving TS's PersistedRewindBackup on disk for Rust to undo!
    let ts_script = r##"
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  inspectTaskWorktree,
  listTaskWipCheckpoints,
  previewTaskRewind,
  rewindTaskToMessage,
  readTaskPlanMarkdown,
  readTaskState,
} from "./src/core/engine.ts";

const repo = process.env.INTEROP_REPO!;
const taskId = process.env.INTEROP_TASK_ID!;

const insp = await inspectTaskWorktree(repo, taskId, { fresh: true });
if (!insp.exists || !insp.dirty) {
  throw new Error("TS expected dirty Rust worktree: " + JSON.stringify(insp));
}
const wips = listTaskWipCheckpoints(repo, taskId);
if (!wips.some((c) => c.subject.includes("rust-turn1"))) {
  throw new Error("TS missing Rust WIP checkpoint: " + JSON.stringify(wips));
}

const preview = await previewTaskRewind(repo, taskId, "msg-rust-2");
if (!preview.canRestoreCode || !preview.planChangesDetected || preview.checkpointKind !== "exact") {
  throw new Error("TS preview mismatch: " + JSON.stringify(preview));
}

const rewound = await rewindTaskToMessage(repo, taskId, {
  messageId: "msg-rust-2",
  mode: "conversation_and_code",
});
const wtPath = readTaskState(repo, taskId).worktree.path!;
const working = fs.readFileSync(path.join(wtPath, "app.ts"), "utf8");
const staged = execFileSync("git", ["-C", wtPath, "show", ":app.ts"], { encoding: "utf8" });
const plan = readTaskPlanMarkdown(repo, taskId);
if (working !== "export const version = 'rust-working';\n") {
  throw new Error("TS rewind working mismatch: " + JSON.stringify(working));
}
if (staged !== "export const version = 'rust-staged';\n") {
  throw new Error("TS rewind staged mismatch: " + JSON.stringify(staged));
}
if (plan !== "# Plan v1 from Rust\n") {
  throw new Error("TS rewind plan mismatch: " + JSON.stringify(plan));
}
if (fs.existsSync(path.join(wtPath, "ts_extra.ts"))) {
  throw new Error("TS rewind failed to remove ts_extra.ts");
}

console.log(JSON.stringify({
  tsBackupId: rewound.backupId,
  tsDiffStats: insp.diffStats,
}));
"##;

    let out1 = Command::new("bun")
        .args(["-e", ts_script])
        .env("MANGOSTEEN_HUB_DIR", tr.hub.to_str().unwrap())
        .env("INTEROP_REPO", tr.repo.to_str().unwrap())
        .env("INTEROP_TASK_ID", &task.id)
        .current_dir(&repo_root)
        .output()
        .expect("run bun interop phase 2");
    assert!(
        out1.status.success(),
        "bun phase 2 failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out1.stdout),
        String::from_utf8_lossy(&out1.stderr)
    );
    let ts_json: Value = serde_json::from_slice(&out1.stdout).unwrap();
    let ts_backup_id = ts_json["tsBackupId"].as_str().unwrap();

    // Phase 3 (Rust): Undo the TS-created rewind backup!
    let undone = undo_task_rewind(&tr.repo, &task.id, ts_backup_id)
        .await
        .unwrap();
    assert!(undone.restored_code);
    assert!(undone.restored_plan);
    assert_eq!(
        fs::read_to_string(wt_path.join("app.ts")).unwrap(),
        "export const version = 999;\n"
    );
    assert!(wt_path.join("ts_extra.ts").exists());
    assert_eq!(
        read_task_plan_markdown(&tr.repo, &task.id)
            .unwrap()
            .as_deref(),
        Some("# Plan v2 broken\n")
    );

    // Phase 4 (Rust -> TS): Rust executes rewind, then TS executes undoTaskRewind on Rust's backup!
    let rust_rewound = rewind_task_to_message(
        &tr.repo,
        &task.id,
        RewindTaskToMessageInput {
            message_id: "msg-rust-2".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();

    let ts_undo_script = r##"
import * as fs from "node:fs";
import * as path from "node:path";
import { undoTaskRewind, readTaskPlanMarkdown, readTaskState } from "./src/core/engine.ts";

const repo = process.env.INTEROP_REPO!;
const taskId = process.env.INTEROP_TASK_ID!;
const backupId = process.env.INTEROP_RUST_BACKUP_ID!;

const undone = await undoTaskRewind(repo, taskId, backupId);
const wtPath = readTaskState(repo, taskId).worktree.path!;
if (!undone.restoredCode || !undone.restoredPlan) {
  throw new Error("TS undo of Rust backup failed flags");
}
if (fs.readFileSync(path.join(wtPath, "app.ts"), "utf8") !== "export const version = 999;\n") {
  throw new Error("TS undo of Rust backup did not restore app.ts");
}
if (readTaskPlanMarkdown(repo, taskId) !== "# Plan v2 broken\n") {
  throw new Error("TS undo of Rust backup did not restore plan.md");
}
console.log(JSON.stringify({ ok: true, rev: undone.state.revision }));
"##;

    let out2 = Command::new("bun")
        .args(["-e", ts_undo_script])
        .env("MANGOSTEEN_HUB_DIR", tr.hub.to_str().unwrap())
        .env("INTEROP_REPO", tr.repo.to_str().unwrap())
        .env("INTEROP_TASK_ID", &task.id)
        .env("INTEROP_RUST_BACKUP_ID", &rust_rewound.backup_id)
        .current_dir(&repo_root)
        .output()
        .expect("run bun interop phase 4");
    assert!(
        out2.status.success(),
        "bun phase 4 failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out2.stdout),
        String::from_utf8_lossy(&out2.stderr)
    );
    let ts_out2: Value = serde_json::from_slice(&out2.stdout).unwrap();
    assert_eq!(ts_out2["ok"], Value::Bool(true));

    // Confirm TaskDiffStats matches cleanly in Rust after TS undo.
    let final_insp = inspect_task_worktree(
        &tr.repo,
        &task.id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await
    .unwrap();
    let ts_diff_stats: TaskDiffStats =
        serde_json::from_value(ts_json["tsDiffStats"].clone()).unwrap();
    assert_eq!(final_insp.diff_stats, ts_diff_stats);

    // Ensure Rust and TS agree on `BTreeMap` overlap map emptiness when only 1 task exists.
    let overlaps =
        detect_worktree_file_overlaps(&tr.repo, DetectWorktreeFileOverlapsOptions::default())
            .await
            .unwrap();
    assert_eq!(overlaps, BTreeMap::new());
}

// ---------------------------------------------------------------------------
// 14. Legacy checkpoints (attach block vs spawn merge-base) & backup/ref pruning
// ---------------------------------------------------------------------------

#[tokio::test]
async fn test_legacy_checkpoint_baseline_guards_and_backup_pruning() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Case 1: Attach branch with legacy checkpoint (worktree_base_head == None) after baseHead advanced -> blocked!
    git(&tr.repo, &["checkout", "-b", "feat/legacy-attach"]);
    fs::write(tr.repo.join("attach.ts"), "export const a = 0;\n").unwrap();
    git(&tr.repo, &["add", "."]);
    git(&tr.repo, &["commit", "-m", "attach seed"]);
    git(&tr.repo, &["checkout", "main"]);

    let t_attach = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Legacy attach".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_attach = create_task_worktree(
        &tr.repo,
        &t_attach.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/legacy-attach".into()),
            branch_source: Some(BranchRefSource::Local),
            base_branch: Some("main".into()),
            hub_dir: Some(tr.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let attach_wt_path = PathBuf::from(wt_attach.path.as_deref().unwrap());

    let mut legacy_attach_cp = capture_task_message_checkpoint(
        &tr.repo,
        &t_attach.id,
        "msg-la",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    legacy_attach_cp.worktree_base_head = None;
    append_user_msg(
        &tr.repo,
        &t_attach.id,
        "msg-la",
        "Legacy attach turn",
        Some(legacy_attach_cp),
        None,
    )
    .await;

    // Simulate staged milestone delivery advancing branch HEAD + worktree.baseHead.
    fs::write(attach_wt_path.join("attach.ts"), "export const a = 1;\n").unwrap();
    git(&attach_wt_path, &["add", "."]);
    git(&attach_wt_path, &["commit", "-m", "milestone 1"]);
    let milestone_sha = git(&attach_wt_path, &["rev-parse", "HEAD"]);
    mutate_task(
        &tr.repo,
        &t_attach.id,
        None,
        move |mut cur, _now| async move {
            cur.worktree.base_head = Some(milestone_sha);
            Ok(TaskMutationOutput::state_only(cur))
        },
    )
    .await
    .unwrap();

    let prev = preview_task_rewind(&tr.repo, &t_attach.id, "msg-la")
        .await
        .unwrap();
    assert!(!prev.can_restore_code);
    let err = rewind_task_to_message(
        &tr.repo,
        &t_attach.id,
        RewindTaskToMessageInput {
            message_id: "msg-la".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::InvalidTransition);
    assert!(err.message.contains("未记录历史交付基线"));

    // Case 2: Spawn branch with legacy checkpoint (worktree_base_head == None) after sync recovers merge-base!
    let t_spawn = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Legacy spawn".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt_spawn = create_task_worktree(&tr.repo, &t_spawn.id, tr.worktree_opts())
        .await
        .unwrap();
    let spawn_initial_base = wt_spawn.base_head.clone().unwrap();

    let mut legacy_spawn_cp = capture_task_message_checkpoint(
        &tr.repo,
        &t_spawn.id,
        "msg-ls",
        CaptureTaskWorktreeCheckpointOptions::default(),
    )
    .await
    .unwrap();
    legacy_spawn_cp.worktree_base_head = None;
    append_user_msg(
        &tr.repo,
        &t_spawn.id,
        "msg-ls",
        "Legacy spawn turn",
        Some(legacy_spawn_cp),
        None,
    )
    .await;

    fs::write(tr.repo.join("main-adv.ts"), "export const m = 2;\n").unwrap();
    git(&tr.repo, &["add", "main-adv.ts"]);
    git(&tr.repo, &["commit", "-m", "advance main for spawn"]);
    sync_task_worktree_with_main(&tr.repo, &t_spawn.id)
        .await
        .unwrap();
    assert_ne!(
        read_task_state(&tr.repo, &t_spawn.id)
            .unwrap()
            .worktree
            .base_head
            .as_deref(),
        Some(spawn_initial_base.as_str())
    );

    let spawn_prev = preview_task_rewind(&tr.repo, &t_spawn.id, "msg-ls")
        .await
        .unwrap();
    assert!(spawn_prev.can_restore_code);
    let spawn_rw = rewind_task_to_message(
        &tr.repo,
        &t_spawn.id,
        RewindTaskToMessageInput {
            message_id: "msg-ls".into(),
            mode: TaskRewindMode::ConversationAndCode,
        },
    )
    .await
    .unwrap();
    assert!(spawn_rw.restored_code);
    assert_eq!(
        read_task_state(&tr.repo, &t_spawn.id)
            .unwrap()
            .worktree
            .base_head
            .as_deref(),
        Some(spawn_initial_base.as_str())
    );

    // Case 3: More than MAX_REWIND_BACKUPS (5) rewinds prunes stale backup files & orphaned refs.
    for i in 0..7 {
        let msg_id = format!("msg-prune-{i}");
        let cp = capture_task_message_checkpoint(
            &tr.repo,
            &t_spawn.id,
            &msg_id,
            CaptureTaskWorktreeCheckpointOptions::default(),
        )
        .await
        .unwrap();
        append_user_msg(&tr.repo, &t_spawn.id, &msg_id, "prune turn", Some(cp), None).await;
        rewind_task_to_message(
            &tr.repo,
            &t_spawn.id,
            RewindTaskToMessageInput {
                message_id: msg_id,
                mode: TaskRewindMode::ConversationAndCode,
            },
        )
        .await
        .unwrap();
    }
    let backup_dir = task_rewind_backups_dir(&tr.repo, &t_spawn.id).unwrap();
    let json_count = fs::read_dir(&backup_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
        .count();
    assert_eq!(json_count, 5);
}
