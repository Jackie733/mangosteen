//! Comprehensive integration, property (`proptest`), and live `bun` TS-vs-Rust differential
//! parity tests for Wave 4 (`task_checks`, `task_diff_preview`, `task_delivery`, and `engine`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mgs_core::code_lock::{CodeRootLockMode, CodeRootLockOwner, acquire_code_root_lock};
use mgs_core::engine::{
    self, AppendTaskMessageInput, ClaimVerifiedTaskChecksOptions, CommitTaskAttachedBranchOptions,
    CreateTaskInput, CreateTaskPrOptions, CreateTaskWorktreeOptions,
    DeliveryVerificationCheckSignal, DeliveryVerificationReviewSignal, DeliveryVerificationSignal,
    GetTaskDiffOptions, InitProjectInput, MergeTaskToMainOptions, PrWorktreeRetainReason,
    PushTaskDeliveryOptions, ResolveTaskRevisionSourceOptions, ReusableCheckResult,
    RunTaskChecksOptions, ServeTaskDiffImageOptions, SyncTaskPrStatusOptions,
    TargetBranchCheckedOutIn, TaskCheckStartInfo, UpdateProjectConfigPatch,
    build_fallback_delivery_text, claim_verified_task_checks, commit_task_attached_branch,
    commit_task_wip_checkpoint, compose_pr_body, create_task, create_task_pr, create_task_worktree,
    detect_remote_provider, get_task_diff, init_project, inspect_task_worktree,
    matches_check_path_patterns, merge_task_to_main, mutate_task, push_task_delivery_to_remote,
    read_project_meta, read_task_repo_file_preview, read_task_state, record_task_review,
    resolve_delivered_commit_candidates, resolve_task_revision_source, run_task_checks,
    serve_task_diff_image, sync_task_pr_status, sync_task_worktree_with_main, task_checks_dir,
    update_project_config,
};
use mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub;
use mgs_core::github::{GhExecResult, GitHubCommandDeps};
use mgs_core::task_store::TaskMutationOutput;
use mgs_core::task_worktree::InspectTaskWorktreeOptions;
use mgs_git::{compute_commit_content_tree_fingerprint, is_ancestor_commit};
use mgs_protocol::{
    BranchRefSource, CascadeSyncStatus, ChangedFile, CheckOutcome, CiStatus, DiffEvidenceStatus,
    GitRemoteProvider, MAX_CHECK_LOG_BYTES, MangosteenErrorCode, PrState, ProjectCheckCommand,
    ProjectChecksConfig, ProjectGitHubConfig, ReviewReport, ReviewVerdict, TaskBranchMode,
    TaskCheckResult, TaskChecksSnapshot, TaskDeliveryMode, TaskDeliveryState, TaskDiffStats,
    TaskMessageRole, TaskPrLink, TaskStatus,
};
use proptest::prelude::*;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::watch;

// ---------------------------------------------------------------------------
// Global mutex for env-mutating concurrency tests (serializes MANGOSTEEN_CHECK_CONCURRENCY)
// ---------------------------------------------------------------------------

static CHECK_ENV_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

// Minimal valid 1x1 PNG bytes.
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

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
        fs::create_dir_all(repo.join("src/core")).unwrap();
        fs::create_dir_all(repo.join("src/web")).unwrap();
        fs::create_dir_all(&hub).unwrap();

        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.name", "Tester"]);
        git(&repo, &["config", "user.email", "tester@example.com"]);
        fs::write(repo.join("README.md"), "# Demo\n").unwrap();
        fs::write(repo.join("src/core/a.ts"), "export const a = 1;\n").unwrap();
        fs::write(
            repo.join("src/web/app.tsx"),
            "export const App = () => null;\n",
        )
        .unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "init"]);

        Self {
            _root: root,
            repo,
            hub,
        }
    }

    fn wt_opts(&self) -> CreateTaskWorktreeOptions {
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
        fs::write(repo.join("app.txt"), "main\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "init main"]);
        git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&repo, &["push", "-u", "origin", "main"]);

        git(&repo, &["checkout", "-b", "release/2.x"]);
        fs::write(repo.join("rel2.txt"), "v2\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "init release 2.x"]);
        git(&repo, &["push", "-u", "origin", "release/2.x"]);

        git(&repo, &["checkout", "-b", "feat/billing", "main"]);
        fs::write(repo.join("bill.txt"), "existing-1\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "billing history 1"]);
        fs::write(repo.join("bill.txt"), "existing-1\nexisting-2\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-m", "billing history 2"]);
        git(&repo, &["push", "-u", "origin", "feat/billing"]);

        git(&repo, &["checkout", "main"]);

        Self {
            _root: root,
            repo,
            remote,
            hub,
        }
    }
}

fn workbench_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn bun_available() -> bool {
    if !workbench_root().join("src/core/engine.ts").exists() {
        return false;
    }
    Command::new("bun")
        .arg("--version")
        .output()
        .is_ok_and(|out| out.status.success())
}

fn run_bun_script(script: &str, envs: &[(&str, &str)]) -> Value {
    let mut cmd = Command::new("bun");
    cmd.arg("-e").arg(script).current_dir(workbench_root());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("failed to invoke bun");
    assert!(
        out.status.success(),
        "bun script failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(stdout.trim()).unwrap_or_else(|e| {
        panic!("failed to parse bun JSON output ({e}):\n{stdout}");
    })
}

// ===========================================================================
// 1. task_checks: glob matching, execution, failFast, timeout, abort, queue,
//    drift invalidation, log truncation, passive claiming & reuse
// ===========================================================================

#[test]
fn test_matches_check_path_patterns_basics() {
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    assert!(matches_check_path_patterns(
        &s(&["src/web/app.tsx"]),
        &s(&["src/web/**"])
    ));
    assert!(matches_check_path_patterns(
        &s(&["src/web/components/A.tsx"]),
        &s(&["src/web/**"])
    ));
    assert!(!matches_check_path_patterns(
        &s(&["src/core/engine.ts"]),
        &s(&["src/web/**", "tests/web/**"])
    ));
    assert!(matches_check_path_patterns(
        &s(&["src/server/web_assets.ts"]),
        &s(&["src/server/web_assets.ts"])
    ));
    assert!(!matches_check_path_patterns(&s(&[]), &s(&["src/web/**"])));
    assert!(matches_check_path_patterns(&s(&[]), &s(&[])));
    assert!(matches_check_path_patterns(
        &s(&["./src\\web\\index.tsx"]),
        &s(&["src/web/"])
    ));
    assert!(matches_check_path_patterns(
        &s(&["src/web/Button.tsx"]),
        &s(&["**/*.{ts,tsx}"])
    ));
    assert!(matches_check_path_patterns(
        &s(&["foo.ts"]),
        &s(&["**/*.ts"])
    ));
    assert!(!matches_check_path_patterns(
        &s(&["src/web/a.css"]),
        &s(&["**/*.{ts,tsx}"])
    ));
}

#[tokio::test]
async fn test_run_task_checks_match_paths_force_ids_and_system_message() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                commands: vec![
                    ProjectCheckCommand {
                        id: "fast".into(),
                        name: "Fast".into(),
                        command: "echo fast-ok".into(),
                        match_paths: None,
                    },
                    ProjectCheckCommand {
                        id: "ui".into(),
                        name: "UI E2E".into(),
                        command: "echo ui-ok".into(),
                        match_paths: Some(vec!["src/web/**".into()]),
                    },
                ],
                fail_fast: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("backend change".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.wt_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
    fs::write(wt_path.join("src/core/a.ts"), "export const a = 2;\n").unwrap();

    let snap1 = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            post_system_message: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(snap1.all_passed);
    assert_eq!(snap1.partial, None);
    let fast1 = snap1.results.iter().find(|r| r.check_id == "fast").unwrap();
    let ui1 = snap1.results.iter().find(|r| r.check_id == "ui").unwrap();
    assert!(fast1.passed);
    assert_eq!(fast1.skipped, None);
    assert!(ui1.passed);
    assert_eq!(ui1.skipped, Some(true));
    assert_eq!(ui1.outcome, Some(CheckOutcome::Skipped));
    assert_eq!(ui1.skip_reason.as_deref(), Some("未命中触发路径"));

    // Verify disk log files exist in task_checks_dir.
    let checks_dir = task_checks_dir(&tr.repo, &task.id).unwrap();
    assert!(checks_dir.join(format!("{}.log", fast1.id)).exists());
    assert!(checks_dir.join(format!("{}.log", ui1.id)).exists());

    // Verify system message was appended with exact summary format.
    let state_after = read_task_state(&tr.repo, &task.id).unwrap();
    let sys_msg = state_after.messages.last().unwrap();
    assert_eq!(sys_msg.role, TaskMessageRole::System);
    assert!(sys_msg.text.contains("✓ **Fast** (`echo fast-ok`)"));
    assert!(
        sys_msg
            .text
            .contains("⊘ **UI E2E** (`echo ui-ok`) · 已跳过（未命中触发路径）")
    );
    assert!(sys_msg.checks_snapshot.is_some());

    // Explicitly selecting check_ids forces execution even if paths do not match, and marks partial.
    let snap_forced = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            check_ids: Some(vec!["ui".into()]),
            post_system_message: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(snap_forced.partial, Some(true));
    assert_eq!(snap_forced.applicable_count, Some(2));
    assert_eq!(snap_forced.results[0].skipped, None);
    assert!(snap_forced.results[0].output_preview.contains("ui-ok"));

    // Touching src/web/ triggers UI check automatically.
    fs::write(
        wt_path.join("src/web/app.tsx"),
        "export const App = () => 1;\n",
    )
    .unwrap();
    let snap2 = run_task_checks(&tr.repo, &task.id, RunTaskChecksOptions::default())
        .await
        .unwrap();
    let ui2 = snap2.results.iter().find(|r| r.check_id == "ui").unwrap();
    assert_eq!(ui2.skipped, None);
    assert!(ui2.output_preview.contains("ui-ok"));
}

#[tokio::test]
async fn test_run_task_checks_concurrency_queue_timeout_abort_and_env_sanitization() {
    let _env_guard = CHECK_ENV_LOCK.lock().await;
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();

    // 1. Concurrency serialization with MANGOSTEEN_CHECK_CONCURRENCY=1
    unsafe {
        std::env::set_var("MANGOSTEEN_CHECK_CONCURRENCY", "1");
        std::env::set_var("MANGOSTEEN_AUTH_TOKEN", "super-secret-token-must-not-leak");
    }
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                commands: vec![ProjectCheckCommand {
                    id: "slow".into(),
                    name: "Slow".into(),
                    command: "sleep 0.15 && echo CI=$CI FORCE_COLOR=$FORCE_COLOR AUTH_CHECK=${MANGOSTEEN_AUTH_TOKEN:-clean}".into(),
                    match_paths: None,
                }],
                fail_fast: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let t1 = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Queue 1".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t1.id, tr.wt_opts())
        .await
        .unwrap();
    let t2 = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Queue 2".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(&tr.repo, &t2.id, tr.wt_opts())
        .await
        .unwrap();

    let phases = Arc::new(Mutex::new(Vec::<String>::new()));
    let p1 = Arc::clone(&phases);
    let p2 = Arc::clone(&phases);
    let (s1, s2) = tokio::join!(
        run_task_checks(
            &tr.repo,
            &t1.id,
            RunTaskChecksOptions {
                on_check_start: Some(Arc::new(move |info: TaskCheckStartInfo| {
                    p1.lock().unwrap().push(format!("t1:{}", info.id));
                })),
                ..Default::default()
            }
        ),
        run_task_checks(
            &tr.repo,
            &t2.id,
            RunTaskChecksOptions {
                on_check_start: Some(Arc::new(move |info: TaskCheckStartInfo| {
                    p2.lock().unwrap().push(format!("t2:{}", info.id));
                })),
                ..Default::default()
            }
        ),
    );
    unsafe {
        std::env::remove_var("MANGOSTEEN_CHECK_CONCURRENCY");
        std::env::remove_var("MANGOSTEEN_AUTH_TOKEN");
    }

    let s1 = s1.unwrap();
    let s2 = s2.unwrap();
    assert!(s1.all_passed);
    assert!(s2.all_passed);
    assert!(s1.results[0].output_preview.contains("FORCE_COLOR=0"));
    assert!(s1.results[0].output_preview.contains("AUTH_CHECK=clean"));
    assert!(
        !s1.results[0]
            .output_preview
            .contains("super-secret-token-must-not-leak")
    );
    let recorded_phases = phases.lock().unwrap().clone();
    assert!(
        recorded_phases.iter().any(|p| p.ends_with(":__queue__")),
        "expected __queue__ wait notification, got: {recorded_phases:?}"
    );

    // 2. Timeout + process tree kill
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                commands: vec![ProjectCheckCommand {
                    id: "hang".into(),
                    name: "Hang".into(),
                    command: "sh -c 'sleep 30 & wait'".into(),
                    match_paths: None,
                }],
                fail_fast: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let timed = run_task_checks(
        &tr.repo,
        &t1.id,
        RunTaskChecksOptions {
            force_fresh: true,
            timeout_ms: Some(250),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!timed.all_passed);
    assert!(timed.results[0].timed_out);
    assert_eq!(timed.results[0].outcome, Some(CheckOutcome::TimedOut));

    // 3. Mid-run abort signal
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let repo_abort = tr.repo.clone();
    let tid_abort = t1.id.clone();
    let abort_task = tokio::spawn(async move {
        run_task_checks(
            &repo_abort,
            &tid_abort,
            RunTaskChecksOptions {
                force_fresh: true,
                timeout_ms: Some(15_000),
                signal: Some(cancel_rx),
                ..Default::default()
            },
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let _ = cancel_tx.send(true);
    let aborted = abort_task.await.unwrap().unwrap();
    assert!(!aborted.all_passed);
    assert_eq!(aborted.results[0].cancelled, Some(true));
    assert_eq!(aborted.results[0].outcome, Some(CheckOutcome::Cancelled));
    assert_eq!(aborted.results[0].exit_code, None);
    assert!(aborted.results[0].output_preview.contains("已手动停止检查"));

    // 4. Bounded log truncation (> MAX_CHECK_LOG_BYTES) & preview ellipsis (> 2000 chars)
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                commands: vec![ProjectCheckCommand {
                    id: "loud".into(),
                    name: "Loud".into(),
                    command: "python3 -c 'print(\"X\" * 700000)' 2>/dev/null || head -c 600000 /dev/zero | tr '\\0' 'X'".into(),
                    match_paths: None,
                }],
                fail_fast: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let loud = run_task_checks(
        &tr.repo,
        &t1.id,
        RunTaskChecksOptions {
            force_fresh: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(loud.all_passed);
    assert!(loud.results[0].output_preview.contains("\n…\n"));
    let log_file = task_checks_dir(&tr.repo, &t1.id)
        .unwrap()
        .join(format!("{}.log", loud.results[0].id));
    let log_bytes = fs::read(&log_file).unwrap();
    assert!(log_bytes.len() <= MAX_CHECK_LOG_BYTES + 256);
}

#[tokio::test]
async fn test_claim_verified_task_checks_occ_failure_preservation_fail_fast_and_drift() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                fail_fast: Some(true),
                commands: vec![
                    ProjectCheckCommand {
                        id: "c1".into(),
                        name: "C1".into(),
                        command: "echo c1".into(),
                        match_paths: None,
                    },
                    ProjectCheckCommand {
                        id: "c2".into(),
                        name: "C2".into(),
                        command: "echo c2".into(),
                        match_paths: None,
                    },
                ],
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Checks OCC".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.wt_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
    let insp = inspect_task_worktree(
        &tr.repo,
        &task.id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await
    .unwrap();
    let tree_hash = insp.code_tree_hash.clone().unwrap();
    let base_head = read_task_state(&tr.repo, &task.id)
        .unwrap()
        .worktree
        .base_head
        .unwrap();

    // Seed prior failing c2 on the same (codeTreeHash, baseBranchHead)
    let th_clone = tree_hash.clone();
    let bh_clone = base_head.clone();
    mutate_task(&tr.repo, &task.id, None, move |mut cur, now| async move {
        cur.latest_checks = Some(TaskChecksSnapshot {
            id: "prev-fail".into(),
            ran_at: now - 1000,
            code_tree_hash: Some(th_clone),
            base_branch_head: Some(bh_clone),
            all_passed: false,
            partial: None,
            applicable_count: None,
            results: vec![TaskCheckResult {
                id: "r-c2".into(),
                check_id: "c2".into(),
                name: "C2".into(),
                command: "echo c2".into(),
                passed: false,
                outcome: Some(CheckOutcome::Failed),
                skipped: None,
                skip_reason: None,
                cancelled: None,
                reused_from_run: None,
                exit_code: Some(1),
                timed_out: false,
                duration_ms: 10,
                output_preview: "fail".into(),
                log_path: "checks/r-c2.log".into(),
                ran_at: now - 1000,
            }],
        });
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();

    // Wrong command is rejected
    let mut wrong_cmd = HashMap::new();
    wrong_cmd.insert(
        "c1".into(),
        ReusableCheckResult {
            code_tree_hash: tree_hash.clone(),
            base_branch_head: Some(base_head.clone()),
            command: Some("echo different".into()),
            duration_ms: 5,
            output: "ok".into(),
            ran_at: 1000,
        },
    );
    assert!(
        claim_verified_task_checks(
            &tr.repo,
            &task.id,
            Some(&wrong_cmd),
            ClaimVerifiedTaskChecksOptions {
                code_tree_hash: Some(tree_hash.clone()),
                base_branch_head: Some(base_head.clone()),
                ..Default::default()
            }
        )
        .await
        .unwrap()
        .is_none()
    );

    // Matching c1 claim preserves prior c2 failure -> all_passed stays false!
    let mut valid = HashMap::new();
    valid.insert(
        "c1".into(),
        ReusableCheckResult {
            code_tree_hash: tree_hash.clone(),
            base_branch_head: Some(base_head.clone()),
            command: Some("echo c1".into()),
            duration_ms: 5,
            output: "c1 verified".into(),
            ran_at: 1000,
        },
    );
    let claimed = claim_verified_task_checks(
        &tr.repo,
        &task.id,
        Some(&valid),
        ClaimVerifiedTaskChecksOptions {
            code_tree_hash: Some(tree_hash.clone()),
            base_branch_head: Some(base_head.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap()
    .expect("should claim c1");
    assert!(!claimed.all_passed);
    assert!(
        claimed
            .results
            .iter()
            .any(|r| r.check_id == "c1" && r.passed && r.reused_from_run == Some(true))
    );
    assert!(
        claimed
            .results
            .iter()
            .any(|r| r.check_id == "c2" && !r.passed)
    );

    // failFast short-circuits c2 when c1 exits non-zero
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                fail_fast: Some(true),
                commands: vec![
                    ProjectCheckCommand {
                        id: "c1".into(),
                        name: "C1".into(),
                        command: "exit 1".into(),
                        match_paths: None,
                    },
                    ProjectCheckCommand {
                        id: "c2".into(),
                        name: "C2".into(),
                        command: "echo should-skip > skipped-marker.txt".into(),
                        match_paths: None,
                    },
                ],
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let ff_snap = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            force_fresh: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!ff_snap.all_passed);
    let c2_res = ff_snap.results.iter().find(|r| r.check_id == "c2").unwrap();
    assert_eq!(c2_res.outcome, Some(CheckOutcome::Skipped));
    assert_eq!(c2_res.skipped, Some(true));
    assert!(!wt_path.join("skipped-marker.txt").exists());

    // Mid-run working tree drift nulls out code_tree_hash
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                fail_fast: Some(false),
                commands: vec![ProjectCheckCommand {
                    id: "c1".into(),
                    name: "C1".into(),
                    command: "echo drifted > drift.txt".into(),
                    match_paths: None,
                }],
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let drift_snap = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            force_fresh: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(drift_snap.all_passed);
    assert_eq!(drift_snap.code_tree_hash, None);

    // Reuse from caller `reusable_results` succeeds without executing command,
    // and re-running on an already full-green snapshot forces fresh execution!
    let marker = wt_path.join("fresh-ran.txt");
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                fail_fast: Some(false),
                commands: vec![ProjectCheckCommand {
                    id: "c1".into(),
                    name: "C1".into(),
                    command: "echo ran-fresh > /dev/null && echo ok-fresh".into(),
                    match_paths: None,
                }],
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cur_insp = inspect_task_worktree(
        &tr.repo,
        &task.id,
        InspectTaskWorktreeOptions {
            sync_index: false,
            fresh: true,
        },
    )
    .await
    .unwrap();
    let cur_tree = cur_insp.code_tree_hash.clone().unwrap();
    let cur_base = cur_insp.current_base_branch_head.clone();
    let mut reuse_map = HashMap::new();
    reuse_map.insert(
        "c1".into(),
        ReusableCheckResult {
            code_tree_hash: cur_tree.clone(),
            base_branch_head: cur_base.clone(),
            command: Some("echo ran-fresh > /dev/null && echo ok-fresh".into()),
            duration_ms: 42,
            output: "reused-output".into(),
            ran_at: 2000,
        },
    );
    let reused_snap = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            reusable_results: Some(reuse_map),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(reused_snap.all_passed);
    assert_eq!(reused_snap.results[0].reused_from_run, Some(true));
    assert!(
        reused_snap.results[0]
            .output_preview
            .contains("reused-output")
    );
    assert!(!marker.exists());

    // Now that latest_checks is a full green snapshot on the same tree, calling run_task_checks
    // without reusable_results performs a real fresh run (reused_from_run is None).
    let fresh_snap = run_task_checks(&tr.repo, &task.id, RunTaskChecksOptions::default())
        .await
        .unwrap();
    assert!(fresh_snap.all_passed);
    assert_eq!(fresh_snap.results[0].reused_from_run, None);
    assert!(fresh_snap.results[0].output_preview.contains("ok-fresh"));
}

// ===========================================================================
// 2. task_diff_preview: remote provider, revision source, diff, preview, image
// ===========================================================================

#[tokio::test]
async fn test_detect_remote_provider_and_general_workspace_guards() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    let meta = read_project_meta(&tr.repo).unwrap();
    let none = detect_remote_provider(&tr.repo, &meta).await;
    assert_eq!(none.provider, None);
    assert_eq!(none.repo, None);

    git(
        &tr.repo,
        &["remote", "add", "origin", "git@github.com:acme/widget.git"],
    );
    let ssh = detect_remote_provider(&tr.repo, &meta).await;
    assert_eq!(ssh.provider, Some(GitRemoteProvider::Github));
    assert_eq!(ssh.repo.as_deref(), Some("acme/widget"));

    // Explicit projectMeta.github.repo takes precedence
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            github: Some(Some(ProjectGitHubConfig {
                repo: Some("override/repo".into()),
                default_base_branch: None,
            })),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let meta2 = read_project_meta(&tr.repo).unwrap();
    let overridden = detect_remote_provider(&tr.repo, &meta2).await;
    assert_eq!(overridden.provider, Some(GitRemoteProvider::Github));
    assert_eq!(overridden.repo.as_deref(), Some("override/repo"));

    // General workspace behavior for checks, diff, preview, image
    let gw = ensure_general_workspace_initialized_sync_in_hub(&tr.hub).unwrap();
    let gtask = create_task(
        &gw.root,
        CreateTaskInput {
            title: Some("General chat".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let gdiff = get_task_diff(&gw.root, &gtask.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    assert!(!gdiff.is_worktree);
    assert_eq!(
        gdiff.observation.diff_status,
        DiffEvidenceStatus::Unavailable
    );
    assert!(
        gdiff
            .observation
            .diff_reason
            .as_deref()
            .unwrap_or("")
            .contains("通用会话")
    );
    assert_eq!(
        run_task_checks(&gw.root, &gtask.id, RunTaskChecksOptions::default())
            .await
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        read_task_repo_file_preview(&gw.root, &gtask.id, "README.md")
            .await
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        serve_task_diff_image(
            &gw.root,
            &gtask.id,
            "img.png",
            ServeTaskDiffImageOptions::default()
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );
}

#[tokio::test]
async fn test_repo_file_preview_and_diff_image_live_and_delivered_commit() {
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    let outside_dir = TempDir::new().unwrap();
    let outside_secret = outside_dir.path().join("secret.txt");
    fs::write(&outside_secret, "TOP_SECRET\n").unwrap();

    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("Preview & Image".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.wt_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());

    // Write large text (> 512 KiB), binary, PNG image, and an escaping symlink
    let big = "A".repeat(600 * 1024);
    fs::write(wt_path.join("big.txt"), &big).unwrap();
    fs::write(wt_path.join("sample.bin"), [1u8, 2, 0, 3, 4]).unwrap();
    fs::create_dir_all(wt_path.join("assets")).unwrap();
    fs::write(wt_path.join("assets/logo.png"), TINY_PNG).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_secret, wt_path.join("escape.txt")).unwrap();

    // Symlink escape and path traversal blocked
    #[cfg(unix)]
    assert!(
        read_task_repo_file_preview(&tr.repo, &task.id, "escape.txt")
            .await
            .is_err()
    );
    for hostile in [
        "../outside.txt",
        ".git/config",
        "/etc/passwd",
        "a/../../outside.txt",
        "bad\0path.txt",
    ] {
        assert!(
            read_task_repo_file_preview(&tr.repo, &task.id, hostile)
                .await
                .is_err(),
            "hostile path {hostile} should fail"
        );
    }

    // Live binary & truncated large file preview
    let bin_prev = read_task_repo_file_preview(&tr.repo, &task.id, "sample.bin")
        .await
        .unwrap();
    assert!(bin_prev.binary);
    assert!(bin_prev.content.is_empty());

    let big_prev = read_task_repo_file_preview(&tr.repo, &task.id, "big.txt")
        .await
        .unwrap();
    assert!(big_prev.truncated);
    assert_eq!(big_prev.size_bytes, (600 * 1024) as u64);
    assert_eq!(big_prev.content.len(), 512 * 1024);

    // Basename fallback finds unique `app.tsx`
    let base_prev = read_task_repo_file_preview(&tr.repo, &task.id, "app.tsx")
        .await
        .unwrap();
    assert_eq!(base_prev.path, "src/web/app.tsx");

    // Live image serving
    let live_img = serve_task_diff_image(
        &tr.repo,
        &task.id,
        "assets/logo.png",
        ServeTaskDiffImageOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(live_img.mime_type, "image/png");
    assert_eq!(live_img.bytes, TINY_PNG);

    // Remove symlink before merge so clean commit lands in main
    #[cfg(unix)]
    fs::remove_file(wt_path.join("escape.txt")).unwrap();

    let merged = merge_task_to_main(
        &tr.repo,
        &task.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: add assets and big file".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(merged.delivery.commit_hash.is_some());

    // After delivery + cleanup, revision source switches to historical Commit
    let rev = resolve_task_revision_source(
        &tr.repo,
        &task.id,
        ResolveTaskRevisionSourceOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(rev.kind_str(), "commit");

    // Historical diff, streamed >512 KiB file preview, and committed image all work after worktree deletion!
    let hist_diff = get_task_diff(&tr.repo, &task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    assert!(!hist_diff.is_worktree);
    assert!(
        hist_diff
            .observation
            .files
            .iter()
            .any(|f| f.path == "assets/logo.png")
    );

    let commit_big = read_task_repo_file_preview(&tr.repo, &task.id, "big.txt")
        .await
        .unwrap();
    assert!(commit_big.truncated);
    assert_eq!(commit_big.size_bytes, (600 * 1024) as u64);
    assert_eq!(commit_big.content.len(), 512 * 1024);

    let commit_img = serve_task_diff_image(
        &tr.repo,
        &task.id,
        "assets/logo.png",
        ServeTaskDiffImageOptions { download: true },
    )
    .await
    .unwrap();
    assert_eq!(commit_img.bytes, TINY_PNG);
    assert!(
        commit_img
            .headers
            .get("Content-Disposition")
            .unwrap()
            .starts_with("attachment;")
    );
}

// ===========================================================================
// 3. task_delivery: 3-state merge, attach commit, push pin, PR create & sync
// ===========================================================================

#[tokio::test]
async fn test_merge_unchecked_out_branch_while_main_is_dirty_and_cascade_ff() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    // Create a clean sibling task on release/2.x to test cascade fast-forward
    let sibling = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Clean sibling on rel2".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let sibling_wt = create_task_worktree(
        &mb.repo,
        &sibling.id,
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

    // Make main DIRTY with uncommitted edits
    fs::write(mb.repo.join("app.txt"), "dirty main edit\n").unwrap();

    let task = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Fix release 2.x bug".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(
        &mb.repo,
        &task.id,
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
    fs::write(
        Path::new(wt.path.as_deref().unwrap()).join("fix.txt"),
        "fixed\n",
    )
    .unwrap();

    let diff = get_task_diff(&mb.repo, &task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    assert_eq!(diff.main_dirty, Some(true));
    assert_eq!(
        diff.target_branch_checked_out_in,
        Some(TargetBranchCheckedOutIn::None)
    );
    assert_eq!(diff.target_worktree_dirty, Some(false));

    let res = merge_task_to_main(
        &mb.repo,
        &task.id,
        MergeTaskToMainOptions {
            commit_message: Some("fix: release 2.x bug".into()),
            push: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(res.delivery.mode, TaskDeliveryMode::LocalMerge);
    assert_eq!(res.delivery.target_branch.as_deref(), Some("release/2.x"));
    assert_eq!(res.delivery.pushed_to_remote, Some(true));
    assert_eq!(
        git(&mb.repo, &["rev-parse", "refs/heads/release/2.x"]),
        res.delivery.commit_hash.as_deref().unwrap()
    );
    // Main checkout remained on main and preserved dirty edit!
    assert_eq!(
        git(&mb.repo, &["rev-parse", "--abbrev-ref", "HEAD"]),
        "main"
    );
    assert_eq!(
        fs::read_to_string(mb.repo.join("app.txt")).unwrap(),
        "dirty main edit\n"
    );

    // Sibling clean worktree was cascade fast-forwarded!
    let sib_res = res
        .cascade_results
        .iter()
        .find(|r| r.task_id == sibling.id)
        .expect("sibling cascade entry");
    assert_eq!(sib_res.status, CascadeSyncStatus::Synced);
    assert_eq!(
        git(
            Path::new(sibling_wt.path.as_deref().unwrap()),
            &["rev-parse", "HEAD"]
        ),
        res.delivery.commit_hash.as_deref().unwrap()
    );
}

#[tokio::test]
async fn test_merge_conflict_preserves_branch_and_3way_merge_updates_code_tree_hash() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    // 1. Conflict leaves task branch untouched (not squashed)
    let conflict_task = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Conflict test".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cwt = create_task_worktree(
        &mb.repo,
        &conflict_task.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cwt_path = PathBuf::from(cwt.path.as_deref().unwrap());
    fs::write(cwt_path.join("app.txt"), "task-1\n").unwrap();
    git(&cwt_path, &["add", "app.txt"]);
    git(
        &cwt_path,
        &["commit", "-m", &format!("wip({}): 1", conflict_task.id)],
    );
    fs::write(cwt_path.join("app.txt"), "task-2\n").unwrap();
    git(&cwt_path, &["add", "app.txt"]);
    git(
        &cwt_path,
        &["commit", "-m", &format!("wip({}): 2", conflict_task.id)],
    );
    let head_before = git(&cwt_path, &["rev-parse", "HEAD"]);

    fs::write(mb.repo.join("app.txt"), "main-conflict\n").unwrap();
    git(&mb.repo, &["add", "app.txt"]);
    git(&mb.repo, &["commit", "-m", "main conflict"]);

    let err = merge_task_to_main(
        &mb.repo,
        &conflict_task.id,
        MergeTaskToMainOptions {
            commit_message: Some("merge".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::Conflict);
    assert!(err.message.contains("存在冲突"));
    assert_eq!(git(&cwt_path, &["rev-parse", "HEAD"]), head_before);

    // 2. Stale unpruned worktree does not bypass dirty main protection
    let stale_wt = mb._root.path().join("stale-wt");
    git(
        &mb.repo,
        &[
            "worktree",
            "add",
            "-b",
            "temp/stale",
            stale_wt.to_str().unwrap(),
            "main",
        ],
    );
    fs::remove_dir_all(&stale_wt).unwrap();

    let clean_task = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Diverged 3-way merge".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt2 = create_task_worktree(
        &mb.repo,
        &clean_task.id,
        CreateTaskWorktreeOptions {
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt2_path = PathBuf::from(wt2.path.as_deref().unwrap());
    fs::write(wt2_path.join("task-only.ts"), "export const x = 1;\n").unwrap();
    commit_task_wip_checkpoint(&mb.repo, &clean_task.id, "task edit", Default::default())
        .await
        .unwrap();

    let pre_diff = get_task_diff(&mb.repo, &clean_task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    let pre_hash = pre_diff.observation.fingerprint.clone().unwrap();
    record_task_review(
        &mb.repo,
        &clean_task.id,
        ReviewReport {
            id: "rev-pre".into(),
            reviewer_harness: "codex".into(),
            reviewer_model: "gpt-5".into(),
            verdict: ReviewVerdict::Pass,
            summary: "ok".into(),
            markdown: "ok".into(),
            verification_note: None,
            findings: Some(vec![]),
            verified_checks: None,
            reviewed_code_tree_hash: Some(pre_hash.clone()),
            reviewed_base_branch_head: None,
            reviewed_commit: None,
            reviewer_session_id: None,
            reviewed_at: 1000,
            evidence: None,
        },
    )
    .await
    .unwrap();

    // Dirty main blocks merge
    fs::write(mb.repo.join("app.txt"), "dirty main\n").unwrap();
    let dirty_err = merge_task_to_main(
        &mb.repo,
        &clean_task.id,
        MergeTaskToMainOptions {
            commit_message: Some("blocked".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(dirty_err.code, MangosteenErrorCode::Conflict);
    assert!(dirty_err.message.contains("未提交改动"));

    // Clean main and advance with independent file for real 3-way merge
    git(&mb.repo, &["checkout", "--", "app.txt"]);
    fs::write(mb.repo.join("main-only.ts"), "export const m = 2;\n").unwrap();
    git(&mb.repo, &["add", "main-only.ts"]);
    git(&mb.repo, &["commit", "-m", "main independent"]);

    let merged = merge_task_to_main(
        &mb.repo,
        &clean_task.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: 3-way merge".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(merged.delivery.code_tree_hash.is_some());
    assert_ne!(
        merged.delivery.code_tree_hash.as_deref(),
        Some(pre_hash.as_str())
    );
}

#[tokio::test]
async fn test_attach_branch_commit_milestones_sync_squash_manual_merge_gpg_and_push_pin() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();

    // 1. Standard attach commit preserves prior history & pushes non-force
    let prior_tip = git(&mb.repo, &["rev-parse", "refs/heads/feat/billing"]);
    let t1 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Add invoice export".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt1 = create_task_worktree(
        &mb.repo,
        &t1.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/billing".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt1_path = PathBuf::from(wt1.path.as_deref().unwrap());
    fs::write(wt1_path.join("invoice.txt"), "draft 1\n").unwrap();
    git(&wt1_path, &["add", "-A"]);
    git(
        &wt1_path,
        &["commit", "-m", &format!("wip({}): turn 1", t1.id)],
    );
    fs::write(wt1_path.join("invoice.txt"), "final invoice\n").unwrap();

    let d1 = commit_task_attached_branch(
        &mb.repo,
        &t1.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat(billing): add invoice export".into()),
            push: true,
            release_local_worktree: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(d1.delivery.mode, TaskDeliveryMode::BranchCommit);
    assert_eq!(d1.delivery.pushed_to_remote, Some(true));
    assert!(!wt1_path.exists());
    assert_eq!(
        git(&mb.repo, &["rev-parse", "refs/heads/feat/billing^"]),
        prior_tip
    );
    assert_eq!(
        git(&mb.repo, &["rev-parse", "refs/remotes/origin/feat/billing"]),
        d1.delivery.commit_hash.as_deref().unwrap()
    );

    // 2. Staged milestones + push pinning
    git(&mb.repo, &["checkout", "-b", "feat/milestones"]);
    fs::write(mb.repo.join("base.txt"), "seed\n").unwrap();
    git(&mb.repo, &["add", "."]);
    git(&mb.repo, &["commit", "-m", "feat: seed"]);
    git(&mb.repo, &["push", "-u", "origin", "feat/milestones"]);
    git(&mb.repo, &["checkout", "main"]);

    let t2 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Milestones".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt2 = create_task_worktree(
        &mb.repo,
        &t2.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/milestones".into()),
            branch_source: Some(BranchRefSource::Local),
            base_branch: Some("main".into()),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt2_path = PathBuf::from(wt2.path.as_deref().unwrap());

    fs::write(wt2_path.join("m1.txt"), "m1\n").unwrap();
    let m1 = commit_task_attached_branch(
        &mb.repo,
        &t2.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: milestone 1".into()),
            release_local_worktree: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let m1_hash = m1.delivery.commit_hash.clone().unwrap();
    assert_eq!(
        read_task_state(&mb.repo, &t2.id)
            .unwrap()
            .worktree
            .base_head
            .as_deref(),
        Some(m1_hash.as_str())
    );
    assert_eq!(
        m1.delivery.code_tree_hash,
        compute_commit_content_tree_fingerprint(&mb.repo, &m1_hash)
            .await
            .unwrap()
    );

    // Wrong expectedCommitHash rejected
    let stale_push = push_task_delivery_to_remote(
        &mb.repo,
        &t2.id,
        PushTaskDeliveryOptions {
            expected_commit_hash: Some("0".repeat(40)),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(stale_push.code, MangosteenErrorCode::RevisionConflict);

    // Valid push succeeds
    let pushed = push_task_delivery_to_remote(
        &mb.repo,
        &t2.id,
        PushTaskDeliveryOptions {
            expected_commit_hash: Some(m1_hash.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(pushed.delivery.pushed_to_remote, Some(true));
    assert_eq!(
        git(&mb.remote, &["rev-parse", "refs/heads/feat/milestones"]),
        m1_hash
    );

    // Milestone 2 preserves milestone 1; extra WIP blocks stale push retry
    fs::write(wt2_path.join("m2.txt"), "m2\n").unwrap();
    let m2 = commit_task_attached_branch(
        &mb.repo,
        &t2.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: milestone 2".into()),
            release_local_worktree: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let m2_hash = m2.delivery.commit_hash.clone().unwrap();
    assert!(is_ancestor_commit(&mb.repo, &m1_hash, &m2_hash).await);

    fs::write(wt2_path.join("wip.txt"), "unfinished\n").unwrap();
    commit_task_wip_checkpoint(&mb.repo, &t2.id, "unfinished", Default::default())
        .await
        .unwrap();
    let blocked_push = push_task_delivery_to_remote(
        &mb.repo,
        &t2.id,
        PushTaskDeliveryOptions {
            expected_commit_hash: Some(m2_hash),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(blocked_push.code, MangosteenErrorCode::RevisionConflict);
    assert!(blocked_push.message.contains("已包含后续新提交"));

    // 3. Attach sync-history squash collapses wip+sync while preserving merge ancestry
    git(&mb.repo, &["checkout", "-b", "feat/sync-attach"]);
    fs::write(mb.repo.join("seed.txt"), "v0\n").unwrap();
    git(&mb.repo, &["add", "."]);
    git(&mb.repo, &["commit", "-m", "feat: attach seed"]);
    let floor_head = git(&mb.repo, &["rev-parse", "HEAD"]);
    git(&mb.repo, &["checkout", "main"]);

    let t3 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Sync attach".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt3 = create_task_worktree(
        &mb.repo,
        &t3.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/sync-attach".into()),
            branch_source: Some(BranchRefSource::Local),
            base_branch: Some("main".into()),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt3_path = PathBuf::from(wt3.path.as_deref().unwrap());
    fs::write(wt3_path.join("part1.txt"), "one\n").unwrap();
    commit_task_wip_checkpoint(&mb.repo, &t3.id, "part 1", Default::default())
        .await
        .unwrap();

    fs::write(mb.repo.join("main-update.txt"), "from main\n").unwrap();
    git(&mb.repo, &["add", "main-update.txt"]);
    git(&mb.repo, &["commit", "-m", "chore: advance main"]);
    let main_head = git(&mb.repo, &["rev-parse", "refs/heads/main"]);

    let sync_res = sync_task_worktree_with_main(&mb.repo, &t3.id)
        .await
        .unwrap();
    assert!(sync_res.synced);

    fs::write(wt3_path.join("part2.txt"), "two\n").unwrap();

    // First verify GPG failure aborts cleanly and preserves worktree
    git(&wt3_path, &["config", "commit.gpgSign", "true"]);
    git(&wt3_path, &["config", "gpg.program", "/bin/false"]);
    let gpg_err = commit_task_attached_branch(
        &mb.repo,
        &t3.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: gpg fail".into()),
            release_local_worktree: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(gpg_err.code, MangosteenErrorCode::ExecutionFailed);
    assert!(wt3_path.exists());

    // Disable GPG failure and verify pinned branch check rejects unrelated branch at same tip
    git(&wt3_path, &["config", "commit.gpgSign", "false"]);
    commit_task_wip_checkpoint(&mb.repo, &t3.id, "part 2", Default::default())
        .await
        .unwrap();
    git(&wt3_path, &["checkout", "-b", "feat/unrelated-same-tip"]);
    let pin_err = commit_task_attached_branch(
        &mb.repo,
        &t3.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: must not rewrite".into()),
            release_local_worktree: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(pin_err.code, MangosteenErrorCode::Conflict);
    assert!(
        pin_err
            .message
            .contains("与任务分支 feat/sync-attach 不一致")
    );

    // Switch back to feat/sync-attach and deliver cleanly
    git(&wt3_path, &["checkout", "feat/sync-attach"]);
    let d3 = commit_task_attached_branch(
        &mb.repo,
        &t3.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: clean combined attach delivery".into()),
            release_local_worktree: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(d3.delivery.commit_hash.is_some());
    assert_eq!(
        git(&mb.repo, &["log", "-1", "--format=%s", "feat/sync-attach"]),
        "feat: clean combined attach delivery"
    );
    let parents_line = git(
        &mb.repo,
        &["rev-list", "--parents", "-n", "1", "feat/sync-attach"],
    );
    let parents: Vec<&str> = parents_line.split_whitespace().skip(1).collect();
    assert_eq!(parents, vec![floor_head.as_str(), main_head.as_str()]);

    // 4. Manual user merge commit is preserved intact (only trailing wip commits squashed)
    git(&mb.repo, &["checkout", "-b", "feat/manual-merge"]);
    fs::write(mb.repo.join("mm-seed.txt"), "v0\n").unwrap();
    git(&mb.repo, &["add", "."]);
    git(&mb.repo, &["commit", "-m", "feat: mm seed"]);
    git(&mb.repo, &["checkout", "main"]);

    git(&mb.repo, &["checkout", "-b", "feat/side-upstream"]);
    fs::write(mb.repo.join("side.txt"), "side\n").unwrap();
    git(&mb.repo, &["add", "."]);
    git(&mb.repo, &["commit", "-m", "feat: side commit"]);
    git(&mb.repo, &["checkout", "main"]);

    let t4 = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Manual merge preserve".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt4 = create_task_worktree(
        &mb.repo,
        &t4.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("feat/manual-merge".into()),
            branch_source: Some(BranchRefSource::Local),
            base_branch: Some("main".into()),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt4_path = PathBuf::from(wt4.path.as_deref().unwrap());
    git(
        &wt4_path,
        &[
            "merge",
            "--no-ff",
            "-m",
            "Merge feat/side-upstream manually",
            "feat/side-upstream",
        ],
    );
    let manual_merge_hash = git(&wt4_path, &["rev-parse", "HEAD"]);
    fs::write(wt4_path.join("after-merge.txt"), "after\n").unwrap();
    commit_task_wip_checkpoint(&mb.repo, &t4.id, "after manual", Default::default())
        .await
        .unwrap();

    let d4 = commit_task_attached_branch(
        &mb.repo,
        &t4.id,
        CommitTaskAttachedBranchOptions {
            commit_message: Some("feat: trailing work after manual merge".into()),
            release_local_worktree: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(d4.delivery.commit_hash.is_some());
    assert_eq!(
        git(&mb.repo, &["log", "-1", "--format=%s", "feat/manual-merge"]),
        "feat: trailing work after manual merge"
    );
    assert_eq!(
        git(&mb.repo, &["rev-parse", "feat/manual-merge^1"]),
        manual_merge_hash
    );

    // 5. State C merge: target branch checked out in another worktree (blocks busy/dirty, succeeds clean)
    let occupant = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Occupant on rel2".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let occ_wt = create_task_worktree(
        &mb.repo,
        &occupant.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Attach),
            branch: Some("release/2.x".into()),
            branch_source: Some(BranchRefSource::Local),
            hub_dir: Some(mb.hub.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let occ_wt_path = PathBuf::from(occ_wt.path.as_deref().unwrap());

    let merger = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("State C merger".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let m_wt = create_task_worktree(
        &mb.repo,
        &merger.id,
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
    fs::write(
        Path::new(m_wt.path.as_deref().unwrap()).join("state-c.txt"),
        "state c\n",
    )
    .unwrap();

    // Diff reports target_branch_checked_out_in == OtherWorktree
    let state_c_diff = get_task_diff(&mb.repo, &merger.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    assert_eq!(
        state_c_diff.target_branch_checked_out_in,
        Some(TargetBranchCheckedOutIn::OtherWorktree)
    );

    // Active occupant blocks State C merge
    let mut active_ids = HashSet::new();
    active_ids.insert(occupant.id.clone());
    let busy_c_err = merge_task_to_main(
        &mb.repo,
        &merger.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: state C".into()),
            active_task_ids: Some(active_ids),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(busy_c_err.code, MangosteenErrorCode::Conflict);
    assert!(busy_c_err.message.contains("正在被运行中的任务"));

    // Dirty occupant blocks State C merge
    fs::write(occ_wt_path.join("occ-dirty.txt"), "dirty\n").unwrap();
    let dirty_c_err = merge_task_to_main(
        &mb.repo,
        &merger.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: state C".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(dirty_c_err.code, MangosteenErrorCode::Conflict);
    assert!(dirty_c_err.message.contains("存在未提交改动"));

    // Clean idle occupant allows State C merge!
    fs::remove_file(occ_wt_path.join("occ-dirty.txt")).unwrap();
    let ok_c = merge_task_to_main(
        &mb.repo,
        &merger.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: state C merged".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(ok_c.delivery.target_branch.as_deref(), Some("release/2.x"));
    assert!(occ_wt_path.join("state-c.txt").exists());
}

#[tokio::test]
async fn test_create_task_pr_and_sync_task_pr_status_fail_closed_matrix() {
    let mb = MultiBranchRepo::new();
    init_project(&mb.repo, InitProjectInput::default())
        .await
        .unwrap();
    update_project_config(
        &mb.repo,
        UpdateProjectConfigPatch {
            github: Some(Some(ProjectGitHubConfig {
                repo: Some("owner/demo".into()),
                default_base_branch: Some("main".into()),
            })),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // 1. create_task_pr prioritizes task worktree.base_branch over github.default_base_branch
    let pr_task = create_task(
        &mb.repo,
        CreateTaskInput {
            title: Some("Release 2 PR".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let pr_wt = create_task_worktree(
        &mb.repo,
        &pr_task.id,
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
    fs::write(
        Path::new(pr_wt.path.as_deref().unwrap()).join("pr-change.txt"),
        "hello\n",
    )
    .unwrap();

    let captured_base = Arc::new(Mutex::new(String::new()));
    let captured_base_inner = Arc::clone(&captured_base);
    let which_gh = || Some("/usr/bin/gh".to_string());
    let run_gh = move |_bin: &str, args: Vec<String>, _opts: mgs_core::github::GhExecOptions| {
        let cb = Arc::clone(&captured_base_inner);
        Box::pin(async move {
            if args.first().map(String::as_str) == Some("pr")
                && args.get(1).map(String::as_str) == Some("list")
            {
                return Ok(GhExecResult {
                    code: 0,
                    stdout: "[]".into(),
                    stderr: String::new(),
                });
            }
            if args.first().map(String::as_str) == Some("pr")
                && args.get(1).map(String::as_str) == Some("create")
            {
                if let Some(idx) = args.iter().position(|a| a == "--base")
                    && let Some(val) = args.get(idx + 1)
                {
                    *cb.lock().unwrap() = val.clone();
                }
                return Ok(GhExecResult {
                    code: 0,
                    stdout: "https://github.com/owner/demo/pull/42\n".into(),
                    stderr: String::new(),
                });
            }
            Ok(GhExecResult {
                code: 0,
                stdout: String::new(),
                stderr: String::new(),
            })
        }) as mgs_core::github::RunGhFuture
    };
    let deps = GitHubCommandDeps {
        which_gh: Some(&which_gh),
        run_gh: Some(&run_gh),
    };

    let created = create_task_pr(
        &mb.repo,
        &pr_task.id,
        CreateTaskPrOptions {
            commit_message: Some("feat: release 2 change".into()),
            github_deps: Some(&deps),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(captured_base.lock().unwrap().as_str(), "release/2.x");
    assert_eq!(created.pr.base_branch, "release/2.x");
    assert_eq!(created.pr.number, 42);
    assert_eq!(created.delivery.mode, TaskDeliveryMode::Pr);

    // 2. Fail-closed sync_task_pr_status matrix: dirty, diverged, busy, locked, clean + legacy CI attention clear
    for scenario in ["dirty", "diverged", "busy", "locked", "clean"] {
        let task = create_task(
            &mb.repo,
            CreateTaskInput {
                title: Some(format!("Sync {scenario}")),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let wt = create_task_worktree(
            &mb.repo,
            &task.id,
            CreateTaskWorktreeOptions {
                hub_dir: Some(mb.hub.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
        let wt_branch = wt.branch.clone().unwrap();

        fs::write(wt_path.join("feat.txt"), "hello\n").unwrap();
        git(&wt_path, &["add", "feat.txt"]);
        git(&wt_path, &["commit", "-m", "feat"]);
        let delivered_sha = git(&wt_path, &["rev-parse", "HEAD"]);

        let sha_c = delivered_sha.clone();
        let br_c = wt_branch.clone();
        mutate_task(&mb.repo, &task.id, None, move |mut cur, now| async move {
            cur.attention_reason = Some("PR #99 远端 CI 失败: unit-tests".into());
            cur.delivery = Some(TaskDeliveryState {
                delivered_at: now,
                mode: TaskDeliveryMode::Pr,
                commit_hash: Some(sha_c),
                short_hash: None,
                commit_message: None,
                target_branch: Some("main".into()),
                files_count: Some(1),
                code_tree_hash: None,
                pushed_to_remote: None,
                push_remote: None,
                pushed_at: None,
                push_error: None,
                pr: Some(TaskPrLink {
                    provider: GitRemoteProvider::Github,
                    repo: "owner/demo".into(),
                    number: 99,
                    provider_id: None,
                    url: "https://github.com/owner/demo/pull/99".into(),
                    title: "PR 99".into(),
                    head_branch: br_c,
                    base_branch: "main".into(),
                    state: PrState::Open,
                    merged_at: None,
                    merge_commit: None,
                    head_ref_oid: None,
                    ci_status: Some(CiStatus::Failure),
                    ci_failed_names: Some(vec!["unit-tests".into()]),
                    last_synced_at: now,
                }),
            });
            Ok(TaskMutationOutput::state_only(cur))
        })
        .await
        .unwrap();

        if scenario == "dirty" {
            fs::write(wt_path.join("unsaved.txt"), "dirty\n").unwrap();
        } else if scenario == "diverged" {
            fs::write(wt_path.join("extra.txt"), "extra\n").unwrap();
            git(&wt_path, &["add", "extra.txt"]);
            git(&wt_path, &["commit", "-m", "post-delivery"]);
        }

        let view_json = json!({
            "number": 99,
            "url": "https://github.com/owner/demo/pull/99",
            "state": "MERGED",
            "headRefName": wt_branch,
            "baseRefName": "main",
            "mergeCommit": { "oid": delivered_sha }
        })
        .to_string();
        let run_gh_sync =
            move |_bin: &str, _args: Vec<String>, _opts: mgs_core::github::GhExecOptions| {
                let body = view_json.clone();
                Box::pin(async move {
                    Ok(GhExecResult {
                        code: 0,
                        stdout: body,
                        stderr: String::new(),
                    })
                }) as mgs_core::github::RunGhFuture
            };
        let sync_deps = GitHubCommandDeps {
            which_gh: Some(&which_gh),
            run_gh: Some(&run_gh_sync),
        };

        let lock_invoked = Arc::new(AtomicUsize::new(0));
        let lock_invoked_cb = Arc::clone(&lock_invoked);
        let cleanup_lock: mgs_core::task_delivery::WithCleanupLockFn =
            Arc::new(move |fut: mgs_core::task_delivery::BoxCleanupFuture| {
                lock_invoked_cb.fetch_add(1, Ordering::SeqCst);
                fut
            });

        let mut lease = if scenario == "locked" {
            Some(
                acquire_code_root_lock(
                    &wt_path,
                    CodeRootLockMode::Write,
                    CodeRootLockOwner {
                        kind: "test-holder".into(),
                        task_id: Some(task.id.clone()),
                        run_id: None,
                    },
                    None,
                )
                .unwrap(),
            )
        } else {
            None
        };

        let res = sync_task_pr_status(
            &mb.repo,
            &task.id,
            SyncTaskPrStatusOptions {
                github_deps: Some(&sync_deps),
                is_task_busy: scenario == "busy",
                with_cleanup_lock: Some(cleanup_lock),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        if let Some(ref mut l) = lease {
            l.release();
        }

        assert!(res.merged);
        assert!(res.pr_changed);
        assert_eq!(lock_invoked.load(Ordering::SeqCst), 1);

        if scenario == "clean" {
            assert!(res.cleaned_worktree);
            assert_eq!(res.retained_worktree, None);
            assert!(!wt_path.exists());
            assert_eq!(
                read_task_state(&mb.repo, &task.id).unwrap().status,
                TaskStatus::Closed
            );
        } else {
            assert!(!res.cleaned_worktree);
            assert_eq!(res.retained_worktree, Some(true));
            assert!(wt_path.exists());
            assert_eq!(res.attention_cleared, Some(true));
            let expected_reason = match scenario {
                "busy" => PrWorktreeRetainReason::TaskBusy,
                "locked" => PrWorktreeRetainReason::WorktreeLocked,
                _ => PrWorktreeRetainReason::DirtyOrDiverged,
            };
            assert_eq!(res.retain_reason, Some(expected_reason));
            let after_state = read_task_state(&mb.repo, &task.id).unwrap();
            assert_eq!(after_state.status, TaskStatus::Open);
            assert_eq!(after_state.attention_reason, None);
            assert!(
                after_state
                    .messages
                    .last()
                    .unwrap()
                    .text
                    .contains("远端 PR #99 已合并")
            );
            if scenario == "dirty" {
                // force_discard_worktree=true refuses when busy, then cleans when idle
                let busy_force_err = sync_task_pr_status(
                    &mb.repo,
                    &task.id,
                    SyncTaskPrStatusOptions {
                        github_deps: Some(&sync_deps),
                        force_discard_worktree: true,
                        is_task_busy: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap_err();
                assert_eq!(busy_force_err.code, MangosteenErrorCode::RevisionConflict);

                let forced = sync_task_pr_status(
                    &mb.repo,
                    &task.id,
                    SyncTaskPrStatusOptions {
                        github_deps: Some(&sync_deps),
                        force_discard_worktree: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                assert!(forced.cleaned_worktree);
                assert!(!wt_path.exists());
            }
        }
    }
}

// ===========================================================================
// 4. Unified `engine` facade smoke test
// ===========================================================================

#[tokio::test]
async fn test_engine_facade_unified_exports() {
    let tr = TestRepo::new();
    let meta = engine::init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    assert!(!engine::is_general_workspace_meta(Some(&meta)));

    let task = engine::create_task(&tr.repo, CreateTaskInput::default())
        .await
        .unwrap();
    let _wt = engine::create_task_worktree(&tr.repo, &task.id, tr.wt_opts())
        .await
        .unwrap();
    let _msg = engine::append_task_message(
        &tr.repo,
        &task.id,
        AppendTaskMessageInput::new(TaskMessageRole::User, "hello"),
        None,
    )
    .await
    .unwrap();
    let subjects = engine::list_recent_commit_subjects(&tr.repo, "HEAD", 5)
        .await
        .unwrap();
    assert!(!subjects.is_empty());
    let skills = engine::discover_project_skills(&tr.repo, None).unwrap();
    assert!(skills.len() < 10_000);
    assert!(!engine::REVIEW_FIX_GUIDANCE.is_empty());
    let diff = engine::get_task_diff(&tr.repo, &task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    assert_eq!(diff.task_id, task.id);
    let _ = AtomicBool::new(false);
}

// ===========================================================================
// 5. Property tests (`proptest`)
// ===========================================================================

proptest! {
    #[test]
    fn prop_matches_check_path_patterns_invariants(
        segs in proptest::collection::vec("[a-z0-9_-]{1,8}", 1..5),
        ext in prop_oneof!["ts", "tsx", "rs", "md", "json"],
    ) {
        let rel = format!("{}.{ext}", segs.join("/"));
        let win = rel.replace('/', "\\");
        let dot_rel = format!("./{rel}");

        // Empty patterns always match regardless of changed_files
        prop_assert!(matches_check_path_patterns(&[], &[]));
        prop_assert!(matches_check_path_patterns(std::slice::from_ref(&rel), &["   ".into()]));

        // Empty changed_files never matches non-empty patterns
        prop_assert!(!matches_check_path_patterns(&[], std::slice::from_ref(&rel)));

        // Exact self-match and separator/dot-prefix normalization
        prop_assert!(matches_check_path_patterns(
            std::slice::from_ref(&rel),
            std::slice::from_ref(&rel)
        ));
        prop_assert!(matches_check_path_patterns(&[win], &[dot_rel]));

        // Directory prefix glob matches nested files
        if segs.len() >= 2 {
            let dir_glob = format!("{}/**", segs[0]);
            let trailing_slash = format!("{}/", segs[0]);
            prop_assert!(matches_check_path_patterns(std::slice::from_ref(&rel), &[dir_glob]));
            prop_assert!(matches_check_path_patterns(std::slice::from_ref(&rel), &[trailing_slash]));
        }

        // Extension wildcard matches
        let ext_glob = format!("**/*.{ext}");
        prop_assert!(matches_check_path_patterns(&[rel], &[ext_glob]));
    }

    #[test]
    fn prop_fallback_delivery_text_and_pr_body_invariants(
        subject in "[A-Za-z0-9 _:-]{1,40}",
        file_count in 0usize..15,
        additions in 0u64..500,
        deletions in 0u64..500,
        check_passed in any::<bool>(),
        include_review in any::<bool>(),
    ) {
        let files: Vec<ChangedFile> = (0..file_count)
            .map(|i| ChangedFile {
                path: format!("src/file_{i}.rs"),
                status: "M".into(),
                staged: false,
                unstaged: true,
                additions: Some(additions),
                deletions: Some(deletions),
            })
            .collect();
        let verification = DeliveryVerificationSignal {
            checks: Some(vec![DeliveryVerificationCheckSignal {
                name: "typecheck".into(),
                passed: check_passed,
                skipped: None,
                skip_reason: None,
                timed_out: None,
                cancelled: None,
            }]),
            review: include_review.then(|| DeliveryVerificationReviewSignal {
                verdict: "pass".into(),
                summary: Some("clean".into()),
            }),
        };
        let fallback = build_fallback_delivery_text(
            &subject,
            &files,
            TaskDiffStats {
                additions,
                deletions,
                files_changed: file_count as u64,
            },
            Some(&verification),
        );
        prop_assert_eq!(&fallback.subject, subject.trim());
        prop_assert!(fallback.body.lines().count() <= 8);
        prop_assert!(fallback.pr_body.starts_with("## 变更\n"));
        prop_assert!(fallback.pr_body.contains("## 验证\n"));
        if check_passed {
            prop_assert!(fallback.pr_body.contains("- typecheck：通过"));
        } else {
            prop_assert!(fallback.pr_body.contains("- typecheck：失败"));
        }
        if include_review {
            prop_assert!(fallback.pr_body.contains("- 代码审查：pass（clean）"));
        }
    }

    #[test]
    fn prop_resolve_delivered_commit_candidates_dedup_and_order(
        merge_sha in "[0-9a-f]{40}",
        commit_sha in "[0-9a-f]{40}",
        is_merged in any::<bool>(),
    ) {
        let delivery = TaskDeliveryState {
            delivered_at: 1,
            mode: TaskDeliveryMode::Pr,
            commit_hash: Some(commit_sha.clone()),
            short_hash: None,
            commit_message: None,
            target_branch: Some("main".into()),
            files_count: None,
            code_tree_hash: None,
            pushed_to_remote: None,
            push_remote: None,
            pushed_at: None,
            push_error: None,
            pr: Some(TaskPrLink {
                provider: GitRemoteProvider::Github,
                repo: "o/r".into(),
                number: 1,
                provider_id: None,
                url: "https://github.com/o/r/pull/1".into(),
                title: "t".into(),
                head_branch: "task/a".into(),
                base_branch: "main".into(),
                state: if is_merged { PrState::Merged } else { PrState::Open },
                merged_at: None,
                merge_commit: Some(merge_sha.clone()),
                head_ref_oid: None,
                ci_status: None,
                ci_failed_names: None,
                last_synced_at: 1,
            }),
        };
        let cands = resolve_delivered_commit_candidates(Some(&delivery));
        let unique: HashSet<&String> = cands.iter().collect();
        prop_assert_eq!(unique.len(), cands.len());
        if is_merged {
            prop_assert_eq!(cands.first(), Some(&merge_sha));
            if merge_sha != commit_sha {
                prop_assert_eq!(cands.len(), 2);
                prop_assert_eq!(cands.get(1), Some(&commit_sha));
            } else {
                prop_assert_eq!(cands.len(), 1);
            }
        } else {
            prop_assert_eq!(cands, vec![commit_sha]);
        }
        prop_assert!(resolve_delivered_commit_candidates(None).is_empty());
    }
}

// ===========================================================================
// 6. Live `bun` TS-vs-Rust differential tests
// ===========================================================================

#[test]
fn test_diff_ts_vs_rust_glob_and_pr_body_composers() {
    if !bun_available() {
        return;
    }
    let cases = vec![
        (vec!["src/web/app.tsx"], vec!["src/web/**"]),
        (vec!["src/web/components/A.tsx"], vec!["src/web/"]),
        (
            vec!["src/core/engine.ts"],
            vec!["src/web/**", "tests/web/**"],
        ),
        (vec!["./src\\web\\index.tsx"], vec!["src/web/*.{ts,tsx}"]),
        (vec!["a/b/c/foo.test.ts"], vec!["**/*.test.ts"]),
        (vec!["foo.test.ts"], vec!["**/*.test.ts"]),
        (vec!["src/a1.ts"], vec!["src/a[0-9].ts"]),
        (vec!["src/ab.ts"], vec!["src/a?.ts"]),
        (vec![], vec!["src/**"]),
        (vec![], vec![]),
    ];

    let rust_glob_results: Vec<bool> = cases
        .iter()
        .map(|(files, pats)| {
            let f: Vec<String> = files.iter().map(|s| s.to_string()).collect();
            let p: Vec<String> = pats.iter().map(|s| s.to_string()).collect();
            matches_check_path_patterns(&f, &p)
        })
        .collect();

    let fallback_files = vec![
        ChangedFile {
            path: "src/core/a.ts".into(),
            status: "M".into(),
            staged: false,
            unstaged: true,
            additions: Some(12),
            deletions: Some(3),
        },
        ChangedFile {
            path: "assets/img.png".into(),
            status: "A".into(),
            staged: false,
            unstaged: true,
            additions: None,
            deletions: None,
        },
    ];
    let verification = DeliveryVerificationSignal {
        checks: Some(vec![
            DeliveryVerificationCheckSignal {
                name: "Typecheck".into(),
                passed: true,
                skipped: None,
                skip_reason: None,
                timed_out: None,
                cancelled: None,
            },
            DeliveryVerificationCheckSignal {
                name: "UI".into(),
                passed: true,
                skipped: Some(true),
                skip_reason: Some("未命中触发路径".into()),
                timed_out: None,
                cancelled: None,
            },
            DeliveryVerificationCheckSignal {
                name: "Slow".into(),
                passed: false,
                skipped: None,
                skip_reason: None,
                timed_out: Some(true),
                cancelled: None,
            },
            DeliveryVerificationCheckSignal {
                name: "Cancel".into(),
                passed: false,
                skipped: None,
                skip_reason: None,
                timed_out: None,
                cancelled: Some(true),
            },
        ]),
        review: Some(DeliveryVerificationReviewSignal {
            verdict: "pass".into(),
            summary: Some("LGTM".into()),
        }),
    };
    let rust_fallback = build_fallback_delivery_text(
        "  feat: rust parity  ",
        &fallback_files,
        TaskDiffStats {
            additions: 12,
            deletions: 3,
            files_changed: 2,
        },
        Some(&verification),
    );
    let rust_empty_pr = compose_pr_body("   ", None);

    let cases_json = serde_json::to_string(&cases).unwrap();
    let script = format!(
        r#"
        import {{ matchesCheckPathPatterns, buildFallbackDeliveryText, composePrBody }} from "./src/core/task_delivery.ts";
        const cases = {cases_json};
        const globResults = cases.map(([files, pats]) => matchesCheckPathPatterns(files, pats));
        const fallback = buildFallbackDeliveryText({{
          subject: "  feat: rust parity  ",
          files: [
            {{ path: "src/core/a.ts", status: "M", staged: false, unstaged: true, additions: 12, deletions: 3 }},
            {{ path: "assets/img.png", status: "A", staged: false, unstaged: true }}
          ],
          diffStats: {{ additions: 12, deletions: 3, filesChanged: 2 }},
          verification: {{
            checks: [
              {{ name: "Typecheck", passed: true }},
              {{ name: "UI", passed: true, skipped: true, skipReason: "未命中触发路径" }},
              {{ name: "Slow", passed: false, timedOut: true }},
              {{ name: "Cancel", passed: false, cancelled: true }}
            ],
            review: {{ verdict: "pass", summary: "LGTM" }}
          }}
        }});
        const emptyPr = composePrBody({{ body: "   " }});
        console.log(JSON.stringify({{ globResults, fallback, emptyPr }}));
        "#
    );

    let ts = run_bun_script(&script, &[]);
    let ts_globs: Vec<bool> = serde_json::from_value(ts["globResults"].clone()).unwrap();
    assert_eq!(rust_glob_results, ts_globs);
    assert_eq!(
        rust_fallback.subject,
        ts["fallback"]["subject"].as_str().unwrap()
    );
    assert_eq!(rust_fallback.body, ts["fallback"]["body"].as_str().unwrap());
    assert_eq!(
        rust_fallback.pr_body,
        ts["fallback"]["prBody"].as_str().unwrap()
    );
    assert_eq!(rust_empty_pr, ts["emptyPr"].as_str().unwrap());
}

#[tokio::test]
async fn test_diff_ts_vs_rust_live_checks_diff_preview_and_merge_interop() {
    if !bun_available() {
        return;
    }
    let tr = TestRepo::new();
    init_project(&tr.repo, InitProjectInput::default())
        .await
        .unwrap();
    update_project_config(
        &tr.repo,
        UpdateProjectConfigPatch {
            checks: Some(ProjectChecksConfig {
                commands: vec![
                    ProjectCheckCommand {
                        id: "echo".into(),
                        name: "Echo Check".into(),
                        command: "echo parity-ok".into(),
                        match_paths: None,
                    },
                    ProjectCheckCommand {
                        id: "web".into(),
                        name: "Web Check".into(),
                        command: "echo web-ok".into(),
                        match_paths: Some(vec!["src/web/**".into()]),
                    },
                ],
                fail_fast: None,
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let task = create_task(
        &tr.repo,
        CreateTaskInput {
            title: Some("TS Rust Interop Task".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let wt = create_task_worktree(&tr.repo, &task.id, tr.wt_opts())
        .await
        .unwrap();
    let wt_path = PathBuf::from(wt.path.as_deref().unwrap());
    fs::write(
        wt_path.join("src/core/a.ts"),
        "export const a = 42;\nexport const b = 99;\n",
    )
    .unwrap();

    // Run checks, diff, and file preview in Rust
    let rust_checks = run_task_checks(
        &tr.repo,
        &task.id,
        RunTaskChecksOptions {
            post_system_message: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rust_diff_live = get_task_diff(&tr.repo, &task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    let rust_preview_live = read_task_repo_file_preview(&tr.repo, &task.id, "src/core/a.ts")
        .await
        .unwrap();

    // Ask live Bun TS engine to inspect the exact same on-disk repo & task!
    let repo_str = tr.repo.to_string_lossy().into_owned();
    let hub_str = tr.hub.to_string_lossy().into_owned();
    let task_id = task.id.clone();

    let ts_live = run_bun_script(
        r#"
        import { readTaskState, getTaskDiff, readTaskRepoFilePreview, resolveTaskRevisionSource } from "./src/core/engine.ts";
        const repo = process.env.TEST_REPO!;
        const taskId = process.env.TEST_TASK_ID!;
        const state = readTaskState(repo, taskId);
        const diff = await getTaskDiff(repo, taskId, { syncIndex: false });
        const preview = await readTaskRepoFilePreview(repo, taskId, "src/core/a.ts");
        const rev = await resolveTaskRevisionSource(repo, taskId, { syncIndex: false });
        console.log(JSON.stringify({
          checksAllPassed: state.latestChecks?.allPassed ?? null,
          checksTreeHash: state.latestChecks?.codeTreeHash ?? null,
          checksCount: state.latestChecks?.results?.length ?? 0,
          diffStats: diff.diffStats,
          fingerprint: diff.observation.fingerprint,
          targetBranchCheckedOutIn: diff.targetBranchCheckedOutIn,
          suggestedCommitMessage: diff.suggestedCommitMessage,
          preview,
          revKind: rev.kind,
        }));
        "#,
        &[
            ("MANGOSTEEN_HUB_DIR", &hub_str),
            ("TEST_REPO", &repo_str),
            ("TEST_TASK_ID", &task_id),
        ],
    );

    assert_eq!(
        ts_live["checksAllPassed"].as_bool(),
        Some(rust_checks.all_passed)
    );
    assert_eq!(
        ts_live["checksTreeHash"].as_str(),
        rust_checks.code_tree_hash.as_deref()
    );
    assert_eq!(
        ts_live["checksCount"].as_u64(),
        Some(rust_checks.results.len() as u64)
    );
    assert_eq!(
        serde_json::from_value::<TaskDiffStats>(ts_live["diffStats"].clone()).unwrap(),
        rust_diff_live.diff_stats
    );
    assert_eq!(
        ts_live["fingerprint"].as_str(),
        rust_diff_live.observation.fingerprint.as_deref()
    );
    assert_eq!(ts_live["targetBranchCheckedOutIn"].as_str(), Some("main"));
    assert_eq!(
        ts_live["suggestedCommitMessage"].as_str(),
        Some(rust_diff_live.suggested_commit_message.as_str())
    );
    assert_eq!(ts_live["revKind"].as_str(), Some("live"));
    assert_eq!(
        ts_live["preview"]["content"].as_str(),
        Some(rust_preview_live.content.as_str())
    );
    assert_eq!(
        ts_live["preview"]["lineCount"].as_u64(),
        Some(rust_preview_live.line_count as u64)
    );

    // Now merge in Rust and verify TS reads identical delivered state, historical diff, and commit preview!
    let merged = merge_task_to_main(
        &tr.repo,
        &task.id,
        MergeTaskToMainOptions {
            commit_message: Some("feat: interop merge".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rust_diff_post = get_task_diff(&tr.repo, &task.id, GetTaskDiffOptions::default())
        .await
        .unwrap();
    let rust_preview_post = read_task_repo_file_preview(&tr.repo, &task.id, "src/core/a.ts")
        .await
        .unwrap();

    let ts_post = run_bun_script(
        r#"
        import { readTaskState, getTaskDiff, readTaskRepoFilePreview, resolveTaskRevisionSource } from "./src/core/engine.ts";
        const repo = process.env.TEST_REPO!;
        const taskId = process.env.TEST_TASK_ID!;
        const state = readTaskState(repo, taskId);
        const diff = await getTaskDiff(repo, taskId, { syncIndex: false });
        const preview = await readTaskRepoFilePreview(repo, taskId, "src/core/a.ts");
        const rev = await resolveTaskRevisionSource(repo, taskId, { syncIndex: false });
        console.log(JSON.stringify({
          status: state.status,
          deliveryMode: state.delivery?.mode ?? null,
          commitHash: state.delivery?.commitHash ?? null,
          codeTreeHash: state.delivery?.codeTreeHash ?? null,
          diffStats: diff.diffStats,
          isWorktree: diff.isWorktree,
          revKind: rev.kind,
          preview,
        }));
        "#,
        &[
            ("MANGOSTEEN_HUB_DIR", &hub_str),
            ("TEST_REPO", &repo_str),
            ("TEST_TASK_ID", &task_id),
        ],
    );

    assert_eq!(ts_post["status"].as_str(), Some("closed"));
    assert_eq!(ts_post["deliveryMode"].as_str(), Some("local_merge"));
    assert_eq!(
        ts_post["commitHash"].as_str(),
        merged.delivery.commit_hash.as_deref()
    );
    assert_eq!(
        ts_post["codeTreeHash"].as_str(),
        merged.delivery.code_tree_hash.as_deref()
    );
    assert_eq!(ts_post["isWorktree"].as_bool(), Some(false));
    assert_eq!(ts_post["revKind"].as_str(), Some("commit"));
    assert_eq!(
        serde_json::from_value::<TaskDiffStats>(ts_post["diffStats"].clone()).unwrap(),
        rust_diff_post.diff_stats
    );
    assert_eq!(ts_post["preview"]["source"].as_str(), Some("commit"));
    assert_eq!(
        ts_post["preview"]["content"].as_str(),
        Some(rust_preview_post.content.as_str())
    );
}
