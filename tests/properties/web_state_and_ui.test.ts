import { beforeEach, describe, expect, test } from "bun:test";
import {
  SCHEMA_VERSION,
  type AgentAction,
  type AgentRunRecord,
  type PendingElicitationItem,
  type ReviewFinding,
  type RunTraceEvent,
  type TaskCheckResult,
  type TaskDetail,
  type TaskMessage,
  type TaskState,
} from "../../src/core/types.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import type { LiveRunInfo } from "../../src/web/api.ts";
import { shouldFocusCreatedTask } from "../../src/web/components/mangosteen/Composer.tsx";
import {
  buildProcessTimeline,
  buildStepSummaryLine,
  computeTraceSeqGapSignature,
  extractRenderedProseTexts,
  formatShortFileLabels,
  selectVisibleTimelineEntries,
} from "../../src/web/components/mangosteen/ExecutionSteps.tsx";
import { isGlobalSearchShortcut } from "../../src/web/components/mangosteen/GlobalSearchDialog.tsx";
import { mergeFeedItems } from "../../src/web/components/mangosteen/MessageFeed.tsx";
import { matchesMangosteenQueryScope } from "../../src/web/components/mangosteen/QueryRefreshNotice.tsx";
import {
  computeRepoFileWindow,
  REPO_FILE_MAX_RENDERED_LINES,
} from "../../src/web/components/mangosteen/RepoFilePreview.tsx";
import { computeTurnTopAnchorLayout } from "../../src/web/hooks/useChatScroll.ts";
import { advanceSmoothCursor } from "../../src/web/hooks/useSmoothedStreamText.ts";
import { formatChartAsTsv, parseChartSpec } from "../../src/web/lib/chartSpec.ts";
import { formatCheckFixPrompt, isFailedCheckResult } from "../../src/web/lib/checkFixPrompt.ts";
import { parseDecisionSpec } from "../../src/web/lib/decisionSpec.ts";
import {
  canOpenPathLocally,
  formatDesktopShortcut,
  isDesktopLocalHub,
  isLoopbackHubUrl,
} from "../../src/web/lib/desktopBridge.ts";
import {
  buildSandboxedHtmlDoc,
  buildSandboxedShellDoc,
  MAX_SANDBOX_DRAFT_CHARS,
  MAX_SANDBOX_ERROR_CHARS,
  parseSandboxBridgeMessage,
  SANDBOX_HTML_CSP,
  SANDBOX_MAX_HEIGHT,
  SANDBOX_MIN_HEIGHT,
  SANDBOX_OUTER_SHELL_CSP,
} from "../../src/web/lib/htmlSandbox.ts";
import {
  detectTrailingUnclosedFence,
  parseMindMapTree,
  splitMarkdownBlocks,
  splitMarkdownBlocksWithMeta,
} from "../../src/web/lib/markdownBlocks.ts";
import {
  clearMarkdownBlockStateCache,
  getMarkdownBlockState,
  setMarkdownBlockState,
} from "../../src/web/lib/markdownBlockState.ts";
import { classifyMarkdownHref, extractRepoRelativeCandidate } from "../../src/web/lib/markdownLinks.ts";
import {
  collectRoutingModelOptions,
  cycleReasoningEffort,
  getModelEffortCapability,
  matchesModelQuery,
  parseRunnerKey,
  resolveNextEffortForModelSwitch,
  splitFavoriteRunnerModelOptions,
} from "../../src/web/lib/models.ts";
import {
  adoptPlanFallbackRun,
  evaluatePlanAutoOpen,
  isPlanDispatchIntent,
  togglePlanCommandPrefix,
  type PlanRunRecord,
} from "../../src/web/lib/planAutoOpen.ts";
import {
  getIncompatibleSlashCommand,
  PLAN_QUOTE_MAX_COUNT,
  PLAN_QUOTE_MAX_PER_QUOTE,
  PLAN_QUOTE_MAX_TOTAL,
  planQuoteCodePointLength,
  serializePlanQuotes,
  validatePlanQuote,
} from "../../src/web/lib/planQuotes.ts";
import { formatReviewFixPrompt } from "../../src/web/lib/reviewFixPrompt.ts";
import {
  buildDeterministicDeliveryDraft,
  deriveTaskDeliveryView,
  mergeVerificationSectionIntoPrBody,
} from "../../src/web/lib/taskDelivery.ts";
import { buildTaskRouteUrl, parseTaskRoute } from "../../src/web/lib/taskRoute.ts";
import {
  applyTaskRead,
  applyTaskUnread,
  persistTaskUnreadSnapshot,
  readTaskUnreadSnapshot,
  reconcileTaskListUnread,
  resolveTaskIndicator,
  shouldMarkRunEndedUnread,
} from "../../src/web/lib/taskStatusIndicator.ts";
import { getNextThemeMode, persistTheme, readStoredTheme, resolveTheme } from "../../src/web/lib/theme.ts";
import {
  findLastTimelineStepSeq,
  resolveLiveReplyText,
  resolveTrailingLiveText,
  stripRenderedProsePrefix,
} from "../../src/web/lib/toolShape.ts";
import { buildTurnRailItems, clampPopoverTop, resolveActiveTurnIndex } from "../../src/web/lib/turnRail.ts";
import { applyAuthoritativeTaskDetail, invalidateProjectTasks, qk, queryClient } from "../../src/web/queries.ts";
import { EMPTY_DRAFT, useDraftStore } from "../../src/web/stores/draftStore.ts";
import { createLastBranchStore } from "../../src/web/stores/lastBranchStore.ts";
import { createLastModelStore } from "../../src/web/stores/lastModelStore.ts";
import { createModelFavoritesStore } from "../../src/web/stores/modelFavoritesStore.ts";
import {
  filterUnconfirmedOptimisticMessages,
  filterUnconfirmedOptimisticQueued,
  useOptimisticStore,
} from "../../src/web/stores/optimisticStore.ts";
import { usePlanAutoOpenStore } from "../../src/web/stores/planAutoOpenStore.ts";
import {
  pipelinePhaseKey,
  SETTLED_RUN_TTL_MS,
  useStreamStore,
} from "../../src/web/stores/streamStore.ts";
import { RIGHT_PANEL_MIN_WIDTH, useUiStore } from "../../src/web/stores/uiStore.ts";
import { arbHexSha, arbSafeRelPath, arbShortId, fc, pbtParams } from "./_helpers.ts";

function resetStreamStore(): void {
  useStreamStore.setState({
    activeRuns: {},
    pendingElicitations: [],
    deltasByRun: {},
    tracesByRun: {},
    stepCountByRun: {},
    seenStepKeysByRun: {},
    recentCompletedTraceRunIds: [],
    phasesByTask: {},
    endedRunsByTask: {},
    runPhaseByRun: {},
    settledRunsByTask: {},
    runStartedAtById: {},
    runEndedAtById: {},
    elicitationSeenAtById: {},
    resolvedElicitationIds: {},
    lastGlobalSnapshotAt: 0,
    lastProjectSnapshotAt: {},
  });
}

function makeLiveRun(id: string, projectId: string, taskId: string, action: AgentAction = "turn", startedAt = 1000): LiveRunInfo {
  return {
    id,
    root: `/tmp/${projectId}`,
    projectId,
    taskId,
    action,
    harness: "codex",
    model: "gpt-5",
    status: "running",
    startedAt,
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    waitingElicitationCount: 0,
  };
}

function makeTaskDetail(overrides: Partial<TaskState> = {}, detailOverrides: Partial<TaskDetail> = {}): TaskDetail {
  const state: TaskState = {
    schemaVersion: SCHEMA_VERSION,
    id: "task-abc123",
    title: "Demo",
    status: "open",
    revision: 1,
    mode: "auto",
    tier: "standard",
    worktree: {
      enabled: true,
      branchMode: "spawn",
      branchOwned: true,
      path: "/tmp/wt",
      branch: "task/abc123",
      baseBranch: "main",
      baseHead: "a".repeat(40),
    },
    messages: [],
    queuedTurns: [],
    runs: [],
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
  return {
    state,
    derivedStatus: state.status === "closed" ? "closed" : "idle",
    planMarkdown: null,
    diffStats: { filesChanged: 1, additions: 3, deletions: 0 },
    checksStale: false,
    reviewStale: false,
    checksBaseDrifted: false,
    reviewBaseDrifted: false,
    behindCommits: 0,
    currentBaseBranchHead: "a".repeat(40),
    currentCodeTreeHash: state.status === "closed" ? null : "1".repeat(40),
    isRunning: false,
    waitingElicitationCount: 0,
    ...detailOverrides,
  };
}

beforeEach(() => {
  resetStreamStore();
  queryClient.clear();
  useOptimisticStore.getState().resetAll();
  useDraftStore.setState({ draftsByKey: {} });
  usePlanAutoOpenStore.setState({ runsByTask: {}, consumedRunIdsByTask: {} });
  clearMarkdownBlockStateCache();
});

describe("Web State, Stores & Pure UI Logic Property Tests (Historical Bug Fixes)", () => {
  test("[5970bb510, 9cd17e8db, 65908225a] streamStore stateful invariants: snapshot monotonicity, project isolation, late-event rejection, settled TTL & bounded traces", () => {
    const arbOp = fc.oneof(
      fc.record({
        kind: fc.constant("start" as const),
        runIdx: fc.integer({ min: 0, max: 3 }),
        projIdx: fc.integer({ min: 0, max: 1 }),
        action: fc.constantFrom<AgentAction>("turn", "plan", "heal", "summarize"),
        at: fc.integer({ min: 1_000, max: 50_000 }),
      }),
      fc.record({
        kind: fc.constant("delta" as const),
        runIdx: fc.integer({ min: 0, max: 3 }),
        text: fc.stringMatching(/^[a-z0-9 ]{1,20}$/),
        at: fc.integer({ min: 1_000, max: 50_000 }),
      }),
      fc.record({
        kind: fc.constant("end" as const),
        runIdx: fc.integer({ min: 0, max: 3 }),
        ephemeral: fc.boolean(),
        at: fc.integer({ min: 1_000, max: 50_000 }),
      }),
      fc.record({
        kind: fc.constant("sync" as const),
        scoped: fc.boolean(),
        projIdx: fc.integer({ min: 0, max: 1 }),
        snapshotAt: fc.integer({ min: 1_000, max: 50_000 }),
        includedRuns: fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 3 }),
      }),
      fc.record({
        kind: fc.constant("elicit_pending" as const),
        elId: fc.constantFrom("el-1", "el-2"),
        projIdx: fc.integer({ min: 0, max: 1 }),
        at: fc.integer({ min: 1_000, max: 50_000 }),
      }),
      fc.record({
        kind: fc.constant("elicit_resolve" as const),
        elId: fc.constantFrom("el-1", "el-2"),
        at: fc.integer({ min: 1_000, max: 50_000 }),
      }),
    );

    fc.assert(
      fc.property(fc.array(arbOp, { minLength: 1, maxLength: 25 }), (ops) => {
        resetStreamStore();
        const projects = ["proj-a", "proj-b"];
        let prevGlobalSnap = 0;
        const prevProjSnap: Record<string, number> = { "proj-a": 0, "proj-b": 0 };

        for (const op of ops) {
          const st = useStreamStore.getState();
          if (op.kind === "start") {
            const p = projects[op.runIdx % 2]!;
            st.handleRunStarted(makeLiveRun(`run-${op.runIdx}`, p, `task-${op.runIdx}`, op.action, op.at), op.at);
          } else if (op.kind === "delta") {
            st.handleRunDelta(`run-${op.runIdx}`, "text", op.text, op.at);
          } else if (op.kind === "end") {
            const rid = `run-${op.runIdx}`;
            const cur = useStreamStore.getState().activeRuns[rid];
            st.handleRunEnded(rid, op.at, {
              projectId: cur?.projectId ?? projects[op.runIdx % 2]!,
              taskId: cur?.taskId ?? `task-${op.runIdx}`,
              status: "succeeded",
              ephemeral: op.ephemeral,
            });
            // Late delta/trace after end MUST be a no-op
            const snapBeforeLate = useStreamStore.getState();
            if (!snapBeforeLate.activeRuns[rid]) {
              st.handleRunDelta(rid, "text", "LATE_DELTA", op.at + 10);
              expect(useStreamStore.getState().deltasByRun[rid]).toBeUndefined();
            }
          } else if (op.kind === "sync") {
            const scopeP = op.scoped ? projects[op.projIdx]! : undefined;
            const otherP = projects[1 - op.projIdx]!;
            const otherRunsBefore = Object.values(st.activeRuns).filter((r) => r.projectId === otherP);
            const runs = [...new Set(op.includedRuns)]
              .filter((idx) => !scopeP || projects[idx % 2] === scopeP)
              .map((idx) => makeLiveRun(`run-${idx}`, projects[idx % 2]!, `task-${idx}`, "turn", 1_000));
            st.syncSnapshot({ runs, elicitations: [], snapshotAt: op.snapshotAt, scopeProjectId: scopeP });
            if (scopeP) {
              // Scoped sync NEVER deletes or mutates runs from another project
              const after = useStreamStore.getState();
              for (const r of otherRunsBefore) {
                expect(after.activeRuns[r.id]).toEqual(r);
              }
            }
          } else if (op.kind === "elicit_pending") {
            const item: PendingElicitationItem = {
              elicitationId: op.elId,
              runId: "run-0",
              root: `/tmp/${projects[op.projIdx]}`,
              projectId: projects[op.projIdx],
              taskId: "task-0",
              action: "turn",
              harness: "codex",
              message: "Choose",
              fields: [],
              requestedAt: op.at,
            };
            st.handleElicitationPending(item, op.at);
          } else if (op.kind === "elicit_resolve") {
            st.handleElicitationResolved(op.elId, op.at);
          }

          const after = useStreamStore.getState();
          // Snapshot timestamps are monotonically non-decreasing
          expect(after.lastGlobalSnapshotAt).toBeGreaterThanOrEqual(prevGlobalSnap);
          prevGlobalSnap = after.lastGlobalSnapshotAt;
          for (const p of projects) {
            const v = after.lastProjectSnapshotAt[p] ?? 0;
            expect(v).toBeGreaterThanOrEqual(prevProjSnap[p]!);
            prevProjSnap[p] = v;
          }
          // Resolved elicitations never appear in pendingElicitations
          for (const elId of Object.keys(after.resolvedElicitationIds)) {
            expect(after.pendingElicitations.some((e) => e.elicitationId === elId)).toBe(false);
          }
          // Settled snapshots never exceed 4 per task and never include summarize runs
          for (const snaps of Object.values(after.settledRunsByTask)) {
            expect(snaps.length).toBeLessThanOrEqual(4);
            for (const s of snaps) {
              expect(s.run.action).not.toBe("summarize");
            }
          }
        }
      }),
      pbtParams({ numRuns: 80 }),
    );

    // TTL expiry & bounded trace cache <= active + settled + 8
    resetStreamStore();
    const st = useStreamStore.getState();
    for (let i = 0; i < 14; i++) {
      const rid = `run-cap-${i}`;
      st.handleRunStarted(makeLiveRun(rid, "proj-a", `task-${i}`, "turn", 1000 + i), 1000 + i);
      st.handleRunTrace(rid, { seq: 1, ts: 1000 + i, type: "thinking", turnIndex: 1, text: "think" }, 1000 + i);
      st.handleRunEnded(rid, 1000 + i, { projectId: "proj-a", taskId: `task-${i}`, status: "succeeded" });
      st.clearSettledRuns(pipelinePhaseKey("proj-a", `task-${i}`));
    }
    expect(Object.keys(useStreamStore.getState().tracesByRun).length).toBeLessThanOrEqual(8);

    // Settled TTL boundary check
    st.handleRunStarted(makeLiveRun("run-ttl", "proj-a", "task-ttl", "turn", 10_000), 10_000);
    st.handleRunEnded("run-ttl", 10_000, { projectId: "proj-a", taskId: "task-ttl", status: "succeeded" });
    const key = pipelinePhaseKey("proj-a", "task-ttl");
    const settledAt = useStreamStore.getState().settledRunsByTask[key]?.[0]?.settledLocalAt ?? Date.now();
    st.pruneExpiredSettledRuns(settledAt + SETTLED_RUN_TTL_MS - 1);
    expect(useStreamStore.getState().settledRunsByTask[key]?.length).toBe(1);
    st.pruneExpiredSettledRuns(settledAt + SETTLED_RUN_TTL_MS + 1);
    expect(useStreamStore.getState().settledRunsByTask[key]).toBeUndefined();
  });

  test("[5970bb510, 9cd17e8db] computeTraceSeqGapSignature exactness & cumulative stepCount immunity to 400-event ring cap", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 460 }), { maxLength: 420 }),
        (rawSeqs) => {
          const sorted = [...rawSeqs].sort((a, b) => a - b);
          const events: RunTraceEvent[] = sorted.map((seq) => ({
            seq,
            ts: seq * 10,
            type: "thinking",
            turnIndex: 1,
            text: `t-${seq}`,
          }));
          const sig = computeTraceSeqGapSignature(events);
          const isContiguous = events.every((e, i) => i === 0 || e.seq === events[i - 1]!.seq + 1);
          const hasLeadingGap = events.length > 0 && events.length < 400 && events[0]!.seq > 1;
          expect(sig === null).toBe(events.length === 0 || (!hasLeadingGap && isContiguous));
        },
      ),
      pbtParams({ numRuns: 80 }),
    );

    // Cumulative stepCount survives >400 ring truncation and deduplicates matching tool.start + tool.end
    fc.assert(
      fc.property(fc.integer({ min: 405, max: 430 }), (totalEvents) => {
        resetStreamStore();
        const st = useStreamStore.getState();
        st.handleRunStarted(makeLiveRun("run-ring", "proj-a", "task-1", "turn", 100), 100);
        const expectedKeys = new Set<string>();
        for (let i = 1; i <= totalEvents; i++) {
          if (i % 3 === 0) {
            const callId = `call-${Math.floor(i / 6)}`;
            expectedKeys.add(`tool:${callId}`);
            st.handleRunTrace(
              "run-ring",
              { seq: i, ts: i, type: "tool.start", turnIndex: 1, callId, toolName: "read_file", category: "read", summary: "a" },
              i,
            );
          } else {
            expectedKeys.add(`thinking:${i}`);
            st.handleRunTrace("run-ring", { seq: i, ts: i, type: "thinking", turnIndex: 1, text: `step ${i}` }, i);
          }
        }
        const state = useStreamStore.getState();
        expect(state.tracesByRun["run-ring"]!.length).toBeLessThanOrEqual(400);
        expect(state.stepCountByRun["run-ring"]).toBe(expectedKeys.size);
      }),
      pbtParams({ numRuns: 10 }),
    );
  });

  test("[23b10ead3, 65908225a] flat interleaved timeline exact partition, compaction prose preservation, and stripRenderedProsePrefix round-trip", () => {
    const arbItem = fc.oneof(
      fc.record({ kind: fc.constant("msg" as const), text: fc.stringMatching(/^Msg [a-z0-9]{2,14}$/) }),
      fc.record({ kind: fc.constant("think" as const), text: fc.stringMatching(/^Think [a-z0-9]{2,10}$/) }),
      fc.record({
        kind: fc.constant("tool" as const),
        cat: fc.constantFrom("read" as const, "search" as const, "write" as const, "bash" as const),
        isError: fc.boolean(),
      }),
    );

    fc.assert(
      fc.property(fc.array(arbItem, { minLength: 1, maxLength: 24 }), fc.boolean(), (items, showAll) => {
        const events: RunTraceEvent[] = [];
        let seq = 1;
        const allMessages: Array<{ seq: number; text: string }> = [];
        items.forEach((it, idx) => {
          if (it.kind === "msg") {
            const s = seq++;
            const uniqueText = `${it.text} #${idx}`;
            allMessages.push({ seq: s, text: uniqueText });
            events.push({ seq: s, ts: s * 10, type: "assistant.message", turnIndex: 1, text: uniqueText });
          } else if (it.kind === "think") {
            const s = seq++;
            events.push({ seq: s, ts: s * 10, type: "thinking", turnIndex: 1, text: it.text });
          } else {
            const cid = `c-${idx}`;
            const s1 = seq++;
            events.push({
              seq: s1,
              ts: s1 * 10,
              type: "tool.start",
              turnIndex: 1,
              callId: cid,
              toolName: it.cat,
              category: it.cat,
              summary: cid,
            });
            const s2 = seq++;
            events.push({
              seq: s2,
              ts: s2 * 10,
              type: "tool.end",
              turnIndex: 1,
              callId: cid,
              toolName: it.cat,
              category: it.cat,
              summary: cid,
              isError: it.isError,
            });
          }
        });

        const nodes = buildProcessTimeline(events, undefined, undefined);
        const timelineProse = extractRenderedProseTexts(nodes);
        const lastStepSeq = findLastTimelineStepSeq(events, undefined);
        const trailing = resolveTrailingLiveText(events, undefined, false);

        const expectedTimelineProse = allMessages.filter((m) => m.seq < lastStepSeq).map((m) => m.text);
        const expectedTrailing = allMessages
          .filter((m) => m.seq > lastStepSeq)
          .map((m) => m.text)
          .join("\n\n")
          .trim();

        // Exact partition: zero teleporting, zero loss, zero overlap
        expect(timelineProse).toEqual(expectedTimelineProse);
        expect(trailing).toBe(expectedTrailing);

        // Compaction preserves 100% of commentary nodes and exact count conservation
        const vis = selectVisibleTimelineEntries(nodes, showAll);
        const visibleNodes = vis.entries.filter((e) => e.kind === "node").map((e) => e.node);
        const compactedHidden = vis.entries
          .filter((e) => e.kind === "compacted")
          .reduce((sum, e) => sum + e.hiddenCount, 0);
        expect(vis.totalHidden).toBe(compactedHidden);
        expect(vis.totalHidden + visibleNodes.length).toBe(nodes.length);
        const origCommentary = nodes.filter((n) => n.kind === "commentary").map((n) => n.id);
        const visCommentary = visibleNodes.filter((n) => n.kind === "commentary").map((n) => n.id);
        expect(visCommentary).toEqual(origCommentary);

        // resolveLiveReplyText & stripRenderedProsePrefix round-trip
        if (timelineProse.length > 0 && expectedTrailing.length > 0) {
          const full = [...timelineProse, expectedTrailing].join("\n\n");
          expect(stripRenderedProsePrefix(full, timelineProse)).toBe(expectedTrailing);
        }
        expect(resolveLiveReplyText(events, undefined)).toBeTypeOf("string");
      }),
      pbtParams({ numRuns: 80 }),
    );
  });

  test("[302645e4b, de6c327e4, 43bb4cf34] shouldFocusCreatedTask, taskSelectionVersion, taskRoute round-trip, uiStore clamping, and scoped query invalidation", () => {
    // 1. shouldFocusCreatedTask exact biconditional
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(arbShortId, { nil: null }),
        fc.option(arbShortId, { nil: null }),
        fc.option(arbShortId, { nil: null }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        (stayNew, p1, p2, curTask, v1, v2) => {
          const expected = !stayNew && v1 === v2 && curTask === null && (p1 ?? null) === (p2 ?? null);
          expect(
            shouldFocusCreatedTask({
              stayNewAfterCreate: stayNew,
              initialProjectId: p1,
              initialSelectionVersion: v1,
              currentProjectId: p2,
              currentSelectedTaskId: curTask,
              currentSelectionVersion: v2,
            }),
          ).toBe(expected);
        },
      ),
      pbtParams(),
    );

    // Navigating away and back to blank canvas strictly bumps taskSelectionVersion
    useUiStore.getState().selectTask(null, "proj-1", { history: "none" });
    const v0 = useUiStore.getState().taskSelectionVersion;
    useUiStore.getState().selectTask("task-abc123", "proj-1", { history: "none" });
    useUiStore.getState().selectTask(null, "proj-1", { history: "none" });
    expect(useUiStore.getState().taskSelectionVersion).toBeGreaterThan(v0);
    expect(useUiStore.getState().rightPanelOpen).toBe(false);

    // Width clamping
    fc.assert(
      fc.property(fc.integer({ min: -500, max: 2000 }), (w) => {
        useUiStore.getState().setSidebarWidth(w);
        expect(useUiStore.getState().sidebarWidth).toBeGreaterThanOrEqual(220);
        expect(useUiStore.getState().sidebarWidth).toBeLessThanOrEqual(420);
        useUiStore.getState().setRightPanelWidth(w);
        expect(useUiStore.getState().rightPanelWidth).toBeGreaterThanOrEqual(RIGHT_PANEL_MIN_WIDTH);
      }),
      pbtParams(),
    );

    // 2. taskRoute round-trip preserves unrelated params & hash
    fc.assert(
      fc.property(
        fc.option(fc.stringMatching(/^[a-zA-Z0-9_:-]{1,20}$/), { nil: null }),
        fc.option(fc.stringMatching(/^task-[a-z0-9]{6,12}$/), { nil: null }),
        (projectId, taskId) => {
          const baseHref = "https://hub.local/workspace?keep=1#sec";
          const built = buildTaskRouteUrl(baseHref, { projectId, taskId });
          const parsedUrl = new URL(built, "https://hub.local");
          expect(parsedUrl.searchParams.get("keep")).toBe("1");
          expect(parsedUrl.hash).toBe("#sec");
          expect(parseTaskRoute(parsedUrl.search)).toEqual({ projectId, taskId });
        },
      ),
      pbtParams(),
    );

    // 3. Project-scoped query invalidation never crosses project boundaries
    queryClient.setQueryData(qk.task("p1", "task-1"), { ok: 1 });
    queryClient.setQueryData(qk.task("p2", "task-1"), { ok: 2 });
    invalidateProjectTasks("p1", "task-1");
    expect(queryClient.getQueryState(qk.task("p1", "task-1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.task("p2", "task-1"))?.isInvalidated).toBe(false);
  });

  test("[7662b7fd0, 78ccf3288, 6b677ae9e, 9cd17e8db, 8bff128a3, 1e08c0bac] delivery view model, PR body verification merge, checkFixPrompt & reviewFixPrompt", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("open" as const, "closed" as const),
        fc.constantFrom(null, "1".repeat(40), "2".repeat(40)),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (status, checkHash, partial, checksRunning, hasOriginRemote) => {
          const detail = makeTaskDetail(
            {
              status,
              latestChecks: {
                id: "chk-1",
                ranAt: 100,
                codeTreeHash: checkHash,
                baseBranchHead: "a".repeat(40),
                allPassed: true,
                partial,
                applicableCount: partial ? 2 : 1,
                results: [
                  {
                    id: "r1",
                    checkId: "test",
                    name: "test",
                    command: "bun test",
                    passed: true,
                    outcome: "passed",
                    exitCode: 0,
                    timedOut: false,
                    durationMs: 10,
                    outputPreview: "",
                    logPath: "checks/r1.log",
                    ranAt: 100,
                  },
                ],
              },
            },
            {
              checksStale: status === "open" && checkHash !== "1".repeat(40),
            },
          );

          const vm = deriveTaskDeliveryView({
            detail,
            detailUpdatedAt: 1000,
            diffData: {
              observation: {
                files: [{ path: "a.ts", status: "M", additions: 3, deletions: 0 }],
                diff: "+x",
                diffStatus: "ok",
                diffTruncated: false,
                fingerprint: "1".repeat(40),
                baselineHead: "a".repeat(40),
                commits: [],
              },
              diffStats: { filesChanged: 1, additions: 3, deletions: 0 },
              hasOriginRemote,
              mainDirty: false,
              behindCommits: 0,
            } as never,
            diffUpdatedAt: 1000,
            diffFailed: false,
            isRunning: false,
            waitingForUser: false,
            checksRunning,
            configuredCheckCommands: [{ id: "test", command: "bun test" }],
          });

          if (status === "closed") {
            expect(vm.currentCodeTreeHash).toBeNull();
            expect(vm.checksStale).toBe(false);
            expect(vm.canDeliverLocal).toBe(false);
          } else {
            expect(vm.hasOriginRemote).toBe(hasOriginRemote);
            if (checksRunning) {
              expect(vm.isBusy).toBe(false);
            }
            if (checkHash === null || checkHash !== "1".repeat(40)) {
              expect(vm.checksStale).toBe(true);
              expect(vm.checksStatus).not.toBe("passed");
              expect(vm.checksStatus).not.toBe("partial");
            } else if (partial) {
              expect(vm.checksStatus).toBe("partial");
            }
          }
        },
      ),
      pbtParams({ numRuns: 80 }),
    );

    // mergeVerificationSectionIntoPrBody preserves prefix, emits single ## 验证, and is idempotent
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 \n-]{1,60}$/).filter((s) => !s.includes("## 验证")),
        fc.boolean(),
        fc.stringMatching(/^[A-Za-z0-9 ]{2,20}$/),
        (prefix, hadOldVer, checkLine) => {
          const existing = hadOldVer ? `${prefix.trim()}\n\n## 验证\n- old: 通过` : prefix.trim();
          const deterministic = `## 变更\n- file\n\n## 验证\n- ${checkLine}：通过`;
          const merged = mergeVerificationSectionIntoPrBody(existing, deterministic);
          expect(merged.startsWith(prefix.trim())).toBe(true);
          expect((merged.match(/## 验证/g) ?? []).length).toBe(1);
          expect(mergeVerificationSectionIntoPrBody(merged, deterministic)).toBe(merged);
        },
      ),
      pbtParams(),
    );

    // buildDeterministicDeliveryDraft omits checks when checksBaseDrifted
    const draft = buildDeterministicDeliveryDraft({
      title: "Fix",
      fingerprint: "1".repeat(40),
      checksBaseDrifted: true,
      latestChecks: {
        id: "c1",
        ranAt: 100,
        codeTreeHash: "1".repeat(40),
        allPassed: true,
        results: [
          {
            id: "r1",
            checkId: "t",
            name: "unit",
            command: "bun test",
            passed: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            outputPreview: "",
            logPath: "checks/r1.log",
            ranAt: 100,
          },
        ],
      },
    });
    expect(draft.prBody).not.toContain("## 验证");

    // Web checkFixPrompt & reviewFixPrompt re-exports
    expect(isFailedCheckResult({ passed: false, skipped: true, cancelled: false })).toBe(false);
    expect(formatCheckFixPrompt([])).toBe("");
    const sampleFinding: ReviewFinding = { id: "F1", severity: "high", title: "Bug" };
    expect(formatReviewFixPrompt([sampleFinding])).toContain("F1");
  });

  test("[9cd17e8db, d78b5564c, ab0579046, c6aaa0dd9, 12d6e2b94, 205c2841e] markdownLinks, RepoFilePreview window, model picker/favorites, restricted storage resilience, desktopBridge & shortcuts", () => {
    // 1. Safe repo-relative candidate extraction & blocked href schemes
    fc.assert(
      fc.property(arbSafeRelPath, (rel) => {
        expect(
          extractRepoRelativeCandidate(
            { rawHref: rel, path: rel, isAbsolute: false },
            ["/repo"],
          ),
        ).toBe(rel);
        expect(
          extractRepoRelativeCandidate(
            { rawHref: `../${rel}`, path: `../${rel}`, isAbsolute: false },
            ["/repo"],
          ),
        ).toBeNull();
        expect(
          extractRepoRelativeCandidate(
            { rawHref: `/etc/${rel}`, path: `/etc/${rel}`, isAbsolute: true },
            ["/repo"],
          ),
        ).toBeNull();
        expect(classifyMarkdownHref("javascript:alert(1)").kind).toBe("blocked");
        expect(classifyMarkdownHref("data:text/html,<h1>x</h1>").kind).toBe("blocked");
      }),
      pbtParams(),
    );

    // 2. RepoFilePreview computeRepoFileWindow bounds & focus-line containment
    fc.assert(
      fc.property(
        fc.integer({ min: -5, max: 3000 }),
        fc.option(fc.integer({ min: 1, max: 3500 }), { nil: undefined }),
        fc.integer({ min: 50, max: 2000 }),
        (totalLines, targetLine, windowSize) => {
          const w = computeRepoFileWindow(totalLines, targetLine, undefined, windowSize);
          if (totalLines <= 0) {
            expect(w).toEqual({ start: 0, end: 0 });
            return;
          }
          expect(w.start).toBeGreaterThanOrEqual(0);
          expect(w.end).toBeLessThanOrEqual(totalLines);
          expect(w.start).toBeLessThanOrEqual(w.end);
          expect(w.end - w.start).toBeLessThanOrEqual(Math.min(totalLines, Math.max(windowSize, REPO_FILE_MAX_RENDERED_LINES)));
          if (targetLine !== undefined) {
            const clamped = Math.min(totalLines - 1, Math.max(0, targetLine - 1));
            expect(clamped).toBeGreaterThanOrEqual(w.start);
            expect(clamped).toBeLessThan(w.end);
          }
        },
      ),
      pbtParams(),
    );

    // 3. formatShortFileLabels disambiguates duplicate basenames & buildStepSummaryLine honors editedFilesCount
    fc.assert(
      fc.property(arbShortId, arbShortId, (d1, d2) => {
        fc.pre(d1 !== d2);
        const labels = formatShortFileLabels([`${d1}/index.ts`, `${d2}/index.ts`, `unique/other.ts`]);
        expect(labels).toEqual([`${d1}/index.ts`, `${d2}/index.ts`, "other.ts"]);
      }),
      pbtParams(),
    );
    expect(
      buildStepSummaryLine({
        readFiles: 0,
        editedFiles: ["a.ts"],
        editedFilesCount: 12,
        commandsRun: 0,
        commandsFailed: 0,
        totalTools: 12,
      }),
    ).toContain("12");

    // 4. Models picker, runner key round-trip, split favorites conservation & effort capability
    const harnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex",
        subscription: "sub",
        installed: true,
        executable: "codex",
        models: [
          { id: "gpt-5", label: "GPT-5", tier: "sota", source: "detected", supportedEfforts: ["low", "high"] },
          { id: "gpt-locked", label: "GPT Locked", tier: "fast", source: "detected", effortLocked: true, supportedEfforts: ["medium"] },
        ],
        defaultModel: "gpt-5",
        detectedAt: 100,
      },
    ];
    fc.assert(
      fc.property(arbShortId, arbShortId, (h, m) => {
        expect(parseRunnerKey(`${h}::${m}`)).toEqual({ harness: h, model: m });
        expect(parseRunnerKey(h)).toBeNull();
        expect(matchesModelQuery(`Codex ${m}`, "")).toBe(true);
        expect(matchesModelQuery(`Codex ${m}`, m.toUpperCase())).toBe(true);
        const opts = collectRoutingModelOptions(harnesses, `${h}::${m}`);
        expect(opts.some((o) => o.key === `${h}::${m}`)).toBe(true);
        expect(new Set(opts.map((o) => o.key)).size).toBe(opts.length);
        const split = splitFavoriteRunnerModelOptions(opts, new Set([`${h}::${m}`]));
        const grouped = split.groups.flatMap((g) => g.items);
        expect(split.favorites.length + grouped.length).toBe(opts.length);
      }),
      pbtParams(),
    );
    expect(getModelEffortCapability(harnesses, "codex", "gpt-locked").mode).toBe("locked");
    const gpt5Cap = getModelEffortCapability(harnesses, "codex", "gpt-5");
    expect(cycleReasoningEffort(cycleReasoningEffort(cycleReasoningEffort(undefined, gpt5Cap), gpt5Cap), gpt5Cap)).toBeUndefined();
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "codex",
        modelId: "gpt-5",
        currentEffort: "max",
      }),
    ).toBe("high");

    // 5. Throwing/restricted Storage NEVER crashes stores or theme/unread readers
    const throwingStorage = {
      length: 0,
      key: () => {
        throw new Error("SecurityError");
      },
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(() => readStoredTheme(throwingStorage)).not.toThrow();
    expect(() => persistTheme("dark", throwingStorage)).not.toThrow();
    expect(() => readTaskUnreadSnapshot(throwingStorage)).not.toThrow();
    expect(() => persistTaskUnreadSnapshot({ unread: {}, seenMessageCounts: {}, seenUpdatedAt: {} }, throwingStorage)).not.toThrow();
    const favStore = createModelFavoritesStore(throwingStorage);
    favStore.getState().toggleFavorite("codex::gpt-5");
    expect(favStore.getState().favorites).toContain("codex::gpt-5");
    favStore.getState().toggleFavorite("codex::gpt-5");
    expect(favStore.getState().favorites).not.toContain("codex::gpt-5");
    const lastModelStore = createLastModelStore(throwingStorage);
    expect(() => lastModelStore.getState().rememberModelEffort("codex::gpt-5", "high")).not.toThrow();
    expect(lastModelStore.getState().effortByModelKey["codex::gpt-5"]).toBe("high");
    expect(() => createLastBranchStore(throwingStorage)).not.toThrow();

    // Theme 3-cycle identity
    for (const mode of ["light", "dark", "system"] as const) {
      expect(getNextThemeMode(getNextThemeMode(getNextThemeMode(mode)))).toBe(mode);
      expect(["light", "dark"]).toContain(resolveTheme(mode, "dark"));
    }

    // Query scope isolation
    fc.assert(
      fc.property(arbShortId, arbShortId, arbShortId, arbShortId, (p1, p2, t1, t2) => {
        const match = matchesMangosteenQueryScope(qk.task(p1, t1), { projectId: p2, taskId: t2 });
        expect(match).toBe(p1 === p2 && t1 === t2);
      }),
      pbtParams(),
    );

    // 6. Desktop bridge SSH tunnel / fail-closed canOpenPathLocally & Cmd/Ctrl+K shortcut
    fc.assert(
      fc.property(
        fc.constantFrom("macos", "windows", "linux"),
        fc.boolean(),
        fc.constantFrom("local", "remote_ssh", "remote_lan"),
        (platform, usesSshTunnel, profileKind) => {
          const info = {
            platform,
            activeHubUrl: "http://127.0.0.1:4318",
            activeProfileKind: profileKind,
            activeProfileUsesSshTunnel: usesSshTunnel,
          } as never;
          if (usesSshTunnel || profileKind === "remote_ssh") {
            expect(isDesktopLocalHub(info)).toBe(false);
            expect(
              canOpenPathLocally({
                hubUrl: "http://127.0.0.1:4318",
                platform,
                nodeId: "local",
                path: "/tmp/file.ts",
                profileKind,
                usesSshTunnel,
              }),
            ).toBe(false);
          }
          expect(isLoopbackHubUrl("http://127.0.0.1:4318")).toBe(true);
          expect(isLoopbackHubUrl("not a url")).toBe(false);
          expect(formatDesktopShortcut("CommandOrControl+K", true)).not.toContain("CommandOrControl");
        },
      ),
      pbtParams(),
    );

    fc.assert(
      fc.property(
        fc.constantFrom("k", "K", "o", "Escape"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (key, metaKey, ctrlKey, shiftKey, altKey, isComposing) => {
          const expected = !isComposing && (metaKey || ctrlKey) && !shiftKey && !altKey && key.toLowerCase() === "k";
          expect(isGlobalSearchShortcut({ key, metaKey, ctrlKey, shiftKey, altKey, isComposing })).toBe(expected);
        },
      ),
      pbtParams(),
    );
  });

  test("[1fae3b2f6, bea83fc6b, 3d1c727dd, 6afd2f16f, 46b2b9725, 333ecf63f] planAutoOpen, planQuotes/draftStore, unread watermarks, optimisticStore, smoothCursor, turnRail & scroll anchor", () => {
    // 1. adoptPlanFallbackRun terminates on cycles; usePlanAutoOpenStore is one-shot & honors tombstones
    const cyclicRuns: PlanRunRecord[] = [
      { id: "r1", action: "plan", status: "failed", parentRunId: "r2", endedAt: 100 },
      { id: "r2", action: "plan", status: "succeeded", parentRunId: "r1", endedAt: 200 },
    ];
    const adopted = adoptPlanFallbackRun({ taskKey: "p::t", runId: "r1", baselinePlanMarkdown: null }, cyclicRuns);
    expect(adopted?.taskKey).toBe("p::t");
    expect(
      evaluatePlanAutoOpen({
        taskKey: "p::t",
        pending: { taskKey: "p::t", runId: "r2", baselinePlanMarkdown: "# Same" },
        registeredPlanRun: null,
        runningPlanRunId: null,
        planMarkdown: "# Same",
        preRunPlanMarkdown: "# Same",
        alreadyOpenedPlanMarkdown: null,
        runFinished: true,
        runStatus: "succeeded",
        consumedRunIds: new Set(),
      }).open,
    ).toBe(false);

    usePlanAutoOpenStore.getState().markPlanRunConsumed("p::t", "r-done");
    usePlanAutoOpenStore.getState().registerPlanRun({ taskKey: "p::t", runId: "r-done", baselinePlanMarkdown: null });
    expect(usePlanAutoOpenStore.getState().takePlanRun("p::t")).toBeNull();
    expect(isPlanDispatchIntent({ mode: "plan", text: "/review check this" })).toBe(false);
    expect(togglePlanCommandPrefix(togglePlanCommandPrefix("design auth"))).toBe("design auth");

    // 2. Plan quotes Unicode code-point quota + draftStore clearAfterSend preserves in-flight edits
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9 🚀中]{1,30}$/), { minLength: 1, maxLength: 8 }),
        (candidates) => {
          const key = "p::t";
          useDraftStore.setState({ draftsByKey: {} });
          for (const c of candidates) {
            useDraftStore.getState().addPlanQuote(key, c);
          }
          const quotes = useDraftStore.getState().draftsByKey[key]?.planQuotes ?? [];
          expect(quotes.length).toBeLessThanOrEqual(PLAN_QUOTE_MAX_COUNT);
          expect(new Set(quotes.map((q) => q.text)).size).toBe(quotes.length);
          const totalCp = quotes.reduce((s, q) => s + planQuoteCodePointLength(q.text), 0);
          expect(totalCp).toBeLessThanOrEqual(PLAN_QUOTE_MAX_TOTAL);
          for (const q of quotes) {
            expect(planQuoteCodePointLength(q.text)).toBeLessThanOrEqual(PLAN_QUOTE_MAX_PER_QUOTE);
          }
          if (quotes.length > 0) {
            const ser = serializePlanQuotes("my comment", quotes);
            expect(ser).toContain("my comment");
          }
        },
      ),
      pbtParams(),
    );
    expect(validatePlanQuote([], "🚀".repeat(PLAN_QUOTE_MAX_PER_QUOTE)).ok).toBe(true);
    expect(validatePlanQuote([], "🚀".repeat(PLAN_QUOTE_MAX_PER_QUOTE + 1)).ok).toBe(false);
    expect(getIncompatibleSlashCommand("/review now")).toBe("review");
    expect(getIncompatibleSlashCommand("/plan now")).toBeNull();

    useDraftStore.getState().patchDraft("k1", { text: "sent" });
    const snap = {
      text: "sent",
      attachmentIds: [] as string[],
      mentions: EMPTY_DRAFT.mentions,
      planQuoteIds: [] as string[],
      skillName: null,
    };
    useDraftStore.getState().patchDraft("k1", { text: "typed while in flight" });
    useDraftStore.getState().clearAfterSend("k1", snap);
    expect(useDraftStore.getState().draftsByKey["k1"]?.text).toBe("typed while in flight");

    // 3. Task unread watermarks monotonic & bounded <= 500; indicator precedence
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            updatedAt: fc.integer({ min: 1_000, max: 50_000 }),
            messageCount: fc.integer({ min: 0, max: 20 }),
            status: fc.constantFrom("open" as const, "closed" as const),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (snapshots) => {
          let state = { unread: {} as Record<string, true>, seenMessageCounts: {} as Record<string, number>, seenUpdatedAt: {} as Record<string, number> };
          let prevWatermark = 0;
          for (const s of snapshots) {
            state = reconcileTaskListUnread(state, {
              projectId: "p1",
              tasks: [{ id: "task-1", status: s.status, messageCount: s.messageCount, updatedAt: s.updatedAt }],
              activeTaskKey: null,
              isDocumentVisible: true,
            });
            const curWm = state.seenUpdatedAt["p1::task-1"] ?? 0;
            expect(curWm).toBeGreaterThanOrEqual(prevWatermark);
            prevWatermark = curWm;
            if (s.status === "closed") {
              expect(state.unread["p1::task-1"]).toBeUndefined();
            }
          }
          state = applyTaskUnread(state, "p1::task-1");
          state = applyTaskRead(state, "p1::task-1", 5, prevWatermark + 100);
          expect(state.unread["p1::task-1"]).toBeUndefined();
          expect(state.seenUpdatedAt["p1::task-1"]).toBeGreaterThanOrEqual(prevWatermark + 100);
        },
      ),
      pbtParams(),
    );
    expect(
      resolveTaskIndicator(
        { status: "closed", derivedStatus: "closed", attentionReason: null, isRunning: true, waitingElicitationCount: 2 },
        { isUnread: true },
      ).tone,
    ).toBe("closed");
    expect(shouldMarkRunEndedUnread({ action: "summarize", status: "succeeded", isActivelyViewing: false })).toBe(false);

    // 4. Optimistic 1-to-1 dedup, monotonic applyAuthoritativeTaskDetail, mergeFeedItems, surrogate-safe advanceSmoothCursor
    const opt1 = {
      tempId: "t1",
      projectId: "p1",
      taskId: "task-abc123",
      text: "ok",
      mode: "auto" as const,
      dispatch: "send" as const,
      sentAt: 2000,
      baselineLastMessageId: "m0",
    };
    const opt2 = {
      tempId: "t2",
      projectId: "p1",
      taskId: "task-abc123",
      text: "ok",
      mode: "auto" as const,
      dispatch: "send" as const,
      sentAt: 2001,
      baselineLastMessageId: "m0",
    };
    const persisted: TaskMessage[] = [
      { id: "m0", role: "user", at: 1000, text: "ok" },
      { id: "m1", role: "user", at: 2005, text: "ok" },
    ];
    // m0 is at baseline so never matches; m1 confirms AT MOST ONE of {opt1, opt2}
    expect(filterUnconfirmedOptimisticMessages([opt1, opt2], persisted).length).toBe(1);
    expect(filterUnconfirmedOptimisticQueued([], [])).toEqual([]);

    // Monotonic revision cache in applyAuthoritativeTaskDetail
    expect(applyAuthoritativeTaskDetail("p1", makeTaskDetail({ revision: 5 }))).toBe(true);
    expect(applyAuthoritativeTaskDetail("p1", makeTaskDetail({ revision: 3 }))).toBe(false);

    // mergeFeedItems puts visibleActiveRun last
    const mergedFeed = mergeFeedItems({
      messages: persisted,
      optimisticMessages: [opt2],
      visibleSettledRuns: [],
      visibleActiveRun: makeLiveRun("r-act", "p1", "task-abc123", "turn", 3000),
    });
    expect(mergedFeed.at(-1)?.kind).toBe("active");

    // advanceSmoothCursor strictly progresses, terminates, and NEVER cuts a UTF-16 surrogate pair in half
    const arbEmojiMarkdown = fc
      .array(fc.constantFrom("a", "b", "中", "🚀", "🧪", "```", "\n", " "), { minLength: 1, maxLength: 60 })
      .map((a) => a.join(""));
    fc.assert(
      fc.property(arbEmojiMarkdown, (target) => {
        let cur = "";
        let steps = 0;
        while (cur !== target && steps < target.length + 5) {
          const next = advanceSmoothCursor(cur, target);
          expect(next.length).toBeGreaterThan(cur.length);
          expect(target.startsWith(next)).toBe(true);
          const lastCode = next.charCodeAt(next.length - 1);
          // Never ends on an unpaired high surrogate!
          expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
          cur = next;
          steps += 1;
        }
        expect(cur).toBe(target);
      }),
      pbtParams({ numRuns: 80 }),
    );

    // 5. TurnRail & Turn-Top scroll anchor layout monotonicity
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 5000 }),
        fc.integer({ min: 20, max: 1200 }),
        fc.integer({ min: 200, max: 1200 }),
        fc.integer({ min: 100, max: 6000 }),
        fc.integer({ min: 0, max: 2000 }),
        (userTop, userHeight, viewportHeight, baseHeight, growth) => {
          const lay1 = computeTurnTopAnchorLayout({
            userTop,
            userHeight,
            viewportHeight,
            realContentHeight: baseHeight,
          });
          const lay2 = computeTurnTopAnchorLayout({
            userTop,
            userHeight,
            viewportHeight,
            realContentHeight: baseHeight + growth,
          });
          expect(lay1.targetTop).toBeGreaterThanOrEqual(0);
          expect(lay1.spacerHeight).toBeGreaterThanOrEqual(0);
          if (lay1.targetTop > 0) {
            expect(baseHeight + lay1.spacerHeight).toBeGreaterThanOrEqual(lay1.targetTop + viewportHeight);
          }
          // Growing response content monotonically shrinks (or keeps) spacer height
          expect(lay2.spacerHeight).toBeLessThanOrEqual(lay1.spacerHeight);

          const clamped = clampPopoverTop(userTop, 160, viewportHeight, 8);
          expect(clamped).toBeGreaterThanOrEqual(8);
        },
      ),
      pbtParams(),
    );
    expect(buildTurnRailItems(persisted).length).toBe(2);
    expect(resolveActiveTurnIndex({ scrollTop: 0, scrollHeight: 1000, clientHeight: 500, viewportTop: 0, itemTops: [10, 400] })).toBe(0);
  });

  test("[0e0e87e98] zero-trust HTML sandbox CSP/escaping, Chart.js TSV formula-injection defense, DecisionSpec, unclosed fence detection & LRU cache", () => {
    // 1. HTML sandbox strips attacker meta CSP/refresh/base, enforces strict CSP & sandbox="allow-scripts", escapes </script>
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_-]{4,20}$/),
        fc.constantFrom("light" as const, "dark" as const),
        fc.string({ maxLength: 80 }),
        (token, theme, payload) => {
          const hostileHtml = `<head><meta http-equiv="Content-Security-Policy" content="default-src *"><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example"></head><body>${payload}</script><!--</body>`;
          const inner = buildSandboxedHtmlDoc(hostileHtml, { token, theme });
          expect(inner).toContain(SANDBOX_HTML_CSP);
          expect(inner).not.toContain("https://evil.example");
          const shell = buildSandboxedShellDoc(hostileHtml, { token, theme });
          expect(shell).toContain(SANDBOX_OUTER_SHELL_CSP);
          expect(shell).toContain('sandbox="allow-scripts"');
          expect(shell).not.toContain("allow-same-origin");
          expect(shell).not.toContain("allow-top-navigation");

          // Bridge message rejects wrong token and clamps resize height
          expect(parseSandboxBridgeMessage({ type: "mgs:resize", token: `${token}-wrong`, height: 300 }, token)).toBeNull();
          const resized = parseSandboxBridgeMessage({ type: "mgs:resize", token, height: 99999 }, token);
          expect(resized?.type).toBe("mgs:resize");
          if (resized?.type === "mgs:resize") {
            expect(resized.height).toBeLessThanOrEqual(SANDBOX_MAX_HEIGHT);
            expect(resized.height).toBeGreaterThanOrEqual(SANDBOX_MIN_HEIGHT);
          }
          const drafted = parseSandboxBridgeMessage(
            { type: "mgs:suggest_draft", token, text: "x".repeat(MAX_SANDBOX_DRAFT_CHARS + 500) },
            token,
          );
          if (drafted?.type === "mgs:suggest_draft") {
            expect(drafted.text.length).toBeLessThanOrEqual(MAX_SANDBOX_DRAFT_CHARS);
          }
          const errored = parseSandboxBridgeMessage(
            { type: "mgs:error", token, message: "e".repeat(MAX_SANDBOX_ERROR_CHARS + 200) },
            token,
          );
          if (errored?.type === "mgs:error") {
            expect(errored.message.length).toBeLessThanOrEqual(MAX_SANDBOX_ERROR_CHARS);
          }
        },
      ),
      pbtParams(),
    );

    // 2. Chart.js spec parser & TSV spreadsheet formula-injection neutralization
    fc.assert(
      fc.property(
        fc.constantFrom("=", "+", "-", "@"),
        fc.stringMatching(/^[A-Za-z0-9()'!]{1,20}$/),
        (formulaLead, rest) => {
          const spec = parseChartSpec(
            JSON.stringify({
              type: "bar",
              labels: [`${formulaLead}${rest}`, "safe"],
              datasets: [{ label: `${formulaLead}SUM(A1:A2)`, data: [10, 20] }],
            }),
          );
          expect(spec).not.toBeNull();
          const tsv = formatChartAsTsv(spec!);
          for (const line of tsv.split("\n")) {
            for (const cell of line.split("\t")) {
              if (cell.includes(rest) || cell.includes("SUM")) {
                expect(cell.startsWith("'")).toBe(true);
              }
            }
          }
        },
      ),
      pbtParams(),
    );

    // 3. DecisionSpec enforces unique IDs and caps pros/cons/metrics <= 6
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 6 }), (n) => {
        const raw = JSON.stringify({
          title: "Compare",
          items: Array.from({ length: n }, (_, i) => ({
            id: "dup-id",
            title: `Opt ${i}`,
            pros: Array.from({ length: 10 }, (_, j) => `pro-${j}`),
            cons: Array.from({ length: 10 }, (_, j) => `con-${j}`),
          })),
        });
        const parsed = parseDecisionSpec(raw);
        expect(parsed).not.toBeNull();
        expect(new Set(parsed!.items.map((x) => x.id)).size).toBe(parsed!.items.length);
        for (const item of parsed!.items) {
          expect(item.pros.length).toBeLessThanOrEqual(6);
          expect(item.cons.length).toBeLessThanOrEqual(6);
        }
      }),
      pbtParams({ numRuns: 20 }),
    );

    // 4. Unclosed fence detection round-trip & splitMarkdownBlocks parity & MindMap depth
    fc.assert(
      fc.property(
        fc.constantFrom("`", "~"),
        fc.integer({ min: 3, max: 6 }),
        fc.stringMatching(/^[a-z]{1,8}$/),
        fc.stringMatching(/^[a-z0-9 ]{1,30}$/),
        (char, len, lang, body) => {
          const fence = char.repeat(len);
          const unclosed = `Intro\n\n${fence}${lang}\n${body}`;
          expect(detectTrailingUnclosedFence(unclosed)).not.toBeNull();
          const closed = `${unclosed}\n${fence}`;
          expect(detectTrailingUnclosedFence(closed)).toBeNull();
          const withMeta = splitMarkdownBlocksWithMeta(closed);
          expect(withMeta.map((s) => s.content)).toEqual(splitMarkdownBlocks(closed));
          expect(withMeta.every((s) => s.unclosedFence === undefined)).toBe(true);
        },
      ),
      pbtParams(),
    );

    const mind = parseMindMapTree("mindmap\n  root\n    child1\n      leaf1\n    child2");
    expect(mind?.depth).toBe(0);

    // 5. Block-state LRU cache bounds at 240 and refreshes recency on get
    clearMarkdownBlockStateCache();
    setMarkdownBlockState("hot-key", { v: 1 });
    for (let i = 0; i < 239; i++) {
      setMarkdownBlockState(`k-${i}`, { v: i });
    }
    expect(getMarkdownBlockState<{ v: number }>("hot-key")?.v).toBe(1);
    setMarkdownBlockState("k-evict-trigger", { v: 999 });
    // hot-key was touched so it survived, while oldest untouched k-0 was evicted
    expect(getMarkdownBlockState<{ v: number }>("hot-key")?.v).toBe(1);
    expect(getMarkdownBlockState("k-0")).toBeUndefined();
  });
});
