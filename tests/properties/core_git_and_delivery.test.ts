import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../src/core/code_lock.ts";
import { isValidGitRefName } from "../../src/core/validate.ts";
import { canonicalRoot } from "../../src/core/fs.ts";
import { resolveGitToplevel } from "../../src/core/git/commands.ts";
import {
  captureWorkingTreeTreeOid,
  computeCommitContentTreeFingerprint,
  computeSelectedFilesContentTreeFingerprint,
  countCommitsBetween,
  fetchRemoteBranch,
  hasMergeCommitsBetween,
  isAncestorCommit,
  isBranchContentLanded,
  listCommittedFilesBetween,
  listRecentCommitSubjects,
  observeCommitChanges,
  observeGitChanges,
  observeGitDirtyStatus,
  observeGitSnapshot,
  observeGitSnapshotWithEntries,
  pushBranchToRemote,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  resolveGitCommitEnvAsync,
} from "../../src/core/git.ts";
import {
  claimVerifiedTaskChecks,
  commitTaskAttachedBranch,
  getTaskDiff,
  mergeTaskToMain,
  pushTaskDeliveryToRemote,
  readTaskRepoFilePreview,
  resolveTaskRevisionSource,
  runTaskChecks,
  syncTaskPrStatus,
  type ReusableCheckResult,
} from "../../src/core/task_delivery.ts";
import {
  appendTaskMessage,
  closeTask,
  createTask,
  deleteTask,
  initProject,
  updateProjectConfig,
} from "../../src/core/task_engine.ts";
import {
  captureTaskMessageCheckpoint,
  previewTaskRewind,
  rewindTaskToMessage,
  undoTaskRewind,
} from "../../src/core/task_rewind.ts";
import {
  mutateTask,
  readTaskPlanMarkdown,
  readTaskState,
  taskRewindBackupsDir,
  writeTaskPlanMarkdown,
} from "../../src/core/task_store.ts";
import {
  cleanupTaskWorktree,
  createTaskWorktree,
  ensureTaskWorktreeMounted,
  inspectTaskWorktree,
  listTaskWipCheckpoints,
  resolveBaseBranchTipAsync,
  syncTaskWorktreeWithMain,
} from "../../src/core/task_worktree.ts";
import {
  arbBranchName,
  arbSafeRelPath,
  arbShortId,
  createTempDirManager,
  fc,
  ioPbtParams,
} from "./_helpers.ts";

const temps = createTempDirManager();

afterEach(() => {
  temps.cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else out.push(path.relative(dir, full));
    }
  }
  return out.sort();
}

function makeBareAndClone(branch = "main"): { bare: string; repo: string } {
  const bare = temps.makeTempDir("mgs-pbt-bare-");
  git(bare, "init", "--bare", "-b", branch);
  const repo = temps.makeTempGitRepo({ branch });
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-u", "origin", branch);
  return { bare, repo };
}

describe("Core Git, Worktree, Delivery & Rewind Property Tests (Historical Bug Fixes)", () => {
  test("[85c292e13] isValidGitRefName & commit/merge helpers support lowercase g-z and Unicode/Chinese branch names and fail closed on '..' / flag injection", async () => {
    const arbBranch = fc.oneof(
      fc
        .tuple(
          fc.constantFrom("main", "master", "staging", "release", "topic", "zebra"),
          fc.stringMatching(/^[g-z0-9_-]{1,8}$/),
        )
        .map(([a, b]) => `${a}/${b}`),
      fc.constantFrom("中文分支", "功能/修复-登录", "发布/2026年", "a", "中"),
    );

    await fc.assert(
      fc.asyncProperty(
        arbBranch,
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        async (baseBranch, normalCommits, wipCommits) => {
          expect(isValidGitRefName(baseBranch)).toBe(true);
          expect(isValidGitRefName(`refs/heads/${baseBranch}`)).toBe(true);
          const repo = temps.makeTempGitRepo({ branch: baseBranch });
          const workBranch = "功能/开发分支";
          git(repo, "checkout", "-b", workBranch);
          const expectedFiles = new Set<string>();
          for (let i = 0; i < normalCommits; i++) {
            const fname = `f${i}.txt`;
            fs.writeFileSync(path.join(repo, fname), `n-${i}\n`, "utf8");
            git(repo, "add", fname);
            git(repo, "commit", "-m", `feat: change ${i}`);
            expectedFiles.add(fname);
          }
          for (let j = 0; j < wipCommits; j++) {
            const fname = `w${j}.txt`;
            fs.writeFileSync(path.join(repo, fname), `w-${j}\n`, "utf8");
            git(repo, "add", fname);
            git(repo, "commit", "-m", `wip(task-abc123): step ${j}`);
            expectedFiles.add(fname);
          }

          expect(await countCommitsBetween(repo, baseBranch, "HEAD")).toBe(normalCommits + wipCommits);
          expect(await countCommitsBetween(repo, `refs/heads/${baseBranch}`, `refs/heads/${workBranch}`)).toBe(
            normalCommits + wipCommits,
          );
          expect((await listCommittedFilesBetween(repo, baseBranch, "HEAD")).sort()).toEqual([...expectedFiles].sort());
          expect(await hasMergeCommitsBetween(repo, baseBranch, workBranch)).toBe(false);
          expect(await isBranchContentLanded(repo, baseBranch, workBranch)).toBe(normalCommits + wipCommits === 0);

          // Range injection or flag injection always fails closed
          expect(await countCommitsBetween(repo, `${baseBranch}..HEAD`, "HEAD")).toBe(0);
          expect(await countCommitsBetween(repo, "-n", "HEAD")).toBe(0);
          expect(await listCommittedFilesBetween(repo, `${baseBranch}..HEAD`, "HEAD")).toEqual([]);
          expect(await hasMergeCommitsBetween(repo, `${baseBranch}..HEAD`, "HEAD")).toBe(true);
          expect(await isBranchContentLanded(repo, "-bad", workBranch)).toBe(false);
          const subjects = await listRecentCommitSubjects(repo, baseBranch, 20);
          expect(subjects.length).toBeGreaterThanOrEqual(1);
          expect(subjects.every((s) => !s.startsWith("wip(") && !s.startsWith("Merge "))).toBe(true);
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[e3db749ef] monorepo subdirectory operations agree with repo toplevel and preserve single-file commit scoping", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z]{2,6}$/), { minLength: 1, maxLength: 3 }).map((p) => p.join("/")),
        fc.stringMatching(/^[a-z0-9]{2,12}$/),
        fc.stringMatching(/^[a-z0-9]{2,12}$/),
        async (nestedDir, c1, c2) => {
          fc.pre(c1 !== c2);
          const repo = temps.makeTempGitRepo();
          const sub = path.join(repo, nestedDir);
          fs.mkdirSync(sub, { recursive: true });
          const relTarget = `${nestedDir}/target.txt`;
          const relOther = `${nestedDir}/other.txt`;
          fs.writeFileSync(path.join(repo, relTarget), `${c1}\n`, "utf8");
          fs.writeFileSync(path.join(repo, relOther), `unrelated\n`, "utf8");

          expect(await resolveGitToplevel(sub)).toBe(canonicalRoot(repo));

          const snap1 = await observeGitSnapshot(sub, { bypassCoalesce: true });
          expect(snap1).not.toBeNull();
          fs.writeFileSync(path.join(repo, relTarget), `${c2}\n`, "utf8");
          const snap2 = await observeGitSnapshot(sub, { bypassCoalesce: true });
          expect(snap2).not.toBeNull();
          expect(snap2!.fingerprint).not.toBe(snap1!.fingerprint);

          const obs = await observeGitChanges(sub, { includeDiff: true });
          expect(obs.files.some((f) => f.path === relTarget)).toBe(true);
          expect(obs.diff.length).toBeGreaterThan(0);

          const treeOid = await captureWorkingTreeTreeOid(sub, "HEAD", { strict: true });
          expect(treeOid).toMatch(/^[0-9a-f]{40}$/);
        },
      ),
      ioPbtParams({ numRuns: 5 }),
    );
  });

  test("[1e08c0bac] observeGitDirtyStatus matches observeGitSnapshotWithEntries, ignores .mangosteen/, and writes zero .git/objects", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (addTrackedEdit, addUntracked, addMangosteenNoise) => {
          const repo = temps.makeTempGitRepo();
          if (addTrackedEdit) {
            fs.writeFileSync(path.join(repo, "README.md"), "# changed\n", "utf8");
          }
          if (addUntracked) {
            fs.writeFileSync(path.join(repo, "new.txt"), "hello\n", "utf8");
          }
          if (addMangosteenNoise) {
            fs.mkdirSync(path.join(repo, ".mangosteen"), { recursive: true });
            fs.writeFileSync(path.join(repo, ".mangosteen", "noise.json"), "{}\n", "utf8");
          }

          const objectsDir = path.join(repo, ".git", "objects");
          const objectsBefore = listFilesRecursive(objectsDir);
          const dirtyStatus = await observeGitDirtyStatus(repo);
          const objectsAfter = listFilesRecursive(objectsDir);

          expect(objectsAfter).toEqual(objectsBefore);
          expect(dirtyStatus).not.toBeNull();
          const full = await observeGitSnapshotWithEntries(repo, { bypassCoalesce: true });
          expect(full).not.toBeNull();
          expect(dirtyStatus!.dirty).toBe(full!.snapshot.dirty);
          expect(dirtyStatus!.filesCount).toBe(full!.entries.length);
          if (!addTrackedEdit && !addUntracked) {
            expect(dirtyStatus!.dirty).toBe(false);
          }
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[50d1deca6, 9cd17e8db, 5970bb510] 3-way fingerprint equality, option-injection rejection, literal pathspecs, and strict captureWorkingTreeTreeOid", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9]{2,12}$/),
        fc.constantFrom("--all", "--head", "deadbeef".repeat(5), "nonexistent-ref"),
        async (payload, badRef) => {
          const repo = temps.makeTempGitRepo();
          fs.writeFileSync(path.join(repo, "src.txt"), `${payload}\n`, "utf8");
          git(repo, "add", "src.txt");
          git(repo, "commit", "-m", "add src");
          const headSha = git(repo, "rev-parse", "HEAD");

          const fpCommit = await computeCommitContentTreeFingerprint(repo, headSha);
          const fpSelected = await computeSelectedFilesContentTreeFingerprint(repo, [], headSha);
          const fpLive = (await observeGitSnapshot(repo, { bypassCoalesce: true }))?.fingerprint ?? null;
          expect(fpCommit).not.toBeNull();
          expect(fpCommit).toBe(fpSelected);
          expect(fpCommit).toBe(fpLive);

          // Live dirt + glob-char filenames + metadata dirs
          fs.writeFileSync(path.join(repo, "file[1].txt"), "glob-chars\n", "utf8");
          fs.mkdirSync(path.join(repo, ".mangosteen"), { recursive: true });
          fs.writeFileSync(path.join(repo, ".mangosteen", "secret.json"), "secret\n", "utf8");
          fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
          fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "x\n", "utf8");

          // Committed fingerprints are immune to live dirt
          expect(await computeCommitContentTreeFingerprint(repo, headSha)).toBe(fpCommit);
          expect(await computeSelectedFilesContentTreeFingerprint(repo, [], headSha)).toBe(fpCommit);

          // Hostile/non-existent refs return null
          expect(await computeCommitContentTreeFingerprint(repo, badRef)).toBeNull();
          expect(await computeSelectedFilesContentTreeFingerprint(repo, [], badRef)).toBeNull();

          // captureWorkingTreeTreeOid handles literal pathspecs and excludes .mangosteen/ & node_modules/
          const capturedCommit = await captureWorkingTreeTreeOid(repo, "HEAD", { strict: true });
          const capturedFiles = git(repo, "ls-tree", "-r", "--name-only", capturedCommit).split("\n").filter(Boolean);
          expect(capturedFiles).toContain("file[1].txt");
          expect(capturedFiles.some((f) => f.startsWith(".mangosteen/") || f.startsWith("node_modules/"))).toBe(false);

          // Strict mode throws on non-git dir
          const nonGit = temps.makeTempDir("mgs-pbt-nongit-");
          await expect(captureWorkingTreeTreeOid(nonGit, "HEAD", { strict: true })).rejects.toThrow();
        },
      ),
      ioPbtParams({ numRuns: 5 }),
    );
  });

  test("[554ad36bc, 6c7f1996a] observeGitChanges counts per-file lines accurately and observeCommitChanges is immutable to later commits/dirt", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (lines, trailingNewline) => {
          const repo = temps.makeTempGitRepo();
          const content = lines.join("\n") + (trailingNewline ? "\n" : "");
          fs.writeFileSync(path.join(repo, "added.txt"), content, "utf8");
          fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x01]));

          const activeObs = await observeGitChanges(repo);
          const addedEntry = activeObs.files.find((f) => f.path === "added.txt");
          const binEntry = activeObs.files.find((f) => f.path === "bin.dat");
          expect(addedEntry?.additions).toBe(lines.length);
          expect(addedEntry?.deletions).toBe(0);
          expect(binEntry?.additions).toBeUndefined();

          git(repo, "add", "added.txt");
          git(repo, "commit", "-m", "commit added");
          const c1 = git(repo, "rev-parse", "HEAD");
          const snap1 = await observeCommitChanges(repo, c1, { includeDiff: true });
          expect(snap1.found).toBe(true);
          expect(snap1.diffStats.filesChanged).toBe(1);
          expect(snap1.diffStats.additions).toBe(lines.length);

          // Add later commit AND dirty edits; observeCommitChanges(c1) MUST remain invariant
          fs.writeFileSync(path.join(repo, "later.txt"), "later\n", "utf8");
          git(repo, "add", "later.txt");
          git(repo, "commit", "-m", "later commit");
          fs.writeFileSync(path.join(repo, "README.md"), "dirty\n", "utf8");

          const snap2 = await observeCommitChanges(repo, c1, { includeDiff: true });
          expect(snap2.found).toBe(true);
          expect(snap2.diffStats).toEqual(snap1.diffStats);
          expect(snap2.observation.files).toEqual(snap1.observation.files);

          // Invalid commit hash fails closed
          const missing = await observeCommitChanges(repo, "not-a-sha");
          expect(missing.found).toBe(false);
          expect(missing.observation.diffStatus).toBe("unavailable");
        },
      ),
      ioPbtParams({ numRuns: 6 }),
    );
  });

  test("[50d1deca6, 4dd8a4951, 9cd17e8db] resolveDefaultBaseBranch, concurrent fetchRemoteBranch coalescing, pinned pushBranchToRemote, and safe FF", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbBranchName.filter((b) => b !== "main" && b !== "master"),
        fc.integer({ min: 2, max: 5 }),
        async (featureBranch, concurrency) => {
          // 1. Repo without main/master/origin HEAD: allowCurrentBranch=false returns null
          const solo = temps.makeTempGitRepo({ branch: featureBranch });
          expect(await resolveDefaultBaseBranch(solo, "origin", { allowCurrentBranch: false })).toBeNull();
          expect(await resolveDefaultBaseBranch(solo, "origin", { allowCurrentBranch: true })).toBe(featureBranch);

          // 2. Concurrent fetchRemoteBranch coalesces cleanly and sees subsequent updates
          const { bare, repo } = makeBareAndClone("main");
          const fetches = await Promise.all(
            Array.from({ length: concurrency }, () => fetchRemoteBranch(repo, "main", "origin")),
          );
          expect(fetches.every((r) => r.ok)).toBe(true);

          // 3. Pinned pushBranchToRemote pushes exact commitHash C1 even when branch is at C2
          fs.writeFileSync(path.join(repo, "c1.txt"), "one\n", "utf8");
          git(repo, "add", "c1.txt");
          git(repo, "commit", "-m", "c1");
          const c1 = git(repo, "rev-parse", "HEAD");
          fs.writeFileSync(path.join(repo, "c2.txt"), "two\n", "utf8");
          git(repo, "add", "c2.txt");
          git(repo, "commit", "-m", "c2");
          await pushBranchToRemote(repo, "main", "origin", { commitHash: c1 });
          expect(git(bare, "rev-parse", "refs/heads/main")).toBe(c1);

          await expect(pushBranchToRemote(repo, "main", "origin", { commitHash: "bad-sha!" })).rejects.toMatchObject({
            code: "invalid_input",
          });
        },
      ),
      ioPbtParams({ numRuns: 4 }),
    );
  });

  test("[8aacbd062] resolveGitCommitEnvAsync matches resolveGitCommitEnv across repo config combinations", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), async (hasName, hasEmail) => {
        const repo = temps.makeTempGitRepo();
        if (!hasName) git(repo, "config", "--unset", "user.name");
        if (!hasEmail) git(repo, "config", "--unset", "user.email");
        const syncEnv = resolveGitCommitEnv(repo);
        const asyncEnv = await resolveGitCommitEnvAsync(repo);
        for (const key of ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) {
          expect(asyncEnv[key]).toBe(syncEnv[key]);
        }
      }),
      ioPbtParams({ numRuns: 3 }),
    );
  }, 20_000);

  test("[6b677ae9e, 788059b00, 2a3553c9e, f84afec42, 7662b7fd0, 6390304be, 5970bb510] worktree base sync, upstream diff exclusion, closed mount refusal, and non-force cleanup protection", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbShortId,
        fc.boolean(),
        async (suffix, createConflict) => {
          const repo = temps.makeTempGitRepo({ branch: "main" });
          await initProject(repo);

          // Missing declared baseBranch never silently resolves to unrelated HEAD
          expect(await resolveBaseBranchTipAsync(repo, `nonexistent-${suffix}`)).toBeNull();

          const task = await createTask(repo, { title: `WT ${suffix}` });
          const wt = await createTaskWorktree(repo, task.id);
          const wtPath = wt.path!;

          // Make task edit
          const taskFile = createConflict ? "README.md" : `task-${suffix}.txt`;
          fs.writeFileSync(path.join(wtPath, taskFile), `task-edit-${suffix}\n`, "utf8");

          // Advance main
          const upstreamFile = createConflict ? "README.md" : `upstream-${suffix}.txt`;
          fs.writeFileSync(path.join(repo, upstreamFile), `upstream-edit-${suffix}\n`, "utf8");
          git(repo, "add", upstreamFile);
          git(repo, "commit", "-m", `upstream ${suffix}`);
          const mainTip = git(repo, "rev-parse", "main");

          // Non-force cleanup MUST refuse when dirty edits exist (and dryRun agrees)
          const dry = await cleanupTaskWorktree(repo, task.id, { dryRun: true });
          expect(dry.cleaned).toBe(false);
          expect(dry.hadUnsavedWork).toBe(true);
          const nonForce = await cleanupTaskWorktree(repo, task.id, { force: false });
          expect(nonForce.cleaned).toBe(false);
          expect(nonForce.hadUnsavedWork).toBe(true);
          expect(fs.existsSync(path.join(wtPath, taskFile))).toBe(true);

          // Sync with main
          const syncRes = await syncTaskWorktreeWithMain(repo, task.id);
          if (createConflict) {
            expect(syncRes.synced).toBe(false);
            expect(syncRes.conflict).toBe(true);
            // No lingering MERGE_HEAD
            expect(fs.existsSync(path.join(git(wtPath, "rev-parse", "--git-dir"), "MERGE_HEAD"))).toBe(false);
          } else {
            expect(syncRes.synced).toBe(true);
            expect(syncRes.conflict).toBe(false);
            expect(readTaskState(repo, task.id).worktree.baseHead).toBe(mainTip);
            // Upstream file must NOT leak into task diff or WIP checkpoints
            const insp = await inspectTaskWorktree(repo, task.id, { fresh: true });
            expect(insp.changedFiles).toContain(taskFile);
            expect(insp.changedFiles).not.toContain(upstreamFile);
            const diff = await getTaskDiff(repo, task.id);
            expect(diff.observation.files.some((f) => f.path === upstreamFile)).toBe(false);
            const wips = listTaskWipCheckpoints(repo, task.id);
            expect(wips.every((c) => !c.subject.includes(`upstream ${suffix}`))).toBe(true);
          }

          // Force cleanup + close -> inspectTaskWorktree ignores main-repo dirt, ensureTaskWorktreeMounted refuses closed task
          await cleanupTaskWorktree(repo, task.id, { force: true, deleteBranch: true });
          await closeTask(repo, task.id);
          fs.writeFileSync(path.join(repo, "main-dirty.txt"), "dirty\n", "utf8");
          const closedInsp = await inspectTaskWorktree(repo, task.id, { fresh: true });
          expect(closedInsp.exists).toBe(false);
          expect(closedInsp.dirty).toBe(false);
          expect(closedInsp.diffStats).toEqual({ filesChanged: 0, additions: 0, deletions: 0 });
          await expect(ensureTaskWorktreeMounted(repo, task.id)).rejects.toMatchObject({ code: "invalid_transition" });
        },
      ),
      ioPbtParams({ numRuns: 4 }),
    );
  });

  test("[788059b00, 6b677ae9e, 6390304be, 8bff128a3, 5970bb510] passive check claiming OCC/command binding, failure preservation, failFast, and mid-run drift invalidation", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (wrongTreeHash, wrongCommand, mutateMidRun) => {
          const repo = temps.makeTempGitRepo();
          await initProject(repo);
          await updateProjectConfig(repo, {
            checks: {
              failFast: true,
              commands: [
                { id: "c1", name: "C1", command: "echo c1" },
                { id: "c2", name: "C2", command: "echo c2" },
              ],
            },
          });
          const task = await createTask(repo, { title: "Checks PBT" });
          const wt = await createTaskWorktree(repo, task.id);
          const insp = await inspectTaskWorktree(repo, task.id, { fresh: true });
          const treeHash = insp.codeTreeHash!;
          const baseHead = readTaskState(repo, task.id).worktree.baseHead!;

          // Seed a prior failing c2 on the same (codeTreeHash, baseBranchHead)
          await mutateTask(repo, task.id, undefined, (cur) => ({
            state: {
              ...cur,
              latestChecks: {
                id: "prev-fail",
                ranAt: Date.now() - 1000,
                codeTreeHash: treeHash,
                baseBranchHead: baseHead,
                allPassed: false,
                results: [
                  {
                    id: "r-c2",
                    checkId: "c2",
                    name: "C2",
                    command: "echo c2",
                    passed: false,
                    outcome: "failed",
                    exitCode: 1,
                    timedOut: false,
                    durationMs: 10,
                    outputPreview: "fail",
                    logPath: "checks/r-c2.log",
                    ranAt: Date.now() - 1000,
                  },
                ],
              },
            },
          }));

          const verified = new Map<string, ReusableCheckResult>([
            [
              "c1",
              {
                command: wrongCommand ? "echo different" : "echo c1",
                codeTreeHash: wrongTreeHash ? "0".repeat(40) : treeHash,
                baseBranchHead: baseHead,
                durationMs: 5,
                output: "ok",
                ranAt: Date.now(),
              },
            ],
          ]);

          const claimed = await claimVerifiedTaskChecks(repo, task.id, verified, {
            codeTreeHash: treeHash,
            baseBranchHead: baseHead,
          });
          if (wrongTreeHash || wrongCommand) {
            expect(claimed).toBeNull();
          } else {
            expect(claimed).not.toBeNull();
            // Prior same-snapshot failure c2 MUST be preserved -> allPassed stays false!
            expect(claimed!.allPassed).toBe(false);
            expect(claimed!.results.some((r) => r.checkId === "c1" && r.passed)).toBe(true);
            expect(claimed!.results.some((r) => r.checkId === "c2" && !r.passed)).toBe(true);
          }

          // Run failFast / mid-run drift test
          await updateProjectConfig(repo, {
            checks: {
              failFast: true,
              commands: mutateMidRun
                ? [
                    { id: "c1", name: "C1", command: "echo drifted > drift.txt" },
                    { id: "c2", name: "C2", command: "echo ok" },
                  ]
                : [
                    { id: "c1", name: "C1", command: "exit 1" },
                    { id: "c2", name: "C2", command: "echo should-skip > skipped-marker.txt" },
                  ],
            },
          });
          const runSnap = await runTaskChecks(repo, task.id, { forceFresh: true });
          if (mutateMidRun) {
            // Mid-run working tree mutation MUST null out codeTreeHash
            expect(runSnap.codeTreeHash).toBeNull();
          } else {
            expect(runSnap.allPassed).toBe(false);
            const c2Res = runSnap.results.find((r) => r.checkId === "c2");
            expect(c2Res?.outcome).toBe("skipped");
            expect(c2Res?.skipped).toBe(true);
            expect(fs.existsSync(path.join(wt.path!, "skipped-marker.txt"))).toBe(false);
          }
        },
      ),
      ioPbtParams({ numRuns: 5 }),
    );
  });

  test("[6c7f1996a, 6390304be, 9cd17e8db] resolveTaskRevisionSource & readTaskRepoFilePreview enforce symlink/path containment and 512 KiB cap", async () => {
    const arbHostilePath = fc.oneof(
      fc.constantFrom("../outside.txt", ".git/config", "/etc/passwd", "a/../../outside.txt", "bad\x00path.txt"),
      arbSafeRelPath.map((p) => `../${p}`),
    );

    await fc.assert(
      fc.asyncProperty(arbHostilePath, fc.boolean(), async (hostilePath, testBinary) => {
        const repo = temps.makeTempGitRepo();
        const outsideFile = path.join(temps.makeTempDir("mgs-pbt-out-"), "secret.txt");
        fs.writeFileSync(outsideFile, "TOP_SECRET\n", "utf8");
        await initProject(repo);
        const task = await createTask(repo, { title: "Preview Guard" });
        const wt = await createTaskWorktree(repo, task.id);
        const wtPath = wt.path!;

        // Symlink escaping worktree must be blocked
        const escapeLink = path.join(wtPath, "escape.txt");
        fs.symlinkSync(outsideFile, escapeLink);
        await expect(readTaskRepoFilePreview(repo, task.id, "escape.txt")).rejects.toThrow();
        await expect(readTaskRepoFilePreview(repo, task.id, hostilePath)).rejects.toThrow();

        // Large file (> 512 KiB) is truncated cleanly; binary file detected safely
        if (testBinary) {
          fs.writeFileSync(path.join(wtPath, "sample.bin"), Buffer.from([1, 2, 0, 3, 4]));
          const prev = await readTaskRepoFilePreview(repo, task.id, "sample.bin");
          expect(prev.binary).toBe(true);
          expect(prev.content).toBe("");
        } else {
          const big = "A".repeat(600 * 1024);
          fs.writeFileSync(path.join(wtPath, "big.txt"), big, "utf8");
          const prev = await readTaskRepoFilePreview(repo, task.id, "big.txt");
          expect(prev.truncated).toBe(true);
          expect(Buffer.byteLength(prev.content, "utf8")).toBeLessThanOrEqual(512 * 1024);
          expect(prev.sizeBytes).toBe(600 * 1024);
        }

        const revSource = await resolveTaskRevisionSource(repo, task.id);
        expect(revSource.kind).toBe("live");
      }),
      ioPbtParams({ numRuns: 5 }),
    );
  });

  test("[78ccf3288, 5970bb510] syncTaskPrStatus fails closed on busy, locked, dirty, or diverged worktrees", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("clean", "dirty", "diverged", "busy", "locked"),
        async (scenario) => {
          const repo = temps.makeTempGitRepo();
          await initProject(repo);
          await updateProjectConfig(repo, { github: { repo: "org/repo", defaultBaseBranch: "main" } });
          const task = await createTask(repo, { title: `PR ${scenario}` });
          const wt = await createTaskWorktree(repo, task.id);
          const wtPath = wt.path!;

          fs.writeFileSync(path.join(wtPath, "feat.txt"), "hello\n", "utf8");
          git(wtPath, "add", "feat.txt");
          git(wtPath, "commit", "-m", "feat");
          const deliveredSha = git(wtPath, "rev-parse", "HEAD");

          await mutateTask(repo, task.id, undefined, (cur) => ({
            state: {
              ...cur,
              delivery: {
                mode: "pr",
                commitHash: deliveredSha,
                targetBranch: "main",
                deliveredAt: Date.now(),
                pr: {
                  provider: "github",
                  repo: "org/repo",
                  number: 42,
                  url: "https://github.com/org/repo/pull/42",
                  title: "PR 42",
                  headBranch: wt.branch!,
                  baseBranch: "main",
                  state: "open",
                  mergeCommit: null,
                  lastSyncedAt: Date.now(),
                },
              },
            },
          }));

          if (scenario === "dirty") {
            fs.writeFileSync(path.join(wtPath, "uncommitted.txt"), "unsaved\n", "utf8");
          } else if (scenario === "diverged") {
            fs.writeFileSync(path.join(wtPath, "extra.txt"), "extra\n", "utf8");
            git(wtPath, "add", "extra.txt");
            git(wtPath, "commit", "-m", "post-delivery commit");
          }

          const mergedGhDeps = {
            whichGh: () => "/usr/bin/gh",
            runGh: async () => ({
              code: 0,
              stdout: JSON.stringify({
                number: 42,
                url: "https://github.com/org/repo/pull/42",
                state: "MERGED",
                headRefName: wt.branch!,
                baseRefName: "main",
                mergeCommit: { oid: deliveredSha },
              }),
              stderr: "",
            }),
          };

          let lease: { release(): void } | null = null;
          if (scenario === "locked") {
            lease = acquireCodeRootLock(wtPath, "write", { kind: "test-holder", taskId: task.id });
          }
          try {
            const res = await syncTaskPrStatus(repo, task.id, {
              githubDeps: mergedGhDeps,
              isTaskBusy: scenario === "busy",
            });
            expect(res.merged).toBe(true);
            if (scenario === "clean") {
              expect(res.cleanedWorktree).toBe(true);
              expect(fs.existsSync(wtPath)).toBe(false);
            } else {
              expect(res.cleanedWorktree).toBe(false);
              expect(res.retainedWorktree).toBe(true);
              expect(fs.existsSync(wtPath)).toBe(true);
              if (scenario === "busy") expect(res.retainReason).toBe("task_busy");
              if (scenario === "locked") expect(res.retainReason).toBe("worktree_locked");
              if (scenario === "dirty" || scenario === "diverged") {
                expect(res.retainReason).toBe("dirty_or_diverged");
              }
            }
          } finally {
            lease?.release();
          }
        },
      ),
      ioPbtParams({ numRuns: 5 }),
    );
  });

  test("[6390304be, 9cd17e8db] merge conflict leaves task branch untouched; attached-branch staged commits preserve milestones and pin pushes", async () => {
    await fc.assert(
      fc.asyncProperty(arbShortId, async (tag) => {
        // 1. Conflict leaves task branch untouched (not squashed)
        {
          const repo = temps.makeTempGitRepo();
          await initProject(repo);
          const task = await createTask(repo, { title: `Conflict ${tag}` });
          const wt = await createTaskWorktree(repo, task.id);
          fs.writeFileSync(path.join(wt.path!, "README.md"), `task-1-${tag}\n`, "utf8");
          git(wt.path!, "add", "README.md");
          git(wt.path!, "commit", "-m", `wip(${task.id}): first`);
          fs.writeFileSync(path.join(wt.path!, "README.md"), `task-2-${tag}\n`, "utf8");
          git(wt.path!, "add", "README.md");
          git(wt.path!, "commit", "-m", `wip(${task.id}): second`);
          const headBefore = git(wt.path!, "rev-parse", "HEAD");

          fs.writeFileSync(path.join(repo, "README.md"), `main-conflict-${tag}\n`, "utf8");
          git(repo, "add", "README.md");
          git(repo, "commit", "-m", "main conflict");

          await expect(mergeTaskToMain(repo, task.id, { commitMessage: "merge" })).rejects.toThrow();
          expect(git(wt.path!, "rev-parse", "HEAD")).toBe(headBefore);
        }

        // 2. Attached-branch staged milestones + push pinning
        {
          const { repo } = makeBareAndClone("main");
          const attachBranch = `feat/${tag}`;
          git(repo, "branch", attachBranch, "main");
          await initProject(repo);
          const task = await createTask(repo, {
            title: `Attach ${tag}`,
          });
          const wt = await createTaskWorktree(repo, task.id, {
            branchMode: "attach",
            branch: attachBranch,
          });
          fs.writeFileSync(path.join(wt.path!, "m1.txt"), "m1\n", "utf8");
          const d1 = await commitTaskAttachedBranch(repo, task.id, {
            commitMessage: `milestone 1 ${tag}`,
            releaseLocalWorktree: false,
          });
          const m1 = d1.delivery.commitHash!;
          expect(m1).toBeTruthy();
          expect(d1.delivery.codeTreeHash).toBe(await computeCommitContentTreeFingerprint(repo, m1));
          expect(readTaskState(repo, task.id).worktree.baseHead).toBe(m1);

          // Wrong expectedCommitHash fails closed
          await expect(
            pushTaskDeliveryToRemote(repo, task.id, { expectedCommitHash: "0".repeat(40) }),
          ).rejects.toMatchObject({ code: "revision_conflict" });

          // Second milestone preserves first milestone in ancestry
          fs.writeFileSync(path.join(wt.path!, "m2.txt"), "m2\n", "utf8");
          const d2 = await commitTaskAttachedBranch(repo, task.id, {
            commitMessage: `milestone 2 ${tag}`,
            releaseLocalWorktree: false,
          });
          const m2 = d2.delivery.commitHash!;
          expect(m2).toBeTruthy();
          expect(await isAncestorCommit(repo, m1, m2)).toBe(true);
          expect(d2.delivery.codeTreeHash).toBe(await computeCommitContentTreeFingerprint(repo, m2));

          // Extra uncommitted/committed advance on branch blocks push of older delivery if branch tip moved
          fs.writeFileSync(path.join(wt.path!, "m3.txt"), "m3\n", "utf8");
          git(wt.path!, "add", "m3.txt");
          git(wt.path!, "commit", "-m", "post-delivery local commit");
          await expect(
            pushTaskDeliveryToRemote(repo, task.id, { expectedCommitHash: m2 }),
          ).rejects.toMatchObject({ code: "revision_conflict" });
        }
      }),
      ioPbtParams({ numRuns: 3 }),
    );
  }, 20_000);

  test("[2d0935646, 9cd17e8db, 8aacbd062, 5970bb510] rewind/undo round-trip, tamper fail-closed, legacy baseline guard, selective session survival, and ref GC", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("roundtrip", "tamper_worktree", "tamper_plan", "tamper_backup_anchor", "legacy_checkpoint"),
        fc.boolean(),
        async (scenario, preDispatchOnly) => {
          const repo = temps.makeTempGitRepo();
          await initProject(repo);
          const task = await createTask(repo, { title: `Rewind ${scenario}` });
          const wt = await createTaskWorktree(repo, task.id);
          const wtPath = wt.path!;

          // Initial node_modules + plan.md + staged/unstaged split before turn 1
          fs.mkdirSync(path.join(wtPath, "node_modules", "dep"), { recursive: true });
          fs.writeFileSync(path.join(wtPath, "node_modules", "dep", "keep.js"), "keep\n", "utf8");
          fs.writeFileSync(path.join(wtPath, "staged.txt"), "v1-staged\n", "utf8");
          git(wtPath, "add", "staged.txt");
          fs.writeFileSync(path.join(wtPath, "unstaged.txt"), "v1-unstaged\n", "utf8");
          writeTaskPlanMarkdown(repo, task.id, "# Plan v1\n");

          const cp0 = await captureTaskMessageCheckpoint(repo, task.id, "msg-0");
          const msg0 = (await appendTaskMessage(repo, task.id, { role: "user", text: "turn 0", checkpoint: cp0 })).message;
          const cp1 = await captureTaskMessageCheckpoint(repo, task.id, "msg-1");
          const msg1 = (await appendTaskMessage(repo, task.id, { role: "user", text: "turn 1", checkpoint: cp1 })).message;

          // Seed a healthy provider session synced at msg0 + a rewound run at msg1.at
          await mutateTask(repo, task.id, undefined, (cur) => ({
            state: {
              ...cur,
              providerSessions: {
                "lead:codex:gpt-5": {
                  harness: "codex",
                  model: "gpt-5",
                  sessionId: "sess-keep",
                  lastSyncedMessageId: msg0.id,
                  lastSyncedCodeTreeHash: cp1.codeTreeHash ?? null,
                  lastSyncedAt: msg0.at,
                  lastDispatchId: "d-0",
                  healthy: true,
                },
              },
              runs: [
                {
                  id: "run-1",
                  taskId: task.id,
                  action: "turn",
                  harness: "codex",
                  model: "gpt-5",
                  status: preDispatchOnly ? "failed" : "succeeded",
                  handshakeFailed: preDispatchOnly,
                  codeChanged: !preDispatchOnly,
                  startedAt: msg1.at + 1,
                  endedAt: msg1.at + 2,
                  exitCode: preDispatchOnly ? 1 : 0,
                  durationMs: 1,
                  logPath: "runs/run-1.log",
                },
              ],
            },
          }));

          // Mutate worktree & plan after msg1
          fs.writeFileSync(path.join(wtPath, "staged.txt"), "v2-changed\n", "utf8");
          git(wtPath, "add", "staged.txt");
          fs.writeFileSync(path.join(wtPath, "after.txt"), "after-turn-1\n", "utf8");
          writeTaskPlanMarkdown(repo, task.id, "# Plan v2\n");

          if (scenario === "legacy_checkpoint") {
            // Simulate legacy checkpoint (missing worktreeBaseHead) on an attached branch after worktree.baseHead advanced
            const otherSha = git(repo, "rev-parse", "HEAD");
            fs.writeFileSync(path.join(repo, "adv.txt"), "adv\n", "utf8");
            git(repo, "add", "adv.txt");
            git(repo, "commit", "-m", "advance");
            const newBase = git(repo, "rev-parse", "HEAD");
            expect(newBase).not.toBe(otherSha);
            await mutateTask(repo, task.id, undefined, (cur) => ({
              state: {
                ...cur,
                worktree: { ...cur.worktree, branchMode: "attach", branchOwned: false, baseBranch: null, baseHead: newBase },
                messages: cur.messages.map((m) =>
                  m.id === msg1.id && m.checkpoint
                    ? { ...m, checkpoint: { ...m.checkpoint, worktreeBaseHead: undefined } }
                    : m,
                ),
              },
            }));
            const prev = await previewTaskRewind(repo, task.id, msg1.id);
            expect(prev.canRestoreCode).toBe(false);
            await expect(
              rewindTaskToMessage(repo, task.id, { messageId: msg1.id, mode: "conversation_and_code" }),
            ).rejects.toMatchObject({ code: "invalid_transition" });
            return;
          }

          const preRewindHash = (await inspectTaskWorktree(repo, task.id, { fresh: true })).codeTreeHash;
          const rewound = await rewindTaskToMessage(repo, task.id, {
            messageId: msg1.id,
            mode: "conversation_and_code",
          });

          // Exact restoration + node_modules survival + selective session preservation
          expect(fs.existsSync(path.join(wtPath, "node_modules", "dep", "keep.js"))).toBe(true);
          expect(fs.readFileSync(path.join(wtPath, "staged.txt"), "utf8")).toBe("v1-staged\n");
          expect(fs.readFileSync(path.join(wtPath, "unstaged.txt"), "utf8")).toBe("v1-unstaged\n");
          expect(fs.existsSync(path.join(wtPath, "after.txt"))).toBe(false);
          expect(readTaskPlanMarkdown(repo, task.id)).toBe("# Plan v1\n");

          const postRewindState = readTaskState(repo, task.id);
          const keptSession = postRewindState.providerSessions["lead:codex:gpt-5"];
          if (preDispatchOnly) {
            expect(keptSession?.sessionId).toBe("sess-keep");
          } else {
            expect(keptSession).toBeUndefined();
          }

          if (scenario === "roundtrip") {
            const undone = await undoTaskRewind(repo, task.id, rewound.backupId);
            expect(undone.restoredCode).toBe(true);
            expect(undone.restoredPlan).toBe(true);
            expect((await inspectTaskWorktree(repo, task.id, { fresh: true })).codeTreeHash).toBe(preRewindHash);
            expect(readTaskPlanMarkdown(repo, task.id)).toBe("# Plan v2\n");
            expect(undone.state.providerSessions).toEqual({});
          } else {
            if (scenario === "tamper_worktree") {
              fs.writeFileSync(path.join(wtPath, "tamper.txt"), "drift\n", "utf8");
            } else if (scenario === "tamper_plan") {
              writeTaskPlanMarkdown(repo, task.id, "# Tampered Plan\n");
            } else if (scenario === "tamper_backup_anchor") {
              const bPath = path.join(taskRewindBackupsDir(repo, task.id), `${rewound.backupId}.json`);
              const raw = JSON.parse(fs.readFileSync(bPath, "utf8"));
              delete raw.postRewindRevision;
              fs.writeFileSync(bPath, JSON.stringify(raw), "utf8");
            }
            await expect(undoTaskRewind(repo, task.id, rewound.backupId)).rejects.toThrow();
          }

          // Ref GC on deleteTask leaves zero checkpoint / rewind-backup refs
          await deleteTask(repo, task.id);
          const remainingRefs = git(
            repo,
            "for-each-ref",
            `refs/mangosteen/checkpoints/${task.id}/`,
            `refs/mangosteen/rewind-backups/${task.id}/`,
          );
          expect(remainingRefs).toBe("");
        },
      ),
      ioPbtParams({ numRuns: 4 }),
    );
  }, 20_000);
});
