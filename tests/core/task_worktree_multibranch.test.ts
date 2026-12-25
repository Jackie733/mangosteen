import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  detectWorktreeFileOverlaps,
  ensureTaskWorktreeMounted,
  initProject,
  inspectTaskWorktree,
  isTaskOwnedEphemeralBranch,
  mergeTaskToMain,
  readTaskState,
  recycleIdleCleanWorktrees,
  syncTaskWorktreeWithMain,
} from "../../src/core/engine.ts";
import { fetchProjectBranches } from "../../src/core/git.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    },
  })
    .toString("utf8")
    .trim();
}

function setupMultiBranchRepo(): { repo: string; remote: string; mainHead: string; rel2Head: string; featHead: string } {
  const remote = makeTempDir("mgs-mb-remote-");
  git(remote, ["init", "--bare"]);

  const repo = makeTempDir("mgs-mb-repo-");
  git(repo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "main-v1\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "main init"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  const mainHead = git(repo, ["rev-parse", "HEAD"]);

  // release/2.x branch with distinct content.
  git(repo, ["checkout", "-b", "release/2.x"]);
  fs.writeFileSync(path.join(repo, "release.txt"), "v2-base\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "release 2.x base"]);
  git(repo, ["push", "-u", "origin", "release/2.x"]);
  const rel2Head = git(repo, ["rev-parse", "HEAD"]);

  // Existing feature branch with 2 historical commits.
  git(repo, ["checkout", "-b", "feat/pay", "main"]);
  fs.writeFileSync(path.join(repo, "pay.txt"), "step 1\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "pay history 1"]);
  fs.writeFileSync(path.join(repo, "pay.txt"), "step 1\nstep 2\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "pay history 2"]);
  git(repo, ["push", "-u", "origin", "feat/pay"]);
  const featHead = git(repo, ["rev-parse", "HEAD"]);

  // Return main checkout to main.
  git(repo, ["checkout", "main"]);

  return { repo, remote, mainHead, rel2Head, featHead };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("task_worktree multi-branch & attach mode", () => {
  test("spawn mode faithfully checks out requested local vs remote ref instead of main HEAD (Strategy A)", async () => {
    const { repo, remote, mainHead, rel2Head } = setupMultiBranchRepo();
    await initProject(repo);

    // Advance origin/release/2.x in a separate clone while local release/2.x stays at rel2Head.
    const clone = makeTempDir("mgs-mb-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["checkout", "release/2.x"]);
    fs.writeFileSync(path.join(clone, "release.txt"), "v2-remote-newer\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "remote advance"]);
    git(clone, ["push", "origin", "release/2.x"]);
    const remoteRel2Head = git(clone, ["rev-parse", "HEAD"]);
    await fetchProjectBranches(repo);

    // 1. Explicitly pick local release/2.x -> MUST start at local rel2Head (not mainHead, not remoteRel2Head).
    const tLocal = await createTask(repo, { title: "Local release task" });
    const wtLocal = await createTaskWorktree(repo, tLocal.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });
    expect(wtLocal.branchMode).toBe("spawn");
    expect(wtLocal.branchOwned).toBe(true);
    expect(wtLocal.baseBranch).toBe("release/2.x");
    expect(wtLocal.baseRef).toBe("refs/heads/release/2.x");
    expect(wtLocal.baseHead).toBe(rel2Head);
    expect(wtLocal.baseHead).not.toBe(mainHead);
    expect(git(wtLocal.path!, ["rev-parse", "HEAD"])).toBe(rel2Head);
    expect(fs.readFileSync(path.join(wtLocal.path!, "release.txt"), "utf8")).toBe("v2-base\n");

    // 2. Explicitly pick remote origin/release/2.x -> MUST start at remoteRel2Head.
    const tRemote = await createTask(repo, { title: "Remote release task" });
    const wtRemote = await createTaskWorktree(repo, tRemote.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "remote",
    });
    expect(wtRemote.baseBranch).toBe("release/2.x");
    expect(wtRemote.baseRef).toBe("refs/remotes/origin/release/2.x");
    expect(wtRemote.baseHead).toBe(remoteRel2Head);
    expect(git(wtRemote.path!, ["rev-parse", "HEAD"])).toBe(remoteRel2Head);
    expect(fs.readFileSync(path.join(wtRemote.path!, "release.txt"), "utf8")).toBe("v2-remote-newer\n");
  });

  test("attach mode checks out existing branch, guards deletion on cleanup/recycle, and rejects double checkout", async () => {
    const { repo, featHead } = setupMultiBranchRepo();
    await initProject(repo);

    const tAttach = await createTask(repo, { title: "Continue feat/pay" });
    const wt = await createTaskWorktree(repo, tAttach.id, {
      branchMode: "attach",
      branch: "feat/pay",
      branchSource: "local",
    });
    expect(wt.branchMode).toBe("attach");
    expect(wt.branchOwned).toBe(false);
    expect(isTaskOwnedEphemeralBranch(wt)).toBe(false);
    expect(wt.branch).toBe("feat/pay");
    expect(wt.baseHead).toBe(featHead);
    expect(wt.baseBranch).toBe("main");
    expect(git(wt.path!, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feat/pay");

    // Initial inspection should report 0 changes (prior history is NOT counted as task diff).
    const initialInsp = await inspectTaskWorktree(repo, tAttach.id, { syncIndex: false });
    expect(initialInsp.aheadCommits).toBe(0);
    expect(initialInsp.diffStats.filesChanged).toBe(0);

    // Second task attempting to attach same branch must fail with conflict.
    const tDup = await createTask(repo, { title: "Dup attach" });
    await expect(
      createTaskWorktree(repo, tDup.id, { branchMode: "attach", branch: "feat/pay", branchSource: "local" }),
    ).rejects.toThrow("占用");

    // Make a committed edit on feat/pay.
    fs.writeFileSync(path.join(wt.path!, "pay-new.txt"), "new work\n");
    git(wt.path!, ["add", "-A"]);
    git(wt.path!, ["commit", "-m", "feat: new pay work"]);
    const afterCommitHead = git(wt.path!, ["rev-parse", "HEAD"]);

    // Cleanup (even with deleteBranch: true) MUST unmount worktree WITHOUT deleting feat/pay branch ref!
    // Also committed work on an attached branch is safe, so dryRun should NOT report at-risk unsaved work when tree is clean.
    const dry = await cleanupTaskWorktree(repo, tAttach.id, { dryRun: true });
    expect(dry.hadUnsavedWork).toBe(false);

    const cleaned = await cleanupTaskWorktree(repo, tAttach.id, { force: true, deleteBranch: true });
    expect(cleaned.cleaned).toBe(true);
    expect(fs.existsSync(wt.path!)).toBe(false);
    // Branch ref MUST still exist at afterCommitHead!
    expect(git(repo, ["rev-parse", "refs/heads/feat/pay"])).toBe(afterCommitHead);

    // Task state retains branch name and can transparently remount feat/pay later.
    const afterCleanupState = readTaskState(repo, tAttach.id);
    expect(afterCleanupState.worktree.path).toBeNull();
    expect(afterCleanupState.worktree.branch).toBe("feat/pay");

    const remounted = await ensureTaskWorktreeMounted(repo, tAttach.id);
    expect(remounted.remounted).toBe(true);
    expect(remounted.worktree.branchMode).toBe("attach");
    expect(remounted.worktree.branch).toBe("feat/pay");
    expect(git(remounted.codeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feat/pay");
    expect(git(remounted.codeRoot, ["rev-parse", "HEAD"])).toBe(afterCommitHead);

    // Idle recycle also preserves feat/pay ref.
    const recycled = await recycleIdleCleanWorktrees(repo, { overrideIdleHours: 0.000001, now: Date.now() + 60_000 });
    expect(recycled).toContain(tAttach.id);
    expect(git(repo, ["rev-parse", "refs/heads/feat/pay"])).toBe(afterCommitHead);
  });

  test("cascade fast-forward and file overlap detection are strictly isolated by baseBranch", async () => {
    const { repo, rel2Head } = setupMultiBranchRepo();
    await initProject(repo);

    // Task A & B on main, Task C on release/2.x.
    const tMain1 = await createTask(repo, { title: "Main 1" });
    const wtMain1 = await createTaskWorktree(repo, tMain1.id, { branchMode: "spawn", branch: "main", branchSource: "local" });

    const tMain2 = await createTask(repo, { title: "Main 2" });
    const wtMain2 = await createTaskWorktree(repo, tMain2.id, { branchMode: "spawn", branch: "main", branchSource: "local" });

    const tRel = await createTask(repo, { title: "Release 2 task" });
    const wtRel = await createTaskWorktree(repo, tRel.id, { branchMode: "spawn", branch: "release/2.x", branchSource: "local" });

    // Edit same file `shared.txt` in tMain1 and tRel -> different baseBranch, should NOT report overlap!
    fs.writeFileSync(path.join(wtMain1.path!, "shared.txt"), "main-edit\n");
    fs.writeFileSync(path.join(wtRel.path!, "shared.txt"), "rel-edit\n");
    const overlapsDifferentBase = await detectWorktreeFileOverlaps(repo);
    expect(overlapsDifferentBase[tMain1.id]).toBeUndefined();
    expect(overlapsDifferentBase[tRel.id]).toBeUndefined();

    // Edit same file `shared.txt` in tMain2 -> same baseBranch (main) as tMain1, MUST report overlap!
    fs.writeFileSync(path.join(wtMain2.path!, "shared.txt"), "main-edit-2\n");
    const overlapsSameBase = await detectWorktreeFileOverlaps(repo);
    expect(overlapsSameBase[tMain1.id]?.some((p) => p.taskId === tMain2.id && p.files.includes("shared.txt"))).toBe(true);

    // Reset tMain2 and tRel to clean, then merge tMain1 into main.
    git(wtMain2.path!, ["checkout", "--", "shared.txt"]);
    git(wtRel.path!, ["checkout", "--", "shared.txt"]);

    const { delivery, cascadeResults } = await mergeTaskToMain(repo, tMain1.id, { commitMessage: "feat: main update" });
    expect(delivery.targetBranch).toBe("main");

    // Clean sibling on main (tMain2) SHOULD fast-forward to main's new head.
    expect(cascadeResults.find((r) => r.taskId === tMain2.id)?.status).toBe("synced");
    expect(git(wtMain2.path!, ["rev-parse", "HEAD"])).toBe(delivery.commitHash!);

    // Clean task on release/2.x (tRel) MUST NOT be polluted or reset to main!
    expect(cascadeResults.find((r) => r.taskId === tRel.id)).toBeUndefined();
    expect(git(wtRel.path!, ["rev-parse", "HEAD"])).toBe(rel2Head);
  });

  test("attach mode syncTaskWorktreeWithMain merges upstream without resetting pre-existing branch history", async () => {
    const { repo, featHead } = setupMultiBranchRepo();
    await initProject(repo);

    // Advance main with a non-conflicting file.
    fs.writeFileSync(path.join(repo, "upstream.txt"), "from main\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "main advance"]);

    const tAttach = await createTask(repo, { title: "Sync feat/pay" });
    const wt = await createTaskWorktree(repo, tAttach.id, { branchMode: "attach", branch: "feat/pay", branchSource: "local" });

    const syncRes = await syncTaskWorktreeWithMain(repo, tAttach.id);
    expect(syncRes.synced).toBe(true);
    expect(syncRes.conflict).toBe(false);
    // Pre-existing feat/pay commits MUST still be in git history (not wiped by reset --hard).
    const log = git(wt.path!, ["log", "--format=%s", "-n", "10"]);
    expect(log).toContain("pay history 2");
    expect(log).toContain("main advance");
    expect(git(wt.path!, ["merge-base", "--is-ancestor", featHead, "HEAD"]) !== undefined).toBe(true);
  });

  test("F-4: cascade fast-forward matches full baseRef and never resets a diverged remote-based task", async () => {
    const { repo, remote } = setupMultiBranchRepo();
    await initProject(repo);

    // Diverge origin/release/2.x from local release/2.x:
    // 1. Advance origin/release/2.x in a separate clone.
    const clone = makeTempDir("mgs-f4-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["checkout", "release/2.x"]);
    fs.writeFileSync(path.join(clone, "remote-only.txt"), "from origin\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "origin release 2.x commit"]);
    git(clone, ["push", "origin", "release/2.x"]);
    const originRel2Head = git(clone, ["rev-parse", "HEAD"]);
    await fetchProjectBranches(repo);

    // 2. Advance local release/2.x with a separate local-only commit so local & remote are diverged.
    git(repo, ["checkout", "release/2.x"]);
    fs.writeFileSync(path.join(repo, "local-only.txt"), "from local\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "local release 2.x commit"]);
    git(repo, ["checkout", "main"]);

    // Create 3 tasks on release/2.x: 2 from local refs/heads/release/2.x and 1 from refs/remotes/origin/release/2.x.
    const tLocalMerge = await createTask(repo, { title: "Local release merge" });
    const wtLocalMerge = await createTaskWorktree(repo, tLocalMerge.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(wtLocalMerge.path!, "fix.txt"), "local fix\n");

    const tLocalClean = await createTask(repo, { title: "Local release clean sibling" });
    const wtLocalClean = await createTaskWorktree(repo, tLocalClean.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });

    const tRemoteClean = await createTask(repo, { title: "Remote release clean task" });
    const wtRemoteClean = await createTaskWorktree(repo, tRemoteClean.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "remote",
    });
    expect(git(wtRemoteClean.path!, ["rev-parse", "HEAD"])).toBe(originRel2Head);

    // Merge tLocalMerge into local release/2.x.
    const { delivery, cascadeResults } = await mergeTaskToMain(repo, tLocalMerge.id, {
      commitMessage: "fix: local release 2.x",
    });

    // Clean local sibling SHOULD fast-forward to local release/2.x's new tip.
    expect(cascadeResults.find((r) => r.taskId === tLocalClean.id)?.status).toBe("synced");
    expect(git(wtLocalClean.path!, ["rev-parse", "HEAD"])).toBe(delivery.commitHash!);

    // Clean remote-based task MUST NOT be hard-reset to local release/2.x!
    expect(cascadeResults.find((r) => r.taskId === tRemoteClean.id)).toBeUndefined();
    expect(git(wtRemoteClean.path!, ["rev-parse", "HEAD"])).toBe(originRel2Head);
    expect(fs.existsSync(path.join(wtRemoteClean.path!, "remote-only.txt"))).toBe(true);
  });

  test("Unicode/Chinese branch names work end-to-end across spawn, attach, inspect, and merge", async () => {
    const { repo } = setupMultiBranchRepo();
    await initProject(repo);

    const cnBaseBranch = "发布/中文主分支";
    const cnFeatureBranch = "功能/支付重构_2026";
    git(repo, ["checkout", "-b", cnBaseBranch]);
    fs.writeFileSync(path.join(repo, "cn-base.txt"), "base-v1\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: 初始化中文基线分支"]);
    const cnBaseHead = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "-b", cnFeatureBranch]);
    fs.writeFileSync(path.join(repo, "cn-feat.txt"), "feat-v1\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: 中文特性提交"]);
    git(repo, ["checkout", "main"]);

    // 1. Spawn mode from Chinese base branch
    const tSpawn = await createTask(repo, { title: "基于中文分支新建会话" });
    const wtSpawn = await createTaskWorktree(repo, tSpawn.id, {
      branchMode: "spawn",
      branch: cnBaseBranch,
      branchSource: "local",
    });
    expect(wtSpawn.enabled).toBe(true);
    expect(wtSpawn.baseBranch).toBe(cnBaseBranch);
    expect(wtSpawn.baseRef).toBe(`refs/heads/${cnBaseBranch}`);
    expect(git(wtSpawn.path!, ["rev-parse", "HEAD"])).toBe(cnBaseHead);

    fs.writeFileSync(path.join(wtSpawn.path!, "spawn-change.txt"), "hello cn\n");
    const inspSpawn = await inspectTaskWorktree(repo, tSpawn.id, { fresh: true });
    expect(readTaskState(repo, tSpawn.id).worktree.baseBranch).toBe(cnBaseBranch);
    expect(inspSpawn.dirty).toBe(true);

    const { delivery } = await mergeTaskToMain(repo, tSpawn.id, {
      targetBranch: cnBaseBranch,
      commitMessage: "feat: 合入中文分支改动",
    });
    expect(delivery.targetBranch).toBe(cnBaseBranch);
    expect(git(repo, ["rev-parse", `refs/heads/${cnBaseBranch}`])).toBe(delivery.commitHash!);

    // 2. Attach mode directly on Chinese feature branch with Chinese upstream baseBranch
    const tAttach = await createTask(repo, { title: "续写中文特性分支" });
    const wtAttach = await createTaskWorktree(repo, tAttach.id, {
      branchMode: "attach",
      branch: cnFeatureBranch,
      branchSource: "local",
      baseBranch: cnBaseBranch,
    });
    expect(wtAttach.enabled).toBe(true);
    expect(wtAttach.branch).toBe(cnFeatureBranch);
    expect(wtAttach.baseBranch).toBe(cnBaseBranch);
    expect(git(wtAttach.path!, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(cnFeatureBranch);

    fs.writeFileSync(path.join(wtAttach.path!, "cn-session.txt"), "session commit\n");
    git(wtAttach.path!, ["add", "-A"]);
    git(wtAttach.path!, ["commit", "-m", "feat: 会话内新提交"]);

    const inspAttach = await inspectTaskWorktree(repo, tAttach.id, { fresh: true });
    expect(inspAttach.aheadCommits).toBe(1);
    expect(inspAttach.behindCommits).toBe(1);
  });

  test("long multi-segment Chinese baseline branch crossing 512-byte full-ref boundary creates, persists, inspects, and merges cleanly", async () => {
    const { repo } = setupMultiBranchRepo();
    await initProject(repo);

    // 3 segments x 56 CJK chars (168 bytes each) + 2 slashes = 506 bytes;
    // with `refs/heads/` prefix = 517 bytes (> 512), with `refs/remotes/origin/` = 526 bytes.
    const seg = "分".repeat(56);
    const longCnBranch = `${seg}/${seg}/${seg}`;
    expect(Buffer.byteLength(longCnBranch, "utf8")).toBe(506);
    expect(Buffer.byteLength(`refs/heads/${longCnBranch}`, "utf8")).toBe(517);

    git(repo, ["checkout", "-b", longCnBranch]);
    fs.writeFileSync(path.join(repo, "long-cn.txt"), "long cn base\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: 超长中文基线分支"]);
    const longHead = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "超长中文基线任务" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "spawn",
      branch: longCnBranch,
      branchSource: "local",
    });
    expect(wt.enabled).toBe(true);
    expect(wt.baseBranch).toBe(longCnBranch);
    expect(wt.baseRef).toBe(`refs/heads/${longCnBranch}`);
    expect(git(wt.path!, ["rev-parse", "HEAD"])).toBe(longHead);

    // Re-reading persisted task.json and inspecting worktree must both succeed without corrupt_record.
    const persisted = readTaskState(repo, task.id);
    expect(persisted.worktree.baseRef).toBe(`refs/heads/${longCnBranch}`);
    expect(persisted.worktree.baseBranch).toBe(longCnBranch);

    fs.writeFileSync(path.join(wt.path!, "long-cn-edit.txt"), "updated\n");
    const insp = await inspectTaskWorktree(repo, task.id, { fresh: true });
    expect(insp.dirty).toBe(true);

    const { delivery } = await mergeTaskToMain(repo, task.id, {
      targetBranch: longCnBranch,
      commitMessage: "feat: 合入超长中文分支",
    });
    expect(delivery.targetBranch).toBe(longCnBranch);
    expect(git(repo, ["rev-parse", `refs/heads/${longCnBranch}`])).toBe(delivery.commitHash!);
  });
});
