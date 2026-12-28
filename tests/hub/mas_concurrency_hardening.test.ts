import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withCodeRootLock } from "../../src/core/code_lock.ts";
import {
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  inspectTaskWorktree,
  listUpstreamChangedFiles,
  mergeTaskToMain,
  readTaskState,
  recordTaskReview,
  resolveBaseBranchTipAsync,
  runTaskChecks,
  syncTaskWorktreeWithMain,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  buildSteerPromptText,
  buildTurnPromptWithMetrics,
  parseReviewReportFromReply,
} from "../../src/hub/prompt.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import {
  buildDeterministicDeliveryDraft,
  deriveTaskDeliveryView,
} from "../../src/web/lib/taskDelivery.ts";

const tempDirs: string[] = [];
const servers: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(prefix = "mgs-mas-concurrency-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "shared.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "feature.ts"), "export const feature = 'init';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function makeHarnesses(): HarnessInfo[] {
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "test",
      billingMode: "subscription",
      detectedAt: Date.now(),
      installed: true,
      executable: process.execPath,
      defaultModel: "gpt-6.2-sol",
      models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "balanced", source: "detected" }],
    },
  ];
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop();
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MAS concurrency hardening: locks, OCC baseline drift, review parsing, and steer", () => {
  test("syncTaskWorktreeWithMain succeeds on a dirty worktree without self-locking revision_conflict", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Dirty sync test" });
    const wt = await createTaskWorktree(repo, task.id);

    // Dirty uncommitted edit in the task worktree.
    fs.writeFileSync(path.join(wt.path!, "feature.ts"), "export const feature = 'dirty-local';\n", "utf8");

    // Advance main on a non-conflicting file.
    fs.writeFileSync(path.join(repo, "shared.ts"), "export const version = 2;\n", "utf8");
    execFileSync("git", ["add", "shared.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "advance main"], { cwd: repo, stdio: "ignore" });

    const beforeInsp = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    expect(beforeInsp.behindCommits).toBe(1);

    const syncRes = await syncTaskWorktreeWithMain(repo, task.id);
    expect(syncRes.synced).toBe(true);
    expect(syncRes.conflict).toBe(false);

    const afterInsp = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    expect(afterInsp.behindCommits).toBe(0);
    expect(fs.readFileSync(path.join(wt.path!, "shared.ts"), "utf8")).toContain("version = 2");
    expect(fs.readFileSync(path.join(wt.path!, "feature.ts"), "utf8")).toContain("dirty-local");
  });

  test("runTaskChecks enforces code_lock read lock and clears codeTreeHash if files mutate mid-check", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [
          { id: "ok", name: "Clean check", command: "true" },
          {
            id: "mutating",
            name: "Mutating check",
            command: "echo mutated >> feature.ts",
          },
        ],
      },
    });
    const task = await createTask(repo, { title: "Check lock & dirty read test" });
    const wt = await createTaskWorktree(repo, task.id);

    // 1. Holding a write lock on the worktree must reject concurrent runTaskChecks cleanly.
    await withCodeRootLock(wt.path!, "write", { kind: "test:writer", taskId: task.id }, async () => {
      await expect(
        runTaskChecks(repo, task.id, { checkIds: ["ok"], postSystemMessage: false }),
      ).rejects.toThrow(/正被写任务/);
    });

    // 2. If the worktree changes while checks execute, codeTreeHash must be cleared and marked stale everywhere.
    const dirtySnap = await runTaskChecks(repo, task.id, {
      checkIds: ["mutating"],
      postSystemMessage: false,
    });
    expect(dirtySnap.allPassed).toBe(true);
    expect(dirtySnap.codeTreeHash).toBeNull();

    const postDirtyInsp = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    const postDirtyDetail = getTask(repo, task.id, {
      diffStats: postDirtyInsp.diffStats,
      currentCodeTreeHash: postDirtyInsp.codeTreeHash,
      behindCommits: postDirtyInsp.behindCommits,
      currentBaseBranchHead: postDirtyInsp.currentBaseBranchHead,
    });
    expect(postDirtyDetail.checksStale).toBe(true);
    const postDirtyView = deriveTaskDeliveryView({
      detail: postDirtyDetail,
      detailUpdatedAt: 100,
      diffData: null,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(postDirtyView.checksStale).toBe(true);
  });

  test("syncTaskWorktreeWithMain syncs the task's declared baseBranch instead of an unrelated main repo HEAD", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Declared baseBranch sync test" });
    const wt = await createTaskWorktree(repo, task.id);
    expect(readTaskState(repo, task.id).worktree.baseBranch).toBe("main");

    // Advance main by 1 commit.
    fs.writeFileSync(path.join(repo, "shared.ts"), "export const version = 2;\n", "utf8");
    execFileSync("git", ["add", "shared.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main commit v2"], { cwd: repo, stdio: "ignore" });
    const mainV2 = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, encoding: "utf8" }).trim();

    // Check out an unrelated branch in the main repository and commit unrelated work there.
    execFileSync("git", ["checkout", "-b", "unrelated-exp"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "unrelated.ts"), "export const nope = true;\n", "utf8");
    execFileSync("git", ["add", "unrelated.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "unrelated experiment"], { cwd: repo, stdio: "ignore" });

    // Sync must merge refs/heads/main (v2), NOT unrelated-exp HEAD.
    const syncRes = await syncTaskWorktreeWithMain(repo, task.id);
    expect(syncRes.synced).toBe(true);
    expect(readTaskState(repo, task.id).worktree.baseHead).toBe(mainV2);
    expect(fs.readFileSync(path.join(wt.path!, "shared.ts"), "utf8")).toContain("version = 2");
    expect(fs.existsSync(path.join(wt.path!, "unrelated.ts"))).toBe(false);

    // If declared baseBranch does not exist, resolveBaseBranchTipAsync returns null and sync throws instead of falling back to HEAD.
    const latest = readTaskState(repo, task.id);
    await updateTaskMeta(repo, task.id, {
      worktree: { ...latest.worktree, baseBranch: "deleted-base-branch" },
    });
    expect(await resolveBaseBranchTipAsync(repo, "deleted-base-branch")).toBeNull();
    await expect(syncTaskWorktreeWithMain(repo, task.id)).rejects.toThrow(/deleted-base-branch/);
  });

  test("runTaskChecks only reuses verified checks when both codeTreeHash and baseBranchHead match", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [{ id: "echo", name: "Echo", command: "echo fresh-exec" }],
      },
    });
    const task = await createTask(repo, { title: "Check reuse OCC baseHead test" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "feature.ts"), "export const feature = 'v1';\n", "utf8");

    const inspBefore = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    const oldBaseHead = inspBefore.currentBaseBranchHead!;

    // Advance main without changing task worktree's codeTreeHash.
    fs.writeFileSync(path.join(repo, "shared.ts"), "export const version = 3;\n", "utf8");
    execFileSync("git", ["add", "shared.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "advance main v3"], { cwd: repo, stdio: "ignore" });
    const inspAfter = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    expect(inspAfter.codeTreeHash).toBe(inspBefore.codeTreeHash);
    expect(inspAfter.currentBaseBranchHead).not.toBe(oldBaseHead);

    // 1. Stale baseBranchHead must NOT be reused -> command executes fresh.
    const staleBaseReuse = await runTaskChecks(repo, task.id, {
      postSystemMessage: false,
      reusableResults: new Map([
        [
          "echo",
          {
            codeTreeHash: inspAfter.codeTreeHash!,
            baseBranchHead: oldBaseHead,
            durationMs: 12,
            output: "stale-cached-output",
            ranAt: Date.now(),
          },
        ],
      ]),
    });
    expect(staleBaseReuse.results[0]?.reusedFromRun).not.toBe(true);
    expect(staleBaseReuse.results[0]?.outputPreview).toContain("fresh-exec");

    // 2. Missing baseBranchHead must NOT be reused when base branch is active.
    const missingBaseReuse = await runTaskChecks(repo, task.id, {
      postSystemMessage: false,
      reusableResults: new Map([
        [
          "echo",
          {
            codeTreeHash: inspAfter.codeTreeHash!,
            durationMs: 12,
            output: "missing-base-output",
            ranAt: Date.now(),
          },
        ],
      ]),
    });
    expect(missingBaseReuse.results[0]?.reusedFromRun).not.toBe(true);

    // 3. Matching codeTreeHash AND matching current baseBranchHead IS reused.
    const matchingReuse = await runTaskChecks(repo, task.id, {
      postSystemMessage: false,
      reusableResults: new Map([
        [
          "echo",
          {
            codeTreeHash: inspAfter.codeTreeHash!,
            baseBranchHead: inspAfter.currentBaseBranchHead,
            durationMs: 12,
            output: "valid-reused-output",
            ranAt: Date.now(),
          },
        ],
      ]),
    });
    expect(matchingReuse.results[0]?.reusedFromRun).toBe(true);
    expect(matchingReuse.results[0]?.outputPreview).toContain("valid-reused-output");
  });

  test("PR verification summaries omit base-drifted checks and review in both deterministic draft and DeliverySummarizer", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [{ id: "ok", name: "Typecheck", command: "true" }],
      },
    });
    const taskA = await createTask(repo, { title: "Task A" });
    const wtA = await createTaskWorktree(repo, taskA.id);
    const taskB = await createTask(repo, { title: "Task B" });
    const wtB = await createTaskWorktree(repo, taskB.id);
    fs.writeFileSync(path.join(wtA.path!, "shared.ts"), "export const version = 10;\n", "utf8");
    fs.writeFileSync(path.join(wtB.path!, "feature.ts"), "export const feature = 'b-pr';\n", "utf8");

    await runTaskChecks(repo, taskB.id, { postSystemMessage: false });
    const inspBefore = await inspectTaskWorktree(repo, taskB.id, { syncIndex: false });
    await recordTaskReview(repo, taskB.id, {
      id: "rev-pr1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "pass",
      summary: "LGTM before main moved",
      markdown: "LGTM",
      reviewedCodeTreeHash: inspBefore.codeTreeHash,
      reviewedBaseBranchHead: inspBefore.currentBaseBranchHead,
      reviewedAt: Date.now(),
    });

    // Advance main by merging task A.
    await mergeTaskToMain(repo, taskA.id);

    const stateB = readTaskState(repo, taskB.id);
    const draft = buildDeterministicDeliveryDraft({
      title: stateB.title,
      files: [{ path: "feature.ts", status: "M", staged: false, unstaged: true, additions: 1, deletions: 1 }],
      fingerprint: inspBefore.codeTreeHash,
      latestChecks: stateB.latestChecks,
      latestReview: stateB.latestReview,
      checksBaseDrifted: true,
      reviewBaseDrifted: true,
    });
    expect(draft.prBody).not.toContain("## 验证");
    expect(draft.prBody).not.toContain("Typecheck");
    expect(draft.prBody).not.toContain("LGTM before main moved");

    // DeliverySummarizer fallback path must also omit base-drifted checks/review.
    const executor = new HubExecutor({
      initialHarnesses: [],
    });
    const suggested = await executor.summarizeDelivery(repo, taskB.id);
    expect(suggested.prBody).not.toContain("## 验证");
    expect(suggested.prBody).not.toContain("Typecheck");
    expect(suggested.prBody).not.toContain("LGTM before main moved");
    await executor.shutdownAll();
  });

  test("OCC baseline binding marks checks & review stale when main advances and injects upstream drift into prompts", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [{ id: "ok", name: "Pass", command: "true" }],
      },
    });

    const taskA = await createTask(repo, { title: "Task A updates shared contract" });
    const wtA = await createTaskWorktree(repo, taskA.id);
    const taskB = await createTask(repo, { title: "Task B implements feature" });
    const wtB = await createTaskWorktree(repo, taskB.id);

    // Both tasks make edits on disjoint files.
    fs.writeFileSync(path.join(wtA.path!, "shared.ts"), "export const version = 2;\n", "utf8");
    fs.writeFileSync(path.join(wtB.path!, "feature.ts"), "export const feature = 'b-edit';\n", "utf8");

    // Task B runs checks & gets a passing review against main@v1.
    const snapB = await runTaskChecks(repo, taskB.id, { postSystemMessage: false });
    expect(snapB.baseBranchHead).toBeTruthy();

    const inspBefore = await inspectTaskWorktree(repo, taskB.id, { syncIndex: false });
    await recordTaskReview(repo, taskB.id, {
      id: "rev-b1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "pass",
      summary: "LGTM on v1",
      markdown: "LGTM",
      reviewedCodeTreeHash: inspBefore.codeTreeHash,
      reviewedBaseBranchHead: inspBefore.currentBaseBranchHead,
      reviewedAt: Date.now(),
    });

    const detailBefore = getTask(repo, taskB.id, {
      diffStats: inspBefore.diffStats,
      currentCodeTreeHash: inspBefore.codeTreeHash,
      behindCommits: inspBefore.behindCommits,
      currentBaseBranchHead: inspBefore.currentBaseBranchHead,
    });
    expect(detailBefore.checksStale).toBe(false);
    expect(detailBefore.checksBaseDrifted).toBe(false);
    expect(detailBefore.reviewStale).toBe(false);
    expect(detailBefore.reviewBaseDrifted).toBe(false);
    expect(detailBefore.behindCommits).toBe(0);

    // Task A merges into main -> main advances to v2.
    const mergeRes = await mergeTaskToMain(repo, taskA.id);
    expect(mergeRes.cascadeResults.find((c) => c.taskId === taskB.id)?.status).toBe("drifted");

    // Task B's own codeTreeHash did NOT change, yet base branch advanced.
    const inspAfter = await inspectTaskWorktree(repo, taskB.id, { syncIndex: false });
    expect(inspAfter.codeTreeHash).toBe(inspBefore.codeTreeHash);
    expect(inspAfter.behindCommits).toBe(1);
    expect(inspAfter.currentBaseBranchHead).not.toBe(inspBefore.currentBaseBranchHead);

    const upstreamFiles = await listUpstreamChangedFiles(
      repo,
      inspAfter.baseHead!,
      inspAfter.currentBaseBranchHead!,
    );
    expect(upstreamFiles).toContain("shared.ts");

    const detailAfter = getTask(repo, taskB.id, {
      diffStats: inspAfter.diffStats,
      currentCodeTreeHash: inspAfter.codeTreeHash,
      behindCommits: inspAfter.behindCommits,
      currentBaseBranchHead: inspAfter.currentBaseBranchHead,
    });
    expect(detailAfter.checksStale).toBe(true);
    expect(detailAfter.checksBaseDrifted).toBe(true);
    expect(detailAfter.reviewStale).toBe(true);
    expect(detailAfter.reviewBaseDrifted).toBe(true);
    expect(detailAfter.behindCommits).toBe(1);

    // Delivery view model must preserve stale status even when diffData fingerprint matches checksHash.
    const view = deriveTaskDeliveryView({
      detail: detailAfter,
      detailUpdatedAt: 100,
      diffData: {
        branch: detailAfter.state.worktree.branch,
        baseBranch: "main",
        baseHead: inspAfter.baseHead,
        head: inspAfter.head,
        diffStats: inspAfter.diffStats,
        observation: {
          head: inspAfter.head,
          baselineHead: inspAfter.baseHead,
          fingerprint: inspAfter.codeTreeHash,
          dirty: true,
          files: [{ path: "feature.ts", status: "M", additions: 1, deletions: 1 }],
          diff: "",
        },
        remoteProvider: null,
        remoteRepo: null,
        checkpoints: [],
      } as never,
      diffUpdatedAt: 200,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.checksStale).toBe(true);
    expect(view.checksBaseDrifted).toBe(true);
    expect(view.reviewStatus).toBe("stale");
    expect(view.reviewBaseDrifted).toBe(true);
    expect(view.behindCommits).toBe(1);

    // Next-turn native_resume prompt injects concise upstream base drift State Diff.
    const stateB = readTaskState(repo, taskB.id);
    const builtResume = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: wtB.path!,
      task: stateB,
      userText: "继续完善功能",
      mode: "auto",
      handoffMode: "native_resume",
      upstreamDrift: {
        baseBranch: "main",
        behindCommits: inspAfter.behindCommits,
        changedFiles: upstreamFiles,
      },
    });
    expect(builtResume.prompt).toContain("[Upstream Base Advanced]");
    expect(builtResume.prompt).toContain("shared.ts");
  });

  test("parseReviewReportFromReply avoids negation false-blocks and never silently passes malformed or unstructured output", () => {
    const valid = parseReviewReportFromReply({
      replyText: 'Looks clean.\n```mangosteen-review\n{"verdict":"pass","summary":"All good","findings":[]}\n```',
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
      reviewedBaseBranchHead: "main-1",
    });
    expect(valid.verdict).toBe("pass");
    expect(valid.summary).toBe("All good");
    expect(valid.reviewedBaseBranchHead).toBe("main-1");

    // Negated Chinese prose without JSON block must NOT trigger "block" false positive!
    const negated = parseReviewReportFromReply({
      replyText: "本次改动整体清晰，未发现严重缺陷，无阻塞问题。",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
    });
    expect(negated.verdict).toBe("concern");
    expect(negated.summary).toContain("未按结构化格式返回");

    // Malformed JSON block must NOT silently default to "pass"!
    const malformed = parseReviewReportFromReply({
      replyText: 'Review details.\n```mangosteen-review\n{"verdict": "block", invalid json}\n```',
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
    });
    expect(malformed.verdict).toBe("concern");
    expect(malformed.summary).toContain("未按结构化格式返回");

    // Explicit Verdict line without JSON block is respected cleanly.
    const explicit = parseReviewReportFromReply({
      replyText: "Verdict: pass\nEverything checked out cleanly.",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
    });
    expect(explicit.verdict).toBe("pass");

    // JSON-only reply with verificationNote and verdict-prefixed summary strips redundant prefix & leaves markdown empty.
    const jsonOnly = parseReviewReportFromReply({
      replyText: [
        "```mangosteen-review",
        JSON.stringify({
          verdict: "block",
          summary: "结论 block。存在权限绕过风险。",
          verificationNote: "bun run typecheck 通过，工作树无修改。",
          findings: [
            {
              id: "F-1",
              severity: "high",
              title: "鉴权缺失",
              detail: "未校验用户权限",
              suggestion: "补充鉴权校验",
              files: ["src/auth.ts"],
            },
          ],
        }),
        "```",
      ].join("\n"),
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
    });
    expect(jsonOnly.verdict).toBe("block");
    expect(jsonOnly.summary).toBe("存在权限绕过风险。");
    expect(jsonOnly.verificationNote).toBe("bun run typecheck 通过，工作树无修改。");
    expect(jsonOnly.markdown).toBe("");
    expect(jsonOnly.findings?.length).toBe(1);

    // Control characters and oversized values in finding.id / finding.files are sanitized & bounded.
    const dirtyFiles = parseReviewReportFromReply({
      replyText: [
        "```mangosteen-review",
        JSON.stringify({
          verdict: "concern",
          summary: "路径包含控制字符",
          findings: [
            {
              id: "F-\u00071",
              severity: "medium",
              title: "路径异常",
              files: [`src/\u0000bad\u001b[31m.ts`, `a/${"x".repeat(500)}.ts`],
            },
          ],
        }),
        "```",
      ].join("\n"),
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      reviewedCodeTreeHash: "hash-1",
    });
    expect(dirtyFiles.findings?.[0]?.id).toBe("F- 1");
    expect(dirtyFiles.findings?.[0]?.files?.[0]).toBe("src/ bad.ts");
    expect((dirtyFiles.findings?.[0]?.files?.[1]?.length ?? 0)).toBeLessThanOrEqual(300);
    expect(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(dirtyFiles.findings?.[0]?.files?.join("") ?? "")).toBe(false);
  });

  test("buildSteerPromptText preserves mentions/attachments and TurnDispatcher allows steering active coding runs", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [{ id: "fail", name: "Failing check", command: "exit 1" }],
      },
    });
    const task = await createTask(repo, { title: "Steer coding + mentions test" });
    await createTaskWorktree(repo, task.id);

    const formatted = buildSteerPromptText({
      projectRoot: repo,
      taskId: task.id,
      text: "请先看这个文件",
      mentions: [{ path: "src/core/types.ts", startLine: 10, endLine: 20 }],
      attachments: [
        {
          id: "att-1",
          name: "spec.png",
          mimeType: "image/png",
          size: 128,
          sha256: "a".repeat(64),
          addedAt: Date.now(),
        },
      ],
    });
    expect(formatted).toContain("### Referenced Files");
    expect(formatted).toContain("`src/core/types.ts:10-20`");
    expect(formatted).toContain("### Attached Files");
    expect(formatted).toContain("spec.png");

    // Verify steering works during an active coding turn and delivers mentions into session.steer.
    const steeredPayloads: string[] = [];
    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const turnStartedPromise = new Promise<void>((r) => {
      turnStarted = r;
    });

    const mockDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
        osSandbox: "none",
      }),
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 50)"],
        displayCommand: "mock-codex",
        stdioPipe: false,
      }),
      attach: (_child, options) => {
        turnStarted();
        const done = new Promise<{ exitCode: number; sessionId: string }>((resolve) => {
          releaseTurn = () => {
            options.onReplyText("completed after steer");
            resolve({ exitCode: 0, sessionId: "sess-1" });
          };
        });
        return {
          driverId: "codex_app_server",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
            osSandbox: "none",
          },
          done,
          steer: async (input) => {
            steeredPayloads.push(input.text);
            return { accepted: true, mode: "native_mid_turn", turnIndex: 1 };
          },
          cancel: () => releaseTurn(),
          flush: () => {},
          readReplyTail: () => "completed after steer",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "实现功能",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });

    await turnStartedPromise;

    const steerResult = await executor.dispatchTaskTurn(repo, task.id, {
      text: "别改共享文件，只修 feature.ts",
      dispatch: "steer",
      mentions: [{ path: "feature.ts", startLine: 1 }],
    });
    expect(steerResult.kind).toBe("steered");
    expect(steeredPayloads.length).toBe(1);
    expect(steeredPayloads[0]).toContain("别改共享文件");
    expect(steeredPayloads[0]).toContain("`feature.ts:1`");

    releaseTurn();
    await executor.shutdownAll();
  });

  test("POST /api/tasks/:id/checks rejects concurrent execution when task is running and merge broadcasts sibling updates", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [{ id: "ok", name: "Pass", command: "true" }],
      },
    });
    const taskA = await createTask(repo, { title: "Task A" });
    const wtA = await createTaskWorktree(repo, taskA.id);
    const taskB = await createTask(repo, { title: "Task B" });
    const wtB = await createTaskWorktree(repo, taskB.id);
    fs.writeFileSync(path.join(wtA.path!, "shared.ts"), "export const version = 9;\n", "utf8");
    fs.writeFileSync(path.join(wtB.path!, "feature.ts"), "export const feature = 'b';\n", "utf8");

    let releaseRun!: () => void;
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((r) => {
      runStarted = r;
    });

    const blockingDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
        osSandbox: "none",
      }),
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 50)"],
        displayCommand: "mock-codex",
        stdioPipe: false,
      }),
      attach: (_child, options) => {
        runStarted();
        const done = new Promise<{ exitCode: number; sessionId: string }>((resolve) => {
          releaseRun = () => {
            options.onReplyText("done");
            resolve({ exitCode: 0, sessionId: "sess-block" });
          };
        });
        return {
          driverId: "codex_app_server",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
            osSandbox: "none",
          },
          done,
          cancel: () => releaseRun(),
          flush: () => {},
          readReplyTail: () => "done",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([blockingDriver]),
    });
    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    servers.push(server);

    const wsUrl = server.url.replace(/^http/, "ws") + "/ws";
    const receivedEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws failed")), { once: true });
    });
    ws.addEventListener("message", (ev) => {
      try {
        receivedEvents.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON frames.
      }
    });

    try {
      const turnRes = await fetch(`${server.url}/api/tasks/${taskB.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "working on B", mode: "auto" }),
      });
      expect(turnRes.status).toBe(200);
      await runStartedPromise;

      // Manual POST /checks while taskB is actively running must be rejected cleanly (409 already_running).
      const busyChecksRes = await fetch(`${server.url}/api/tasks/${taskB.id}/checks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(busyChecksRes.status).toBe(409);

      releaseRun();
      // Wait briefly for taskB run to finish cleanly.
      for (let i = 0; i < 40; i++) {
        const detailRes = await fetch(`${server.url}/api/tasks/${taskB.id}`);
        const detailJson = (await detailRes.json()) as { detail: { isRunning: boolean } };
        if (!detailJson.detail.isRunning) break;
        await Bun.sleep(25);
      }

      receivedEvents.length = 0;

      // Merge taskA into main -> must broadcast sibling task.updated for taskB and expose behindCommits === 1.
      const mergeRes = await fetch(`${server.url}/api/tasks/${taskA.id}/deliver/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commitMessage: "merge A" }),
      });
      expect(mergeRes.status).toBe(200);

      for (let i = 0; i < 20; i++) {
        if (receivedEvents.some((ev) => ev.type === "task.updated" && ev.taskId === taskB.id)) break;
        await Bun.sleep(20);
      }
      expect(receivedEvents.some((ev) => ev.type === "task.updated" && ev.taskId === taskB.id)).toBe(true);

      const taskBDetailRes = await fetch(`${server.url}/api/tasks/${taskB.id}`);
      expect(taskBDetailRes.status).toBe(200);
      const taskBDetail = (await taskBDetailRes.json()) as {
        detail: { behindCommits?: number; currentBaseBranchHead?: string | null };
      };
      expect(taskBDetail.detail.behindCommits).toBe(1);
      expect(taskBDetail.detail.currentBaseBranchHead).toBeTruthy();
    } finally {
      ws.close();
    }
  });

  test("M6 concurrency: POST /turns, requestDelegation, and queued-turn drain racing against rewind, close, delete, and sync-pr", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { checks: { commands: [] } });
    const { recordTaskDelivery } = await import("../../src/core/engine.ts");

    let endLead!: () => void;
    let onLeadCancel: (() => void) | undefined;
    let holdLeadOnCancel = false;
    let releaseChild!: () => void;
    let lastReqDel: ((req: unknown) => Promise<{ runId: string }>) | undefined;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_child, options) => {
        lastReqDel = options.requestDelegation;
        const done = new Promise<{ exitCode: number }>((resolve) => {
          endLead = () => {
            options.onReplyText("lead done");
            resolve({ exitCode: 0 });
          };
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done,
          cancel: () => {
            onLeadCancel?.();
            if (!holdLeadOnCancel) endLead();
          },
          flush() {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: process.execPath,
          defaultModel: "lead",
          models: [{ id: "lead", label: "lead", tier: "balanced", source: "detected" }],
          detectedAt: Date.now(),
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: process.execPath,
          defaultModel: "reader",
          models: [{ id: "reader", label: "reader", tier: "balanced", source: "detected" }],
          detectedAt: Date.now(),
        },
      ],
      driverRegistry: new RunDriverRegistry([driver]),
      delegationTimeouts: { timeoutMs: 30_000, cancelGraceMs: 200 },
      delegationBackend: {
        verifiedTargets: [{ harness: "codex", model: "reader" }],
        runTextOnly: (_req, signal) =>
          new Promise((resolve) => {
            releaseChild = () => resolve({ summary: "ok" });
            signal.addEventListener("abort", () => setTimeout(() => resolve({ summary: "aborted" }), 60));
          }),
      },
    });
    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
      githubDeps: {
        whichGh: () => "/usr/bin/gh",
        runGh: async () => ({
          code: 0,
          stdout: JSON.stringify({
            number: 42,
            url: "https://github.com/org/repo/pull/42",
            state: "MERGED",
            mergedAt: new Date().toISOString(),
            mergeCommit: { oid: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim() },
            headRefOid: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
            statusCheckRollup: [],
          }),
          stderr: "",
        }),
      },
    });
    servers.push(server);

    const task = await createTask(repo, { title: "Concurrency Race Task" });
    await createTaskWorktree(repo, task.id);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    await recordTaskDelivery(repo, task.id, {
      mode: "pr",
      deliveredAt: Date.now(),
      commitHash: head,
      pr: {
        provider: "github",
        repo: "org/repo",
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        title: "PR #42",
        state: "open",
        headBranch: readTaskState(repo, task.id).worktree.branch!,
        baseBranch: "main",
        lastSyncedAt: Date.now(),
      },
    });

    // Launch lead + child delegation, then finish lead while child remains live.
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "work with child",
      delegation: { kind: "research", objective: "check", files: ["shared.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    await lastReqDel!({ kind: "research" });
    endLead();
    await Bun.sleep(80);
    const userMsgId = readTaskState(repo, task.id).messages.find((m) => m.role === "user")!.id;

    // 1. POST /rewind MUST return 409 while child delegation is running!
    const rewindBusy = await fetch(`${server.url}/api/tasks/${task.id}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: userMsgId, mode: "conversation_only" }),
    });
    expect(rewindBusy.status).toBe(409);

    // 2. POST /deliver/sync-pr (non-force) MUST retain worktree with task_busy while child delegation is running!
    const syncBusyRes = await fetch(`${server.url}/api/tasks/${task.id}/deliver/sync-pr`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(syncBusyRes.status).toBe(200);
    const syncBusy = (await syncBusyRes.json()) as { cleanedWorktree: boolean; retainedWorktree?: boolean; retainReason?: string };
    expect(syncBusy.cleanedWorktree).toBe(false);
    expect(syncBusy.retainedWorktree).toBe(true);
    expect(syncBusy.retainReason).toBe("task_busy");

    // 3. POST /deliver/sync-pr (forceDiscardWorktree=true) MUST return 409 while child delegation is running!
    const syncForceBusy = await fetch(`${server.url}/api/tasks/${task.id}/deliver/sync-pr`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ forceDiscardWorktree: true }),
    });
    expect(syncForceBusy.status).toBe(409);

    // 4. Settle child -> POST /rewind succeeds cleanly!
    releaseChild();
    await executor.waitForTaskSettled(repo, task.id, 3_000);
    const rewindOk = await fetch(`${server.url}/api/tasks/${task.id}/rewind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: userMsgId, mode: "conversation_only" }),
    });
    expect(rewindOk.status).toBe(200);

    // 5. Concurrent requestDelegation & queued-turn drain racing against POST /close are blocked with 409/conflict!
    const taskDrain = await createTask(repo, { title: "Drain Race Task" });
    await createTaskWorktree(repo, taskDrain.id);
    const { enqueueTurn } = await import("../../src/core/engine.ts");
    await executor.dispatchTaskTurn(repo, taskDrain.id, {
      text: "active lead before close",
      delegation: { kind: "research", objective: "check", files: ["shared.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const reqDelWhileLive = lastReqDel!;
    await enqueueTurn(repo, taskDrain.id, { text: "queued turn must not drain during close", mode: "auto" });

    // Start close with a deterministic barrier inside withTaskDrainLock:
    // drain lock synchronously blocks requestDelegation, POST /turns, and queued-turn drain!
    const drainEntered = Promise.withResolvers<void>();
    holdLeadOnCancel = true;
    onLeadCancel = () => drainEntered.resolve();
    const closePromise = fetch(`${server.url}/api/tasks/${taskDrain.id}/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ discardWorktree: false }),
    });
    await drainEntered.promise;
    onLeadCancel = undefined;
    await expect(reqDelWhileLive({ kind: "research" })).rejects.toThrow();
    const racingTurn = await fetch(`${server.url}/api/tasks/${taskDrain.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "must fail 409 during drain" }),
    });
    expect(racingTurn.status).toBe(409);
    // Now allow the cancelled lead run to settle -> close completes cleanly.
    holdLeadOnCancel = false;
    endLead();
    const closeRes = await closePromise;
    expect(closeRes.status).toBe(200);
    const closedState = readTaskState(repo, taskDrain.id);
    expect(closedState.status).toBe("closed");
    // Queued turn must NOT have been dispatched during drain.
    expect(closedState.messages.some((m) => m.text === "queued turn must not drain during close")).toBeFalse();

    // 6. Rejected delegated turn (oversize >32 KiB, symlink, main_dir) leaves ZERO orphaned user messages & ZERO leaked checkpoint refs!
    const taskReject = await createTask(repo, { title: "Reject Clean Rollback Task" });
    const wtReject = await createTaskWorktree(repo, taskReject.id);
    fs.writeFileSync(path.join(wtReject.path!, "huge.txt"), "x".repeat(33 * 1024), "utf8");
    fs.symlinkSync("/etc/hosts", path.join(wtReject.path!, "sym.txt"));

    await expect(
      executor.dispatchTaskTurn(repo, taskReject.id, {
        text: "oversize should rollback",
        delegation: { kind: "research", objective: "check", files: ["huge.txt"] },
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    await expect(
      executor.dispatchTaskTurn(repo, taskReject.id, {
        text: "symlink should rollback",
        delegation: { kind: "research", objective: "check", files: ["sym.txt"] },
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    expect(readTaskState(repo, taskReject.id).messages.filter((m) => m.role === "user")).toHaveLength(0);
    const leakedCpRefs = execFileSync(
      "git",
      ["-C", repo, "for-each-ref", "--format=%(refname)", `refs/mangosteen/checkpoints/${taskReject.id}/`],
      { encoding: "utf8" },
    ).trim();
    expect(leakedCpRefs).toBe("");

    // main_dir task (worktree disabled) rejects upfront with zero orphaned messages/refs!
    const mainDirRepo = makeTempGitRepo();
    await initProject(mainDirRepo, { checks: { commands: [] }, worktree: { enabled: false } });
    const taskMainDir = await createTask(mainDirRepo, { title: "Main Dir Reject" });
    await expect(
      executor.dispatchTaskTurn(mainDirRepo, taskMainDir.id, {
        text: "main_dir should reject",
        delegation: { kind: "research", objective: "check", files: ["shared.ts"] },
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    expect(readTaskState(mainDirRepo, taskMainDir.id).messages).toHaveLength(0);
  }, 20000);
});
