import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  commitTaskAttachedBranch,
  commitTaskWipCheckpoint,
  createTask,
  createTaskPr,
  createTaskWorktree,
  ensureTaskWorktreeMounted,
  getTaskDiff,
  initProject,
  mergeTaskToMain,
  pushTaskDeliveryToRemote,
  readTaskState,
  recordTaskReview,
  syncTaskWorktreeWithMain,
  updateProjectConfig,
} from "../../src/core/engine.ts";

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

function setupRepo(): { repo: string; remote: string } {
  const remote = makeTempDir("mgs-deliv-remote-");
  git(remote, ["init", "--bare"]);

  const repo = makeTempDir("mgs-deliv-repo-");
  git(repo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "app.txt"), "main\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init main"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);

  git(repo, ["checkout", "-b", "release/2.x"]);
  fs.writeFileSync(path.join(repo, "rel2.txt"), "v2\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init release 2.x"]);
  git(repo, ["push", "-u", "origin", "release/2.x"]);

  git(repo, ["checkout", "-b", "feat/billing", "main"]);
  fs.writeFileSync(path.join(repo, "bill.txt"), "existing-1\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "billing history 1"]);
  fs.writeFileSync(path.join(repo, "bill.txt"), "existing-1\nexisting-2\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "billing history 2"]);
  git(repo, ["push", "-u", "origin", "feat/billing"]);

  git(repo, ["checkout", "main"]);
  return { repo, remote };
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

describe("task_delivery multi-branch non-intrusive merge & attach delivery", () => {
  test("merges release/2.x task into unchecked-out release/2.x while main is dirty without switching main", async () => {
    const { repo } = setupRepo();
    await initProject(repo);

    // Make main DIRTY with uncommitted edits.
    fs.writeFileSync(path.join(repo, "app.txt"), "dirty main edit\n");

    const task = await createTask(repo, { title: "Fix release 2.x bug" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(wt.path!, "fix.txt"), "fixed\n");

    // Diff reports targetBranchCheckedOutIn === "none" and targetWorktreeDirty === false despite mainDirty === true.
    const diff = await getTaskDiff(repo, task.id);
    expect(diff.mainDirty).toBe(true);
    expect(diff.targetBranchCheckedOutIn).toBe("none");
    expect(diff.targetWorktreeDirty).toBe(false);

    const { delivery } = await mergeTaskToMain(repo, task.id, {
      commitMessage: "fix: release 2.x bug",
      push: true,
    });
    expect(delivery.mode).toBe("local_merge");
    expect(delivery.targetBranch).toBe("release/2.x");
    expect(delivery.pushedToRemote).toBe(true);
    expect(git(repo, ["rev-parse", "refs/heads/release/2.x"])).toBe(delivery.commitHash!);
    // Main checkout remained on main and preserved dirty edit!
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(fs.readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("dirty main edit\n");
  });

  test("commitTaskAttachedBranch squashes only new task commits, preserves prior history, pushes non-force, and keeps branch ref", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    const priorHistoryTip = git(repo, ["rev-parse", "refs/heads/feat/billing"]);

    const task = await createTask(repo, { title: "Add invoice export" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/billing",
      branchSource: "local",
    });

    // Simulate two WIP edits during the task.
    fs.writeFileSync(path.join(wt.path!, "invoice.txt"), "draft 1\n");
    git(wt.path!, ["add", "-A"]);
    git(wt.path!, ["commit", "-m", `wip(${task.id}): turn 1`]);
    fs.writeFileSync(path.join(wt.path!, "invoice.txt"), "final invoice\n");

    const { delivery } = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat(billing): add invoice export",
      push: true,
      releaseLocalWorktree: true,
    });

    expect(delivery.mode).toBe("branch_commit");
    expect(delivery.targetBranch).toBe("feat/billing");
    expect(delivery.pushedToRemote).toBe(true);
    // Worktree directory released, task closed, branch ref preserved on task state & Git.
    expect(fs.existsSync(wt.path!)).toBe(false);
    const closedState = readTaskState(repo, task.id);
    expect(closedState.status).toBe("closed");
    expect(closedState.worktree.path).toBeNull();
    expect(closedState.worktree.branch).toBe("feat/billing");

    // Verify parent of new commit is EXACTLY priorHistoryTip (previous 2 commits untouched!).
    const newParent = git(repo, ["rev-parse", "refs/heads/feat/billing^"]);
    expect(newParent).toBe(priorHistoryTip);
    const log = git(repo, ["log", "--format=%s", "-n", "3", "refs/heads/feat/billing"]).split(/\r?\n/);
    expect(log).toEqual(["feat(billing): add invoice export", "billing history 2", "billing history 1"]);
    // Verify pushed to origin/feat/billing.
    expect(git(repo, ["rev-parse", "refs/remotes/origin/feat/billing"])).toBe(delivery.commitHash!);
  });

  test("createTaskPr prioritizes task worktree.baseBranch over project github.defaultBaseBranch", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    await updateProjectConfig(repo, {
      github: { repo: "owner/demo", defaultBaseBranch: "main" },
    });

    const task = await createTask(repo, { title: "Release 2 PR" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(wt.path!, "pr-change.txt"), "hello\n");

    let capturedBaseBranch = "";
    const { pr } = await createTaskPr(repo, task.id, {
      commitMessage: "feat: release 2 change",
      githubDeps: {
        whichGh: () => "/usr/bin/gh",
        runGh: async (_ghBin, args) => {
          if (args[0] === "pr" && args[1] === "list") {
            return { code: 0, stdout: "[]", stderr: "" };
          }
          if (args[0] === "pr" && args[1] === "create") {
            const baseIdx = args.indexOf("--base");
            capturedBaseBranch = baseIdx >= 0 ? args[baseIdx + 1] ?? "" : "";
            return { code: 0, stdout: "https://github.com/owner/demo/pull/42\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });

    expect(capturedBaseBranch).toBe("release/2.x");
    expect(pr.baseBranch).toBe("release/2.x");
  });

  test("F-1: commitTaskAttachedBranch preserves dirty worktree and fails loudly when git commit signing fails", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    const priorTip = git(repo, ["rev-parse", "refs/heads/feat/billing"]);

    const task = await createTask(repo, { title: "Signed commit failure" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/billing",
      branchSource: "local",
    });

    // Write uncommitted edit, then force git commit to fail (simulating GPG signing failure).
    const editPath = path.join(wt.path!, "unsaved.txt");
    fs.writeFileSync(editPath, "must not be lost\n", "utf8");
    git(wt.path!, ["config", "commit.gpgsign", "true"]);
    git(wt.path!, ["config", "gpg.program", "/bin/false"]);

    await expect(
      commitTaskAttachedBranch(repo, task.id, {
        commitMessage: "feat: should fail signing",
        releaseLocalWorktree: true,
      }),
    ).rejects.toThrow("保留 Worktree");

    // Worktree directory and uncommitted file MUST remain intact, and task must stay open without delivery.
    expect(fs.existsSync(wt.path!)).toBe(true);
    expect(fs.readFileSync(editPath, "utf8")).toBe("must not be lost\n");
    const afterState = readTaskState(repo, task.id);
    expect(afterState.status).toBe("open");
    expect(afterState.delivery).toBeNull();
    expect(git(repo, ["rev-parse", "refs/heads/feat/billing"])).toBe(priorTip);
  });

  test("F-3: stale unpruned worktree registration does not bypass dirty main merge protection", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    const initialMainHead = git(repo, ["rev-parse", "refs/heads/main"]);

    // Create an unrelated worktree and manually delete its directory without running `git worktree prune`.
    const staleWtPath = makeTempDir("mgs-stale-wt-");
    fs.rmSync(staleWtPath, { recursive: true, force: true });
    git(repo, ["worktree", "add", "-b", "temp/stale", staleWtPath, "main"]);
    fs.rmSync(staleWtPath, { recursive: true, force: true });

    // Create a spawn task based on main and edit a file in it.
    const task = await createTask(repo, { title: "Main merge under stale wt" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "spawn",
      branch: "main",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(wt.path!, "new-main-file.txt"), "hello\n", "utf8");

    // Make main (currently checked out on `main`) dirty.
    fs.writeFileSync(path.join(repo, "app.txt"), "uncommitted main edit\n", "utf8");

    // Merge MUST be blocked by main dirty check rather than silently updating refs/heads/main via object-layer merge.
    await expect(mergeTaskToMain(repo, task.id, { commitMessage: "feat: blocked by dirty main" })).rejects.toThrow(
      "未提交改动",
    );
    expect(git(repo, ["rev-parse", "refs/heads/main"])).toBe(initialMainHead);
    expect(fs.readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("uncommitted main edit\n");
  });

  test("attach staged commit (releaseLocalWorktree=false) advances baseHead so milestone 2 never re-squashes milestone 1", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/milestones"]);
    fs.writeFileSync(path.join(repo, "base.txt"), "seed\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: seed branch"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Multi-milestone attach" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/milestones",
      branchSource: "local",
      baseBranch: "main",
    });

    // Milestone 1
    fs.writeFileSync(path.join(wt.path!, "m1.txt"), "milestone 1\n", "utf8");
    const res1 = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat: milestone 1",
      releaseLocalWorktree: false,
    });
    expect(res1.delivery.commitHash).toBeTruthy();
    expect(res1.delivery.codeTreeHash).toBeTruthy();
    const afterM1 = readTaskState(repo, task.id);
    expect(afterM1.status).toBe("open");
    expect(afterM1.worktree.baseHead).toBe(res1.delivery.commitHash ?? null);

    // Milestone 2
    fs.writeFileSync(path.join(wt.path!, "m2.txt"), "milestone 2\n", "utf8");
    const res2 = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat: milestone 2",
      releaseLocalWorktree: true,
    });
    expect(res2.delivery.commitHash).not.toBe(res1.delivery.commitHash);

    // Both milestone commits must remain distinct in git log!
    const subjects = git(repo, ["log", "-3", "--format=%s", "feat/milestones"]).split("\n");
    expect(subjects[0]).toBe("feat: milestone 2");
    expect(subjects[1]).toBe("feat: milestone 1");
    expect(subjects[2]).toBe("feat: seed branch");
  });

  test("attach commit after syncTaskWorktreeWithMain collapses WIP commits with custom message while preserving merge ancestry", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/sync-attach"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "v0\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: attach seed"]);
    const floorHead = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Attach sync squash" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/sync-attach",
      branchSource: "local",
      baseBranch: "main",
    });

    // Turn 1 WIP commit on attach branch
    fs.writeFileSync(path.join(wt.path!, "part1.txt"), "one\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "part 1");

    // Advance main and sync into attach worktree (creates merge commit)
    fs.writeFileSync(path.join(repo, "main-update.txt"), "from main\n", "utf8");
    git(repo, ["add", "main-update.txt"]);
    git(repo, ["commit", "-m", "chore: advance main"]);
    const mainHead = git(repo, ["rev-parse", "refs/heads/main"]);

    const synced = await syncTaskWorktreeWithMain(repo, task.id);
    expect(synced.synced).toBe(true);

    // Turn 2 edit after sync
    fs.writeFileSync(path.join(wt.path!, "part2.txt"), "two\n", "utf8");

    const delivered = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat: clean combined attach delivery",
      releaseLocalWorktree: true,
    });
    expect(delivered.delivery.commitHash).toBeTruthy();
    expect(delivered.delivery.codeTreeHash).toBeTruthy();

    // Commit message matches user input, no wip(...) left, AND parents preserve both floorHead and mainHead!
    const topSubject = git(repo, ["log", "-1", "--format=%s", "feat/sync-attach"]);
    expect(topSubject).toBe("feat: clean combined attach delivery");
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", "feat/sync-attach"]).split(" ").slice(1);
    expect(parents).toEqual([floorHead, mainHead]);
    expect(git(repo, ["show", "feat/sync-attach:part1.txt"])).toBe("one");
    expect(git(repo, ["show", "feat/sync-attach:part2.txt"])).toBe("two");
    expect(git(repo, ["show", "feat/sync-attach:main-update.txt"])).toBe("from main");
  });

  test("ensureTaskWorktreeMounted recovers deleted local attach branch from origin/<branch>", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/remote-recover"]);
    fs.writeFileSync(path.join(repo, "r.txt"), "remote\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: remote branch"]);
    git(repo, ["push", "-u", "origin", "feat/remote-recover"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Remote recover attach" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/remote-recover",
      branchSource: "local",
      baseBranch: "main",
    });

    // Release worktree and delete local branch while origin/feat/remote-recover still exists
    git(repo, ["worktree", "remove", "--force", wt.path!]);
    git(repo, ["branch", "-D", "feat/remote-recover"]);

    const mounted = await ensureTaskWorktreeMounted(repo, task.id);
    expect(mounted.remounted).toBe(true);
    expect(fs.existsSync(path.join(mounted.codeRoot, "r.txt"))).toBe(true);
    expect(git(mounted.codeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feat/remote-recover");
  });

  test("attach delivery preserves manual user merge commits instead of rewriting them as platform syncs", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/manual-merge"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "v0\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: attach seed"]);
    git(repo, ["checkout", "main"]);

    // Create an unrelated side branch that the user merges manually inside the worktree
    git(repo, ["checkout", "-b", "feat/side-upstream"]);
    fs.writeFileSync(path.join(repo, "side.txt"), "side\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: side branch commit"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Manual merge preserve" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/manual-merge",
      branchSource: "local",
      baseBranch: "main",
    });

    // User manually merges feat/side-upstream with a custom merge message
    git(wt.path!, ["merge", "--no-ff", "-m", "Merge feat/side-upstream manually", "feat/side-upstream"]);
    const manualMergeHash = git(wt.path!, ["rev-parse", "HEAD"]);

    // Agent then creates a WIP commit on top of the manual merge
    fs.writeFileSync(path.join(wt.path!, "after-merge.txt"), "after\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "after manual merge");

    const delivered = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat: trailing work after manual merge",
      releaseLocalWorktree: false,
    });

    expect(delivered.delivery.commitHash).toBeTruthy();
    const topSubject = git(repo, ["log", "-1", "--format=%s", "feat/manual-merge"]);
    expect(topSubject).toBe("feat: trailing work after manual merge");
    // Parent of the squashed trailing work MUST be the exact untouched manual merge commit!
    const topParent = git(repo, ["rev-parse", "feat/manual-merge^1"]);
    expect(topParent).toBe(manualMergeHash);
    expect(git(repo, ["log", "-1", "--format=%s", manualMergeHash])).toBe("Merge feat/side-upstream manually");
  });

  test("attach sync-history squash honors commit.gpgSign=true and aborts delivery when signing fails", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/signed-attach"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "v0\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: attach seed"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Signed sync squash" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/signed-attach",
      branchSource: "local",
      baseBranch: "main",
    });

    fs.writeFileSync(path.join(wt.path!, "part1.txt"), "one\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "part 1");

    // Advance main and sync into attach worktree (creates platform sync(taskId): merge)
    fs.writeFileSync(path.join(repo, "main-advance.txt"), "m\n", "utf8");
    git(repo, ["add", "main-advance.txt"]);
    git(repo, ["commit", "-m", "chore: advance main"]);
    const synced = await syncTaskWorktreeWithMain(repo, task.id);
    expect(synced.synced).toBe(true);
    const preDeliverHead = git(wt.path!, ["rev-parse", "HEAD"]);

    // Enable GPG signing with a deliberately failing gpg program right before delivery squash
    git(wt.path!, ["config", "commit.gpgSign", "true"]);
    git(wt.path!, ["config", "gpg.program", "/bin/false"]);

    await expect(
      commitTaskAttachedBranch(repo, task.id, {
        commitMessage: "feat: must fail unsigned",
        releaseLocalWorktree: true,
      }),
    ).rejects.toThrow("创建压缩交付提交失败");

    // Worktree and branch tip must remain intact (never unsigned or released on failure)
    expect(fs.existsSync(wt.path!)).toBe(true);
    expect(git(wt.path!, ["rev-parse", "HEAD"])).toBe(preDeliverHead);
  });

  test("attach delivery refuses to rewrite an unrelated branch checked out in the worktree at the same commit", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/pinned-task"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "v0\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: seed"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Pinned branch check" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/pinned-task",
      branchSource: "local",
      baseBranch: "main",
    });

    fs.writeFileSync(path.join(wt.path!, "p1.txt"), "1\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "p1");
    fs.writeFileSync(path.join(repo, "m.txt"), "main\n", "utf8");
    git(repo, ["add", "m.txt"]);
    git(repo, ["commit", "-m", "advance main"]);
    await syncTaskWorktreeWithMain(repo, task.id);

    // Switch worktree to an unrelated branch pointing at the exact same HEAD commit
    const sharedTip = git(wt.path!, ["rev-parse", "HEAD"]);
    git(wt.path!, ["checkout", "-b", "feat/unrelated-same-tip"]);

    await expect(
      commitTaskAttachedBranch(repo, task.id, {
        commitMessage: "feat: must not rewrite unrelated branch",
        releaseLocalWorktree: false,
      }),
    ).rejects.toThrow("与任务分支 feat/pinned-task 不一致");

    // Neither branch was rewritten
    expect(git(repo, ["rev-parse", "refs/heads/feat/unrelated-same-tip"])).toBe(sharedTip);
    expect(git(repo, ["rev-parse", "refs/heads/feat/pinned-task"])).toBe(sharedTip);
  });

  test("pushTaskDeliveryToRemote binds to the confirmed delivery commit and rejects stale retry or newer WIP commits", async () => {
    const { repo, remote } = setupRepo();
    await initProject(repo);
    git(repo, ["checkout", "-b", "feat/push-pin"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "v0\n", "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feat: seed"]);
    git(repo, ["push", "-u", "origin", "feat/push-pin"]);
    git(repo, ["checkout", "main"]);

    const task = await createTask(repo, { title: "Pinned push retry" });
    const wt = await createTaskWorktree(repo, task.id, {
      branchMode: "attach",
      branch: "feat/push-pin",
      branchSource: "local",
      baseBranch: "main",
    });

    // Local staged commit (keeps worktree, does not push yet)
    fs.writeFileSync(path.join(wt.path!, "m1.txt"), "milestone1\n", "utf8");
    const delivered = await commitTaskAttachedBranch(repo, task.id, {
      commitMessage: "feat: milestone 1",
      push: false,
      releaseLocalWorktree: false,
    });
    const deliveredHash = delivered.delivery.commitHash!;

    // Mismatched expectedCommitHash is rejected immediately
    await expect(
      pushTaskDeliveryToRemote(repo, task.id, { expectedCommitHash: "0000000000000000000000000000000000000000" }),
    ).rejects.toThrow("交付提交已过期");

    // User continues working and produces a WIP commit on feat/push-pin -> stale retry must NOT publish WIP!
    fs.writeFileSync(path.join(wt.path!, "wip.txt"), "unfinished wip\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "unfinished wip");
    const remoteBefore = git(remote, ["rev-parse", "refs/heads/feat/push-pin"]);

    await expect(
      pushTaskDeliveryToRemote(repo, task.id, { expectedCommitHash: deliveredHash }),
    ).rejects.toThrow("已包含后续新提交");

    // Remote must NOT have received the WIP commit
    expect(git(remote, ["rev-parse", "refs/heads/feat/push-pin"])).toBe(remoteBefore);
  });

  test("mergeTaskToMain computes delivery.codeTreeHash from actual landed merge commit so diverged 3-way merge marks pre-merge review stale", async () => {
    const { repo } = setupRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Diverged 3-way merge review hash" });
    const wt = await createTaskWorktree(repo, task.id);

    fs.writeFileSync(path.join(wt.path!, "task-only.ts"), "export const taskOnly = 1;\n", "utf8");
    await commitTaskWipCheckpoint(repo, task.id, "task edit");
    const preMergeDiff = await getTaskDiff(repo, task.id);
    const preMergeHash = preMergeDiff.observation.fingerprint!;
    expect(preMergeHash).toBeTruthy();

    await recordTaskReview(repo, task.id, {
      id: "rev-pre-merge",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "pass",
      summary: "Pre-merge review passed",
      markdown: "Looks good",
      reviewedCodeTreeHash: preMergeHash,
      reviewedAt: Date.now(),
      findings: [],
    });

    // Advance main with an independent file so mergeTaskToMain creates a real 3-way merge commit
    fs.writeFileSync(path.join(repo, "main-only.ts"), "export const mainOnly = 2;\n", "utf8");
    git(repo, ["add", "main-only.ts"]);
    git(repo, ["commit", "-m", "feat: independent main change"]);

    const merged = await mergeTaskToMain(repo, task.id, { commitMessage: "feat: merge with diverged main" });
    expect(merged.delivery.codeTreeHash).toBeTruthy();
    // Actual merged tree includes main-only.ts too, so its fingerprint MUST differ from pre-merge worktree review hash!
    expect(merged.delivery.codeTreeHash).not.toBe(preMergeHash);
  });
});
