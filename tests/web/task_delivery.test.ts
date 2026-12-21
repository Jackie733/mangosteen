import { describe, expect, test } from "bun:test";
import { SCHEMA_VERSION, type TaskDetail } from "../../src/core/types.ts";
import type { TaskDiffResponse } from "../../src/web/api.ts";
import {
  buildDeterministicDeliveryDraft,
  deriveTaskDeliveryView,
  mergeVerificationSectionIntoPrBody,
} from "../../src/web/lib/taskDelivery.ts";

function makeDetail(overrides: Omit<Partial<TaskDetail>, "state"> & { state?: Partial<TaskDetail["state"]> } = {}): TaskDetail {
  const baseState: TaskDetail["state"] = {
    schemaVersion: SCHEMA_VERSION,
    id: "task-abc12345",
    title: "实现交付入口",
    status: "open",
    revision: 1,
    mode: "auto",
    tier: "standard",
    worktree: {
      enabled: true,
      path: "/tmp/wt/task-abc12345",
      branch: "mgs/task-abc12345",
      baseBranch: "main",
      baseHead: "11111111",
    },
    messages: [],
    queuedTurns: [],
    runs: [],
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
    attentionReason: null,
    compactedSummary: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
  const { state: stateOverrides, ...detailOverrides } = overrides;
  return {
    state: { ...baseState, ...stateOverrides },
    derivedStatus: "ready_to_deliver",
    planMarkdown: null,
    diffStats: { additions: 12, deletions: 2, filesChanged: 1 },
    checksStale: false,
    reviewStale: false,
    currentCodeTreeHash: "hash-v1",
    isRunning: false,
    waitingElicitationCount: 0,
    ...detailOverrides,
  };
}

function makeDiff(overrides: Partial<TaskDiffResponse> = {}): TaskDiffResponse {
  return {
    taskId: "task-abc12345",
    codeRoot: "/tmp/wt/task-abc12345",
    isWorktree: true,
    branch: "mgs/task-abc12345",
    baseBranch: "main",
    baseHead: "11111111",
    observation: {
      isGitRepo: true,
      head: "22222222",
      fingerprint: "hash-v1",
      dirty: false,
      files: [{ path: "src/app.ts", status: "M", staged: false, unstaged: false, additions: 12, deletions: 2 }],
      filesScope: "baseline-relative",
      diff: "+hello",
      diffBytes: 6,
      diffTruncated: false,
      diffStatus: "captured",
      diffReason: null,
      binaryFiles: [],
      omittedFiles: [],
      baselineRequested: "11111111",
      baselineHead: "11111111",
      baselineAvailable: true,
      commits: [],
      capturedAt: 3000,
    },
    diffStats: { additions: 12, deletions: 2, filesChanged: 1 },
    wipCheckpoints: [],
    remoteProvider: "github",
    remoteRepo: "acme/mangosteen",
    suggestedCommitMessage: "实现交付入口",
    suggestedPrTitle: "实现交付入口",
    ...overrides,
  };
}

describe("deriveTaskDeliveryView", () => {
  test("marks review passed only when verdict is pass and fingerprint matches current code", () => {
    const detail = makeDetail({
      currentCodeTreeHash: "hash-v1",
      state: {
        latestReview: {
          id: "rev-1",
          reviewerHarness: "codex",
          reviewerModel: "gpt",
          verdict: "pass",
          summary: "LGTM",
          markdown: "LGTM",
          reviewedCodeTreeHash: "hash-v1",
          reviewedAt: 2500,
        },
      },
    });
    const view = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 3000,
      diffData: makeDiff(),
      diffUpdatedAt: 3100,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.barKind).toBe("ready");
    expect(view.reviewStatus).toBe("passed");
    expect(view.primaryAction).toBe("pr");
    expect(view.canDeliverLocal).toBe(true);
    expect(view.canCreateOrUpdatePr).toBe(true);
    expect(view.shouldPrefetchDiff).toBe(true);
  });

  test("withdraws review passed when newer diff fingerprint diverges", () => {
    const detail = makeDetail({
      currentCodeTreeHash: "hash-v1",
      reviewStale: false,
      state: {
        latestReview: {
          id: "rev-1",
          reviewerHarness: "codex",
          reviewerModel: "gpt",
          verdict: "pass",
          summary: "LGTM",
          markdown: "LGTM",
          reviewedCodeTreeHash: "hash-v1",
          reviewedAt: 2500,
        },
      },
    });
    const diff = makeDiff();
    diff.observation.fingerprint = "hash-v2";
    const view = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 3000,
      diffData: diff,
      diffUpdatedAt: 3500,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.reviewStatus).toBe("stale");
    expect(view.currentCodeTreeHash).toBe("hash-v2");
  });

  test("treats missing fingerprint as unverified rather than passed", () => {
    const detail = makeDetail({
      currentCodeTreeHash: null,
      state: {
        latestReview: {
          id: "rev-1",
          reviewerHarness: "codex",
          reviewerModel: "gpt",
          verdict: "pass",
          summary: "LGTM",
          markdown: "LGTM",
          reviewedCodeTreeHash: "hash-v1",
          reviewedAt: 2500,
        },
      },
    });
    const view = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.reviewStatus).toBe("unverified");
    expect(view.primaryAction).toBe("merge");
    expect(view.canCreateOrUpdatePr).toBe(false);
  });

  test("does not mark unreviewed ready_to_deliver task as passed and keeps checks signals", () => {
    const detail = makeDetail({
      derivedStatus: "ready_to_deliver",
      checksStale: true,
      state: {
        latestReview: null,
        latestChecks: {
          id: "chk-1",
          ranAt: 2400,
          codeTreeHash: "hash-v0",
          allPassed: false,
          results: [],
        },
      },
    });
    const view = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 3000,
      diffData: makeDiff({ remoteProvider: null, remoteRepo: null }),
      diffUpdatedAt: 3100,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.barKind).toBe("ready");
    expect(view.reviewStatus).toBe("none");
    expect(view.checksFailed).toBe(true);
    expect(view.checksStale).toBe(true);
    expect(view.primaryAction).toBe("merge");
  });

  test("hides bar when busy without delivery, and pauses actions while keeping PR visible when PR exists", () => {
    const runningWithoutPr = deriveTaskDeliveryView({
      detail: makeDetail({ isRunning: true }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: true,
      waitingForUser: false,
    });
    expect(runningWithoutPr.visible).toBe(false);
    expect(runningWithoutPr.shouldPrefetchDiff).toBe(false);

    const runningWithPr = deriveTaskDeliveryView({
      detail: makeDetail({
        isRunning: true,
        state: {
          delivery: {
            deliveredAt: 2800,
            mode: "pr",
            pr: {
              provider: "github",
              repo: "acme/mangosteen",
              number: 42,
              url: "https://github.com/acme/mangosteen/pull/42",
              title: "PR 42",
              headBranch: "mgs/task-abc12345",
              baseBranch: "main",
              state: "open",
              lastSyncedAt: 2800,
            },
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: makeDiff(),
      diffUpdatedAt: 3100,
      diffFailed: false,
      isRunning: true,
      waitingForUser: false,
    });
    expect(runningWithPr.barKind).toBe("paused");
    expect(runningWithPr.visible).toBe(true);
    expect(runningWithPr.busyReason).toBe("running");
    expect(runningWithPr.shouldPrefetchDiff).toBe(false);
  });

  test("handles open PR with active vs released worktree, closed PR, merged PR, local merge, and manual close", () => {
    const openPrReleased = deriveTaskDeliveryView({
      detail: makeDetail({
        diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
        state: {
          worktree: { enabled: true, path: null, branch: null, baseBranch: "main", baseHead: null },
          delivery: {
            deliveredAt: 2800,
            mode: "pr",
            pr: {
              provider: "github",
              repo: "acme/mangosteen",
              number: 7,
              url: "https://github.com/acme/mangosteen/pull/7",
              title: "PR 7",
              headBranch: "mgs/task-abc12345",
              baseBranch: "main",
              state: "open",
              lastSyncedAt: 2800,
            },
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(openPrReleased.barKind).toBe("pr_open");
    expect(openPrReleased.canCreateOrUpdatePr).toBe(false);
    expect(openPrReleased.shouldPrefetchDiff).toBe(false);
    expect(openPrReleased.primaryAction).toBe("view_pr");

    const closedPrWithChanges = deriveTaskDeliveryView({
      detail: makeDetail({
        state: {
          delivery: {
            deliveredAt: 2800,
            mode: "pr",
            pr: {
              provider: "github",
              repo: "acme/mangosteen",
              number: 8,
              url: "https://github.com/acme/mangosteen/pull/8",
              title: "PR 8",
              headBranch: "mgs/task-abc12345",
              baseBranch: "main",
              state: "closed",
              lastSyncedAt: 2800,
            },
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: makeDiff(),
      diffUpdatedAt: 3100,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(closedPrWithChanges.barKind).toBe("pr_closed");
    expect(closedPrWithChanges.isPrUpdate).toBe(false);
    expect(closedPrWithChanges.canCreateOrUpdatePr).toBe(true);
    expect(closedPrWithChanges.canDeliverLocal).toBe(true);

    const localMerged = deriveTaskDeliveryView({
      detail: makeDetail({
        state: {
          status: "closed",
          worktree: { enabled: true, path: null, branch: null, baseBranch: "main", baseHead: null },
          delivery: {
            deliveredAt: 3000,
            mode: "local_merge",
            commitHash: "abcdef123456",
            shortHash: "abcdef12",
            targetBranch: "main",
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(localMerged.barKind).toBe("delivered_local");
    expect(localMerged.visible).toBe(true);
    expect(localMerged.shouldPrefetchDiff).toBe(false);

    const manuallyClosed = deriveTaskDeliveryView({
      detail: makeDetail({
        state: { status: "closed", delivery: null },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(manuallyClosed.barKind).toBe("hidden");
    expect(manuallyClosed.visible).toBe(false);
  });

  test("keeps local delivery available and exposes retry flag when diff query fails", () => {
    const view = deriveTaskDeliveryView({
      detail: makeDetail(),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: true,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.barKind).toBe("ready");
    expect(view.canDeliverLocal).toBe(true);
    expect(view.canCreateOrUpdatePr).toBe(false);
    expect(view.remoteLoadFailed).toBe(true);
    expect(view.primaryAction).toBe("merge");
  });

  test("builds deterministic delivery draft with matching verification signals", () => {
    const draft = buildDeterministicDeliveryDraft({
      title: "实现交付入口",
      suggestedCommitMessage: "feat: task delivery bar",
      files: [{ path: "src/web/app.tsx", status: "M", staged: false, unstaged: false, additions: 10, deletions: 1 }],
      fingerprint: "hash-v1",
      latestChecks: {
        id: "chk-1",
        ranAt: 2000,
        codeTreeHash: "hash-v1",
        allPassed: true,
        results: [
          {
            id: "r1",
            checkId: "c1",
            name: "typecheck",
            command: "bun run typecheck",
            passed: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 100,
            outputPreview: "",
            logPath: "checks/r1.log",
            ranAt: 2000,
          },
        ],
      },
      latestReview: {
        id: "rev-1",
        reviewerHarness: "codex",
        reviewerModel: "gpt",
        verdict: "pass",
        summary: "ok",
        markdown: "ok",
        reviewedCodeTreeHash: "hash-v1",
        reviewedAt: 2100,
      },
    });
    expect(draft.subject).toBe("feat: task delivery bar");
    expect(draft.body).toContain("src/web/app.tsx");
    expect(draft.prBody).toContain("## 变更");
    expect(draft.prBody).toContain("typecheck：通过");
    expect(draft.prBody).toContain("代码审查：pass（ok）");
  });

  test("renders skipped and timed-out checks honestly in deterministic PR drafts", () => {
    const draft = buildDeterministicDeliveryDraft({
      title: "仅改后端文件",
      suggestedCommitMessage: "fix(core): guard cleanup",
      files: [{ path: "src/core/task_delivery.ts", status: "M", staged: false, unstaged: false, additions: 5, deletions: 2 }],
      fingerprint: "hash-v2",
      latestChecks: {
        id: "chk-2",
        ranAt: 2000,
        codeTreeHash: "hash-v2",
        allPassed: true,
        results: [
          {
            id: "r1",
            checkId: "c1",
            name: "typecheck",
            command: "bun run typecheck",
            passed: true,
            outcome: "passed",
            exitCode: 0,
            timedOut: false,
            durationMs: 100,
            outputPreview: "",
            logPath: "checks/r1.log",
            ranAt: 2000,
          },
          {
            id: "r2",
            checkId: "c2",
            name: "E2E",
            command: "bun run test:browser",
            passed: true,
            outcome: "skipped",
            skipped: true,
            skipReason: "未命中触发路径",
            exitCode: 0,
            timedOut: false,
            durationMs: 0,
            outputPreview: "",
            logPath: "checks/r2.log",
            ranAt: 2000,
          },
          {
            id: "r3",
            checkId: "c3",
            name: "Slow Suite",
            command: "bun test slow",
            passed: false,
            outcome: "timed_out",
            exitCode: null,
            timedOut: true,
            durationMs: 60000,
            outputPreview: "",
            logPath: "checks/r3.log",
            ranAt: 2000,
          },
        ],
      },
    });
    expect(draft.prBody).toContain("- typecheck：通过");
    expect(draft.prBody).toContain("- E2E：已跳过（未命中触发路径）");
    expect(draft.prBody).not.toContain("- E2E：通过");
    expect(draft.prBody).toContain("- Slow Suite：超时");
  });

  test("never marks closed historical task checks or review as stale even when diff fingerprint differs", () => {
    const detail = makeDetail({
      currentCodeTreeHash: null,
      checksStale: false,
      reviewStale: false,
      state: {
        status: "closed",
        worktree: {
          enabled: true,
          path: null,
          branch: null,
          baseBranch: "main",
          baseHead: "11111111",
        },
        latestChecks: {
          id: "chk-1",
          ranAt: 2000,
          codeTreeHash: "hash-old",
          allPassed: true,
          results: [],
        },
        latestReview: {
          id: "rev-1",
          reviewerHarness: "codex",
          reviewerModel: "gpt",
          verdict: "pass",
          summary: "LGTM",
          markdown: "LGTM",
          reviewedCodeTreeHash: "hash-old",
          reviewedAt: 2100,
        },
        delivery: {
          deliveredAt: 2200,
          mode: "local_merge",
          commitHash: "abcdef123456",
          shortHash: "abcdef12",
          targetBranch: "main",
        },
      },
    });
    const diff = makeDiff();
    diff.observation.fingerprint = "hash-main-after-more-commits";
    const view = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 3000,
      diffData: diff,
      diffUpdatedAt: 3500,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(view.isClosed).toBe(true);
    expect(view.currentCodeTreeHash).toBeNull();
    expect(view.checksStale).toBe(false);
    expect(view.reviewStatus).toBe("passed");
  });

  test("derives hasOriginRemote accurately from diffData with explicit false precedence", () => {
    const detail = makeDetail();
    const withOrigin = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 2000,
      diffData: makeDiff({ hasOriginRemote: true, remoteProvider: null, remoteRepo: null }),
      diffUpdatedAt: 3000,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(withOrigin.hasOriginRemote).toBe(true);

    const explicitFalse = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 2000,
      diffData: makeDiff({ hasOriginRemote: false, remoteProvider: "github", remoteRepo: "acme/mangosteen" }),
      diffUpdatedAt: 3000,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(explicitFalse.hasOriginRemote).toBe(false);

    const legacyFallback = deriveTaskDeliveryView({
      detail,
      detailUpdatedAt: 2000,
      diffData: makeDiff({ hasOriginRemote: undefined, remoteProvider: "github" }),
      diffUpdatedAt: 3000,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(legacyFallback.hasOriginRemote).toBe(true);
  });

  test("derives mainDirty and mainDirtyFilesCount for open tasks and resets them when closed", () => {
    const openView = deriveTaskDeliveryView({
      detail: makeDetail(),
      detailUpdatedAt: 2000,
      diffData: makeDiff({ mainDirty: true, mainDirtyFilesCount: 4 }),
      diffUpdatedAt: 3000,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(openView.mainDirty).toBe(true);
    expect(openView.mainDirtyFilesCount).toBe(4);

    const closedView = deriveTaskDeliveryView({
      detail: makeDetail({ state: { status: "closed" } }),
      detailUpdatedAt: 2000,
      diffData: makeDiff({ mainDirty: true, mainDirtyFilesCount: 4 }),
      diffUpdatedAt: 3000,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(closedView.mainDirty).toBe(false);
    expect(closedView.mainDirtyFilesCount).toBe(0);
  });

  test("keeps closed task reviewStatus stale (not block) when code changed after a block review", () => {
    // 1. Persisted delivery.codeTreeHash differs from reviewedCodeTreeHash
    const deliveredWithHash = deriveTaskDeliveryView({
      detail: makeDetail({
        state: {
          status: "closed",
          latestReview: {
            id: "rev-block",
            reviewerHarness: "codex",
            reviewerModel: "gpt-6.2-sol",
            verdict: "block",
            summary: "Found bug",
            markdown: "Found bug",
            reviewedCodeTreeHash: "hash-before-fix",
            reviewedAt: 2000,
          },
          delivery: {
            mode: "local_merge",
            deliveredAt: 3000,
            targetBranch: "main",
            commitHash: "deadbeef1234",
            shortHash: "deadbeef",
            codeTreeHash: "hash-after-fix",
          },
        },
      }),
      detailUpdatedAt: 4000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(deliveredWithHash.reviewStatus).toBe("stale");
    expect(deliveredWithHash.latestReviewVerdict).toBe("block");

    // 2. Legacy closed task without delivery.codeTreeHash falls back to post-review codeChanged run
    const legacyClosed = deriveTaskDeliveryView({
      detail: makeDetail({
        state: {
          status: "closed",
          latestReview: {
            id: "rev-block-legacy",
            reviewerHarness: "codex",
            reviewerModel: "gpt-6.2-sol",
            verdict: "block",
            summary: "Found bug",
            markdown: "Found bug",
            reviewedCodeTreeHash: "hash-before-fix",
            reviewedAt: 2000,
          },
          runs: [
            {
              id: "run-fix",
              taskId: "task-abc12345",
              action: "turn",
              harness: "agy",
              model: "gemini-4-carbon",
              status: "succeeded",
              startedAt: 2100,
              endedAt: 2500,
              durationMs: 400,
              exitCode: 0,
              logPath: "runs/run-fix.log",
              codeChanged: true,
            },
          ],
          delivery: {
            mode: "local_merge",
            deliveredAt: 3000,
            targetBranch: "main",
            commitHash: "deadbeef1234",
            shortHash: "deadbeef",
          },
        },
      }),
      detailUpdatedAt: 4000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
    });
    expect(legacyClosed.reviewStatus).toBe("stale");
    expect(legacyClosed.latestReviewVerdict).toBe("block");
  });

  test("derives checksStatus across unconfigured, not_run, partial, passed, and keeps bar visible while manual checks run", () => {
    const unconfigured = deriveTaskDeliveryView({
      detail: makeDetail(),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
      checksConfigured: false,
    });
    expect(unconfigured.checksStatus).toBe("unconfigured");

    const notRun = deriveTaskDeliveryView({
      detail: makeDetail(),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
      checksConfigured: true,
    });
    expect(notRun.checksStatus).toBe("not_run");
    expect(notRun.barKind).toBe("ready");

    const partial = deriveTaskDeliveryView({
      detail: makeDetail({
        currentCodeTreeHash: "hash-v1",
        state: {
          latestChecks: {
            id: "chk-p",
            ranAt: 2000,
            codeTreeHash: "hash-v1",
            allPassed: true,
            partial: true,
            applicableCount: 3,
            results: [
              {
                id: "chk-p-tc",
                checkId: "tc",
                name: "Typecheck",
                command: "bun run typecheck",
                passed: true,
                outcome: "passed",
                reusedFromRun: true,
                exitCode: 0,
                timedOut: false,
                durationMs: 500,
                outputPreview: "",
                logPath: "checks/chk-p-tc.log",
                ranAt: 2000,
              },
            ],
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
      checksConfigured: true,
    });
    expect(partial.checksStatus).toBe("partial");
    expect(partial.checksVerifiedCount).toBe(1);
    expect(partial.checksApplicableCount).toBe(3);

    // While manual checks run, bar stays visible instead of vanishing.
    const duringManualChecks = deriveTaskDeliveryView({
      detail: makeDetail(),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: true,
      waitingForUser: false,
      checksConfigured: true,
      checksRunning: true,
    });
    expect(duringManualChecks.barKind).toBe("ready");
    expect(duringManualChecks.visible).toBe(true);

    // Unmatched identity (missing currentCodeTreeHash) or newly added configured checks must NOT show green "passed".
    const unproven = deriveTaskDeliveryView({
      detail: makeDetail({
        currentCodeTreeHash: null,
        state: {
          latestChecks: {
            id: "chk-1",
            ranAt: 2000,
            codeTreeHash: "hash-v1",
            allPassed: true,
            results: [
              {
                id: "chk-1-tc",
                checkId: "tc",
                name: "Typecheck",
                command: "bun run typecheck",
                passed: true,
                outcome: "passed",
                exitCode: 0,
                timedOut: false,
                durationMs: 100,
                outputPreview: "",
                logPath: "checks/chk-1-tc.log",
                ranAt: 2000,
              },
            ],
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
      checksConfigured: true,
    });
    expect(unproven.checksStatus).toBe("not_run");

    const newlyAddedCheck = deriveTaskDeliveryView({
      detail: makeDetail({
        currentCodeTreeHash: "hash-v1",
        state: {
          latestChecks: {
            id: "chk-1",
            ranAt: 2000,
            codeTreeHash: "hash-v1",
            allPassed: true,
            results: [
              {
                id: "chk-1-tc",
                checkId: "tc",
                name: "Typecheck",
                command: "bun run typecheck",
                passed: true,
                outcome: "passed",
                exitCode: 0,
                timedOut: false,
                durationMs: 100,
                outputPreview: "",
                logPath: "checks/chk-1-tc.log",
                ranAt: 2000,
              },
            ],
          },
        },
      }),
      detailUpdatedAt: 3000,
      diffData: undefined,
      diffUpdatedAt: 0,
      diffFailed: false,
      isRunning: false,
      waitingForUser: false,
      checksConfigured: true,
      configuredCheckCommands: [
        { id: "tc", command: "bun run typecheck" },
        { id: "new-test", command: "bun test" },
      ],
    });
    expect(newlyAddedCheck.checksStatus).toBe("partial");
    expect(newlyAddedCheck.checksApplicableCount).toBe(2);

    // mergeVerificationSectionIntoPrBody preserves AI-generated summary while refreshing `## 验证`.
    const aiPr = "## 变更\n- AI 总结的改动说明\n\n## 验证\n- Typecheck：失败";
    const detPr = "## 变更\n- `src/a.ts`\n\n## 验证\n- Typecheck：通过\n- Fast Tests：通过";
    expect(mergeVerificationSectionIntoPrBody(aiPr, detPr)).toBe(
      "## 变更\n- AI 总结的改动说明\n\n## 验证\n- Typecheck：通过\n- Fast Tests：通过",
    );
    expect(mergeVerificationSectionIntoPrBody("## 变更\n- AI 总结", detPr)).toBe(
      "## 变更\n- AI 总结\n\n## 验证\n- Typecheck：通过\n- Fast Tests：通过",
    );
  });
});
