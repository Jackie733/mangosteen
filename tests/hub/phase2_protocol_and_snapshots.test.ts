import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  captureTaskReviewSnapshot,
  captureTaskRunCheckpoint,
  captureTaskWorktreeCheckpoint,
  cleanupTaskWorktree,
  closeTask,
  createTask,
  createTaskWorktree,
  deleteTask,
  initProject,
  inspectTaskWorktree,
  listTaskWipCheckpoints,
  mergeTaskToMain,
  pruneTaskCheckpointRefs,
  rollbackTaskToWipCheckpoint,
  syncTaskWorktreeWithMain,
} from "../../src/core/engine.ts";
import { observeSnapshotIncrementalDiff, resolveSnapshotParentHead } from "../../src/core/git.ts";
import { discoverProjectSkills } from "../../src/core/skills.ts";
import { buildPromotionBrief, detectExternalCodeChanges } from "../../src/hub/context_brief.ts";
import {
  detectDefaultPreviewCommand,
  extractCandidatePortsFromLine,
  PreviewManager,
} from "../../src/hub/preview.ts";
import { buildReviewPromptWithMetrics, buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";
import { providerSessionBucketKeys, resolveSessionRuntimeBucket } from "../../src/hub/routing.ts";
import type { ProviderSessionCursor } from "../../src/core/types.ts";

const tempDirs: string[] = [];
const managers: PreviewManager[] = [];
const servers: net.Server[] = [];

function createGitRepo(prefix = "mgs-phase2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\nline1\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function listMangosteenRefs(repoDir: string, taskId: string): string[] {
  const out = execFileSync("git", ["-C", repoDir, "for-each-ref", "--format=%(refname)", "refs/mangosteen/"], {
    encoding: "utf8",
  }).trim();
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((r) => r.includes(`/${taskId}/`));
}

afterEach(() => {
  while (managers.length > 0) managers.pop()!.stopAll();
  while (servers.length > 0) {
    try {
      servers.pop()!.close();
    } catch {
      // Ignore.
    }
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("Phase 2: Non-intrusive hidden snapshots, downstream consumers, context & zero-config preview", () => {
  test("hidden run checkpoints preserve IDE unstaged changes, survive message pruning, rollback cleanly without synthetic HEAD, and clean up on close", async () => {
    const repo = createGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Hidden snapshots" });
    const wt = (await createTaskWorktree(repo, task.id)).path!;
    const headBefore = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Simulate turn 1 edits (tracked + untracked) left unstaged like in a real IDE.
    fs.writeFileSync(path.join(wt, "README.md"), "# Demo\nturn1\n", "utf8");
    fs.writeFileSync(path.join(wt, "untracked1.ts"), "export const a = 1;\n", "utf8");

    const snap1 = await captureTaskRunCheckpoint(repo, task.id, "run-1");
    expect(snap1.captured).toBe(true);
    expect(snap1.refName).toBe(`refs/mangosteen/run-checkpoints/${task.id}/run-1`);
    expect(snap1.commitOid).toBeTruthy();

    // HEAD must remain completely untouched, and working tree stays dirty for IDE inspection.
    const headAfterSnap = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(headAfterSnap).toBe(headBefore);
    const statusAfter = execFileSync("git", ["-C", wt, "status", "--porcelain"], { encoding: "utf8" });
    expect(statusAfter).toContain("README.md");
    expect(statusAfter).toContain("untracked1.ts");

    // Message checkpoint pruning under refs/mangosteen/checkpoints/ must NOT delete run-checkpoints/ or reviews/.
    await captureTaskWorktreeCheckpoint(repo, task.id, "msg-1");
    await captureTaskReviewSnapshot(repo, task.id, "rev-1");
    pruneTaskCheckpointRefs(repo, task.id, new Set());
    const refsAfterPrune = listMangosteenRefs(repo, task.id);
    expect(refsAfterPrune.some((r) => r.startsWith(`refs/mangosteen/checkpoints/${task.id}/`))).toBe(false);
    expect(refsAfterPrune).toContain(`refs/mangosteen/run-checkpoints/${task.id}/run-1`);
    expect(refsAfterPrune).toContain(`refs/mangosteen/reviews/${task.id}/rev-1`);

    // Turn 2 modifies another file; listTaskWipCheckpoints surfaces run-1 and rollback restores turn 1 cleanly.
    fs.writeFileSync(path.join(wt, "README.md"), "# Demo\nturn2\n", "utf8");
    fs.writeFileSync(path.join(wt, "untracked2.ts"), "export const b = 2;\n", "utf8");

    const checkpoints = listTaskWipCheckpoints(repo, task.id);
    expect(checkpoints.some((c) => c.hash === snap1.commitOid)).toBe(true);

    const rolled = await rollbackTaskToWipCheckpoint(repo, task.id, snap1.commitOid!);
    // Real HEAD must stay at real branch commit (NOT synthetic `mgs-wip-snapshot`!).
    expect(rolled.head).toBe(headBefore);
    expect(fs.readFileSync(path.join(wt, "README.md"), "utf8")).toBe("# Demo\nturn1\n");
    expect(fs.existsSync(path.join(wt, "untracked1.ts"))).toBe(true);
    expect(fs.existsSync(path.join(wt, "untracked2.ts"))).toBe(false);

    // Closing a reopenable task cleans ephemeral run-checkpoints/ & reviews/ while preserving
    // message checkpoints (`checkpoints/`) so Rewind survives across reopen + git gc.
    await captureTaskWorktreeCheckpoint(repo, task.id, "msg-survive-close");
    await closeTask(repo, task.id);
    const refsAfterClose = listMangosteenRefs(repo, task.id);
    expect(refsAfterClose.some((r) => r.startsWith(`refs/mangosteen/run-checkpoints/${task.id}/`))).toBe(false);
    expect(refsAfterClose.some((r) => r.startsWith(`refs/mangosteen/reviews/${task.id}/`))).toBe(false);
    expect(refsAfterClose).toContain(`refs/mangosteen/checkpoints/${task.id}/msg-survive-close`);

    // Permanent deletion purges ALL 4 snapshot ref namespaces to prevent `git gc` leaks.
    await deleteTask(repo, task.id);
    expect(listMangosteenRefs(repo, task.id)).toEqual([]);
  });

  test("idle recycling of an open clean worktree preserves checkpoint refs", async () => {
    const repo = createGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Recycle preserves refs" });
    await createTaskWorktree(repo, task.id);
    await captureTaskWorktreeCheckpoint(repo, task.id, "msg-keep");
    await captureTaskRunCheckpoint(repo, task.id, "run-keep");
    expect(listMangosteenRefs(repo, task.id).length).toBeGreaterThanOrEqual(2);

    const res = await cleanupTaskWorktree(repo, task.id, {
      force: false,
      deleteBranch: true,
      markRecycled: true,
    });
    expect(res.cleaned).toBe(true);
    expect(listMangosteenRefs(repo, task.id).length).toBeGreaterThanOrEqual(2);
  });

  test("snapshot-to-snapshot incremental review and detectExternalCodeChanges only report delta files on dirty worktrees", async () => {
    const repo = createGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Dirty incremental diff" });
    const wt = (await createTaskWorktree(repo, task.id)).path!;

    // Turn 1 leaves tracked edit + untracked file dirty.
    fs.writeFileSync(path.join(wt, "README.md"), "# Demo\nturn1\n", "utf8");
    fs.writeFileSync(path.join(wt, "new_turn1.ts"), "export const x = 1;\n", "utf8");
    const rev1 = await captureTaskReviewSnapshot(repo, task.id, "rev-1");
    const run1 = await captureTaskRunCheckpoint(repo, task.id, "run-1");
    const insp1 = await inspectTaskWorktree(repo, task.id, { syncIndex: false, fresh: true });

    // Resolve synthetic snapshot parent head cleanly.
    const realHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(await resolveSnapshotParentHead(wt, rev1.commitOid!)).toBe(realHead);

    // User makes 1 manual edit in IDE (only `manual_fix.ts` changes).
    fs.writeFileSync(path.join(wt, "manual_fix.ts"), "export const manual = true;\n", "utf8");
    const rev2 = await captureTaskReviewSnapshot(repo, task.id, "rev-2");
    const insp2 = await inspectTaskWorktree(repo, task.id, { syncIndex: false, fresh: true });

    // Incremental review diff from rev1 -> rev2 must include ONLY `manual_fix.ts` (NOT double-counting `new_turn1.ts`).
    const inc = await observeSnapshotIncrementalDiff(wt, rev1.commitOid!, rev2.commitOid!);
    expect(inc.ok).toBe(true);
    expect(inc.files).toEqual(["manual_fix.ts"]);
    expect(inc.diff).toContain("manual_fix.ts");
    expect(inc.diff).not.toContain("new_turn1.ts");

    // External code changes detector must ALSO report ONLY `manual_fix.ts`, not `README.md` or `new_turn1.ts`.
    const cursor: ProviderSessionCursor = {
      harness: "codex",
      model: "gpt-5.4",
      sessionId: "thr-1",
      lastDispatchId: "run-1",
      lastSyncedAt: Date.now(),
      healthy: true,
      lastSyncedCodeTreeHash: insp1.codeTreeHash,
      lastSyncedHead: run1.commitOid,
    };
    const ext = await detectExternalCodeChanges(wt, cursor, insp2);
    expect(ext.changed).toBe(true);
    expect(ext.files.length).toBe(1);
    expect(ext.files[0]).toContain("manual_fix.ts");
  });

  test("mergeTaskToMain and syncTaskWorktreeWithMain run pre-flight conflict check BEFORE mutating branch HEAD", async () => {
    const repo = createGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Conflict preflight" });
    const wt = (await createTaskWorktree(repo, task.id)).path!;
    const headBefore = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Advance main with a conflicting edit to README.md.
    fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nmain-change\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "README.md"], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "commit", "-m", "main edit"], { stdio: "ignore" });

    // Dirty conflicting edit in task worktree (uncommitted!).
    fs.writeFileSync(path.join(wt, "README.md"), "# Demo\ntask-conflict-change\n", "utf8");

    // 1. syncTaskWorktreeWithMain must report conflict WITHOUT committing a `pre-sync` commit onto HEAD.
    const syncRes = await syncTaskWorktreeWithMain(repo, task.id);
    expect(syncRes.synced).toBe(false);
    expect(syncRes.conflict).toBe(true);
    expect(execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(headBefore);

    // 2. mergeTaskToMain must throw conflict WITHOUT committing a `wip(...): final` commit onto HEAD.
    await expect(mergeTaskToMain(repo, task.id, { targetBranch: "main" })).rejects.toThrow(/冲突/);
    expect(execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(headBefore);
    // Dirty working tree file is preserved intact for user/agent resolution.
    expect(fs.readFileSync(path.join(wt, "README.md"), "utf8")).toBe("# Demo\ntask-conflict-change\n");
  });

  test("runtimeIdentity session bucketing, tiered /review prompt, skills path injection, and promotion brief", async () => {
    // 1. Session bucketing
    expect(resolveSessionRuntimeBucket({ harness: "codex", model: "gpt-5.4" })).toBe("codex");
    expect(resolveSessionRuntimeBucket({ harness: "codex", model: "gpt-5.4-mini" })).toBe("codex");
    expect(resolveSessionRuntimeBucket({ harness: "acp", model: "opencode/anthropic/claude-sonnet-4" })).toBe(
      "acp::opencode::anthropic",
    );
    expect(resolveSessionRuntimeBucket({ harness: "acp", model: "opencode/google/gemini-2.5-pro" })).toBe(
      "acp::opencode::google",
    );
    const keys = providerSessionBucketKeys("lead", { harness: "codex", model: "gpt-5.4" }, []);
    expect(keys[0]).toBe("lead::codex");
    expect(keys).toContain("lead::codex::gpt-5.4");

    // 2. Skills discovery (.codex/skills + .gemini/skills) and real file path injection
    const repo = createGitRepo();
    await initProject(repo);
    const codexSkillDir = path.join(repo, ".codex", "skills", "my-skill");
    const geminiSkillDir = path.join(repo, ".gemini", "skills", "gem-skill");
    fs.mkdirSync(codexSkillDir, { recursive: true });
    fs.mkdirSync(geminiSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSkillDir, "SKILL.md"),
      "---\nname: my-skill\ndescription: Codex skill\n---\nRun scripts/check.sh\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(geminiSkillDir, "SKILL.md"),
      "---\nname: gem-skill\ndescription: Gemini skill\n---\nUse references/guide.md\n",
      "utf8",
    );
    const skills = discoverProjectSkills(repo);
    expect(skills.map((s) => s.name)).toContain("my-skill");
    expect(skills.map((s) => s.name)).toContain("gem-skill");

    const task = await createTask(repo, { title: "Skills and Review" });
    const builtTurn = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "please run skill",
      mode: "auto",
      handoffMode: "first_run",
      skillName: "my-skill",
    });
    expect(builtTurn.prompt).toContain(path.join(codexSkillDir, "SKILL.md"));
    expect(builtTurn.prompt).toContain(codexSkillDir);

    // 3. Tiered /review prompt: <=16KB inline verbatim; >16KB switches to on-demand exploration guide
    const smallDiff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const smallRev = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      diffText: smallDiff,
      changedFiles: ["a.ts"],
      baselineHead: "abc1234",
      codeTreeHash: "hash-small",
    });
    expect(smallRev.prompt).toContain("+new");
    expect(smallRev.prompt).toContain("### Worktree Diff");

    const hugeDiff = `diff --git a/big.ts b/big.ts\n${"+const line = 'x'.repeat(100);\n".repeat(1200)}`;
    const largeRev = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      diffText: hugeDiff,
      changedFiles: ["big.ts"],
      changedFileDetails: [{ path: "big.ts", status: "M", staged: false, unstaged: true, additions: 1200, deletions: 0 }],
      baselineHead: "abc1234",
      codeTreeHash: "hash-large",
    });
    expect(largeRev.prompt).toContain("git diff");
    expect(largeRev.prompt).not.toContain("+const line = 'x'.repeat(100);");

    // 4. Promotion brief retains >1.2KB context without legacy 900+300 truncation
    const richMsg = "Detailed architecture decision: " + "rationale-point ".repeat(150);
    const promoTask = {
      ...task,
      messages: [
        { id: "m1", at: Date.now(), role: "user" as const, text: richMsg },
        { id: "m2", at: Date.now(), role: "assistant" as const, text: "Agreed, we will preserve full schema v7 compatibility and run snapshot diffs." },
      ],
    };
    const promoBrief = buildPromotionBrief({ projectRoot: repo, task: promoTask });
    expect(promoBrief.length).toBeGreaterThan(1200);
    expect(promoBrief).toContain("preserve full schema v7 compatibility");
  });

  test("zero-config sandbox preview detects package.json dev script, sniffs alternate port with ANSI stripping, and blocks SSRF spoofed ports", async () => {
    // 1. Line port extraction (ANSI stripped + conflict lines ignored + IPv6 supported)
    expect(extractCandidatePortsFromLine("\x1b[32m  ➜  Local:   http://localhost:5174/\x1b[0m")).toEqual([5174]);
    expect(extractCandidatePortsFromLine("Listening on http://[::1]:3005/")).toEqual([3005]);
    expect(extractCandidatePortsFromLine("Port 5173 is in use, trying another one...")).toEqual([]);

    // 2. Auto-detect package.json dev script + lockfile
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-zero-preview-"));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, "bun.lock"), "", "utf8");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "demo-app",
        scripts: {
          // Intentionally ignores $PORT and binds its own ephemeral port, printing ANSI-colored URL!
          dev: `bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("zero-config-ok") }); console.log("\\x1b[32mLocal: http://127.0.0.1:" + s.port + "/\\x1b[0m");'`,
        },
      }),
      "utf8",
    );
    expect(detectDefaultPreviewCommand(dir)).toBe("bun run dev");

    const manager = new PreviewManager();
    managers.push(manager);
    const started = await manager.startPreview({
      projectRoot: dir,
      taskId: "task-zero",
      codeRoot: dir,
      command: "", // Empty command triggers zero-config auto-detection!
      readyTimeoutMs: 10_000,
    });
    expect(started.state).toBe("running");
    expect(started.command).toBe("bun run dev");
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const body = await (await fetch(started.url!)).text();
    expect(body).toBe("zero-config-ok");

    // touchActivePort validates & refreshes lease
    const touched = manager.touchActivePort(started.port!, "task-zero");
    expect(touched).toEqual({ host: "127.0.0.1", port: started.port! });
    manager.stopPreview(dir, "task-zero", "manual");

    // 3. Anti-SSRF: A rogue script printing an unrelated server's port (owned by test process / Hub)
    //    must NEVER be accepted by `-pgid` socket ownership verification.
    const victimSrv = net.createServer((sock) => sock.end("SECRET"));
    servers.push(victimSrv);
    await new Promise<void>((resolve) => victimSrv.listen(0, "127.0.0.1", resolve));
    const victimPort = (victimSrv.address() as net.AddressInfo).port;

    const ssrfDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-ssrf-preview-"));
    tempDirs.push(ssrfDir);
    const spoofCmd = `bun -e 'console.log("Local: http://127.0.0.1:${victimPort}/"); setTimeout(() => {}, 5000);'`;
    await expect(
      manager.startPreview({
        projectRoot: ssrfDir,
        taskId: "task-ssrf",
        codeRoot: ssrfDir,
        command: spoofCmd,
        readyTimeoutMs: 1200,
      }),
    ).rejects.toThrow();
    expect(manager.isActivePort(victimPort)).toBe(false);
  });

  test("recycleIdleCleanWorktrees skips tasks with live/on-disk running delegation, queuedTurns, or retryable failed review", async () => {
    const { recycleIdleCleanWorktrees, enqueueTurn, upsertTaskRun } = await import("../../src/core/engine.ts");
    const { mutateTask } = await import("../../src/core/task_store.ts");
    const repo = createGitRepo();
    await initProject(repo);

    // 1. Clean idle task with NO delegation + pinned checkpoint & review refs -> should be recycled while preserving both refs!
    const tClean = await createTask(repo, { title: "Clean idle" });
    await createTaskWorktree(repo, tClean.id);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const cpRef = `refs/mangosteen/checkpoints/${tClean.id}/msg-keep-cp`;
    const revRef = `refs/mangosteen/reviews/${tClean.id}/run-keep-rev`;
    execFileSync("git", ["-C", repo, "update-ref", cpRef, head]);
    execFileSync("git", ["-C", repo, "update-ref", revRef, head]);

    // 1b. Dirty idle task -> MUST be skipped and preserve dirty edits!
    const tDirty = await createTask(repo, { title: "Dirty idle" });
    const dirtyWt = await createTaskWorktree(repo, tDirty.id);
    fs.writeFileSync(path.join(dirtyWt.path!, "dirty.txt"), "unsaved-work\n", "utf8");

    // 2. Clean idle task with on-disk `running` delegation -> MUST be skipped.
    const tDel = await createTask(repo, { title: "Running delegation" });
    await createTaskWorktree(repo, tDel.id);
    const hash = "a".repeat(64);
    await mutateTask(repo, tDel.id, undefined, (cur, now) => ({
      state: {
        ...cur,
        messages: [
          ...cur.messages,
          {
            id: "msg-del-run",
            runId: "run-del-run",
            role: "system",
            at: now,
            text: "running",
            harness: "codex",
            model: "reader",
            delegation: {
              kind: "research",
              status: "running",
              delegatedByRunId: "run-p",
              sourceMessageId: "msg-u",
              dispatchSeq: 1,
              commit: head,
              tree: hash,
              baseline: head,
              tip: head,
              files: ["README.md"],
              objective: "check",
            },
          },
        ],
      },
    }));

    // 3. Clean idle task with queued turn -> MUST be skipped.
    const tQueued = await createTask(repo, { title: "Queued" });
    await createTaskWorktree(repo, tQueued.id);
    await enqueueTurn(repo, tQueued.id, { text: "waiting", mode: "auto" });

    // 4. Clean idle task with failed retryable review snapshot -> MUST be skipped.
    const tRetry = await createTask(repo, { title: "Retryable review" });
    await createTaskWorktree(repo, tRetry.id);
    await upsertTaskRun(repo, tRetry.id, {
      id: "run-rev-fail",
      taskId: tRetry.id,
      action: "review",
      harness: "codex",
      model: "gpt-5.4",
      status: "failed",
      startedAt: Date.now() - 10_000,
      endedAt: Date.now() - 9_000,
      exitCode: 1,
      durationMs: 1000,
      logPath: "runs/run-rev-fail.log",
      codeChanged: false,
      reviewInput: {
        sourceMessageId: "msg-r",
        baselineHead: head,
        codeTreeHash: hash,
        baseBranchHead: head,
        nativeReadOnly: true,
        snapshot: {
          runId: "run-rev-fail",
          commit: head,
          coverage: "full",
          requirements: hash,
          scope: hash,
          manifestHash: hash,
        },
      },
    });

    // 5. Clean idle task flagged active dynamically via isTaskActive -> MUST be skipped.
    const tDynamic = await createTask(repo, { title: "Dynamic active" });
    await createTaskWorktree(repo, tDynamic.id);

    // 6. Clean idle task that becomes active right as per-task lock is entered -> re-check inside lock MUST skip it!
    const tLateActive = await createTask(repo, { title: "Late active inside lock" });
    await createTaskWorktree(repo, tLateActive.id);
    const activeSet = new Set<string>([tDynamic.id]);

    const recycled = await recycleIdleCleanWorktrees(repo, {
      overrideIdleHours: 0.000001,
      now: Date.now() + 60_000,
      isTaskActive: (id) => activeSet.has(id),
      withTaskLock: async (id, fn) => {
        if (id === tLateActive.id) activeSet.add(tLateActive.id);
        await fn();
      },
    });
    expect(recycled).toEqual([tClean.id]);
    // Preserved dirty changes and pinned checkpoint/review refs on recycled clean task!
    expect(fs.readFileSync(path.join(dirtyWt.path!, "dirty.txt"), "utf8")).toBe("unsaved-work\n");
    expect(execFileSync("git", ["-C", repo, "rev-parse", "--verify", cpRef], { encoding: "utf8" }).trim()).toBe(head);
    expect(execFileSync("git", ["-C", repo, "rev-parse", "--verify", revRef], { encoding: "utf8" }).trim()).toBe(head);
  });
});
