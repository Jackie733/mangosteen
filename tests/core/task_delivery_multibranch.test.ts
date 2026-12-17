import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  commitTaskAttachedBranch,
  createTask,
  createTaskPr,
  createTaskWorktree,
  getTaskDiff,
  initProject,
  mergeTaskToMain,
  readTaskState,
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
});
