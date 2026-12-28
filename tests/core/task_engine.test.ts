import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  claimVerifiedTaskChecks,
  cleanupTaskWorktree,
  closeTask,
  commitTaskWipCheckpoint,
  createTask,
  createTaskPr,
  createTaskWorktree,
  discoverProjectSkills,
  enqueueTurn,
  ensureTaskWorktreeMounted,
  getTask,
  HUB_INTERRUPTED_ATTENTION_REASON,
  readProjectMeta,
  getTaskDiff,
  initProject,
  inspectTaskWorktree,
  listCodeRootFiles,
  listTasks,
  listTaskWipCheckpoints,
  mergeTaskToMain,
  peekQueuedTurn,
  pushTaskDeliveryToRemote,
  readTaskIndex,
  recycleIdleCleanWorktrees,
  recordTaskChecks,
  recordTaskDelivery,
  recordTaskReview,
  removeQueuedTurn,
  rollbackTaskToWipCheckpoint,
  runTaskChecks,
  saveTaskPlan,
  syncTaskPrStatus,
  syncTaskWorktreeWithMain,
  updateProjectConfig,
  updateReviewFindingDisposition,
  updateTaskIndexDiffStats,
  updateTaskMeta,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { mutateTask, rebuildTaskIndex } from "../../src/core/task_store.ts";
import { MAX_TASK_MESSAGES } from "../../src/core/types.ts";
import { validateAgentRunRecord } from "../../src/core/validate/runs.ts";
import { buildReviewPrompt, buildTurnPrompt } from "../../src/hub/prompt.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): { repoRoot: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-core-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo Repo\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoRoot, stdio: "ignore" });

  return { repoRoot, hubDir };
}

afterEach(() => {
  if (prevHubDir === undefined) {
    delete process.env.MANGOSTEEN_HUB_DIR;
  } else {
    process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("Mangosteen v7 Core Task Engine & Worktree Lifecycle", () => {
  test("keeps synced and unsynced upstream changes out of the review and the squashed task commit", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Change task source" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wt = worktree.path!;
    fs.writeFileSync(path.join(wt, "src.ts"), "export const value = 2;\n");
    await commitTaskWipCheckpoint(repoRoot, task.id, "turn");

    fs.writeFileSync(path.join(repoRoot, "upstream.ts"), "export const upstream = 1;\n");
    execFileSync("git", ["add", "upstream.ts"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "change upstream"], { cwd: repoRoot, stdio: "ignore" });
    const beforeSync = await getTaskDiff(repoRoot, task.id);
    expect(beforeSync.observation.files.map((file) => file.path)).toEqual(["src.ts"]);
    expect(beforeSync.mainDirty).toBe(false);
    expect(beforeSync.mainDirtyFilesCount).toBe(0);

    const dirtyFilePath = path.join(repoRoot, "scratch-main-edit.txt");
    fs.writeFileSync(dirtyFilePath, "dirty-untracked-content-unique-blob\n");
    const dirtyBlobOid = execFileSync("git", ["hash-object", dirtyFilePath], { cwd: repoRoot, encoding: "utf8" }).trim();
    const whileMainDirty = await getTaskDiff(repoRoot, task.id);
    expect(whileMainDirty.mainDirty).toBe(true);
    expect(whileMainDirty.mainDirtyFilesCount).toBe(1);
    // Read-only porcelain dirty check must NOT write untracked main-checkout blobs into .git/objects.
    const blobDir = path.join(repoRoot, ".git", "objects", dirtyBlobOid.slice(0, 2), dirtyBlobOid.slice(2));
    expect(fs.existsSync(blobDir)).toBe(false);
    fs.rmSync(dirtyFilePath);

    const synced = await syncTaskWorktreeWithMain(repoRoot, task.id);
    expect(synced.synced).toBe(true);
    expect(fs.existsSync(path.join(wt, "upstream.ts"))).toBe(true);
    fs.writeFileSync(path.join(wt, "uncommitted.ts"), "export const local = 1;\n");

    const afterSync = await getTaskDiff(repoRoot, task.id);
    expect(afterSync.observation.files.map((file) => file.path).sort()).toEqual(["src.ts", "uncommitted.ts"]);
    expect(afterSync.observation.diff).not.toContain("upstream.ts");
    expect(afterSync.diffStats.filesChanged).toBe(2);
    expect(afterSync.wipCheckpoints.some((commit) => commit.subject === "change upstream")).toBe(false);

    await mergeTaskToMain(repoRoot, task.id, { commitMessage: "change task only" });
    const landedFiles = execFileSync("git", ["show", "--pretty=format:", "--name-only", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim().split("\n").sort();
    expect(landedFiles).toEqual(["src.ts", "uncommitted.ts"]);
    expect(fs.existsSync(path.join(repoRoot, "upstream.ts"))).toBe(true);
  });

  test("preserves the task goal and late acceptance criteria after repeated repair rounds", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Short title" });
    const original = "Keep existing Reviewer candidates when saving unrelated settings.";
    const lastCriterion = "Also test the legacy PATCH against refreshed CLI discovery.";
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: original });
    await mutateTask(repoRoot, task.id, undefined, (state, now) => ({
      state: {
        ...state,
        messages: [
          ...state.messages,
          ...Array.from({ length: MAX_TASK_MESSAGES - 1 }, (_, i) => ({
            id: `msg-repair-${i}`,
            at: now,
            role: "user" as const,
            text: `Repair request ${i}`,
          })),
        ],
      },
    }));
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "/check", slashCommand: "check" });
    await appendTaskMessage(repoRoot, task.id, {
      role: "user",
      text: `${"Details on the earlier verification. ".repeat(20)}\n${lastCriterion}`,
    });
    const state = await recordTaskReview(repoRoot, task.id, {
      id: "rev-previous",
      reviewerHarness: "codex",
      reviewerModel: "reviewer",
      verdict: "concern",
      summary: "Legacy migration leaves a gap",
      markdown: "Legacy migration leaves a gap",
      findings: [{ id: "F-1", severity: "medium", title: "Legacy update loses the fallback" }],
      reviewedCodeTreeHash: null,
      reviewedAt: Date.now(),
    });
    const params = { projectRoot: repoRoot, codeRoot: repoRoot, task: state };
    const review = buildReviewPrompt({
      ...params,
      diffText: "+change",
      changedFiles: ["src.ts"],
      baselineHead: null,
      codeTreeHash: null,
    });
    expect(review).toContain(original);
    expect(review).toContain(lastCriterion);
    expect(review).toContain("Legacy update loses the fallback");
    expect(review).not.toContain("/check");
    expect(buildTurnPrompt({
      ...params,
      mode: "auto",
      handoffMode: "fresh_handoff",
      userText: "Fix the finding",
    })).toContain(original);
  });

  test("creates v7 project, task, conversation turns, queue, and optional plan.md", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot, { name: "Demo" });
    expect(project.schemaVersion).toBe(7);

    const created = await createTask(repoRoot);
    expect(created.status).toBe("open");
    expect(created.mode).toBe("auto");

    const { state: afterMsg } = await appendTaskMessage(repoRoot, created.id, {
      role: "user",
      text: "重构登录重试逻辑并补单元测试",
    });
    expect(afterMsg.title).toBe("重构登录重试逻辑并补单元测试");

    const queued = await enqueueTurn(repoRoot, created.id, { text: "顺便检查一下超时日志", mode: "auto" });
    const peeked = await peekQueuedTurn(repoRoot, created.id);
    expect(peeked.turn?.text).toBe("顺便检查一下超时日志");
    await removeQueuedTurn(repoRoot, created.id, queued.queued.id);
    expect((await peekQueuedTurn(repoRoot, created.id)).turn).toBeNull();

    await saveTaskPlan(repoRoot, created.id, "# Plan\n- Step 1\n");
    const detail = getTask(repoRoot, created.id);
    expect(detail.planMarkdown).toBe("# Plan\n- Step 1\n");
    expect(detail.derivedStatus).toBe("idle");

    const listed = listTasks(repoRoot, { scope: "open" });
    expect(listed.length).toBe(1);
    expect(listed[0]?.hasPlan).toBe(true);
  });

  test("reads and edits v7 tasks with a legacy permission setting", async () => {
    const { repoRoot } = makeTempGitRepo();
    const task = await createTask(repoRoot);
    const taskFile = path.join(repoRoot, ".mangosteen", "tasks", task.id, "task.json");
    const legacy = JSON.stringify({ ...task, schemaVersion: 7, permissionMode: "sandbox_auto" });
    fs.writeFileSync(taskFile, legacy);

    const detail = getTask(repoRoot, task.id);
    expect(detail.state.title).toBe(task.title);
    expect(detail.state).not.toHaveProperty("permissionMode");
    expect(fs.readFileSync(taskFile, "utf8")).toBe(legacy);

    await updateTaskMeta(repoRoot, task.id, { title: "Renamed legacy task" }, detail.state.revision);

    expect(getTask(repoRoot, task.id).state.title).toBe("Renamed legacy task");
    expect(JSON.parse(fs.readFileSync(taskFile, "utf8"))).not.toHaveProperty("permissionMode");
  });

  test("tolerates legacy project.json routing, automation, and runOnAutoCheck on read and strips them on save", async () => {
    const { repoRoot } = makeTempGitRepo();
    const project = await initProject(repoRoot);
    const projectFile = path.join(repoRoot, ".mangosteen", "project.json");
    const legacyDisk = {
      ...project,
      routing: {
        reviewer: {
          primary: { harness: "agy", model: "gemini-4-argon" },
          fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
        },
        summarizer: { harness: "codex", model: "summary-model" },
      },
      automation: { autoCheck: true, autoHeal: false, autoReview: true },
      checks: {
        commands: [{ id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true }],
      },
    };
    fs.writeFileSync(projectFile, JSON.stringify(legacyDisk));

    const loaded = readProjectMeta(repoRoot);
    expect("routing" in loaded).toBe(false);
    expect("automation" in loaded).toBe(false);
    expect(loaded.checks?.commands).toEqual([{ id: "tc", name: "Typecheck", command: "bun run typecheck" }]);

    await updateProjectConfig(repoRoot, { name: "Cleaned project" });

    const diskMeta = JSON.parse(fs.readFileSync(projectFile, "utf8"));
    expect(diskMeta.name).toBe("Cleaned project");
    expect(diskMeta.routing).toBeUndefined();
    expect(diskMeta.automation).toBeUndefined();
    expect(diskMeta.checks.commands[0]?.runOnAutoCheck).toBeUndefined();
  });

  test("provisions worktree directly, recycles idle clean worktrees, and remounts seamlessly", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);

    const task = await createTask(repoRoot, { title: "Pure Q&A" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    expect(wt.enabled).toBe(true);
    expect(wt.path).toBeTruthy();
    expect(fs.existsSync(wt.path!)).toBe(true);

    // Idle zero-change recycling after 24h cleans physical worktree.
    const recycled = await recycleIdleCleanWorktrees(repoRoot, {
      now: Date.now() + 48 * 3600 * 1000,
    });
    expect(recycled).toEqual([task.id]);
    expect(fs.existsSync(wt.path!)).toBe(false);

    // Next message transparently remounts worktree.
    const mounted = await ensureTaskWorktreeMounted(repoRoot, task.id);
    expect(mounted.remounted).toBe(true);
    expect(fs.existsSync(mounted.codeRoot)).toBe(true);

    // Dirty worktree is protected from silent cleanup unless forced.
    fs.writeFileSync(path.join(mounted.codeRoot, "src.ts"), "export const value = 2;\n", "utf8");
    const protectedCleanup = await cleanupTaskWorktree(repoRoot, task.id, { force: false });
    expect(protectedCleanup.cleaned).toBe(false);
    expect(protectedCleanup.hadUnsavedWork).toBe(true);

    // WIP checkpoint + rollback works cleanly.
    const wip1 = await commitTaskWipCheckpoint(repoRoot, task.id, "first edit");
    expect(wip1.committed).toBe(true);
    fs.writeFileSync(path.join(mounted.codeRoot, "src.ts"), "export const value = 999;\n", "utf8");
    await commitTaskWipCheckpoint(repoRoot, task.id, "bad edit");
    const checkpoints = listTaskWipCheckpoints(repoRoot, task.id);
    expect(checkpoints.length).toBe(2);

    await rollbackTaskToWipCheckpoint(repoRoot, task.id, wip1.commitHash!);
    expect(fs.readFileSync(path.join(mounted.codeRoot, "src.ts"), "utf8")).toContain("value = 2");
  });

  test("runs transparent checks (signal only) and merges worktree to main without hard gate blocking", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [{ id: "failcheck", name: "Failing Check", command: "exit 1" }],
      },
    });

    const task = await createTask(repoRoot, { title: "Update value to 42" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    const sibling = await createTask(repoRoot, { title: "Clean sibling" });
    const siblingWt = await createTaskWorktree(repoRoot, sibling.id);

    fs.writeFileSync(path.join(wt.path!, "src.ts"), "export const value = 42;\n", "utf8");

    const checkSnap = await runTaskChecks(repoRoot, task.id, { postSystemMessage: true });
    expect(checkSnap.allPassed).toBe(false);

    const diff = await getTaskDiff(repoRoot, task.id);
    expect(diff.diffStats.filesChanged).toBe(1);
    expect(diff.observation.diff).toContain("+export const value = 42;");

    // Even with a failing check, developer can still merge directly (checks are signal, not hard gate).
    const { delivery, cascadeResults } = await mergeTaskToMain(repoRoot, task.id, {
      commitMessage: "feat: update value to 42",
    });
    expect(delivery.mode).toBe("local_merge");
    expect(fs.readFileSync(path.join(repoRoot, "src.ts"), "utf8")).toContain("value = 42");
    expect(fs.existsSync(wt.path!)).toBe(false);

    const closedDetail = getTask(repoRoot, task.id);
    expect(closedDetail.state.status).toBe("closed");

    // Clean sibling worktree is automatically fast-forwarded to new main HEAD.
    expect(cascadeResults.some((r) => r.taskId === sibling.id && r.status === "synced")).toBe(true);
    expect(fs.readFileSync(path.join(siblingWt.path!, "src.ts"), "utf8")).toContain("value = 42");

    // Closing a clean task silently cleans its worktree.
    await closeTask(repoRoot, sibling.id);
    const cleanRes = await cleanupTaskWorktree(repoRoot, sibling.id, { force: false });
    expect(cleanRes.cleaned).toBe(true);
    expect(fs.existsSync(siblingWt.path!)).toBe(false);
  });

  test("discovers portable SKILL.md files and indexes worktree files for @mentions", async () => {
    const { repoRoot } = makeTempGitRepo();
    const skillDir = path.join(repoRoot, ".agents", "skills", "refactor-helper");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: refactor-helper\ndescription: Helps clean up modules\n---\n# Instructions\nDo clean refactors.\n",
      "utf8",
    );

    const skills = discoverProjectSkills(repoRoot);
    const found = skills.find((s) => s.name === "refactor-helper");
    expect(found).toBeTruthy();
    expect(found?.source).toBe("project");
    expect(found?.description).toBe("Helps clean up modules");

    const files = listCodeRootFiles(repoRoot, "src");
    expect(files).toContain("src.ts");
  });

  test("does not mark historical closed task checks or review as stale after subsequent main repo edits", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [{ id: "okcheck", name: "Pass Check", command: "exit 0" }],
      },
    });

    const task = await createTask(repoRoot, { title: "Historical merged task" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "src.ts"), "export const value = 100;\n", "utf8");

    const checkSnap = await runTaskChecks(repoRoot, task.id);
    expect(checkSnap.allPassed).toBe(true);
    expect(checkSnap.codeTreeHash).toBeTruthy();

    await recordTaskReview(repoRoot, task.id, {
      id: "rev-hist",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5",
      verdict: "pass",
      summary: "LGTM",
      markdown: "LGTM",
      reviewedCodeTreeHash: checkSnap.codeTreeHash,
      reviewedAt: Date.now(),
    });

    await mergeTaskToMain(repoRoot, task.id, { commitMessage: "feat: set value to 100" });

    // Modify main repo after task completion.
    fs.writeFileSync(path.join(repoRoot, "src.ts"), "export const value = 200;\n", "utf8");

    const inspection = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: false });
    expect(inspection.exists).toBe(false);
    expect(inspection.codeTreeHash).toBeNull();
    expect(inspection.dirty).toBe(false);
    expect(inspection.hasUnsavedWork).toBe(false);

    const detail = getTask(repoRoot, task.id, {
      diffStats: inspection.diffStats,
      currentCodeTreeHash: inspection.codeTreeHash,
    });
    expect(detail.state.status).toBe("closed");
    expect(detail.checksStale).toBe(false);
    expect(detail.reviewStale).toBe(false);
    expect(detail.currentCodeTreeHash).toBeNull();

    // Even for a closed non-worktree task whose codeRoot is the main repo, checks/review stay non-stale.
    const noWtTask = await createTask(repoRoot, {
      title: "Closed non-worktree task",
      worktree: { enabled: false },
    });
    const noWtCheck = await runTaskChecks(repoRoot, noWtTask.id);
    await recordTaskReview(repoRoot, noWtTask.id, {
      id: "rev-nowt",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5",
      verdict: "pass",
      summary: "LGTM",
      markdown: "LGTM",
      reviewedCodeTreeHash: noWtCheck.codeTreeHash,
      reviewedAt: Date.now(),
    });
    await closeTask(repoRoot, noWtTask.id);

    fs.writeFileSync(path.join(repoRoot, "src.ts"), "export const value = 300;\n", "utf8");
    const noWtInspection = await inspectTaskWorktree(repoRoot, noWtTask.id, { syncIndex: false });
    expect(noWtInspection.codeTreeHash).toBeTruthy();
    expect(noWtInspection.codeTreeHash).not.toBe(noWtCheck.codeTreeHash);

    const noWtDetail = getTask(repoRoot, noWtTask.id, {
      diffStats: noWtInspection.diffStats,
      currentCodeTreeHash: noWtInspection.codeTreeHash,
    });
    expect(noWtDetail.checksStale).toBe(false);
    expect(noWtDetail.reviewStale).toBe(false);
    expect(noWtDetail.currentCodeTreeHash).toBeNull();
  });

  test("scopes post-merge task diff to the delivered commit even after upstream divergence and subsequent main edits", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);

    const task = await createTask(repoRoot, { title: "Fix sidebar resize flicker" });
    const wt = await createTaskWorktree(repoRoot, task.id);

    // Task edits two files (plus a rename case in a second task below).
    fs.writeFileSync(path.join(wt.path!, "src.ts"), "export const value = 2;\n", "utf8");
    fs.writeFileSync(path.join(wt.path!, "task-only.ts"), "export const taskOnly = true;\n", "utf8");
    await commitTaskWipCheckpoint(repoRoot, task.id, "fix");

    // Advance main with unrelated commits after worktree creation (forces --no-ff merge).
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Updated Upstream\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "upstream.ts"), "export const upstream = 1;\n", "utf8");
    execFileSync("git", ["add", "README.md", "upstream.ts"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: unrelated upstream work"], { cwd: repoRoot, stdio: "ignore" });
    const mainBeforeMerge = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

    const { delivery } = await mergeTaskToMain(repoRoot, task.id, {
      commitMessage: "fix: only task files",
    });
    expect(delivery.commitHash).toBeTruthy();

    // Add another commit AND uncommitted + untracked edits on main after delivery.
    fs.writeFileSync(path.join(repoRoot, "post-merge.ts"), "export const after = 1;\n", "utf8");
    execFileSync("git", ["add", "post-merge.ts"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: post-merge commit"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Dirty Main Working Tree\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "untracked-main.ts"), "export const untracked = 1;\n", "utf8");

    const diff = await getTaskDiff(repoRoot, task.id);
    expect(diff.isWorktree).toBe(false);
    expect(diff.baseBranch).toBe("main");
    expect(diff.baseHead).toBe(mainBeforeMerge);
    expect(diff.observation.diffStatus).toBe("captured");
    expect(diff.observation.dirty).toBe(false);
    expect(diff.observation.head).toBe(delivery.commitHash!);
    expect(diff.observation.files.map((f) => f.path)).toEqual(["src.ts", "task-only.ts"]);
    expect(diff.observation.diff).toContain("+export const value = 2;");
    expect(diff.observation.diff).toContain("+export const taskOnly = true;");
    expect(diff.observation.diff).not.toContain("upstream.ts");
    expect(diff.observation.diff).not.toContain("README.md");
    expect(diff.observation.diff).not.toContain("post-merge.ts");
    expect(diff.observation.diff).not.toContain("untracked-main.ts");
    expect(diff.observation.commits.map((c) => c.hash)).toEqual([delivery.commitHash!]);
    expect(diff.diffStats).toEqual({ additions: 2, deletions: 1, filesChanged: 2 });
  });

  test("returns empty or unavailable diff without leaking main repo edits when worktree is absent", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);

    // 1. Cleanly closed & cleaned worktree task with no delivery.
    const cleanTask = await createTask(repoRoot, { title: "Pure Q&A task" });
    await createTaskWorktree(repoRoot, cleanTask.id);
    await closeTask(repoRoot, cleanTask.id);
    await cleanupTaskWorktree(repoRoot, cleanTask.id, { force: false });

    // 2. Closed non-worktree task with no delivery.
    const noWtTask = await createTask(repoRoot, { title: "No worktree closed", worktree: { enabled: false } });
    await closeTask(repoRoot, noWtTask.id);

    // 3. Delivered PR task whose mergeCommit is not fetched locally, falling back to local commitHash.
    const prTask = await createTask(repoRoot, { title: "Merged PR task" });
    const prWt = await createTaskWorktree(repoRoot, prTask.id);
    fs.writeFileSync(path.join(prWt.path!, "src.ts"), "export const value = 99;\n", "utf8");
    const wip = await commitTaskWipCheckpoint(repoRoot, prTask.id, "pr-change");
    await cleanupTaskWorktree(repoRoot, prTask.id, { force: true, deleteBranch: false });
    await mutateTask(repoRoot, prTask.id, undefined, (state) => ({
      state: {
        ...state,
        status: "closed",
        delivery: {
          deliveredAt: Date.now(),
          mode: "pr",
          commitHash: wip.commitHash,
          shortHash: wip.commitHash?.slice(0, 8),
          targetBranch: "main",
          pr: {
            provider: "github",
            repo: "org/repo",
            number: 12,
            url: "https://github.com/org/repo/pull/12",
            title: "PR 12",
            headBranch: "task/pr",
            baseBranch: "main",
            state: "merged",
            mergeCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            lastSyncedAt: Date.now(),
          },
        },
      },
    }));

    // 4. Delivered task whose commit no longer exists locally.
    const missingCommitTask = await createTask(repoRoot, { title: "GCd commit task" });
    await createTaskWorktree(repoRoot, missingCommitTask.id);
    await cleanupTaskWorktree(repoRoot, missingCommitTask.id, { force: true });
    await mutateTask(repoRoot, missingCommitTask.id, undefined, (state) => ({
      state: {
        ...state,
        status: "closed",
        delivery: {
          deliveredAt: Date.now(),
          mode: "local_merge",
          commitHash: "1111111111111111111111111111111111111111",
          shortHash: "11111111",
          targetBranch: "main",
        },
      },
    }));

    // Mutate main repo heavily (commit + dirty + untracked).
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Main Changed\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main change"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "dirty-main.ts"), "export const dirty = 1;\n", "utf8");

    const cleanDiff = await getTaskDiff(repoRoot, cleanTask.id);
    expect(cleanDiff.observation.files).toEqual([]);
    expect(cleanDiff.observation.diff).toBe("");
    expect(cleanDiff.observation.diffStatus).toBe("empty");
    expect(cleanDiff.diffStats).toEqual({ additions: 0, deletions: 0, filesChanged: 0 });

    const noWtDiff = await getTaskDiff(repoRoot, noWtTask.id);
    expect(noWtDiff.observation.files).toEqual([]);
    expect(noWtDiff.observation.diff).toBe("");
    expect(noWtDiff.observation.diffStatus).toBe("empty");

    const prDiff = await getTaskDiff(repoRoot, prTask.id);
    expect(prDiff.observation.diffStatus).toBe("captured");
    expect(prDiff.observation.files.map((f) => f.path)).toEqual(["src.ts"]);
    expect(prDiff.observation.diff).toContain("+export const value = 99;");
    expect(prDiff.observation.diff).not.toContain("README.md");
    expect(prDiff.diffStats).toEqual({ additions: 1, deletions: 1, filesChanged: 1 });

    const missingDiff = await getTaskDiff(repoRoot, missingCommitTask.id);
    expect(missingDiff.observation.diffStatus).toBe("unavailable");
    expect(missingDiff.observation.files).toEqual([]);
    expect(missingDiff.observation.diff).toBe("");
    expect(missingDiff.diffStats).toEqual({ additions: 0, deletions: 0, filesChanged: 0 });
  });

  test("mergeTaskToMain supports optional non-force push and pushTaskDeliveryToRemote retries partial failures", async () => {
    const { repoRoot } = makeTempGitRepo();
    const bareRemote = path.join(path.dirname(repoRoot), "origin.git");
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "ignore" });

    await initProject(repoRoot, { name: "PushRepo" });

    // 1. Happy path: mergeTaskToMain({ push: true }) lands locally and pushes main to origin.
    const t1 = await createTask(repoRoot, { title: "Feat push ok" });
    const wt1 = await createTaskWorktree(repoRoot, t1.id);
    fs.writeFileSync(path.join(wt1.path!, "pushed.ts"), "export const pushed = true;\n", "utf8");

    const diff1 = await getTaskDiff(repoRoot, t1.id);
    expect(diff1.hasOriginRemote).toBe(true);

    const merged1 = await mergeTaskToMain(repoRoot, t1.id, { commitMessage: "feat: push ok", push: true });
    expect(merged1.delivery.pushedToRemote).toBe(true);
    expect(merged1.delivery.pushRemote).toBe("origin");
    expect(merged1.delivery.pushError).toBeNull();
    const remoteHead1 = execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/main"], {
      encoding: "utf8",
    }).trim();
    expect(merged1.delivery.commitHash).toBeTruthy();
    expect(remoteHead1).toBe(merged1.delivery.commitHash!);

    // 2. Partial failure: remote is temporarily unreachable -> local merge stays landed, retry push succeeds.
    const t2 = await createTask(repoRoot, { title: "Feat retry push" });
    const wt2 = await createTaskWorktree(repoRoot, t2.id);
    fs.writeFileSync(path.join(wt2.path!, "retry.ts"), "export const retry = 1;\n", "utf8");

    const brokenRemote = path.join(path.dirname(repoRoot), "missing-origin.git");
    execFileSync("git", ["remote", "set-url", "origin", brokenRemote], { cwd: repoRoot, stdio: "ignore" });

    const merged2 = await mergeTaskToMain(repoRoot, t2.id, { commitMessage: "feat: retry push", push: true });
    expect(merged2.delivery.mode).toBe("local_merge");
    expect(merged2.delivery.pushedToRemote).toBe(false);
    expect(Boolean(merged2.delivery.pushError)).toBe(true);
    // Local main MUST still have the landed commit (never rolled back on push failure).
    const localHead2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    expect(merged2.delivery.commitHash).toBeTruthy();
    expect(localHead2).toBe(merged2.delivery.commitHash!);
    expect(getTask(repoRoot, t2.id).state.status).toBe("closed");

    // Restore remote and retry via pushTaskDeliveryToRemote.
    execFileSync("git", ["remote", "set-url", "origin", bareRemote], { cwd: repoRoot, stdio: "ignore" });
    const retried = await pushTaskDeliveryToRemote(repoRoot, t2.id);
    expect(retried.delivery.pushedToRemote).toBe(true);
    expect(retried.delivery.pushError).toBeNull();
    const remoteHead2 = execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/main"], {
      encoding: "utf8",
    }).trim();
    expect(remoteHead2).toBe(merged2.delivery.commitHash!);
  });

  test("buildReviewPrompt omits previous-findings recheck instruction on first review and includes it on follow-up", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { name: "ReviewPromptRepo" });
    const task = await createTask(repoRoot, { initialPrompt: "Add theme support" });
    const wt = await createTaskWorktree(repoRoot, task.id);

    const firstPrompt = buildReviewPrompt({
      projectRoot: repoRoot,
      codeRoot: wt.path!,
      task: getTask(repoRoot, task.id).state,
      diffText: "+const a = 1;",
      changedFiles: ["a.ts"],
      baselineHead: wt.baseHead,
      codeTreeHash: "hash-1",
    });
    expect(firstPrompt).not.toContain("Recheck previous findings");

    await recordTaskReview(repoRoot, task.id, {
      id: "rev-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "concern",
      summary: "Found 1 bug",
      markdown: "Found 1 bug",
      findings: [{ id: "F-1", severity: "medium", title: "Stale storage sync", detail: "Detail" }],
      reviewedCodeTreeHash: "hash-1",
      reviewedAt: Date.now(),
    });

    const secondPrompt = buildReviewPrompt({
      projectRoot: repoRoot,
      codeRoot: wt.path!,
      task: getTask(repoRoot, task.id).state,
      diffText: "+const a = 2;",
      changedFiles: ["a.ts"],
      baselineHead: wt.baseHead,
      codeTreeHash: "hash-2",
    });
    expect(secondPrompt).toContain("Recheck previous findings");
    expect(secondPrompt).toContain("Stale storage sync");
  });

  test("rejects option-injection or URL remote names and preserves existing PR body when prBody is omitted on update", async () => {
    const { repoRoot } = makeTempGitRepo();
    const bareRemote = path.join(path.dirname(repoRoot), "origin.git");
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "ignore" });
    await initProject(repoRoot, { name: "HardenedDeliveryRepo" });
    await updateProjectConfig(repoRoot, { github: { repo: "acme/mangosteen", defaultBaseBranch: "main" } });

    const task = await createTask(repoRoot, { title: "Harden delivery" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "secure.ts"), "export const secure = true;\nexport const line2 = 2;\n", "utf8");

    // Verify getTaskDiff populates per-file additions/deletions on live worktrees (including untracked files).
    const liveDiff = await getTaskDiff(repoRoot, task.id);
    const secureFile = liveDiff.observation.files.find((f) => f.path === "secure.ts");
    expect(secureFile?.additions).toBe(2);
    expect(secureFile?.deletions).toBe(0);

    // 1. Reject CLI flag injection, URLs, and filesystem paths in remote name BEFORE touching worktree.
    for (const badRemote of ["--force", "--receive-pack=/bin/sh", "/tmp/evil.git", "https://evil.example/r.git", "git@github.com:a/b.git"]) {
      await expect(mergeTaskToMain(repoRoot, task.id, { push: true, remote: badRemote })).rejects.toThrow("非法的 Git 远程仓库名称");
    }
    expect(getTask(repoRoot, task.id).state.status).toBe("open");

    // 2. createTaskPr generates structured fallback PR body on creation, then omits --body-file on update when prBody is undefined.
    const ghCalls: Array<{ args: string[]; stdin?: string }> = [];
    let openPrExists = false;
    const githubDeps = {
      resolveGhBin: () => "/usr/bin/gh",
      runGh: async (_bin: string, args: string[], opts: { cwd: string; stdin?: string }) => {
        ghCalls.push({ args, stdin: opts.stdin });
        if (args[0] === "pr" && args[1] === "list") {
          return {
            code: 0,
            stdout: openPrExists
              ? JSON.stringify([{ number: 42, url: "https://github.com/acme/mangosteen/pull/42", title: "Old Title", state: "OPEN", headRefName: wt.branch, baseRefName: "main" }])
              : "[]",
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "create") {
          openPrExists = true;
          return { code: 0, stdout: "https://github.com/acme/mangosteen/pull/42\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    await createTaskPr(repoRoot, task.id, { commitMessage: "feat: initial pr", githubDeps });
    const createCall = ghCalls.find((c) => c.args[1] === "create")!;
    expect(createCall.args).toContain("--body-file");
    expect(createCall.stdin).toContain("## 变更");
    expect(createCall.stdin).toContain("secure.ts");

    fs.writeFileSync(path.join(wt.path!, "secure.ts"), "export const secure = 'v2';\n", "utf8");
    await createTaskPr(repoRoot, task.id, { commitMessage: "feat: updated title", githubDeps });
    const editCall = ghCalls.find((c) => c.args[1] === "edit")!;
    expect(editCall.args).not.toContain("--body-file");
    expect(editCall.stdin).toBeUndefined();

    // 3. After merging locally, pushTaskDeliveryToRemote also rejects dangerous remote names.
    await mergeTaskToMain(repoRoot, task.id, { commitMessage: "feat: landed" });
    await expect(pushTaskDeliveryToRemote(repoRoot, task.id, { remote: "--mirror" })).rejects.toThrow("非法的 Git 远程仓库名称");
  });

  test("persists task pinned flag, sorts pinned tasks first, and preserves updatedAt when toggling pin", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const first = await createTask(repoRoot, { title: "Older Task" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await createTask(repoRoot, { title: "Newer Task" });

    expect(listTasks(repoRoot).map((t) => t.id)).toEqual([second.id, first.id]);

    const pinnedState = await updateTaskMeta(repoRoot, first.id, { pinned: true });
    expect(pinnedState.pinned).toBe(true);
    expect(pinnedState.updatedAt).toBe(first.updatedAt);
    expect(listTasks(repoRoot).map((t) => t.id)).toEqual([first.id, second.id]);

    // Rebuilding the index must preserve pinned-first ordering.
    const rebuilt = rebuildTaskIndex(repoRoot);
    expect(rebuilt.tasks.map((t) => t.id)).toEqual([first.id, second.id]);
    expect(rebuilt.tasks[0]?.pinned).toBe(true);

    // Unpinning restores original chronological ordering without bumping updatedAt.
    const unpinnedState = await updateTaskMeta(repoRoot, first.id, { pinned: false });
    expect(unpinnedState.pinned).toBeUndefined();
    expect(unpinnedState.updatedAt).toBe(first.updatedAt);
    expect(listTasks(repoRoot).map((t) => t.id)).toEqual([second.id, first.id]);
  });

  test("claimVerifiedTaskChecks marks partial snapshots cleanly and runTaskChecks reuses verified items on the same tree", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    // Keep external check counters in temp dir outside read-only main repo root (write-scoped OS sandbox).
    const counterDir = path.dirname(repoRoot);
    const tcCountFile = path.join(counterDir, ".tc-count");
    const tfCountFile = path.join(counterDir, ".tf-count");
    const tcCmd = `echo tc >> ${JSON.stringify(tcCountFile)}`;
    const tfCmd = `echo tf >> ${JSON.stringify(tfCountFile)}`;
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [
          { id: "tc", name: "Typecheck", command: tcCmd },
          { id: "tf", name: "Fast Tests", command: tfCmd },
          { id: "ui", name: "UI Smoke", command: "echo ui-ran", matchPaths: ["src/web/**"] },
        ],
      },
    });

    const task = await createTask(repoRoot, { title: "Partial claim & smart completion" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "src.ts"), "export const value = 7;\n", "utf8");
    const insp = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: true });

    // Claim only `tc` (ui is skipped by matchPaths, tf is not yet verified) -> partial: true, applicableCount: 2.
    const claimed = await claimVerifiedTaskChecks(
      repoRoot,
      task.id,
      new Map([
        [
          "tc",
          {
            codeTreeHash: insp.codeTreeHash!,
            baseBranchHead: insp.currentBaseBranchHead,
            durationMs: 120,
            output: "tc-verified-in-turn",
            ranAt: Date.now(),
          },
        ],
      ]),
      {
        codeTreeHash: insp.codeTreeHash,
        baseBranchHead: insp.currentBaseBranchHead,
        changedFiles: insp.changedFiles,
        diffStats: insp.diffStats,
      },
    );
    expect(claimed).not.toBeNull();
    expect(claimed!.allPassed).toBe(true);
    expect(claimed!.partial).toBe(true);
    expect(claimed!.applicableCount).toBe(2);
    expect(claimed!.results.map((r) => ({ id: r.checkId, passed: r.passed, skipped: r.skipped, reused: r.reusedFromRun }))).toEqual([
      { id: "tc", passed: true, skipped: undefined, reused: true },
      { id: "ui", passed: true, skipped: true, reused: undefined },
    ]);

    // Partial snapshot must NOT flag task as checks_failed; checksAllPassed in index stays null.
    const summaryAfterClaim = listTasks(repoRoot).find((t) => t.id === task.id)!;
    expect(summaryAfterClaim.checksAllPassed).toBeNull();
    expect(summaryAfterClaim.derivedStatus).toBe("ready_to_deliver");

    // Manual runTaskChecks on the same tree reuses `tc` (tcCountFile untouched!) and runs only `tf`.
    const completed = await runTaskChecks(repoRoot, task.id, { postSystemMessage: false });
    expect(completed.allPassed).toBe(true);
    expect(completed.partial).toBeUndefined();
    expect(fs.existsSync(tcCountFile)).toBe(false);
    expect(fs.readFileSync(tfCountFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(completed.results.find((r) => r.checkId === "tc")?.reusedFromRun).toBe(true);
    expect(completed.results.find((r) => r.checkId === "tf")?.reusedFromRun).toBeUndefined();

    // Now that snapshot is full green on the same tree, clicking Re-run again actually runs fresh commands!
    const rerun = await runTaskChecks(repoRoot, task.id, { postSystemMessage: false });
    expect(rerun.allPassed).toBe(true);
    expect(fs.readFileSync(tcCountFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(fs.readFileSync(tfCountFile, "utf8").trim().split("\n")).toHaveLength(2);

    // Subset run via checkIds marks partial: true so delivery never misreports full-suite pass.
    const subset = await runTaskChecks(repoRoot, task.id, { checkIds: ["tc"], postSystemMessage: false });
    expect(subset.allPassed).toBe(true);
    expect(subset.partial).toBe(true);
    expect(subset.applicableCount).toBe(3);

    // Passive claim rejects mismatched command strings (edited check command after run).
    const rejected = await claimVerifiedTaskChecks(
      repoRoot,
      task.id,
      new Map([
        [
          "tc",
          {
            codeTreeHash: insp.codeTreeHash!,
            baseBranchHead: insp.currentBaseBranchHead,
            command: "echo old-command-that-changed",
            durationMs: 50,
            output: "old",
            ranAt: Date.now(),
          },
        ],
      ]),
      {
        codeTreeHash: insp.codeTreeHash,
        baseBranchHead: insp.currentBaseBranchHead,
        changedFiles: insp.changedFiles,
      },
    );
    expect(rejected).toBeNull();
  });

  test("claimVerifiedTaskChecks preserves existing same-tree failures instead of erasing them", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [
          { id: "a", name: "Check A", command: "exit 1" },
          { id: "b", name: "Check B", command: "echo b-ok" },
        ],
      },
    });
    const task = await createTask(repoRoot, { title: "Preserve failure on partial claim" });
    await createTaskWorktree(repoRoot, task.id);

    const failedSnap = await runTaskChecks(repoRoot, task.id, { postSystemMessage: false });
    expect(failedSnap.allPassed).toBe(false);
    const insp = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: false });

    // Passive claim for Check B on the same tree must preserve Check A's failure (allPassed stays false!).
    const claimed = await claimVerifiedTaskChecks(
      repoRoot,
      task.id,
      new Map([
        [
          "b",
          {
            codeTreeHash: insp.codeTreeHash!,
            baseBranchHead: insp.currentBaseBranchHead,
            command: "echo b-ok",
            durationMs: 20,
            output: "b-ok",
            ranAt: Date.now(),
          },
        ],
      ]),
      {
        codeTreeHash: insp.codeTreeHash,
        baseBranchHead: insp.currentBaseBranchHead,
        changedFiles: insp.changedFiles,
      },
    );
    expect(claimed).not.toBeNull();
    expect(claimed!.allPassed).toBe(false);
    expect(claimed!.results.find((r) => r.checkId === "a")?.passed).toBe(false);
    expect(claimed!.results.find((r) => r.checkId === "b")?.passed).toBe(true);
  });

  test("drops retired harness runnerOverride on persisted queuedTurns instead of rejecting task load", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Retired queued turn override" });
    const file = path.join(repoRoot, ".mangosteen", "tasks", task.id, "task.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.queuedTurns = [
      {
        id: "q-legacy-1",
        text: "continue work",
        mode: "auto",
        runnerOverride: { harness: "retired-cli", model: "legacy-model" },
        createdAt: Date.now(),
      },
    ];
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf8");

    const loaded = getTask(repoRoot, task.id).state;
    expect(loaded.queuedTurns).toHaveLength(1);
    expect(loaded.queuedTurns[0]?.text).toBe("continue work");
    expect(loaded.queuedTurns[0]?.runnerOverride).toBeUndefined();
  });

  test("listTasks sorts pinned first, then running tasks ahead of newer idle tasks", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const oldRunning = await createTask(repoRoot, { title: "Old running" });
    await Bun.sleep(10);
    const newerIdle = await createTask(repoRoot, { title: "Newer idle" });
    await Bun.sleep(10);
    const pinnedIdle = await createTask(repoRoot, { title: "Pinned idle" });
    await Bun.sleep(10);
    const pinnedRunning = await createTask(repoRoot, { title: "Pinned running" });
    await updateTaskMeta(repoRoot, pinnedIdle.id, { pinned: true });
    await updateTaskMeta(repoRoot, pinnedRunning.id, { pinned: true });

    const runtimeByTaskId = new Map([
      [oldRunning.id, { isRunning: true }],
      [pinnedRunning.id, { isRunning: true }],
    ]);
    const ordered = listTasks(repoRoot, { scope: "open", runtimeByTaskId }).map((t) => t.id);
    expect(ordered).toEqual([pinnedRunning.id, pinnedIdle.id, oldRunning.id, newerIdle.id]);
  });

  test("waiving all review findings clears review_concern in detail and sidebar index", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Waive all findings" });
    await recordTaskReview(repoRoot, task.id, {
      id: "rev-waive-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5",
      verdict: "concern",
      summary: "One minor suggestion",
      markdown: "Details",
      findings: [
        { id: "f-1", severity: "low", title: "Rename variable" },
      ],
      reviewedCodeTreeHash: "tree-a",
      reviewedAt: Date.now(),
    });

    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("review_concern");
    expect(getTask(repoRoot, task.id, { currentCodeTreeHash: "tree-a" }).derivedStatus).toBe("review_concern");

    await updateReviewFindingDisposition(repoRoot, task.id, {
      reviewId: "rev-waive-1",
      findingId: "f-1",
      disposition: "waived",
      reason: "Intentional",
    });

    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("idle");
    expect(getTask(repoRoot, task.id, { currentCodeTreeHash: "tree-a" }).derivedStatus).toBe("idle");
  });

  test("PR delivery boundary clears pre-delivery red/yellow signals while preserving post-delivery signals and stale index sync", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "PR delivery signals" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "feat.ts"), "export const v = 1;\n", "utf8");
    const insp1 = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: true, fresh: true });

    const preTime = Date.now() - 5_000;
    await recordTaskChecks(
      repoRoot,
      task.id,
      {
        id: "chk-pre",
        ranAt: preTime,
        codeTreeHash: insp1.codeTreeHash,
        allPassed: false,
        results: [],
      },
      insp1.diffStats,
    );
    await recordTaskReview(repoRoot, task.id, {
      id: "rev-pre",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5",
      verdict: "concern",
      summary: "Pre-PR concern",
      markdown: "Details",
      findings: [{ id: "f-pre", severity: "medium", title: "Check edge case" }],
      reviewedCodeTreeHash: insp1.codeTreeHash,
      reviewedAt: preTime,
    });
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: "Any preference?",
      at: preTime,
      questions: [{ key: "q1", kind: "text", title: "Choose option", required: true }],
    });
    await updateTaskMeta(repoRoot, task.id, { attentionReason: "Previous run failed" });

    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("needs_attention");

    const deliveredAt = Date.now();
    await recordTaskDelivery(
      repoRoot,
      task.id,
      {
        deliveredAt,
        mode: "pr",
        codeTreeHash: insp1.codeTreeHash,
        pr: {
          provider: "github",
          repo: "acme/demo",
          number: 77,
          url: "https://github.com/acme/demo/pull/77",
          title: "PR delivery signals",
          headBranch: wt.branch!,
          baseBranch: "main",
          state: "open",
          lastSyncedAt: deliveredAt,
        },
      },
      { closeTask: false, clearAttention: true },
    );

    const afterPrSummary = listTasks(repoRoot)[0]!;
    expect(afterPrSummary.attentionReason).toBeNull();
    expect(afterPrSummary.checksAllPassed).toBeNull();
    expect(afterPrSummary.reviewVerdict).toBeNull();
    expect(afterPrSummary.hasPendingQuestions).toBeUndefined();
    expect(afterPrSummary.derivedStatus).toBe("idle");
    expect(afterPrSummary.pr).toEqual({
      provider: "github",
      number: 77,
      url: "https://github.com/acme/demo/pull/77",
      state: "open",
    });

    // Legacy index backfill: removing `pr` from index.json should lazily restore `pr` on readTaskIndex
    const idxPath = path.join(repoRoot, ".mangosteen", "tasks", "index.json");
    const rawIdx = JSON.parse(fs.readFileSync(idxPath, "utf8")) as { schemaVersion: number; tasks: Array<Record<string, unknown>> };
    delete rawIdx.tasks[0]!.pr;
    fs.writeFileSync(idxPath, `${JSON.stringify(rawIdx, null, 2)}\n`, "utf8");
    expect(readTaskIndex(repoRoot).tasks[0]?.pr?.number).toBe(77);

    // Post-PR code edit marks undelivered changes -> ready_to_deliver without bumping updatedAt
    const updatedAtBeforeEdit = listTasks(repoRoot)[0]!.updatedAt;
    fs.writeFileSync(path.join(wt.path!, "feat.ts"), "export const v = 2;\n", "utf8");
    const insp2 = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: true, fresh: true });
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("ready_to_deliver");
    expect(listTasks(repoRoot)[0]?.updatedAt).toBe(updatedAtBeforeEdit);

    // Post-PR failed check triggers checks_failed; subsequent code edit makes it stale and clears index red dot
    await recordTaskChecks(
      repoRoot,
      task.id,
      {
        id: "chk-post",
        ranAt: deliveredAt + 500,
        codeTreeHash: insp2.codeTreeHash,
        allPassed: false,
        results: [],
      },
      insp2.diffStats,
    );
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("checks_failed");

    fs.writeFileSync(path.join(wt.path!, "feat.ts"), "export const v = 3;\n", "utf8");
    const insp3 = await inspectTaskWorktree(repoRoot, task.id, { syncIndex: true, fresh: true });
    await updateTaskIndexDiffStats(repoRoot, task.id, insp3.diffStats, {
      currentCodeTreeHash: insp3.codeTreeHash,
      currentBaseBranchHead: insp3.currentBaseBranchHead,
    });
    expect(listTasks(repoRoot)[0]?.checksAllPassed).toBeNull();
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("ready_to_deliver");

    // F-1 regression: subsequent PR poll (recordTaskDelivery) and metadata writes must NOT
    // re-ignite the stale failed check red dot in the sidebar index.
    await syncTaskPrStatus(repoRoot, task.id, {
      githubDeps: {
        whichGh: () => "/usr/bin/gh",
        runGh: async () => ({
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            number: 77,
            url: "https://github.com/acme/demo/pull/77",
            title: "PR delivery signals",
            state: "OPEN",
            mergedAt: null,
            mergeCommit: null,
            baseRefName: "main",
            headRefName: wt.branch!,
            headRefOid: "e".repeat(40),
            statusCheckRollup: [],
          }),
        }),
      },
    });
    expect(listTasks(repoRoot)[0]?.checksAllPassed).toBeNull();
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("ready_to_deliver");

    await updateTaskMeta(repoRoot, task.id, { pinned: true });
    expect(listTasks(repoRoot)[0]?.checksAllPassed).toBeNull();
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("ready_to_deliver");

    // Recording a brand-new failing check on insp3 must still light up checks_failed accurately.
    await recordTaskChecks(
      repoRoot,
      task.id,
      {
        id: "chk-post-2",
        ranAt: deliveredAt + 1_000,
        codeTreeHash: insp3.codeTreeHash,
        allPassed: false,
        results: [],
      },
      insp3.diffStats,
    );
    expect(listTasks(repoRoot)[0]?.checksAllPassed).toBe(false);
    expect(listTasks(repoRoot)[0]?.derivedStatus).toBe("checks_failed");
  });

  test("validateAgentRunRecord enforces safe extension keys on nested reviewInput and reviewRetry", () => {
    const validReviewInput = {
      sourceMessageId: "msg-abc123",
      codeTreeHash: "a".repeat(64),
      baselineHead: "b".repeat(40),
      baseBranchHead: "c".repeat(40),
      nativeReadOnly: true,
    };
    const validReviewRetry = {
      retryOfRunId: "run-prev1",
      idempotencyKey: "retry-key-1",
      requestHash: "d".repeat(64),
    };
    const baseRun = {
      id: "run-next1",
      taskId: "task-12345678",
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: "runs/run-next1.log",
      reviewInput: validReviewInput,
      reviewRetry: validReviewRetry,
    };

    expect(validateAgentRunRecord(baseRun).id).toBe("run-next1");

    const badInput = Object.create(null) as Record<string, unknown>;
    Object.assign(badInput, validReviewInput, { constructor: "evil" });
    expect(() => validateAgentRunRecord({ ...baseRun, reviewInput: badInput })).toThrow("agentRun.reviewInput 包含非法字段名");

    const badRetry = Object.create(null) as Record<string, unknown>;
    Object.assign(badRetry, validReviewRetry, { prototype: "evil" });
    expect(() => validateAgentRunRecord({ ...baseRun, reviewRetry: badRetry })).toThrow("agentRun.reviewRetry 包含非法字段名");
  });

  test("upsertTaskRun clears matching retried failure or hub_interrupted attention on durable acceptance while preserving unrelated PR/CI attention", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "Review retry attention clearing" });
    const reviewInput = {
      sourceMessageId: "msg-src1",
      codeTreeHash: "a".repeat(64),
      baselineHead: "b".repeat(40),
      baseBranchHead: "c".repeat(40),
      nativeReadOnly: true,
    };

    // 1. hub_interrupted review failure -> durable retry acceptance clears HUB_INTERRUPTED_ATTENTION_REASON immediately.
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-interrupted",
      taskId: task.id,
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "failed",
      failureCategory: "hub_interrupted",
      errorSummary: "Hub 重启后检测到中断的孤儿运行",
      startedAt: Date.now() - 1000,
      endedAt: Date.now(),
      exitCode: null,
      durationMs: 1000,
      logPath: "runs/run-interrupted.log",
      reviewInput,
    });
    await updateTaskMeta(repoRoot, task.id, { attentionReason: HUB_INTERRUPTED_ATTENTION_REASON });
    expect(getTask(repoRoot, task.id).derivedStatus).toBe("needs_attention");

    await upsertTaskRun(repoRoot, task.id, {
      id: "run-retry-1",
      taskId: task.id,
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: "runs/run-retry-1.log",
      reviewInput,
      reviewRetry: {
        retryOfRunId: "run-interrupted",
        idempotencyKey: "k-1",
        requestHash: "e".repeat(64),
      },
    });
    const inFlight = getTask(repoRoot, task.id, { runtime: { isRunning: true } });
    expect(inFlight.state.attentionReason).toBeNull();
    expect(inFlight.derivedStatus).toBe("running");

    // 2. Unrelated PR/CI attention must NOT be cleared when retrying a failed review.
    const prAttention = "PR #42 远端 CI 失败：unit-tests";
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-retry-1",
      taskId: task.id,
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "failed",
      errorSummary: "触发模型限流（429）",
      startedAt: Date.now() - 500,
      endedAt: Date.now(),
      exitCode: 1,
      durationMs: 500,
      logPath: "runs/run-retry-1.log",
      reviewInput,
    });
    await updateTaskMeta(repoRoot, task.id, { attentionReason: prAttention });

    await upsertTaskRun(repoRoot, task.id, {
      id: "run-retry-2",
      taskId: task.id,
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: "runs/run-retry-2.log",
      reviewInput,
      reviewRetry: {
        retryOfRunId: "run-retry-1",
        idempotencyKey: "k-2",
        requestHash: "f".repeat(64),
      },
    });
    expect(getTask(repoRoot, task.id).state.attentionReason).toBe(prAttention);
  });
});
