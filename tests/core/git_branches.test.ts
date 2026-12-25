import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkoutMainWorkspaceBranch,
  createLocalBranchFromRef,
  fetchProjectBranches,
  fetchRemoteBranch,
  listGitWorktrees,
  listProjectBranches,
  mergeIntoUncheckedOutBranch,
  pushBranchToRemote,
} from "../../src/core/git.ts";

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

function setupRepoWithRemote(): { repo: string; remote: string } {
  const remote = makeTempDir("mgs-git-remote-");
  git(remote, ["init", "--bare"]);

  const repo = makeTempDir("mgs-git-repo-");
  git(repo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { repo, remote };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("git branch topology & unchecked-out merge primitives", () => {
  test("listProjectBranches returns local/remote topology, ahead/behind counts, and hides task/* branches", async () => {
    const { repo, remote } = setupRepoWithRemote();

    // Create release/2.x locally and push it.
    git(repo, ["checkout", "-b", "release/2.x"]);
    fs.writeFileSync(path.join(repo, "rel.txt"), "v2.0\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "release 2.0"]);
    git(repo, ["push", "-u", "origin", "release/2.x"]);

    // Advance release/2.x on remote from a second clone so local is behind by 1.
    const clone = makeTempDir("mgs-git-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["checkout", "release/2.x"]);
    fs.writeFileSync(path.join(clone, "rel.txt"), "v2.1\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "release 2.1"]);
    git(clone, ["push", "origin", "release/2.x"]);

    // Also create a remote-only branch on remote.
    git(clone, ["checkout", "-b", "release/3.x"]);
    fs.writeFileSync(path.join(clone, "v3.txt"), "v3.0\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "release 3.0"]);
    git(clone, ["push", "-u", "origin", "release/3.x"]);

    // Back to main in primary repo, add a task/* branch and a linked worktree on feat/demo.
    git(repo, ["checkout", "main"]);
    git(repo, ["branch", "task/abc123"]);
    const extraWt = makeTempDir("mgs-git-wt-");
    fs.rmSync(extraWt, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "feat/demo", extraWt, "main"]);

    // Fetch remote updates via fetchProjectBranches.
    const fetched = await fetchProjectBranches(repo);
    expect(fetched.isGitRepo).toBe(true);
    expect(fetched.currentBranch).toBe("main");
    expect(fetched.hasOriginRemote).toBe(true);

    // task/* branches should be hidden by default.
    expect(fetched.local.some((b) => b.name === "task/abc123")).toBe(false);

    const localRelease2 = fetched.local.find((b) => b.name === "release/2.x");
    expect(localRelease2).toBeDefined();
    expect(localRelease2!.behindRemote).toBe(1);
    expect(localRelease2!.aheadRemote).toBe(0);

    const featDemo = fetched.local.find((b) => b.name === "feat/demo");
    expect(featDemo?.checkedOutIn).toBe("worktree");

    // Remote section exposes both remote-only release/3.x and diverged origin/release/2.x.
    const remoteRelease3 = fetched.remote.find((b) => b.name === "release/3.x");
    expect(remoteRelease3?.remoteOnly).toBe(true);
    expect(remoteRelease3?.refName).toBe("refs/remotes/origin/release/3.x");

    const remoteRelease2 = fetched.remote.find((b) => b.name === "release/2.x");
    expect(remoteRelease2?.remoteOnly).toBe(false);
    expect(remoteRelease2?.sameAsLocal).toBe(false);
    expect(remoteRelease2?.head).not.toBe(localRelease2!.head);

    // Same-OID remote branch (`origin/main`) is still exposed with `sameAsLocal: true` so
    // explicit remote selections stay valid after local & remote converge.
    const remoteMain = fetched.remote.find((b) => b.name === "main");
    expect(remoteMain).toBeDefined();
    expect(remoteMain?.remoteOnly).toBe(false);
    expect(remoteMain?.sameAsLocal).toBe(true);
  });

  test("F-3: listGitWorktrees preserves valid entries when a stale worktree is missing and mergeIntoUncheckedOutBranch refuses checked-out target", async () => {
    const { repo } = setupRepoWithRemote();
    const staleDir = makeTempDir("mgs-stale-wt-list-");
    fs.rmSync(staleDir, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "temp/gone", staleDir, "main"]);
    // Manually delete without pruning.
    fs.rmSync(staleDir, { recursive: true, force: true });

    const entries = await listGitWorktrees(repo, { strict: true });
    const mainEntry = entries.find((e) => e.isMain);
    expect(mainEntry?.branch).toBe("main");
    expect(mainEntry?.missing).toBe(false);
    const staleEntry = entries.find((e) => e.branch === "temp/gone");
    expect(staleEntry?.missing).toBe(true);
    expect(staleEntry?.prunable).toBe(true);

    // Direct call to mergeIntoUncheckedOutBranch against checked-out `main` fails closed.
    const headOid = git(repo, ["rev-parse", "HEAD"]);
    await expect(
      mergeIntoUncheckedOutBranch(repo, {
        targetBranch: "main",
        taskHeadOid: headOid,
        commitMessage: "should reject checked-out main",
      }),
    ).rejects.toThrow("已在工作区检出");
  });

  test("createLocalBranchFromRef respects exact local vs remote refs and rejects task/ prefix", async () => {
    const { repo, remote } = setupRepoWithRemote();
    const clone = makeTempDir("mgs-git-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["checkout", "-b", "hotfix/base"]);
    fs.writeFileSync(path.join(clone, "hf.txt"), "hotfix\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "hotfix base"]);
    git(clone, ["push", "-u", "origin", "hotfix/base"]);
    const remoteOid = git(clone, ["rev-parse", "HEAD"]);

    await fetchProjectBranches(repo);

    await expect(
      createLocalBranchFromRef(repo, { newBranch: "task/forbidden", fromBranch: "main", fromSource: "local" }),
    ).rejects.toThrow("task/");

    const created = await createLocalBranchFromRef(repo, {
      newBranch: "feat/from-remote",
      fromBranch: "hotfix/base",
      fromSource: "remote",
    });
    expect(created.branch.name).toBe("feat/from-remote");
    expect(created.branch.head).toBe(remoteOid);
    // Main checkout should remain on main.
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });

  test("checkoutMainWorkspaceBranch guards dirty tree, active main task, and worktree lock", async () => {
    const { repo } = setupRepoWithRemote();
    git(repo, ["branch", "release/2.x", "main"]);

    await expect(
      checkoutMainWorkspaceBranch(repo, { branch: "release/2.x", source: "local", hasActiveMainDirTask: true }),
    ).rejects.toThrow("主目录当前有任务正在运行");

    fs.writeFileSync(path.join(repo, "dirty.txt"), "uncommitted\n");
    await expect(
      checkoutMainWorkspaceBranch(repo, { branch: "release/2.x", source: "local" }),
    ).rejects.toThrow("未提交改动");

    fs.rmSync(path.join(repo, "dirty.txt"));
    const res = await checkoutMainWorkspaceBranch(repo, { branch: "release/2.x", source: "local" });
    expect(res.switched).toBe(true);
    expect(res.branch).toBe("release/2.x");
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("release/2.x");
  });

  test("mergeIntoUncheckedOutBranch performs fast-forward and 3-way merge without touching dirty main checkout", async () => {
    const { repo } = setupRepoWithRemote();

    // Create release/2.x branch.
    git(repo, ["checkout", "-b", "release/2.x"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "base-a\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "base a"]);
    const relBaseOid = git(repo, ["rev-parse", "HEAD"]);

    // Create task commit ahead of release/2.x.
    git(repo, ["checkout", "-b", "task/t1"]);
    fs.writeFileSync(path.join(repo, "b.txt"), "from-task-1\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: add b"]);
    const task1Head = git(repo, ["rev-parse", "HEAD"]);

    // Switch main checkout back to main and make main DIRTY.
    git(repo, ["checkout", "main"]);
    fs.writeFileSync(path.join(repo, "README.md"), "local dirty edit on main\n");

    // 1. Fast-forward merge into unchecked-out release/2.x succeeds despite dirty main.
    const ffRes = await mergeIntoUncheckedOutBranch(repo, {
      targetBranch: "release/2.x",
      taskHeadOid: task1Head,
      commitMessage: "feat: add b",
      taskId: "task-t1",
    });
    expect(ffRes.mode).toBe("fast_forward");
    expect(ffRes.landedHash).toBe(task1Head);
    expect(git(repo, ["rev-parse", "refs/heads/release/2.x"])).toBe(task1Head);
    // Main checkout remained on main with its dirty edit intact.
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("local dirty edit on main\n");

    // 2. Non-FF 3-way merge from an older sibling branch based on relBaseOid.
    const wt2 = makeTempDir("mgs-git-wt2-");
    fs.rmSync(wt2, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "task/t2", wt2, relBaseOid]);
    fs.writeFileSync(path.join(wt2, "c.txt"), "from-task-2\n");
    git(wt2, ["add", "-A"]);
    git(wt2, ["commit", "-m", "feat: add c"]);
    const task2Head = git(wt2, ["rev-parse", "HEAD"]);

    const mergeRes = await mergeIntoUncheckedOutBranch(repo, {
      targetBranch: "release/2.x",
      taskHeadOid: task2Head,
      commitMessage: "feat: add c",
      fallbackWorktreePath: wt2,
      taskId: "task-t2",
    });
    expect(mergeRes.mode).toBe("merge_tree");
    expect(git(repo, ["rev-parse", "refs/heads/release/2.x"])).toBe(mergeRes.landedHash);
    // Verify both b.txt and c.txt exist in merged release/2.x tree.
    const treeFiles = git(repo, ["ls-tree", "--name-only", "refs/heads/release/2.x"]).split(/\r?\n/);
    expect(treeFiles).toContain("b.txt");
    expect(treeFiles).toContain("c.txt");
    // Main checkout is STILL untouched on main with its dirty edit.
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("local dirty edit on main\n");

    // 3. Conflict detection aborts cleanly without moving release/2.x.
    const wt3 = makeTempDir("mgs-git-wt3-");
    fs.rmSync(wt3, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "task/t3", wt3, relBaseOid]);
    fs.writeFileSync(path.join(wt3, "b.txt"), "conflicting-b\n");
    git(wt3, ["add", "-A"]);
    git(wt3, ["commit", "-m", "conflict b"]);
    const task3Head = git(wt3, ["rev-parse", "HEAD"]);

    await expect(
      mergeIntoUncheckedOutBranch(repo, {
        targetBranch: "release/2.x",
        taskHeadOid: task3Head,
        commitMessage: "conflict b",
        fallbackWorktreePath: wt3,
        taskId: "task-t3",
      }),
    ).rejects.toThrow("冲突");
    expect(git(repo, ["rev-parse", "refs/heads/release/2.x"])).toBe(mergeRes.landedHash);
  });

  test("mergeIntoUncheckedOutBranch creates local branch from origin/<target> when local ref is absent", async () => {
    const { repo, remote } = setupRepoWithRemote();
    const clone = makeTempDir("mgs-git-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    git(clone, ["checkout", "-b", "release/remote-only"]);
    fs.writeFileSync(path.join(clone, "ro.txt"), "v1\n");
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-m", "ro init"]);
    git(clone, ["push", "-u", "origin", "release/remote-only"]);
    const remoteTip = git(clone, ["rev-parse", "HEAD"]);

    await fetchProjectBranches(repo);
    const wt = makeTempDir("mgs-git-wt-ro-");
    fs.rmSync(wt, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "task/ro1", wt, remoteTip]);
    fs.writeFileSync(path.join(wt, "ro2.txt"), "v2\n");
    git(wt, ["add", "-A"]);
    git(wt, ["commit", "-m", "feat: ro2"]);
    const taskHead = git(wt, ["rev-parse", "HEAD"]);

    const res = await mergeIntoUncheckedOutBranch(repo, {
      targetBranch: "release/remote-only",
      taskHeadOid: taskHead,
      commitMessage: "feat: ro2",
      taskId: "task-ro1",
    });
    expect(res.createdLocalBranch).toBe(true);
    expect(res.mode).toBe("fast_forward");
    expect(git(repo, ["rev-parse", "refs/heads/release/remote-only"])).toBe(taskHead);
  });

  test("Unicode/Chinese branch names work natively across create, list, checkout, push, and fetch", async () => {
    const { repo, remote } = setupRepoWithRemote();
    const created = await createLocalBranchFromRef(repo, {
      newBranch: "功能/中文测试分支",
      fromBranch: "main",
      fromSource: "local",
    });
    expect(created.branch.name).toBe("功能/中文测试分支");
    expect(created.branches.local.some((b) => b.name === "功能/中文测试分支")).toBe(true);

    const switched = await checkoutMainWorkspaceBranch(repo, {
      branch: "功能/中文测试分支",
      source: "local",
    });
    expect(switched.switched).toBe(true);
    expect(switched.branch).toBe("功能/中文测试分支");
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("功能/中文测试分支");

    fs.writeFileSync(path.join(repo, "cn-push.txt"), "hello cn push\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: 中文分支提交"]);
    const cnHead = git(repo, ["rev-parse", "HEAD"]);

    await pushBranchToRemote(repo, "功能/中文测试分支", "origin");
    expect(git(remote, ["rev-parse", "refs/heads/功能/中文测试分支"])).toBe(cnHead);

    const clone = makeTempDir("mgs-git-cn-clone-");
    execFileSync("git", ["clone", remote, clone], { stdio: "ignore" });
    const fetched = await fetchRemoteBranch(clone, "功能/中文测试分支", "origin");
    expect(fetched.ok).toBe(true);
    expect(git(clone, ["rev-parse", "refs/remotes/origin/功能/中文测试分支"])).toBe(cnHead);
  });

  test("pushBranchToRemote and fetchRemoteBranch use full refspecs so '+main' never force-pushes or fetches 'main'", async () => {
    const { repo, remote } = setupRepoWithRemote();

    // Advance remote main independently via a separate clone so remote main has a unique commit.
    const other = makeTempDir("mgs-git-plus-other-");
    execFileSync("git", ["clone", "-b", "main", remote, other], { stdio: "ignore" });
    fs.writeFileSync(path.join(other, "remote-only-main.txt"), "precious remote main commit\n");
    git(other, ["add", "-A"]);
    git(other, ["commit", "-m", "remote main exclusive commit"]);
    git(other, ["push", "origin", "main"]);
    const remoteMainOid = git(remote, ["rev-parse", "refs/heads/main"]);

    // Local repo still has older `main`, and creates a branch literally named `+main`.
    git(repo, ["checkout", "-b", "+main"]);
    fs.writeFileSync(path.join(repo, "plus-main.txt"), "plus main payload\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feat: commit on +main"]);
    const plusMainOid = git(repo, ["rev-parse", "HEAD"]);

    // Pushing `+main` (without forceWithLease) MUST ONLY update remote `refs/heads/+main`,
    // and MUST NOT force-push local `main` over remote `refs/heads/main`.
    await pushBranchToRemote(repo, "+main", "origin", { forceWithLease: false });
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(remoteMainOid);
    expect(git(remote, ["rev-parse", "refs/heads/+main"])).toBe(plusMainOid);

    // Fetching `+main` in another clone MUST update `refs/remotes/origin/+main` and keep `origin/main` intact.
    const fetched = await fetchRemoteBranch(other, "+main", "origin");
    expect(fetched.ok).toBe(true);
    expect(git(other, ["rev-parse", "refs/remotes/origin/+main"])).toBe(plusMainOid);
    expect(git(other, ["rev-parse", "refs/remotes/origin/main"])).toBe(remoteMainOid);
  });
});
