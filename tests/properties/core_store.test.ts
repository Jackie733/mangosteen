import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import {
  atomicWriteBuffer,
  isProcessAlive,
  withFileLockSync,
  withNamedAdvisoryLock,
  withProjectWriteLock,
} from "../../src/core/fs.ts";
import {
  allocateTaskDispatchSeq,
  appendTaskMessage,
  createTask,
  enqueueTurn,
  finalizeRunStartCommit,
  initProject,
  peekQueuedTurn,
  recordTaskPromotion,
  updateReviewFindingDisposition,
  updateTaskMeta,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/task_engine.ts";
import {
  computeTaskPlanSha256,
  mutateTask,
  readTaskIndex,
  readTaskPlanSnapshot,
  readTaskState,
  rebuildTaskIndex,
  saveTaskPlanSnapshot,
  taskJsonPath,
  tasksRootDir,
  updateTaskIndexDiffStats,
} from "../../src/core/task_store.ts";
import {
  MAX_TASK_BYTES,
  MAX_TASK_MESSAGES,
  type AgentRunRecord,
  type ReviewFinding,
  type ReviewReport,
  type SlashCommandKind,
  type TaskMessage,
  type TaskMessageRole,
} from "../../src/core/types.ts";
import { validateTaskPromotionRecord } from "../../src/core/validate.ts";
import {
  arbMultilingualText,
  arbShortId,
  arbTaskId,
  createTempDirManager,
  fc,
  ioPbtParams,
} from "./_helpers.ts";

const temps = createTempDirManager();

afterEach(() => {
  temps.cleanup();
});

describe("Core Store, Locks & Engine Property Tests (Historical Bug Fixes)", () => {
  test("[ec57898d5] atomicWriteBuffer preserves exact bytes, mode bits, and leaves zero .tmp-* leftovers", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            bytes: fc.uint8Array({ minLength: 0, maxLength: 4096 }),
            mode: fc.constantFrom(0o600, 0o644),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        (writes) => {
          const dir = temps.makeTempDir("mgs-pbt-atomic-");
          const target = path.join(dir, "file.bin");
          for (const w of writes) {
            const buf = Buffer.from(w.bytes);
            atomicWriteBuffer(target, buf, w.mode);
            expect(fs.readFileSync(target).equals(buf)).toBe(true);
            expect(fs.statSync(target).mode & 0o777).toBe(w.mode);
            const entries = fs.readdirSync(dir);
            expect(entries.filter((e) => e.includes(".tmp-"))).toEqual([]);
          }
        },
      ),
      ioPbtParams({ numRuns: 20 }),
    );
  });

  test("[5970bb510, ec57898d5] advisory locks never steal live-owner locks, recover dead-PID locks, and enforce mutual exclusion", async () => {
    // 1. Live-PID lock is NEVER stolen even with ancient timestamp and tiny staleMs
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: Date.now() }), arbShortId, async (createdAt, token) => {
        const dir = temps.makeTempDir("mgs-pbt-live-lock-");
        const lockPath = path.join(dir, "state.lock");
        fs.writeFileSync(lockPath, JSON.stringify({ token, pid: process.pid, createdAt }), "utf8");
        const oldSec = Math.max(1, Math.floor(createdAt / 1000));
        fs.utimesSync(lockPath, oldSec, oldSec);
        let ran = false;
        await expect(
          withNamedAdvisoryLock(
            lockPath,
            () => {
              ran = true;
            },
            { waitTimeoutMs: 45, staleMs: 1, pollMs: 10 },
          ),
        ).rejects.toMatchObject({ code: "lock_timeout" });
        expect(ran).toBe(false);
        expect(fs.existsSync(lockPath)).toBe(true);
      }),
      ioPbtParams({ numRuns: 8 }),
    );

    // 2. Dead-PID lock IS recovered cleanly
    const deadPid = 999_999_991;
    expect(isProcessAlive(deadPid)).toBe(false);
    {
      const dir = temps.makeTempDir("mgs-pbt-dead-lock-");
      const lockPath = path.join(dir, "dead.lock");
      fs.writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: deadPid, createdAt: Date.now() }), "utf8");
      const val = withFileLockSync(lockPath, () => "recovered");
      expect(val).toBe("recovered");
      expect(fs.existsSync(lockPath)).toBe(false);
    }

    // 3. Concurrent tasks never overlap and leave zero lock/init temp files
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            delayMs: fc.integer({ min: 0, max: 4 }),
            shouldThrow: fc.boolean(),
          }),
          { minLength: 2, maxLength: 8 },
        ),
        async (ops) => {
          const dir = temps.makeTempDir("mgs-pbt-mutex-");
          const lockPath = path.join(dir, "mutex.lock");
          let active = 0;
          let maxActive = 0;
          const settled = await Promise.allSettled(
            ops.map((op, i) =>
              withNamedAdvisoryLock(lockPath, async () => {
                active += 1;
                maxActive = Math.max(maxActive, active);
                try {
                  if (op.delayMs > 0) await Bun.sleep(op.delayMs);
                  if (op.shouldThrow) throw new Error(`boom-${i}`);
                  return i;
                } finally {
                  active -= 1;
                }
              }),
            ),
          );
          expect(maxActive).toBe(1);
          for (let i = 0; i < ops.length; i++) {
            expect(settled[i]?.status).toBe(ops[i]!.shouldThrow ? "rejected" : "fulfilled");
          }
          expect(fs.readdirSync(dir)).toEqual([]);
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[d2491f843, 5970bb510] mutateTask enforces no-op revision stability, plan pre-validation, and MAX_TASK_BYTES ceiling/rollback", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("noop", "mutate", "bad_plan"), { minLength: 2, maxLength: 10 }),
        async (steps) => {
          const root = temps.makeTempDir("mgs-pbt-store-");
          await initProject(root);
          const task = await createTask(root, { title: "Initial" });
          let expectedRev = task.revision;
          let expectedTitle = task.title;

          for (let i = 0; i < steps.length; i++) {
            const step = steps[i]!;
            if (step === "noop") {
              const before = readTaskState(root, task.id);
              const after = await mutateTask(root, task.id, undefined, (cur) => ({ state: cur }));
              expect(after.revision).toBe(expectedRev);
              expect(after.updatedAt).toBe(before.updatedAt);
            } else if (step === "mutate") {
              const nextTitle = `Title-${i}`;
              const after = await mutateTask(root, task.id, expectedRev, (cur) => ({
                state: { ...cur, title: nextTitle },
              }));
              expectedRev += 1;
              expectedTitle = nextTitle;
              expect(after.revision).toBe(expectedRev);
              expect(after.title).toBe(expectedTitle);
            } else {
              await expect(
                mutateTask(root, task.id, expectedRev, (cur) => ({
                  state: { ...cur, title: `Corrupted-${i}` },
                  planMarkdown: `bad\x00plan-${i}`,
                })),
              ).rejects.toMatchObject({ code: "invalid_input" });
              const persisted = readTaskState(root, task.id);
              expect(persisted.revision).toBe(expectedRev);
              expect(persisted.title).toBe(expectedTitle);
            }
          }
          expect(fs.statSync(taskJsonPath(root, task.id)).size).toBeLessThanOrEqual(MAX_TASK_BYTES);
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );

    // Oversized payload (> MAX_TASK_BYTES even in compact JSON) rejects atomically without corrupting disk
    {
      const root = temps.makeTempDir("mgs-pbt-sizecap-");
      await initProject(root);
      const task = await createTask(root, { title: "Size Cap" });
      const beforeBytes = fs.readFileSync(taskJsonPath(root, task.id));
      const hugeMessages: TaskMessage[] = Array.from({ length: 40 }, (_, i) => ({
        id: `msg-big-${i}`,
        role: "assistant" as const,
        at: 1_700_000_000_000 + i,
        text: "x".repeat(60_000),
      }));
      await expect(
        mutateTask(root, task.id, undefined, (cur) => ({
          state: { ...cur, messages: hugeMessages },
        })),
      ).rejects.toMatchObject({ code: "payload_too_large" });
      expect(fs.readFileSync(taskJsonPath(root, task.id)).equals(beforeBytes)).toBe(true);
      expect(readTaskState(root, task.id).title).toBe("Size Cap");
    }
  });

  test("[de6c327e4, 1859077ac] updateTaskIndexDiffStats skips lock on no-op and rebuildTaskIndex isolates corrupt task dirs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 3 }),
        fc.record({
          filesChanged: fc.integer({ min: 0, max: 20 }),
          additions: fc.integer({ min: 0, max: 500 }),
          deletions: fc.integer({ min: 0, max: 500 }),
        }),
        async (validCount, corruptCount, stats) => {
          const root = temps.makeTempDir("mgs-pbt-idx-");
          await initProject(root);
          const createdIds: string[] = [];
          for (let i = 0; i < validCount; i++) {
            const t = await createTask(root, { title: `Valid ${i}` });
            createdIds.push(t.id);
          }

          // Set diff stats once, then hold live project lock: identical updateTaskIndexDiffStats MUST NOT block
          await updateTaskIndexDiffStats(root, createdIds[0]!, stats);
          const lockPath = path.join(root, ".mangosteen", ".lock");
          fs.writeFileSync(lockPath, JSON.stringify({ token: "held", pid: process.pid, createdAt: Date.now() }), "utf8");
          try {
            await updateTaskIndexDiffStats(root, createdIds[0]!, { ...stats });
          } finally {
            fs.rmSync(lockPath, { force: true });
          }

          // Inject corrupt task directories alongside valid ones
          for (let j = 0; j < corruptCount; j++) {
            const badDir = path.join(tasksRootDir(root), `task-corrupt${j}`);
            fs.mkdirSync(badDir, { recursive: true });
            const payload =
              j % 3 === 0
                ? "{ truncated json"
                : j % 3 === 1
                  ? JSON.stringify({ schemaVersion: 999, id: `task-corrupt${j}` })
                  : JSON.stringify({ __proto__: { polluted: true } });
            fs.writeFileSync(path.join(badDir, "task.json"), payload, "utf8");
          }

          const rebuilt = rebuildTaskIndex(root);
          expect(rebuilt.tasks.map((t) => t.id).sort()).toEqual([...createdIds].sort());
          expect(readTaskIndex(root).tasks.length).toBeGreaterThanOrEqual(validCount);
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[78ccf3288, 5970bb510] allocateTaskDispatchSeq is strictly monotonic above all sessions and finalizeRunStartCommit respects running status", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 50 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 2, max: 5 }),
        fc.boolean(),
        async (sessionSeqs, allocCount, finishBeforeCommit) => {
          const root = temps.makeTempDir("mgs-pbt-seq-");
          await initProject(root);
          const task = await createTask(root, { title: "Seq" });

          let maxSessionSeq = 0;
          for (let i = 0; i < sessionSeqs.length; i++) {
            const s = sessionSeqs[i]!;
            maxSessionSeq = Math.max(maxSessionSeq, s);
            await updateTaskProviderSession(root, task.id, `lead:codex:m${i}`, {
              harness: "codex",
              model: `m${i}`,
              sessionId: `sess-${i}`,
              lastSyncedAt: Date.now(),
              lastDispatchId: `d-${i}`,
              dispatchSeq: s,
              healthy: true,
            });
          }

          const allocated: number[] = [];
          for (let i = 0; i < allocCount; i++) {
            allocated.push(await allocateTaskDispatchSeq(root, task.id));
          }
          expect(allocated[0]).toBeGreaterThan(maxSessionSeq);
          for (let i = 1; i < allocated.length; i++) {
            expect(allocated[i]!).toBeGreaterThan(allocated[i - 1]!);
          }

          // Peek does not remove queued turns; finalizeRunStartCommit atomically removes only target queued turn and respects run status
          const { queued } = await enqueueTurn(root, task.id, { text: "queued msg", mode: "auto" });
          const revBeforePeek = readTaskState(root, task.id).revision;
          const peeked = await peekQueuedTurn(root, task.id);
          expect(peeked.turn?.id).toBe(queued.id);
          expect(readTaskState(root, task.id).revision).toBe(revBeforePeek);

          const run: AgentRunRecord = {
            id: "run-commit-1",
            taskId: task.id,
            action: "turn",
            harness: "codex",
            model: "gpt-5",
            status: finishBeforeCommit ? "succeeded" : "running",
            startedAt: Date.now(),
            endedAt: finishBeforeCommit ? Date.now() : null,
            exitCode: finishBeforeCommit ? 0 : null,
            durationMs: 10,
            logPath: "runs/run-commit-1.log",
          };
          await upsertTaskRun(root, task.id, run);
          await finalizeRunStartCommit(root, task.id, run.id, {
            childPid: 4242,
            childIdentity: "linux:123456",
            consumeQueuedTurnId: queued.id,
          });
          const after = readTaskState(root, task.id);
          expect(after.queuedTurns.find((q) => q.id === queued.id)).toBeUndefined();
          const persistedRun = after.runs.find((r) => r.id === run.id)!;
          if (finishBeforeCommit) {
            expect(persistedRun.childPid).toBeUndefined();
            expect(persistedRun.childIdentity).toBeUndefined();
          } else {
            expect(persistedRun.childPid).toBe(4242);
            expect(persistedRun.childIdentity).toBe("linux:123456");
          }
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[f84afec42] appendTaskMessage ring buffer preserves original plain/plan user prompt across MAX_TASK_MESSAGES overflow", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TaskMessageRole>("user", "system", "assistant"),
        fc.constantFrom<SlashCommandKind | undefined>(undefined, "plan", "review", "check"),
        fc.integer({ min: 2, max: 6 }),
        async (firstRole, firstSlash, extraCount) => {
          const root = temps.makeTempDir("mgs-pbt-ring-");
          await initProject(root);
          const task = await createTask(root, { title: "Ring Buffer" });
          const seedMessages: TaskMessage[] = Array.from({ length: MAX_TASK_MESSAGES - 1 }, (_, i) => ({
            id: `seed-${i}`,
            role: i === 0 ? firstRole : "assistant",
            at: 1_700_000_000_000 + i,
            text: `msg-${i}`,
            ...(i === 0 && firstSlash ? { slashCommand: firstSlash } : {}),
          }));
          await mutateTask(root, task.id, undefined, (cur) => ({
            state: { ...cur, messages: seedMessages },
          }));

          let latestState = readTaskState(root, task.id);
          for (let i = 0; i < extraCount; i++) {
            const res = await appendTaskMessage(root, task.id, {
              role: "assistant",
              text: `extra-${i}`,
            });
            latestState = res.state;
          }

          expect(latestState.messages.length).toBeLessThanOrEqual(MAX_TASK_MESSAGES);
          const shouldPreserveOriginal =
            firstRole === "user" && (!firstSlash || firstSlash === "plan");
          if (shouldPreserveOriginal) {
            expect(latestState.messages[0]?.id).toBe("seed-0");
          } else {
            expect(latestState.messages[0]?.id).not.toBe("seed-0");
          }
          expect(latestState.messages.at(-1)?.text).toBe(`extra-${extraCount - 1}`);
        },
      ),
      ioPbtParams({ numRuns: 8 }),
    );
  });

  test("[a9f41ead8] updateReviewFindingDisposition syncs messages and latestReview, disambiguates duplicate IDs, and round-trips open<->waived", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        arbMultilingualText,
        async (count, rawReason) => {
          const root = temps.makeTempDir("mgs-pbt-waive-");
          await initProject(root);
          const task = await createTask(root, { title: "Review Waive" });
          const findings: ReviewFinding[] = Array.from({ length: count }, (_, i) => ({
            id: "F1", // deliberate duplicate IDs to test findingIndex disambiguation
            severity: i === 0 ? "high" : "medium",
            title: `Finding ${i}`,
          }));
          const report: ReviewReport = {
            id: "rev-sync-1",
            reviewerHarness: "codex",
            reviewerModel: "gpt-5",
            verdict: "concern",
            summary: "summary",
            markdown: "md",
            reviewedCodeTreeHash: "a".repeat(40),
            reviewedAt: 1_700_000_000_000,
            findings,
          };
          await mutateTask(root, task.id, undefined, (cur) => ({
            state: {
              ...cur,
              latestReview: report,
              messages: [
                {
                  id: "msg-rev-1",
                  role: "reviewer",
                  at: 1_700_000_000_000,
                  text: "review",
                  reviewReport: report,
                },
              ],
            },
          }));

          const targetIdx = count - 1;
          const afterWaive = await updateReviewFindingDisposition(root, task.id, {
            messageId: "msg-rev-1",
            reviewId: "rev-sync-1",
            findingId: "F1",
            findingIndex: targetIdx,
            disposition: "waived",
            reason: rawReason,
          });
          // Exact parity between messages[*].reviewReport and latestReview
          expect(afterWaive.messages[0]?.reviewReport?.findings).toEqual(afterWaive.latestReview?.findings);
          // Only targetIdx waived; earlier duplicate IDs untouched
          for (let i = 0; i < count; i++) {
            const f = afterWaive.latestReview!.findings![i]!;
            if (i === targetIdx) {
              expect(f.disposition).toBe("waived");
              expect(typeof f.waivedAt).toBe("number");
            } else {
              expect(f.disposition).toBeUndefined();
            }
          }

          // Reopening restores exact original finding shape
          const afterReopen = await updateReviewFindingDisposition(root, task.id, {
            messageId: "msg-rev-1",
            reviewId: "rev-sync-1",
            findingId: "F1",
            findingIndex: targetIdx,
            disposition: "open",
          });
          expect(afterReopen.latestReview?.findings).toEqual(findings);
          expect(afterReopen.messages[0]?.reviewReport?.findings).toEqual(findings);

          // Mismatched reviewId throws invalid_input
          await expect(
            updateReviewFindingDisposition(root, task.id, {
              messageId: "msg-rev-1",
              reviewId: "rev-other",
              findingId: "F1",
              findingIndex: targetIdx,
              disposition: "waived",
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });
        },
      ),
      ioPbtParams({ numRuns: 10 }),
    );
  });

  test("[d2491f843] recordTaskPromotion sanitizes arbitrary untrusted fields, deduplicates targets, and respects queuedTurns close guard", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbMultilingualText,
        arbMultilingualText,
        arbMultilingualText,
        arbTaskId,
        fc.boolean(),
        fc.boolean(),
        async (projectId, projectName, targetTaskTitle, targetTaskId, hasQueuedTurn, closeSource) => {
          const root = temps.makeTempDir("mgs-pbt-promote-");
          await initProject(root);
          const task = await createTask(root, { title: "General Chat" });
          if (hasQueuedTurn) {
            await enqueueTurn(root, task.id, { text: "pending follow-up", mode: "auto" });
          }

          const first = await recordTaskPromotion(root, task.id, {
            projectId,
            projectName,
            targetTaskId,
            targetTaskTitle,
            closeSource,
          });
          // Sanitized record always validates
          expect(validateTaskPromotionRecord(first.record).taskId).toBe(targetTaskId);
          if (closeSource && hasQueuedTurn) {
            expect(first.closedNow).toBe(false);
            expect(first.closeSkippedReason).toBe("queued_turns");
            expect(first.state.status).toBe("open");
          } else if (closeSource && !hasQueuedTurn) {
            expect(first.closedNow).toBe(true);
            expect(first.state.status).toBe("closed");
          }

          // Re-promoting to the same (projectId, targetTaskId) deduplicates and keeps earliest promotedAt
          const second = await recordTaskPromotion(root, task.id, {
            projectId,
            projectName,
            targetTaskId,
            targetTaskTitle,
            closeSource: false,
          });
          const matching = (second.state.promotedTo ?? []).filter(
            (r) => r.projectId === first.record.projectId && r.taskId === targetTaskId,
          );
          expect(matching.length).toBe(1);
          expect(matching[0]!.promotedAt).toBe(first.record.promotedAt);
        },
      ),
      ioPbtParams({ numRuns: 10 }),
    );
  });

  test("[8aacbd062] updateTaskMeta preserves updatedAt iff patch only toggles pinned", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom("pinned_only", "with_title", "with_compactedFiles", "with_attention"),
        async (pinned, variant) => {
          const root = temps.makeTempDir("mgs-pbt-meta-");
          await initProject(root);
          const task = await createTask(root, { title: "Meta" });
          const oldTs = 1_600_000_000_000;
          await mutateTask(root, task.id, undefined, (cur) => ({
            state: { ...cur, updatedAt: oldTs },
          }));
          // Force persisted updatedAt back to oldTs directly so we have a deterministic past timestamp
          const raw = JSON.parse(fs.readFileSync(taskJsonPath(root, task.id), "utf8"));
          raw.updatedAt = oldTs;
          fs.writeFileSync(taskJsonPath(root, task.id), JSON.stringify(raw, null, 2), "utf8");

          const next = await updateTaskMeta(
            root,
            task.id,
            variant === "pinned_only"
              ? { pinned }
              : variant === "with_title"
                ? { pinned, title: "Renamed" }
                : variant === "with_compactedFiles"
                  ? { pinned, compactedFiles: { modified: ["a.ts"], read: ["b.ts"] } }
                  : { pinned, attentionReason: "check failed" },
          );
          if (variant === "pinned_only") {
            expect(next.updatedAt).toBe(oldTs);
          } else {
            expect(next.updatedAt).toBeGreaterThan(oldTs);
          }
        },
      ),
      ioPbtParams({ numRuns: 10 }),
    );
  });

  test("[2d0935646] plan snapshots round-trip exact markdown case-insensitively and reject invalid/traversal hashes", () => {
    fc.assert(
      fc.property(
        arbMultilingualText,
        fc.oneof(
          fc.constantFrom("", "../task.json", "../../etc/passwd", "abc", "g".repeat(64), "0".repeat(63)),
          fc.string({ maxLength: 40 }).filter((s) => !/^[a-f0-9]{64}$/i.test(s)),
        ),
        (md, badHash) => {
          const root = temps.makeTempDir("mgs-pbt-plansnap-");
          const taskId = "task-snap01";
          const hash = saveTaskPlanSnapshot(root, taskId, md);
          expect(hash).toBe(computeTaskPlanSha256(md));
          expect(hash).toMatch(/^[a-f0-9]{64}$/);
          expect(readTaskPlanSnapshot(root, taskId, hash)).toBe(md);
          expect(readTaskPlanSnapshot(root, taskId, hash.toUpperCase())).toBe(md);
          expect(readTaskPlanSnapshot(root, taskId, badHash)).toBeNull();
        },
      ),
      ioPbtParams({ numRuns: 20 }),
    );
  });

  test("[5970bb510] withProjectWriteLock serializes concurrent callers cleanly", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (n) => {
        const root = temps.makeTempDir("mgs-pbt-projlock-");
        await initProject(root);
        let inFlight = 0;
        let maxInFlight = 0;
        const results = await Promise.all(
          Array.from({ length: n }, (_, i) =>
            withProjectWriteLock(root, async () => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await Bun.sleep(2);
              inFlight -= 1;
              return i;
            }),
          ),
        );
        expect(maxInFlight).toBe(1);
        expect(results).toEqual(Array.from({ length: n }, (_, i) => i));
      }),
      ioPbtParams({ numRuns: 6 }),
    );
  });
});
