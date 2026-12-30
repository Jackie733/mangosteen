use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use mgs_git::{
    BranchCheckedOutIn, BranchRefSource, BranchSource, CaptureWorkingTreeOptions,
    CheckoutMainBranchInput, CreateLocalBranchInput, DiffEvidenceStatus, DiffFilesScope,
    ListProjectBranchesOptions, MergeIntoUncheckedOutBranchOptions, MergeTreeConflictOptions,
    ObserveCommitChangesOptions, ObserveGitChangesOptions, PushBranchOptions,
    ReadGitCommitFileResult, SnapshotOptions, UncheckedOutBranchMergeMode,
    capture_git_sync_baseline, capture_working_tree_tree_oid, checkout_main_workspace_branch,
    compute_commit_content_tree_fingerprint, compute_dirty_overlay_hash, count_commits_between,
    create_empty_git_observation, create_local_branch_from_ref, detect_omitted_diff_content,
    fetch_project_branches, get_git_remote_url, get_head_commit_info, has_merge_commits_between,
    inspect_merge_tree_conflict, is_ancestor_commit, is_branch_content_landed,
    is_pure_git_sync_after_turn, is_valid_git_branch_name, is_valid_git_ref_name,
    list_git_worktrees, list_project_branches, list_recent_commit_subjects,
    merge_into_unchecked_out_branch, observe_commit_changes, observe_git_changes,
    observe_git_dirty_status, observe_git_snapshot, observe_incremental_diff,
    observe_snapshot_incremental_diff, push_branch_to_remote, read_current_git_branch,
    read_git_commit_file, resolve_default_base_branch, resolve_git_commit_env,
    resolve_git_commit_env_async, resolve_git_toplevel, resolve_snapshot_parent_head,
    sanitize_output, squash_branch_commits_to_single_commit, truncate_utf8,
    validate_git_branch_name, validate_git_remote_name,
};
use mgs_protocol::MangosteenErrorCode;
use tempfile::TempDir;

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@local")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@local")
        .output()
        .expect("git spawn");
    assert!(
        out.status.success(),
        "git {:?} in {} failed: {}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn make_git_repo(branch: &str) -> TempDir {
    let dir = TempDir::new().unwrap();
    git(dir.path(), &["init", "-b", branch]);
    git(dir.path(), &["config", "user.name", "Test"]);
    git(dir.path(), &["config", "user.email", "test@local"]);
    fs::write(dir.path().join("README.md"), "hello\n").unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "-m", "init"]);
    dir
}

fn setup_repo_with_remote() -> (TempDir, TempDir) {
    let remote = TempDir::new().unwrap();
    git(remote.path(), &["init", "--bare", "-b", "main"]);
    let repo = make_git_repo("main");
    git(
        repo.path(),
        &["remote", "add", "origin", remote.path().to_str().unwrap()],
    );
    git(repo.path(), &["push", "-u", "origin", "main"]);
    (repo, remote)
}

fn list_files_recursive(dir: &Path) -> Vec<PathBuf> {
    if !dir.exists() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if let Ok(rd) = fs::read_dir(&cur) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(rel) = p.strip_prefix(dir) {
                    out.push(rel.to_path_buf());
                }
            }
        }
    }
    out.sort();
    out
}

#[test]
fn validation_and_sanitization_edge_cases() {
    assert!(is_valid_git_ref_name("main"));
    assert!(is_valid_git_ref_name("refs/heads/功能/修复-登录"));
    assert!(!is_valid_git_ref_name(""));
    assert!(!is_valid_git_ref_name("@"));
    assert!(!is_valid_git_ref_name("-n"));
    assert!(!is_valid_git_ref_name("main..HEAD"));
    assert!(!is_valid_git_ref_name("a//b"));
    assert!(!is_valid_git_ref_name("a@{0}"));
    assert!(!is_valid_git_ref_name("a/.hidden"));
    assert!(!is_valid_git_ref_name("a/foo.lock"));
    assert!(!is_valid_git_ref_name("a."));
    assert!(!is_valid_git_ref_name("a/"));
    assert!(is_valid_git_branch_name("feat/中文"));
    assert!(!is_valid_git_branch_name("HEAD"));

    assert_eq!(
        validate_git_branch_name("HEAD").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        validate_git_remote_name("-bad").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        validate_git_remote_name("origin.lock").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(validate_git_remote_name("origin").unwrap(), "origin");

    let (t, truncated) = truncate_utf8("你好世界", 7);
    assert!(truncated);
    assert_eq!(t, "你好");

    let (sanitized, _) = sanitize_output(
        "\x1b[31mBearer abc.def token=secret123 sk-1234567890abcdef\x1b[0m",
        500,
    );
    assert!(!sanitized.contains('\x1b'));
    assert!(sanitized.contains("Bearer [REDACTED]"));
    assert!(sanitized.contains("token=[REDACTED]"));
    assert!(sanitized.contains("[CREDENTIAL REDACTED]"));

    let empty = create_empty_git_observation();
    assert!(empty.is_git_repo);
    assert_eq!(empty.diff_status, DiffEvidenceStatus::Empty);
    assert_eq!(empty.files_scope, DiffFilesScope::None);
}

#[tokio::test]
async fn unborn_and_non_git_and_detached_head() {
    // Non-git dir
    let non_git = TempDir::new().unwrap();
    assert!(
        observe_git_snapshot(non_git.path(), SnapshotOptions::default())
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        observe_git_dirty_status(non_git.path())
            .await
            .unwrap()
            .is_none()
    );
    let non_git_obs = observe_git_changes(non_git.path(), ObserveGitChangesOptions::default())
        .await
        .unwrap();
    assert!(!non_git_obs.is_git_repo);
    assert_eq!(non_git_obs.diff_status, DiffEvidenceStatus::Unavailable);
    assert_eq!(
        capture_working_tree_tree_oid(
            non_git.path(),
            "HEAD",
            CaptureWorkingTreeOptions {
                strict: true,
                strip_excluded_dirs: false
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::ExecutionFailed
    );
    let non_git_branches =
        list_project_branches(non_git.path(), ListProjectBranchesOptions::default())
            .await
            .unwrap();
    assert!(!non_git_branches.is_git_repo);

    // Unborn repo (git init, no commits yet)
    let unborn = TempDir::new().unwrap();
    git(unborn.path(), &["init", "-b", "main"]);
    assert_eq!(
        read_current_git_branch(unborn.path())
            .await
            .unwrap()
            .as_deref(),
        Some("main")
    );
    assert!(get_head_commit_info(unborn.path()).await.unwrap().is_none());
    let snap_clean = observe_git_snapshot(
        unborn.path(),
        SnapshotOptions {
            bypass_coalesce: true,
        },
    )
    .await
    .unwrap()
    .expect("unborn snapshot");
    assert_eq!(snap_clean.head, "");
    assert!(!snap_clean.dirty);

    fs::write(unborn.path().join("staged.txt"), "hello\nworld\n").unwrap();
    git(unborn.path(), &["add", "staged.txt"]);
    fs::write(unborn.path().join("untracked.txt"), "u1\n").unwrap();
    let unborn_obs = observe_git_changes(unborn.path(), ObserveGitChangesOptions::default())
        .await
        .unwrap();
    assert!(unborn_obs.is_git_repo);
    assert!(unborn_obs.dirty);
    assert_eq!(unborn_obs.head, "");
    assert_eq!(unborn_obs.diff_status, DiffEvidenceStatus::Captured);
    assert!(
        unborn_obs
            .files
            .iter()
            .any(|f| f.path == "staged.txt" && f.staged)
    );
    assert!(
        unborn_obs
            .files
            .iter()
            .any(|f| f.path == "untracked.txt" && f.status == "??" && f.additions == Some(1))
    );
    assert!(
        capture_git_sync_baseline(unborn.path())
            .await
            .unwrap()
            .is_none()
    );

    // Detached HEAD
    let repo = make_git_repo("main");
    let sha = git(repo.path(), &["rev-parse", "HEAD"]);
    git(repo.path(), &["checkout", "--detach", &sha]);
    assert!(
        read_current_git_branch(repo.path())
            .await
            .unwrap()
            .is_none()
    );
    let head_info = get_head_commit_info(repo.path()).await.unwrap().unwrap();
    assert_eq!(head_info.commit_hash, sha);
    assert!(head_info.branch.is_none());
    assert_eq!(head_info.subject, "init");
}

#[tokio::test]
async fn snapshot_dirty_status_zero_objects_and_monorepo_subdir() {
    let repo = make_git_repo("main");
    let sub = repo.path().join("packages/app");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("index.ts"), "export const a = 1;\n").unwrap();
    fs::create_dir_all(repo.path().join(".mangosteen")).unwrap();
    fs::write(repo.path().join(".mangosteen/noise.json"), "{}\n").unwrap();
    fs::create_dir_all(repo.path().join("node_modules/pkg")).unwrap();
    fs::write(repo.path().join("node_modules/pkg/index.js"), "x\n").unwrap();

    // observe_git_dirty_status writes zero objects to .git/objects
    let objects_dir = repo.path().join(".git/objects");
    let before_objs = list_files_recursive(&objects_dir);
    let dirty = observe_git_dirty_status(repo.path())
        .await
        .unwrap()
        .unwrap();
    let after_objs = list_files_recursive(&objects_dir);
    assert_eq!(before_objs, after_objs);
    assert!(dirty.dirty);

    // Monorepo toplevel resolution
    let canon_repo = mgs_git::canonical_root(repo.path()).unwrap();
    assert_eq!(resolve_git_toplevel(&sub).await, canon_repo);

    // Fingerprint matches between committed tree and live clean snapshot
    git(repo.path(), &["add", "packages/app/index.ts"]);
    git(repo.path(), &["commit", "-m", "add app"]);
    fs::remove_dir_all(repo.path().join("node_modules")).unwrap();
    let head = git(repo.path(), &["rev-parse", "HEAD"]);

    let fp_commit = compute_commit_content_tree_fingerprint(repo.path(), &head)
        .await
        .unwrap()
        .unwrap();
    let fp_live = observe_git_snapshot(
        repo.path(),
        SnapshotOptions {
            bypass_coalesce: true,
        },
    )
    .await
    .unwrap()
    .unwrap()
    .fingerprint;
    assert_eq!(fp_commit, fp_live);

    // Hostile refs return None
    for bad in ["--all", "--head", "nonexistent-ref"] {
        assert!(
            compute_commit_content_tree_fingerprint(repo.path(), bad)
                .await
                .unwrap()
                .is_none()
        );
    }

    // Glob chars + metadata exclusion in capture_working_tree_tree_oid
    fs::write(repo.path().join("file[1].txt"), "glob\n").unwrap();
    let captured = capture_working_tree_tree_oid(
        repo.path(),
        "HEAD",
        CaptureWorkingTreeOptions {
            strict: true,
            strip_excluded_dirs: true,
        },
    )
    .await
    .unwrap();
    let files = git(repo.path(), &["ls-tree", "-r", "--name-only", &captured]);
    assert!(files.lines().any(|l| l == "file[1].txt"));
    assert!(!files.lines().any(|l| l.starts_with(".mangosteen/")));

    // resolve_snapshot_parent_head unwraps mgs-wip-snapshot -> real HEAD
    let unwrapped = resolve_snapshot_parent_head(repo.path(), &captured)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(unwrapped, head);
    // Real commit resolves to itself
    assert_eq!(
        resolve_snapshot_parent_head(repo.path(), &head)
            .await
            .unwrap()
            .as_deref(),
        Some(head.as_str())
    );
}

#[tokio::test]
async fn diff_binary_omitted_renames_incremental_and_commit_files() {
    let repo = make_git_repo("main");
    let c0 = git(repo.path(), &["rev-parse", "HEAD"]);

    // Add symlink, regular file, and subdir file, then commit.
    let sub = repo.path().join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("pic.bin"), [0x89u8, 0x50, 0x00, 0x47, 0x01]).unwrap();
    fs::write(repo.path().join("orig.txt"), "line1\nline2\nline3\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("orig.txt", repo.path().join("link.txt")).unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "feat: add files"]);
    let c1 = git(repo.path(), &["rev-parse", "HEAD"]);

    // read_git_commit_file checks (via gix fast path!)
    assert_eq!(
        read_git_commit_file(repo.path(), &c1, "sub/pic.bin", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::Ok(vec![0x89, 0x50, 0x00, 0x47, 0x01])
    );
    // From monorepo subdirectory
    assert_eq!(
        read_git_commit_file(&sub, &c1, "pic.bin", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::Ok(vec![0x89, 0x50, 0x00, 0x47, 0x01])
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c1, "sub/pic.bin", 2)
            .await
            .unwrap(),
        ReadGitCommitFileResult::TooLarge { size: 5 }
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c1, "missing.txt", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::NotFound
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c1, "sub", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::NotFile
    );
    assert_eq!(
        read_git_commit_file(repo.path(), "bad-sha", "orig.txt", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::CommitMissing
    );
    #[cfg(unix)]
    assert_eq!(
        read_git_commit_file(repo.path(), &c1, "link.txt", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::Symlink
    );

    // Rename + untracked binary + oversized untracked (>64KiB)
    git(repo.path(), &["mv", "orig.txt", "renamed.txt"]);
    fs::write(repo.path().join("bin_untracked.dat"), [0u8, 1, 2, 3]).unwrap();
    fs::write(
        repo.path().join("huge_untracked.txt"),
        "A".repeat(70 * 1024),
    )
    .unwrap();

    let obs = observe_git_changes(
        repo.path(),
        ObserveGitChangesOptions {
            since_head: Some(c0.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(obs.files_scope, DiffFilesScope::BaselineRelative);
    assert_eq!(obs.baseline_head.as_deref(), Some(c0.as_str()));
    assert_eq!(obs.commits.len(), 1);
    assert_eq!(obs.commits[0].hash, c1);
    assert!(obs.binary_files.contains(&"bin_untracked.dat".to_string()));
    assert!(
        obs.omitted_files
            .contains(&"huge_untracked.txt".to_string())
    );
    assert!(
        obs.files
            .iter()
            .any(|f| f.path == "renamed.txt" && f.staged)
    );
    let bin_file = obs
        .files
        .iter()
        .find(|f| f.path == "bin_untracked.dat")
        .unwrap();
    assert!(bin_file.additions.is_none());

    // detect_omitted_diff_content standalone
    let detected = detect_omitted_diff_content(&obs.diff);
    assert_eq!(detected.binary_files, obs.binary_files);
    assert_eq!(detected.omitted_files, obs.omitted_files);

    // Incremental diff & snapshot incremental diff
    let snap_a =
        capture_working_tree_tree_oid(repo.path(), "HEAD", CaptureWorkingTreeOptions::default())
            .await
            .unwrap();
    fs::write(repo.path().join("step2.txt"), "step2\n").unwrap();
    let snap_b =
        capture_working_tree_tree_oid(repo.path(), "HEAD", CaptureWorkingTreeOptions::default())
            .await
            .unwrap();
    let snap_inc = observe_snapshot_incremental_diff(repo.path(), &snap_a, &snap_b, 64 * 1024)
        .await
        .unwrap();
    assert!(snap_inc.ok);
    assert_eq!(snap_inc.files, vec!["step2.txt".to_string()]);

    let inc = observe_incremental_diff(repo.path(), &c0, 64 * 1024)
        .await
        .unwrap();
    assert!(inc.ok);
    assert!(inc.files.contains(&"step2.txt".to_string()));

    // observe_commit_changes on root commit (EMPTY_TREE_HASH) & c1 (immutable to dirt)
    let root_changes =
        observe_commit_changes(repo.path(), &c0, ObserveCommitChangesOptions::default())
            .await
            .unwrap();
    assert!(root_changes.found);
    assert_eq!(root_changes.diff_stats.files_changed, 1);
    assert_eq!(root_changes.diff_stats.additions, 1);
    assert!(root_changes.observation.baseline_head.is_none());

    let c1_changes =
        observe_commit_changes(repo.path(), &c1, ObserveCommitChangesOptions::default())
            .await
            .unwrap();
    assert!(c1_changes.found);
    assert_eq!(c1_changes.observation.head, c1);
    assert_eq!(
        c1_changes.observation.baseline_head.as_deref(),
        Some(c0.as_str())
    );
}

#[tokio::test]
async fn commits_squash_and_env_parity() {
    let repo = make_git_repo("main");
    let base_sha = git(repo.path(), &["rev-parse", "HEAD"]);

    // Env parity sync vs async
    let sync_env = resolve_git_commit_env(repo.path());
    let async_env = resolve_git_commit_env_async(repo.path()).await;
    for k in [
        "GIT_AUTHOR_NAME",
        "GIT_COMMITTER_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_EMAIL",
    ] {
        assert_eq!(sync_env.get(k), async_env.get(k));
    }

    git(repo.path(), &["checkout", "-b", "feat/squash"]);
    fs::write(repo.path().join("a.txt"), "1\n").unwrap();
    git(repo.path(), &["add", "a.txt"]);
    git(repo.path(), &["commit", "-m", "wip(task-1): step 1"]);
    fs::write(repo.path().join("b.txt"), "2\n").unwrap();
    git(repo.path(), &["add", "b.txt"]);
    git(repo.path(), &["commit", "-m", "feat: add b"]);
    // Plus dirty untracked edit + excluded .mangosteen noise
    fs::write(repo.path().join("c.txt"), "3\n").unwrap();
    fs::create_dir_all(repo.path().join(".mangosteen")).unwrap();
    fs::write(repo.path().join(".mangosteen/meta.json"), "{}\n").unwrap();

    assert_eq!(
        count_commits_between(repo.path(), "main", "HEAD")
            .await
            .unwrap(),
        2
    );
    let subjects = list_recent_commit_subjects(repo.path(), "HEAD", 10)
        .await
        .unwrap();
    assert_eq!(subjects, vec!["feat: add b", "init"]);

    let squashed =
        squash_branch_commits_to_single_commit(repo.path(), &base_sha, "feat: squashed delivery")
            .await
            .unwrap();
    assert_eq!(squashed.squashed_count, 2);
    assert_eq!(squashed.before_fingerprint, squashed.after_fingerprint);
    assert_eq!(
        count_commits_between(repo.path(), "main", "HEAD")
            .await
            .unwrap(),
        1
    );
    assert!(squashed.files.contains(&"a.txt".to_string()));
    assert!(squashed.files.contains(&"b.txt".to_string()));
    assert!(squashed.files.contains(&"c.txt".to_string()));
    assert!(!squashed.files.iter().any(|f| f.starts_with(".mangosteen")));

    // Squash with zero changes relative to HEAD fails with InvalidInput & preserves HEAD
    let cur_head = git(repo.path(), &["rev-parse", "HEAD"]);
    let err = squash_branch_commits_to_single_commit(repo.path(), &cur_head, "empty")
        .await
        .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(git(repo.path(), &["rev-parse", "HEAD"]), cur_head);
}

#[tokio::test]
async fn branches_worktrees_unicode_push_and_unchecked_out_merge() {
    let (repo, remote) = setup_repo_with_remote();
    assert_eq!(
        get_git_remote_url(repo.path(), "origin")
            .await
            .unwrap()
            .as_deref(),
        Some(remote.path().to_str().unwrap())
    );
    assert_eq!(
        resolve_default_base_branch(repo.path(), "origin", false)
            .await
            .unwrap()
            .as_deref(),
        Some("main")
    );

    // Create release/2.x and push, then advance on remote from second clone
    git(repo.path(), &["checkout", "-b", "release/2.x"]);
    fs::write(repo.path().join("rel.txt"), "v2.0\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "release 2.0"]);
    git(repo.path(), &["push", "-u", "origin", "release/2.x"]);

    let clone = TempDir::new().unwrap();
    git(
        clone.path(),
        &["clone", remote.path().to_str().unwrap(), "."],
    );
    git(clone.path(), &["checkout", "release/2.x"]);
    fs::write(clone.path().join("rel.txt"), "v2.1\n").unwrap();
    git(clone.path(), &["add", "-A"]);
    git(clone.path(), &["commit", "-m", "release 2.1"]);
    git(clone.path(), &["push", "origin", "release/2.x"]);

    git(clone.path(), &["checkout", "-b", "release/3.x"]);
    fs::write(clone.path().join("v3.txt"), "v3.0\n").unwrap();
    git(clone.path(), &["add", "-A"]);
    git(clone.path(), &["commit", "-m", "release 3.0"]);
    git(clone.path(), &["push", "-u", "origin", "release/3.x"]);

    // Back to main, add task/* branch, linked worktree, and stale deleted worktree
    git(repo.path(), &["checkout", "main"]);
    git(repo.path(), &["branch", "task/abc123"]);
    let wt_parent = TempDir::new().unwrap();
    let wt_demo = wt_parent.path().join("demo");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "feat/demo",
            wt_demo.to_str().unwrap(),
            "main",
        ],
    );
    let wt_stale = wt_parent.path().join("stale");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "temp/gone",
            wt_stale.to_str().unwrap(),
            "main",
        ],
    );
    fs::remove_dir_all(&wt_stale).unwrap();

    let wts = list_git_worktrees(repo.path(), true).await.unwrap();
    assert!(
        wts.iter()
            .any(|w| w.is_main && w.branch.as_deref() == Some("main") && !w.missing)
    );
    assert!(
        wts.iter()
            .any(|w| w.branch.as_deref() == Some("temp/gone") && w.missing && w.prunable)
    );

    let fetched = fetch_project_branches(repo.path(), "origin").await.unwrap();
    assert!(fetched.is_git_repo);
    assert_eq!(fetched.current_branch.as_deref(), Some("main"));
    assert!(fetched.has_origin_remote);
    assert!(!fetched.local.iter().any(|b| b.name == "task/abc123"));

    let rel2 = fetched
        .local
        .iter()
        .find(|b| b.name == "release/2.x")
        .unwrap();
    assert_eq!(rel2.behind_remote, 1);
    assert_eq!(rel2.ahead_remote, 0);
    assert_eq!(rel2.source, BranchSource::Local);

    let feat_demo = fetched
        .local
        .iter()
        .find(|b| b.name == "feat/demo")
        .unwrap();
    assert_eq!(feat_demo.checked_out_in, Some(BranchCheckedOutIn::Worktree));

    let rem3 = fetched
        .remote
        .iter()
        .find(|b| b.name == "release/3.x")
        .unwrap();
    assert_eq!(rem3.remote_only, Some(true));
    let rem_main = fetched.remote.iter().find(|b| b.name == "main").unwrap();
    assert_eq!(rem_main.same_as_local, Some(true));

    // Unicode branch create, checkout, push, fetch
    let created = create_local_branch_from_ref(
        repo.path(),
        CreateLocalBranchInput {
            new_branch: "功能/中文测试分支".to_string(),
            from_branch: "main".to_string(),
            from_source: Some(BranchRefSource::Local),
            remote: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(created.branch.name, "功能/中文测试分支");

    let switched = checkout_main_workspace_branch(
        repo.path(),
        CheckoutMainBranchInput {
            branch: "功能/中文测试分支".to_string(),
            source: Some(BranchRefSource::Local),
            remote: None,
            has_active_main_dir_task: false,
        },
    )
    .await
    .unwrap();
    assert!(switched.switched);
    fs::write(repo.path().join("cn.txt"), "hello\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "feat: cn"]);
    let cn_head = git(repo.path(), &["rev-parse", "HEAD"]);
    push_branch_to_remote(
        repo.path(),
        "功能/中文测试分支",
        "origin",
        PushBranchOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        git(
            remote.path(),
            &["rev-parse", "refs/heads/功能/中文测试分支"]
        ),
        cn_head
    );

    // `+main` full refspec safety
    git(repo.path(), &["checkout", "main"]);
    let remote_main_before = git(remote.path(), &["rev-parse", "refs/heads/main"]);
    git(repo.path(), &["checkout", "-b", "+main"]);
    fs::write(repo.path().join("plus.txt"), "plus\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "plus"]);
    let plus_oid = git(repo.path(), &["rev-parse", "HEAD"]);
    push_branch_to_remote(repo.path(), "+main", "origin", PushBranchOptions::default())
        .await
        .unwrap();
    assert_eq!(
        git(remote.path(), &["rev-parse", "refs/heads/main"]),
        remote_main_before
    );
    assert_eq!(
        git(remote.path(), &["rev-parse", "refs/heads/+main"]),
        plus_oid
    );

    // Unchecked-out branch merge: refuses checked-out branch, allows FF & 3-way with dirty main
    git(repo.path(), &["checkout", "main"]);
    let main_head = git(repo.path(), &["rev-parse", "HEAD"]);
    assert_eq!(
        merge_into_unchecked_out_branch(
            repo.path(),
            MergeIntoUncheckedOutBranchOptions {
                target_branch: "main".to_string(),
                task_head_oid: main_head.clone(),
                commit_message: "reject".to_string(),
                remote: None,
                fallback_worktree_path: None,
                task_id: None,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::Conflict
    );

    // Create target branch `target/merge`, sibling branches t1 & t2, make main dirty
    git(repo.path(), &["branch", "target/merge", "main"]);
    let wt1 = wt_parent.path().join("t1");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "task/t1",
            wt1.to_str().unwrap(),
            "target/merge",
        ],
    );
    fs::write(wt1.join("t1.txt"), "t1\n").unwrap();
    git(&wt1, &["add", "-A"]);
    git(&wt1, &["commit", "-m", "feat: t1"]);
    let t1_oid = git(&wt1, &["rev-parse", "HEAD"]);

    let wt2 = wt_parent.path().join("t2");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "task/t2",
            wt2.to_str().unwrap(),
            "target/merge",
        ],
    );
    fs::write(wt2.join("t2.txt"), "t2\n").unwrap();
    git(&wt2, &["add", "-A"]);
    git(&wt2, &["commit", "-m", "feat: t2"]);
    let t2_oid = git(&wt2, &["rev-parse", "HEAD"]);

    // Make main dirty
    fs::write(repo.path().join("README.md"), "dirty main\n").unwrap();

    // FF merge into target/merge
    let ff = merge_into_unchecked_out_branch(
        repo.path(),
        MergeIntoUncheckedOutBranchOptions {
            target_branch: "target/merge".to_string(),
            task_head_oid: t1_oid.clone(),
            commit_message: "ff t1".to_string(),
            remote: None,
            fallback_worktree_path: None,
            task_id: Some("task-t1".to_string()),
        },
    )
    .await
    .unwrap();
    assert_eq!(ff.mode, UncheckedOutBranchMergeMode::FastForward);
    assert_eq!(ff.landed_hash, t1_oid);

    // 3-way merge-tree into target/merge
    let mt = merge_into_unchecked_out_branch(
        repo.path(),
        MergeIntoUncheckedOutBranchOptions {
            target_branch: "target/merge".to_string(),
            task_head_oid: t2_oid.clone(),
            commit_message: "merge t2".to_string(),
            remote: None,
            fallback_worktree_path: None,
            task_id: Some("task-t2".to_string()),
        },
    )
    .await
    .unwrap();
    assert_eq!(mt.mode, UncheckedOutBranchMergeMode::MergeTree);
    assert!(has_merge_commits_between(repo.path(), "main", "target/merge").await);
    assert!(is_ancestor_commit(repo.path(), &t1_oid, &mt.landed_hash).await);
    assert!(is_ancestor_commit(repo.path(), &t2_oid, &mt.landed_hash).await);
    assert_eq!(
        fs::read_to_string(repo.path().join("README.md")).unwrap(),
        "dirty main\n"
    );

    // inspect_merge_tree_conflict & is_branch_content_landed
    let clean_check = inspect_merge_tree_conflict(
        repo.path(),
        MergeTreeConflictOptions {
            base_ref: None,
            left_ref: "main".to_string(),
            right_ref: "target/merge".to_string(),
        },
    )
    .await
    .unwrap();
    assert!(clean_check.clean && !clean_check.unavailable);
    assert!(is_branch_content_landed(repo.path(), "target/merge", "task/t1").await);
}

#[tokio::test]
async fn sync_detect_pure_pull_checkout_and_reject_authored() {
    let root = TempDir::new().unwrap();
    let origin = root.path().join("origin.git");
    let upstream = root.path().join("upstream");
    let local = root.path().join("local");
    fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "--bare", "-b", "main"]);
    git(
        root.path(),
        &[
            "clone",
            origin.to_str().unwrap(),
            upstream.to_str().unwrap(),
        ],
    );
    git(&upstream, &["config", "user.email", "test@local"]);
    git(&upstream, &["config", "user.name", "Test"]);
    fs::write(upstream.join("app.ts"), "export const v = 1;\n").unwrap();
    fs::write(upstream.join("cfg.js"), "export default 1;\n").unwrap();
    git(&upstream, &["add", "."]);
    git(&upstream, &["commit", "-m", "init"]);
    git(&upstream, &["push", "-u", "origin", "HEAD"]);

    git(
        root.path(),
        &["clone", origin.to_str().unwrap(), local.to_str().unwrap()],
    );
    git(&local, &["config", "user.email", "test@local"]);
    git(&local, &["config", "user.name", "Test"]);

    // Pure ff pull with preserved dirty + untracked overlay
    fs::write(local.join("cfg.js"), "export default 2;\n").unwrap();
    fs::write(local.join("local.zip"), "bin").unwrap();

    fs::write(upstream.join("app.ts"), "export const v = 2;\n").unwrap();
    git(&upstream, &["add", "app.ts"]);
    git(&upstream, &["commit", "-m", "upstream v2"]);
    git(&upstream, &["push"]);

    let before = capture_git_sync_baseline(&local).await.unwrap().unwrap();
    assert!(before.dirty_overlay_hash.is_some());
    assert_ne!(before.dirty_overlay_hash.as_deref(), Some("clean"));

    git(&local, &["fetch", "origin"]);
    git(&local, &["merge", "--ff-only", "@{upstream}"]);
    let after = git(&local, &["rev-parse", "HEAD"]);
    assert!(
        is_pure_git_sync_after_turn(&local, Some(&before), Some(&after))
            .await
            .unwrap()
    );

    // Clean repo overlay hash == "clean", authored commit returns false
    git(&local, &["checkout", "--", "cfg.js"]);
    fs::remove_file(local.join("local.zip")).unwrap();
    assert_eq!(
        compute_dirty_overlay_hash(&local).await.unwrap().as_deref(),
        Some("clean")
    );
    let before_commit = capture_git_sync_baseline(&local).await.unwrap().unwrap();
    fs::write(local.join("app.ts"), "export const v = 99;\n").unwrap();
    git(&local, &["commit", "-am", "authored"]);
    git(&local, &["push"]);
    let after_commit = git(&local, &["rev-parse", "HEAD"]);
    assert!(
        !is_pure_git_sync_after_turn(&local, Some(&before_commit), Some(&after_commit))
            .await
            .unwrap()
    );

    // Pure branch checkout -> true
    git(&local, &["checkout", "-b", "other"]);
    fs::write(local.join("app.ts"), "export const v = 123;\n").unwrap();
    git(&local, &["commit", "-am", "other branch"]);
    git(&local, &["checkout", "main"]);
    let before_co = capture_git_sync_baseline(&local).await.unwrap().unwrap();
    git(&local, &["checkout", "other"]);
    let after_co = git(&local, &["rev-parse", "HEAD"]);
    assert!(
        is_pure_git_sync_after_turn(&local, Some(&before_co), Some(&after_co))
            .await
            .unwrap()
    );

    // Fast-forward to unpushed local branch -> false (fails remote provenance check)
    git(&local, &["checkout", "main"]);
    let before_local_ff = capture_git_sync_baseline(&local).await.unwrap().unwrap();
    git(&local, &["merge", "--ff-only", "other"]);
    let after_local_ff = git(&local, &["rev-parse", "HEAD"]);
    assert!(
        !is_pure_git_sync_after_turn(&local, Some(&before_local_ff), Some(&after_local_ff))
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn checkout_guards_pinned_push_merge_conflict_and_code_lock() {
    let (repo, remote) = setup_repo_with_remote();
    git(repo.path(), &["branch", "release/2.x", "main"]);

    // 1. Checkout guards: active task, dirty tree, worktree lock, idempotent switch
    assert_eq!(
        checkout_main_workspace_branch(
            repo.path(),
            CheckoutMainBranchInput {
                branch: "release/2.x".to_string(),
                source: Some(BranchRefSource::Local),
                remote: None,
                has_active_main_dir_task: true,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::Conflict
    );

    let same = checkout_main_workspace_branch(
        repo.path(),
        CheckoutMainBranchInput {
            branch: "main".to_string(),
            source: Some(BranchRefSource::Local),
            remote: None,
            has_active_main_dir_task: false,
        },
    )
    .await
    .unwrap();
    assert!(!same.switched);

    fs::write(repo.path().join("dirty.txt"), "dirty\n").unwrap();
    assert_eq!(
        checkout_main_workspace_branch(
            repo.path(),
            CheckoutMainBranchInput {
                branch: "release/2.x".to_string(),
                source: Some(BranchRefSource::Local),
                remote: None,
                has_active_main_dir_task: false,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::Conflict
    );
    fs::remove_file(repo.path().join("dirty.txt")).unwrap();

    // Create branch guards: task/ prefix, duplicate, missing ref
    assert_eq!(
        create_local_branch_from_ref(
            repo.path(),
            CreateLocalBranchInput {
                new_branch: "task/forbidden".to_string(),
                from_branch: "main".to_string(),
                from_source: Some(BranchRefSource::Local),
                remote: None,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        create_local_branch_from_ref(
            repo.path(),
            CreateLocalBranchInput {
                new_branch: "release/2.x".to_string(),
                from_branch: "main".to_string(),
                from_source: Some(BranchRefSource::Local),
                remote: None,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::RevisionConflict
    );
    assert_eq!(
        create_local_branch_from_ref(
            repo.path(),
            CreateLocalBranchInput {
                new_branch: "feat/new".to_string(),
                from_branch: "does-not-exist".to_string(),
                from_source: Some(BranchRefSource::Local),
                remote: None,
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::NotFound
    );

    // 2. Pinned commitHash push pushes exact C1 even when branch is at C2
    fs::write(repo.path().join("c1.txt"), "one\n").unwrap();
    git(repo.path(), &["add", "c1.txt"]);
    git(repo.path(), &["commit", "-m", "c1"]);
    let c1 = git(repo.path(), &["rev-parse", "HEAD"]);
    fs::write(repo.path().join("c2.txt"), "two\n").unwrap();
    git(repo.path(), &["add", "c2.txt"]);
    git(repo.path(), &["commit", "-m", "c2"]);
    push_branch_to_remote(
        repo.path(),
        "main",
        "origin",
        PushBranchOptions {
            force_with_lease: false,
            commit_hash: Some(c1.clone()),
        },
    )
    .await
    .unwrap();
    assert_eq!(git(remote.path(), &["rev-parse", "refs/heads/main"]), c1);
    assert_eq!(
        push_branch_to_remote(
            repo.path(),
            "main",
            "origin",
            PushBranchOptions {
                force_with_lease: false,
                commit_hash: Some("bad-sha!".to_string()),
            }
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );

    // 3. Merge conflict in merge_into_unchecked_out_branch leaves target ref untouched
    let wt_parent = TempDir::new().unwrap();
    let wt_a = wt_parent.path().join("a");
    let wt_b = wt_parent.path().join("b");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "task/a",
            wt_a.to_str().unwrap(),
            "release/2.x",
        ],
    );
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "task/b",
            wt_b.to_str().unwrap(),
            "release/2.x",
        ],
    );
    fs::write(wt_a.join("README.md"), "branch a\n").unwrap();
    git(&wt_a, &["add", "-A"]);
    git(&wt_a, &["commit", "-m", "edit a"]);
    let a_oid = git(&wt_a, &["rev-parse", "HEAD"]);
    fs::write(wt_b.join("README.md"), "branch b\n").unwrap();
    git(&wt_b, &["add", "-A"]);
    git(&wt_b, &["commit", "-m", "edit b"]);
    let b_oid = git(&wt_b, &["rev-parse", "HEAD"]);

    merge_into_unchecked_out_branch(
        repo.path(),
        MergeIntoUncheckedOutBranchOptions {
            target_branch: "release/2.x".to_string(),
            task_head_oid: a_oid.clone(),
            commit_message: "land a".to_string(),
            remote: None,
            fallback_worktree_path: None,
            task_id: None,
        },
    )
    .await
    .unwrap();

    let conflict_err = merge_into_unchecked_out_branch(
        repo.path(),
        MergeIntoUncheckedOutBranchOptions {
            target_branch: "release/2.x".to_string(),
            task_head_oid: b_oid,
            commit_message: "land b".to_string(),
            remote: None,
            fallback_worktree_path: None,
            task_id: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(conflict_err.code, MangosteenErrorCode::Conflict);
    assert!(conflict_err.message.contains("README.md"));
    assert_eq!(
        git(repo.path(), &["rev-parse", "refs/heads/release/2.x"]),
        a_oid
    );

    // 4. Squash-merge content landed detection (different SHAs, same content)
    git(repo.path(), &["checkout", "main"]);
    let wt_sq = wt_parent.path().join("sq");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "task/sq",
            wt_sq.to_str().unwrap(),
            "main",
        ],
    );
    fs::write(wt_sq.join("feat_sq.ts"), "export const sq = 1;\n").unwrap();
    git(&wt_sq, &["add", "-A"]);
    git(&wt_sq, &["commit", "-m", "wip: sq"]);
    assert!(!is_branch_content_landed(repo.path(), "main", "task/sq").await);
    fs::write(repo.path().join("feat_sq.ts"), "export const sq = 1;\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "feat: squash landed (#99)"]);
    assert!(is_branch_content_landed(repo.path(), "main", "task/sq").await);
    fs::write(wt_sq.join("extra_sq.ts"), "export const e = 2;\n").unwrap();
    git(&wt_sq, &["add", "-A"]);
    git(&wt_sq, &["commit", "-m", "wip: unmerged extra"]);
    assert!(!is_branch_content_landed(repo.path(), "main", "task/sq").await);

    // 5. CodeRootLock concurrency & re-entrancy
    let r1 = mgs_git::acquire_code_root_lock(
        repo.path(),
        mgs_git::CodeRootLockMode::Read,
        mgs_git::CodeRootLockOwner::kind_only("reader-1"),
        None,
    )
    .unwrap();
    let r2 = mgs_git::acquire_code_root_lock(
        repo.path(),
        mgs_git::CodeRootLockMode::Read,
        mgs_git::CodeRootLockOwner::kind_only("reader-2"),
        None,
    )
    .unwrap();
    assert_eq!(
        mgs_git::acquire_code_root_lock(
            repo.path(),
            mgs_git::CodeRootLockMode::Write,
            mgs_git::CodeRootLockOwner::kind_only("writer"),
            None,
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::RevisionConflict
    );
    drop(r1);
    drop(r2);
    let w1 = mgs_git::acquire_code_root_lock(
        repo.path(),
        mgs_git::CodeRootLockMode::Write,
        mgs_git::CodeRootLockOwner::kind_only("writer-1"),
        None,
    )
    .unwrap();
    // Re-entrant child lease with parent_lease_id succeeds
    let child = mgs_git::acquire_code_root_lock(
        repo.path(),
        mgs_git::CodeRootLockMode::Write,
        mgs_git::CodeRootLockOwner::kind_only("child"),
        Some(&w1.id),
    )
    .unwrap();
    drop(child);
    // Competing reader still rejected while w1 is held
    assert_eq!(
        mgs_git::acquire_code_root_lock(
            repo.path(),
            mgs_git::CodeRootLockMode::Read,
            mgs_git::CodeRootLockOwner::kind_only("reader-3"),
            None,
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::RevisionConflict
    );
    drop(w1);

    // 6. delete_git_refs_with_prefix_sync
    let head_sha = git(repo.path(), &["rev-parse", "HEAD"]);
    git(repo.path(), &["update-ref", "refs/mgs-test/a", &head_sha]);
    git(repo.path(), &["update-ref", "refs/mgs-test/b", &head_sha]);
    mgs_git::delete_git_refs_with_prefix_sync(repo.path(), "refs/mgs-test/");
    assert!(git(repo.path(), &["for-each-ref", "refs/mgs-test/"]).is_empty());
}
