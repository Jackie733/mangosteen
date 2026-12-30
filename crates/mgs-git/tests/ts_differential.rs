//! Live TS-vs-Rust differential parity suite.
//!
//! Invokes `bun` directly against `/home/tsien/code/workbench-rust/src/core/git.ts` on the
//! exact same temporary Git repositories and asserts exact field-by-field parity with `mgs-git`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use mgs_git::{
    CaptureWorkingTreeOptions, ListProjectBranchesOptions, MergeTreeConflictOptions,
    ObserveCommitChangesOptions, ObserveGitChangesOptions, ReadGitCommitFileResult,
    SnapshotOptions, capture_git_sync_baseline, capture_working_tree_tree_oid,
    compute_commit_content_tree_fingerprint, compute_dirty_overlay_hash, count_commits_between,
    get_git_remote_url, get_head_commit_info, has_merge_commits_between,
    inspect_merge_tree_conflict, is_ancestor_commit, is_branch_content_landed,
    is_pure_git_sync_after_turn, list_git_worktrees, list_project_branches,
    list_recent_commit_subjects, observe_commit_changes, observe_git_changes,
    observe_git_dirty_status, observe_git_snapshot, observe_incremental_diff,
    observe_snapshot_incremental_diff, read_current_git_branch, read_git_commit_file,
    resolve_default_base_branch, resolve_git_commit_env, resolve_git_commit_env_async,
    resolve_snapshot_parent_head,
};
use serde_json::Value;
use tempfile::TempDir;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn find_bun() -> Option<String> {
    if let Ok(out) = Command::new("bun").arg("--version").output()
        && out.status.success()
    {
        return Some("bun".to_string());
    }
    None
}

fn run_ts_probe(bun: &str, script: &str) -> Value {
    let out = Command::new(bun)
        .arg("-e")
        .arg(script)
        .current_dir(repo_root())
        .output()
        .expect("spawn bun");
    assert!(
        out.status.success(),
        "bun script failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).expect("parse bun JSON output")
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "DiffTest")
        .env("GIT_AUTHOR_EMAIL", "difftest@local")
        .env("GIT_COMMITTER_NAME", "DiffTest")
        .env("GIT_COMMITTER_EMAIL", "difftest@local")
        .output()
        .expect("git spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn strip_captured_at(val: &mut Value) {
    if let Some(obj) = val.as_object_mut() {
        obj.remove("capturedAt");
        for v in obj.values_mut() {
            strip_captured_at(v);
        }
    } else if let Some(arr) = val.as_array_mut() {
        for v in arr {
            strip_captured_at(v);
        }
    }
}

#[tokio::test]
async fn differential_ts_vs_rust_git_parity() {
    let Some(bun) = find_bun() else {
        eprintln!("bun not found in PATH; skipping live TS differential check");
        return;
    };

    // Setup rich test repository with remote, worktree, commits, merge, dirty/binary/oversized/renamed files
    let remote = TempDir::new().unwrap();
    git(remote.path(), &["init", "--bare", "-b", "main"]);

    let repo = TempDir::new().unwrap();
    git(repo.path(), &["init", "-b", "main"]);
    git(repo.path(), &["config", "user.name", "DiffTest"]);
    git(repo.path(), &["config", "user.email", "difftest@local"]);
    fs::write(repo.path().join("README.md"), "# demo\nline2\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "init"]);
    let c0 = git(repo.path(), &["rev-parse", "HEAD"]);
    git(
        repo.path(),
        &["remote", "add", "origin", remote.path().to_str().unwrap()],
    );
    git(repo.path(), &["push", "-u", "origin", "main"]);

    // Add sub dir, symlink, regular file, wip commit, normal commit
    let sub = repo.path().join("packages/web");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("app.ts"), "export const x = 1;\n").unwrap();
    fs::write(repo.path().join("rename_me.txt"), "alpha\nbeta\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("README.md", repo.path().join("readme_link")).unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "wip(task-1): checkpoint"]);
    fs::write(sub.join("app.ts"), "export const x = 2;\n").unwrap();
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "feat: update app"]);
    let c2 = git(repo.path(), &["rev-parse", "HEAD"]);

    // Create a feature branch + linked worktree + task/* branch
    git(repo.path(), &["branch", "task/hidden-1"]);
    let wt_holder = TempDir::new().unwrap();
    let wt_path = wt_holder.path().join("wt-feat");
    git(
        repo.path(),
        &[
            "worktree",
            "add",
            "-b",
            "feat/linked",
            wt_path.to_str().unwrap(),
            &c0,
        ],
    );
    fs::write(wt_path.join("feat.txt"), "from feat\n").unwrap();
    git(&wt_path, &["add", "-A"]);
    git(&wt_path, &["commit", "-m", "feat: linked branch"]);
    let feat_head = git(&wt_path, &["rev-parse", "HEAD"]);

    // Make working tree dirty: modified tracked, renamed staged, untracked text, untracked binary,
    // oversized untracked (>64KiB), plus .mangosteen/ noise
    fs::write(repo.path().join("README.md"), "# demo updated\nline2\n").unwrap();
    git(repo.path(), &["mv", "rename_me.txt", "renamed_done.txt"]);
    fs::write(repo.path().join("untracked_utf8.txt"), "你好\n世界\n").unwrap();
    fs::write(
        repo.path().join("untracked_bin.dat"),
        [0x89u8, 0x50, 0x00, 0x0a],
    )
    .unwrap();
    fs::write(repo.path().join("oversized.txt"), "Z".repeat(70 * 1024)).unwrap();
    fs::create_dir_all(repo.path().join(".mangosteen")).unwrap();
    fs::write(repo.path().join(".mangosteen/state.json"), "{}\n").unwrap();

    // Also create a WIP snapshot commit for snapshot incremental diff & parent unwrap
    let wip_snap =
        capture_working_tree_tree_oid(repo.path(), "HEAD", CaptureWorkingTreeOptions::default())
            .await
            .unwrap();

    // Unborn repo & non-git repo
    let unborn = TempDir::new().unwrap();
    git(unborn.path(), &["init", "-b", "main"]);
    fs::write(unborn.path().join("hello.txt"), "unborn\n").unwrap();
    git(unborn.path(), &["add", "hello.txt"]);

    let non_git = TempDir::new().unwrap();

    // Run TS reference functions in a single bun invocation on the exact same directories!
    let repo_str = serde_json::to_string(repo.path().to_str().unwrap()).unwrap();
    let sub_str = serde_json::to_string(sub.to_str().unwrap()).unwrap();
    let unborn_str = serde_json::to_string(unborn.path().to_str().unwrap()).unwrap();
    let non_git_str = serde_json::to_string(non_git.path().to_str().unwrap()).unwrap();
    let c0_str = serde_json::to_string(&c0).unwrap();
    let c2_str = serde_json::to_string(&c2).unwrap();
    let feat_str = serde_json::to_string(&feat_head).unwrap();
    let wip_str = serde_json::to_string(&wip_snap).unwrap();

    let ts_script = format!(
        r#"
import * as g from "./src/core/git.ts";

const repo = {repo_str};
const sub = {sub_str};
const unborn = {unborn_str};
const nonGit = {non_git_str};
const c0 = {c0_str};
const c2 = {c2_str};
const feat = {feat_str};
const wip = {wip_str};

const out = {{
  snapshot: await g.observeGitSnapshot(repo, {{ bypassCoalesce: true }}),
  dirtyStatus: await g.observeGitDirtyStatus(repo),
  commitFp: await g.computeCommitContentTreeFingerprint(repo, c2),
  changesDirty: await g.observeGitChanges(repo),
  changesBaseline: await g.observeGitChanges(repo, {{ sinceHead: c0 }}),
  changesBadBaseline: await g.observeGitChanges(repo, {{ sinceHead: "deadbeefdeadbeef" }}),
  changesTruncated: await g.observeGitChanges(repo, {{ maxDiffBytes: 120 }}),
  changesSub: await g.observeGitChanges(sub),
  changesUnborn: await g.observeGitChanges(unborn),
  changesNonGit: await g.observeGitChanges(nonGit),
  commitChangesC0: await g.observeCommitChanges(repo, c0),
  commitChangesC2: await g.observeCommitChanges(repo, c2),
  commitChangesBad: await g.observeCommitChanges(repo, "not-a-sha"),
  incDiff: await g.observeIncrementalDiff(repo, c0),
  snapIncDiff: await g.observeSnapshotIncrementalDiff(repo, c0, wip),
  snapParentWip: await g.resolveSnapshotParentHead(repo, wip),
  snapParentReal: await g.resolveSnapshotParentHead(repo, c2),
  blobOk: (() => {{ return null; }})(),
  headInfo: await g.getHeadCommitInfo(repo),
  headInfoUnborn: await g.getHeadCommitInfo(unborn),
  countBetween: await g.countCommitsBetween(repo, c0, c2),
  recentSubjects: await g.listRecentCommitSubjects(repo, "HEAD", 20),
  remoteUrl: await g.getGitRemoteUrl(repo, "origin"),
  currentBranch: await g.readCurrentGitBranch(repo),
  currentBranchUnborn: await g.readCurrentGitBranch(unborn),
  defaultBase: await g.resolveDefaultBaseBranch(repo, "origin"),
  worktrees: await g.listGitWorktrees(repo, {{ strict: true }}),
  projectBranches: await g.listProjectBranches(repo),
  isAncTrue: await g.isAncestorCommit(repo, c0, c2),
  isAncFalse: await g.isAncestorCommit(repo, c2, feat),
  hasMerges: await g.hasMergeCommitsBetween(repo, c0, c2),
  mergeTreeClean: await g.inspectMergeTreeConflict(repo, {{ leftRef: c2, rightRef: feat }}),
  landedFalse: await g.isBranchContentLanded(repo, "main", "feat/linked"),
  landedTrue: await g.isBranchContentLanded(repo, "main", c0),
  overlayHash: await g.computeDirtyOverlayHash(repo),
  syncBaseline: await g.captureGitSyncBaseline(repo),
  commitEnv: await g.resolveGitCommitEnvAsync(repo),
  fileOk: await g.readGitCommitFile(repo, c2, "packages/web/app.ts", 1024),
  fileSub: await g.readGitCommitFile(sub, c2, "app.ts", 1024),
  fileTooLarge: await g.readGitCommitFile(repo, c2, "packages/web/app.ts", 4),
  fileNotFound: await g.readGitCommitFile(repo, c2, "nope.txt", 1024),
  fileNotFile: await g.readGitCommitFile(repo, c2, "packages", 1024),
  fileCommitMissing: await g.readGitCommitFile(repo, "badref", "README.md", 1024),
}};

if (out.fileOk.kind === "ok") out.fileOk = {{ kind: "ok", bytes: Array.from(out.fileOk.bytes) }};
if (out.fileSub.kind === "ok") out.fileSub = {{ kind: "ok", bytes: Array.from(out.fileSub.bytes) }};
console.log(JSON.stringify(out));
"#
    );

    let ts = run_ts_probe(&bun, &ts_script);

    // 1. Snapshot & dirty status & commit content-tree fingerprint
    let rs_snap = observe_git_snapshot(
        repo.path(),
        SnapshotOptions {
            bypass_coalesce: true,
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(rs_snap.head, ts["snapshot"]["head"].as_str().unwrap());
    assert_eq!(rs_snap.dirty, ts["snapshot"]["dirty"].as_bool().unwrap());
    assert_eq!(
        rs_snap.fingerprint,
        ts["snapshot"]["fingerprint"].as_str().unwrap(),
        "Working-tree content fingerprint MUST match TS byte-for-byte"
    );

    let rs_dirty = observe_git_dirty_status(repo.path())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rs_dirty.dirty,
        ts["dirtyStatus"]["dirty"].as_bool().unwrap()
    );
    assert_eq!(
        rs_dirty.files_count,
        ts["dirtyStatus"]["filesCount"].as_u64().unwrap()
    );

    let rs_commit_fp = compute_commit_content_tree_fingerprint(repo.path(), &c2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rs_commit_fp, ts["commitFp"].as_str().unwrap());

    // 2. observeGitChanges across all 7 scenarios (exact JSON parity modulo capturedAt!)
    let compare_obs = |label: &str, rs_obs: mgs_git::GitObservation, ts_val: &Value| {
        let mut rs_json = serde_json::to_value(rs_obs).unwrap();
        let mut ts_json = ts_val.clone();
        strip_captured_at(&mut rs_json);
        strip_captured_at(&mut ts_json);
        assert_eq!(rs_json, ts_json, "GitObservation mismatch for {label}");
    };

    compare_obs(
        "changesDirty",
        observe_git_changes(repo.path(), ObserveGitChangesOptions::default())
            .await
            .unwrap(),
        &ts["changesDirty"],
    );
    compare_obs(
        "changesBaseline",
        observe_git_changes(
            repo.path(),
            ObserveGitChangesOptions {
                since_head: Some(c0.clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap(),
        &ts["changesBaseline"],
    );
    compare_obs(
        "changesBadBaseline",
        observe_git_changes(
            repo.path(),
            ObserveGitChangesOptions {
                since_head: Some("deadbeefdeadbeef".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap(),
        &ts["changesBadBaseline"],
    );
    compare_obs(
        "changesTruncated",
        observe_git_changes(
            repo.path(),
            ObserveGitChangesOptions {
                max_diff_bytes: 120,
                ..Default::default()
            },
        )
        .await
        .unwrap(),
        &ts["changesTruncated"],
    );
    compare_obs(
        "changesSub",
        observe_git_changes(&sub, ObserveGitChangesOptions::default())
            .await
            .unwrap(),
        &ts["changesSub"],
    );
    compare_obs(
        "changesUnborn",
        observe_git_changes(unborn.path(), ObserveGitChangesOptions::default())
            .await
            .unwrap(),
        &ts["changesUnborn"],
    );
    compare_obs(
        "changesNonGit",
        observe_git_changes(non_git.path(), ObserveGitChangesOptions::default())
            .await
            .unwrap(),
        &ts["changesNonGit"],
    );

    // 3. observeCommitChanges
    for (label, hash, ts_key) in [
        ("commitChangesC0", c0.as_str(), "commitChangesC0"),
        ("commitChangesC2", c2.as_str(), "commitChangesC2"),
        ("commitChangesBad", "not-a-sha", "commitChangesBad"),
    ] {
        let rs_res =
            observe_commit_changes(repo.path(), hash, ObserveCommitChangesOptions::default())
                .await
                .unwrap();
        assert_eq!(rs_res.found, ts[ts_key]["found"].as_bool().unwrap());
        assert_eq!(
            serde_json::to_value(rs_res.diff_stats).unwrap(),
            ts[ts_key]["diffStats"],
            "diffStats mismatch for {label}"
        );
        compare_obs(label, rs_res.observation, &ts[ts_key]["observation"]);
    }

    // 4. Incremental diff, snapshot incremental diff, resolveSnapshotParentHead
    let rs_inc =
        observe_incremental_diff(repo.path(), &c0, mgs_git::DEFAULT_INCREMENTAL_DIFF_BYTES)
            .await
            .unwrap();
    assert_eq!(rs_inc.ok, ts["incDiff"]["ok"].as_bool().unwrap());
    assert_eq!(
        serde_json::to_value(&rs_inc.files).unwrap(),
        ts["incDiff"]["files"]
    );
    assert_eq!(rs_inc.diff, ts["incDiff"]["diff"].as_str().unwrap());
    assert_eq!(
        rs_inc.truncated,
        ts["incDiff"]["truncated"].as_bool().unwrap()
    );

    let rs_snap_inc = observe_snapshot_incremental_diff(
        repo.path(),
        &c0,
        &wip_snap,
        mgs_git::DEFAULT_SNAPSHOT_INCREMENTAL_DIFF_BYTES,
    )
    .await
    .unwrap();
    assert_eq!(rs_snap_inc.ok, ts["snapIncDiff"]["ok"].as_bool().unwrap());
    assert_eq!(
        serde_json::to_value(&rs_snap_inc.files).unwrap(),
        ts["snapIncDiff"]["files"]
    );
    assert_eq!(
        rs_snap_inc.diff,
        ts["snapIncDiff"]["diff"].as_str().unwrap()
    );

    assert_eq!(
        resolve_snapshot_parent_head(repo.path(), &wip_snap)
            .await
            .unwrap()
            .as_deref(),
        ts["snapParentWip"].as_str()
    );
    assert_eq!(
        resolve_snapshot_parent_head(repo.path(), &c2)
            .await
            .unwrap()
            .as_deref(),
        ts["snapParentReal"].as_str()
    );

    // 5. readGitCommitFile parity
    assert_eq!(
        read_git_commit_file(repo.path(), &c2, "packages/web/app.ts", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::Ok(
            ts["fileOk"]["bytes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap() as u8)
                .collect()
        )
    );
    assert_eq!(
        read_git_commit_file(&sub, &c2, "app.ts", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::Ok(
            ts["fileSub"]["bytes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap() as u8)
                .collect()
        )
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c2, "packages/web/app.ts", 4)
            .await
            .unwrap(),
        ReadGitCommitFileResult::TooLarge {
            size: ts["fileTooLarge"]["size"].as_u64().unwrap()
        }
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c2, "nope.txt", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::NotFound
    );
    assert_eq!(
        read_git_commit_file(repo.path(), &c2, "packages", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::NotFile
    );
    assert_eq!(
        read_git_commit_file(repo.path(), "badref", "README.md", 1024)
            .await
            .unwrap(),
        ReadGitCommitFileResult::CommitMissing
    );

    // 6. Commits & branches & worktrees
    let rs_head = get_head_commit_info(repo.path()).await.unwrap().unwrap();
    assert_eq!(
        rs_head.commit_hash,
        ts["headInfo"]["commitHash"].as_str().unwrap()
    );
    assert_eq!(
        rs_head.short_hash,
        ts["headInfo"]["shortHash"].as_str().unwrap()
    );
    assert_eq!(rs_head.subject, ts["headInfo"]["subject"].as_str().unwrap());
    assert_eq!(rs_head.branch.as_deref(), ts["headInfo"]["branch"].as_str());
    assert!(get_head_commit_info(unborn.path()).await.unwrap().is_none());
    assert!(ts["headInfoUnborn"].is_null());

    assert_eq!(
        count_commits_between(repo.path(), &c0, &c2).await.unwrap(),
        ts["countBetween"].as_u64().unwrap()
    );
    assert_eq!(
        serde_json::to_value(
            list_recent_commit_subjects(repo.path(), "HEAD", 20)
                .await
                .unwrap()
        )
        .unwrap(),
        ts["recentSubjects"]
    );
    assert_eq!(
        get_git_remote_url(repo.path(), "origin")
            .await
            .unwrap()
            .as_deref(),
        ts["remoteUrl"].as_str()
    );
    assert_eq!(
        read_current_git_branch(repo.path())
            .await
            .unwrap()
            .as_deref(),
        ts["currentBranch"].as_str()
    );
    assert_eq!(
        read_current_git_branch(unborn.path())
            .await
            .unwrap()
            .as_deref(),
        ts["currentBranchUnborn"].as_str()
    );
    assert_eq!(
        resolve_default_base_branch(repo.path(), "origin", true)
            .await
            .unwrap()
            .as_deref(),
        ts["defaultBase"].as_str()
    );

    let rs_wts = list_git_worktrees(repo.path(), true).await.unwrap();
    assert_eq!(rs_wts.len(), ts["worktrees"].as_array().unwrap().len());
    for (r, t) in rs_wts
        .iter()
        .zip(ts["worktrees"].as_array().unwrap().iter())
    {
        assert_eq!(r.path, t["path"].as_str().unwrap());
        assert_eq!(r.head.as_deref(), t["head"].as_str());
        assert_eq!(r.branch.as_deref(), t["branch"].as_str());
        assert_eq!(r.is_main, t["isMain"].as_bool().unwrap());
        assert_eq!(r.detached, t["detached"].as_bool().unwrap());
        assert_eq!(r.bare, t["bare"].as_bool().unwrap());
        assert_eq!(r.prunable, t["prunable"].as_bool().unwrap());
        assert_eq!(r.missing, t["missing"].as_bool().unwrap());
    }

    let rs_branches = list_project_branches(repo.path(), ListProjectBranchesOptions::default())
        .await
        .unwrap();
    let rs_branches_json = serde_json::to_value(&rs_branches).unwrap();
    // Normalize `remoteName: null` on local items (protocol omits `None` on `remoteName`, TS sets `null`)
    let mut ts_branches_norm = ts["projectBranches"].clone();
    if let Some(arr) = ts_branches_norm["local"].as_array_mut() {
        for item in arr {
            if let Some(obj) = item.as_object_mut()
                && obj.get("remoteName") == Some(&Value::Null)
            {
                obj.remove("remoteName");
            }
        }
    }
    assert_eq!(
        rs_branches_json, ts_branches_norm,
        "ProjectBranchesResponse mismatch between TS and Rust"
    );

    // 7. Merge & ancestry & squash-landed detection
    assert_eq!(
        is_ancestor_commit(repo.path(), &c0, &c2).await,
        ts["isAncTrue"].as_bool().unwrap()
    );
    assert_eq!(
        is_ancestor_commit(repo.path(), &c2, &feat_head).await,
        ts["isAncFalse"].as_bool().unwrap()
    );
    assert_eq!(
        has_merge_commits_between(repo.path(), &c0, &c2).await,
        ts["hasMerges"].as_bool().unwrap()
    );
    let rs_mt = inspect_merge_tree_conflict(
        repo.path(),
        MergeTreeConflictOptions {
            base_ref: None,
            left_ref: c2.clone(),
            right_ref: feat_head.clone(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        rs_mt.clean,
        ts["mergeTreeClean"]["clean"].as_bool().unwrap()
    );
    assert_eq!(
        serde_json::to_value(&rs_mt.conflict_files).unwrap(),
        ts["mergeTreeClean"]["conflictFiles"]
    );
    assert_eq!(
        rs_mt.unavailable,
        ts["mergeTreeClean"]["unavailable"].as_bool().unwrap()
    );
    assert_eq!(
        is_branch_content_landed(repo.path(), "main", "feat/linked").await,
        ts["landedFalse"].as_bool().unwrap()
    );
    assert_eq!(
        is_branch_content_landed(repo.path(), "main", &c0).await,
        ts["landedTrue"].as_bool().unwrap()
    );

    // 8. Dirty overlay hash (EXACT SHA-256 parity!) & sync baseline & commit env
    let rs_overlay = compute_dirty_overlay_hash(repo.path()).await.unwrap();
    assert_eq!(
        rs_overlay.as_deref(),
        ts["overlayHash"].as_str(),
        "computeDirtyOverlayHash SHA-256 MUST match TS byte-for-byte"
    );
    let rs_sync_base = capture_git_sync_baseline(repo.path())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rs_sync_base.head,
        ts["syncBaseline"]["head"].as_str().unwrap()
    );
    assert_eq!(
        rs_sync_base.reflog_count,
        ts["syncBaseline"]["reflogCount"].as_u64().unwrap()
    );
    assert_eq!(
        rs_sync_base.dirty_overlay_hash.as_deref(),
        ts["syncBaseline"]["dirtyOverlayHash"].as_str()
    );
    assert!(
        !is_pure_git_sync_after_turn(repo.path(), Some(&rs_sync_base), Some(&c2))
            .await
            .unwrap()
    );

    let rs_env_sync = resolve_git_commit_env(repo.path());
    let rs_env_async = resolve_git_commit_env_async(repo.path()).await;
    for k in [
        "GIT_AUTHOR_NAME",
        "GIT_COMMITTER_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_EMAIL",
    ] {
        assert_eq!(
            rs_env_sync.get(k).map(String::as_str),
            ts["commitEnv"][k].as_str()
        );
        assert_eq!(
            rs_env_async.get(k).map(String::as_str),
            ts["commitEnv"][k].as_str()
        );
    }
}
