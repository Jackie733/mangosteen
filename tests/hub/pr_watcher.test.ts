import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  createTaskWorktree,
  initProject,
  readTaskState,
  recordTaskDelivery,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import type { PendingElicitationItem, TaskSummary } from "../../src/core/types.ts";
import { PrWatcher } from "../../src/hub/pr_watcher.ts";
import { buildAttentionQueueItems } from "../../src/web/components/mangosteen/AttentionQueueDialog.tsx";

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-pr-watcher-"));
  tempDirs.push(dir);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Watcher\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M7 PrWatcher & Attention Queue", () => {
  test("PrWatcher syncs GitHub CI status without mutating updatedAt or setting attentionReason, and clears legacy CI attention", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "CI watch task" });
    await createTaskWorktree(repo, task.id);

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now() - 10_000,
      mode: "pr",
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 101,
        url: "https://github.com/acme/demo/pull/101",
        title: "CI watch task",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now() - 10_000,
      },
    });
    // Simulate a legacy attentionReason written by an older PrWatcher version.
    await updateTaskMeta(repo, task.id, { attentionReason: "PR #101 远端 CI 失败：unit-tests" });
    const updatedAtBefore = readTaskState(repo, task.id).updatedAt;

    let currentSha = "a".repeat(40);
    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async () => ({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          number: 101,
          url: "https://github.com/acme/demo/pull/101",
          title: "CI watch task",
          state: "OPEN",
          mergedAt: null,
          mergeCommit: null,
          baseRefName: "main",
          headRefName: `task/${task.id}`,
          headRefOid: currentSha,
          statusCheckRollup: [
            { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
            { name: "unit-tests", status: "COMPLETED", conclusion: "FAILURE" },
          ],
        }),
      }),
    };

    const attentions: Array<{ title: string; body: string }> = [];
    const updatedTaskIds: string[] = [];
    const watcher = new PrWatcher({
      getRoots: () => [repo],
      githubDeps,
      onAttention: (ev) => attentions.push({ title: ev.title, body: ev.body }),
      onTaskUpdated: (_root, tid) => updatedTaskIds.push(tid),
    });

    await Bun.sleep(15);
    const first = await watcher.pollOnce();
    expect(first.checked).toBe(1);
    expect(first.ciFailuresNotified).toBe(0);
    expect(attentions).toHaveLength(0);
    expect(updatedTaskIds).toEqual([task.id]);

    const afterFirst = readTaskState(repo, task.id);
    expect(afterFirst.delivery?.pr?.ciStatus).toBe("failure");
    expect(afterFirst.attentionReason).toBeNull();
    expect(afterFirst.updatedAt).toBe(updatedAtBefore);

    // Second poll with identical PR state must NOT bump updatedAt or fire redundant onTaskUpdated
    await Bun.sleep(15);
    const second = await watcher.pollOnce();
    expect(second.checked).toBe(1);
    expect(updatedTaskIds).toEqual([task.id]);
    expect(readTaskState(repo, task.id).updatedAt).toBe(updatedAtBefore);

    // New SHA updates PR metadata and notifies UI once, still preserving updatedAt
    currentSha = "b".repeat(40);
    await Bun.sleep(15);
    const third = await watcher.pollOnce();
    expect(third.checked).toBe(1);
    expect(updatedTaskIds).toEqual([task.id, task.id]);
    expect(readTaskState(repo, task.id).delivery?.pr?.headRefOid).toBe(currentSha);
    expect(readTaskState(repo, task.id).updatedAt).toBe(updatedAtBefore);
  });

  test("PrWatcher retains dirty local worktree on PR merge instead of force-deleting user edits", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Dirty merged PR" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;

    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: wt }).stdout.toString("utf8").trim();
    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: head,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 202,
        url: "https://github.com/acme/demo/pull/202",
        title: "Dirty merged PR",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    // Leave uncommitted dirty file in worktree
    fs.writeFileSync(path.join(wt, "local-wip.txt"), "do not lose me\n", "utf8");
    const updatedAtBefore = readTaskState(repo, task.id).updatedAt;
    await Bun.sleep(15);

    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async () => ({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          number: 202,
          url: "https://github.com/acme/demo/pull/202",
          title: "Dirty merged PR",
          state: "MERGED",
          mergedAt: new Date().toISOString(),
          mergeCommit: { oid: "c".repeat(40) },
          baseRefName: "main",
          headRefName: `task/${task.id}`,
        }),
      }),
    };

    const attentions: string[] = [];
    const watcher = new PrWatcher({
      getRoots: () => [repo],
      githubDeps,
      onAttention: (ev) => attentions.push(ev.title),
    });

    const summary = await watcher.pollOnce();
    expect(summary.merged).toBe(1);
    expect(fs.existsSync(path.join(wt, "local-wip.txt"))).toBe(true);
    const after = readTaskState(repo, task.id);
    expect(after.status).toBe("open");
    expect(after.worktree.path).toBe(wt);
    expect(after.updatedAt).toBe(updatedAtBefore);
    expect(attentions.some((t) => t.includes("保留本地 Worktree"))).toBe(true);
  });

  test("PrWatcher auto-cleans clean matching worktree when PR merges", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Clean merged PR" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: wt }).stdout.toString("utf8").trim();

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: head,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 203,
        url: "https://github.com/acme/demo/pull/203",
        title: "Clean merged PR",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async () => ({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          number: 203,
          url: "https://github.com/acme/demo/pull/203",
          title: "Clean merged PR",
          state: "MERGED",
          mergedAt: new Date().toISOString(),
          mergeCommit: { oid: "d".repeat(40) },
          baseRefName: "main",
          headRefName: `task/${task.id}`,
        }),
      }),
    };

    const cleanedIds: string[] = [];
    const watcher = new PrWatcher({
      getRoots: () => [repo],
      githubDeps,
      onWorktreeCleaned: (_root, tid) => cleanedIds.push(tid),
    });

    const summary = await watcher.pollOnce();
    expect(summary.merged).toBe(1);
    expect(cleanedIds).toEqual([task.id]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(readTaskState(repo, task.id).status).toBe("closed");
  });

  test("PrWatcher does not clear a newer run failure attentionReason written while PR sync is in flight", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Concurrent failure during PR sync" });
    await createTaskWorktree(repo, task.id);

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now() - 10_000,
      mode: "pr",
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 304,
        url: "https://github.com/acme/demo/pull/304",
        title: "Concurrent failure during PR sync",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now() - 10_000,
      },
    });
    await updateTaskMeta(repo, task.id, { attentionReason: "PR #304 远端 CI 失败：lint" });

    const newRunFailure = "执行超时：模型 10 分钟无响应";
    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async () => {
        // Simulate a concurrent run failure writing a new attentionReason while gh pr view is in flight.
        await updateTaskMeta(repo, task.id, { attentionReason: newRunFailure });
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            number: 304,
            url: "https://github.com/acme/demo/pull/304",
            title: "Concurrent failure during PR sync",
            state: "OPEN",
            mergedAt: null,
            mergeCommit: null,
            baseRefName: "main",
            headRefName: `task/${task.id}`,
            headRefOid: "f".repeat(40),
            statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }],
          }),
        };
      },
    };

    const watcher = new PrWatcher({
      getRoots: () => [repo],
      githubDeps,
    });
    const summary = await watcher.pollOnce();
    expect(summary.checked).toBe(1);

    const after = readTaskState(repo, task.id);
    expect(after.attentionReason).toBe(newRunFailure);
    expect(after.delivery?.pr?.ciStatus).toBe("success");
  });

  test("buildAttentionQueueItems orders elicitations, attention, checks_failed, review_concern, ready_to_deliver", () => {
    const baseTask = (id: string, derivedStatus: TaskSummary["derivedStatus"]): TaskSummary => ({
      id,
      title: `Task ${id}`,
      status: "open",
      derivedStatus,
      tier: "standard",
      branch: `task/${id}`,
      worktreePath: "/tmp/wt",
      hasPlan: false,
      messageCount: 2,
      queuedCount: 0,
      checksAllPassed: null,
      reviewVerdict: null,
      hasDelivery: false,
      attentionReason: null,
      diffStats: { additions: 5, deletions: 1, filesChanged: 1 },
      createdAt: 1,
      updatedAt: 10,
      isRunning: false,
      waitingElicitationCount: 0,
    });
    const tasks: TaskSummary[] = [
      baseTask("task-ready1", "ready_to_deliver"),
      baseTask("task-rev001", "review_concern"),
      baseTask("task-chk001", "checks_failed"),
      baseTask("task-att001", "needs_attention"),
      baseTask("task-idle01", "idle"),
    ];
    const elicitations: PendingElicitationItem[] = [
      {
        elicitationId: "el-1",
        runId: "run-1",
        taskId: "task-el0001",
        root: "/tmp/repo",
        projectId: "proj-1",
        action: "turn",
        harness: "codex",
        message: "确认端口？",
        fields: [],
        requestedAt: 100,
      },
    ];

    const items = buildAttentionQueueItems("proj-1", tasks, elicitations);
    expect(items.map((i) => i.kind)).toEqual([
      "elicitation",
      "needs_attention",
      "checks_failed",
      "review_concern",
      "ready_to_deliver",
    ]);
  });
});
