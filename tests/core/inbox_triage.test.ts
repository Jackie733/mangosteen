import { describe, expect, test } from "bun:test";
import {
  ATTENTION_PRIORITY,
  collectInboxTasks,
  compareInboxTaskItems,
  isAttentionStatus,
  type InboxSourceStateInput,
} from "../../src/core/inbox_triage.ts";
import {
  ATTENTION_PRIORITY as WEB_ATTENTION_PRIORITY,
  collectInboxTasks as webCollectInboxTasks,
  compareInboxTaskItems as webCompareInboxTaskItems,
  isAttentionStatus as webIsAttentionStatus,
} from "../../src/web/lib/inbox.ts";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  type TaskSummary,
} from "../../src/core/types.ts";

import type { HubStateResponse, LiveRunInfo } from "../../src/web/api.ts";

function makeTask(
  id: string,
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id,
    title: overrides.title ?? id,
    status: overrides.status ?? "open",
    mode: overrides.mode ?? "auto",
    tier: overrides.tier ?? "standard",
    branch: overrides.branch ?? null,
    baseBranch: overrides.baseBranch ?? "main",
    worktreePath: overrides.worktreePath ?? null,
    hasPlan: overrides.hasPlan ?? false,
    messageCount: overrides.messageCount ?? 1,
    queuedCount: overrides.queuedCount ?? 0,
    checksAllPassed: overrides.checksAllPassed ?? null,
    reviewVerdict: overrides.reviewVerdict ?? null,
    hasDelivery: overrides.hasDelivery ?? false,
    attentionReason: overrides.attentionReason ?? null,
    diffStats: overrides.diffStats ?? { filesChanged: 0, additions: 0, deletions: 0 },
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    derivedStatus: overrides.derivedStatus ?? "idle",
    isRunning: overrides.isRunning ?? false,
    waitingElicitationCount: overrides.waitingElicitationCount ?? 0,
    ...overrides,
  };
}

describe("inbox_triage", () => {
  test("returns empty snapshot when hub state is undefined or null", () => {
    expect(collectInboxTasks(undefined)).toEqual({
      attention: [],
      running: [],
      allActive: [],
      attentionCount: 0,
      runningCount: 0,
    });
    expect(collectInboxTasks(null)).toEqual({
      attention: [],
      running: [],
      allActive: [],
      attentionCount: 0,
      runningCount: 0,
    });
  });

  test("classifies attention statuses and preserves exact priority ordering + updatedAt descending", () => {
    expect(isAttentionStatus("needs_attention")).toBe(true);
    expect(isAttentionStatus("checks_failed")).toBe(true);
    expect(isAttentionStatus("review_concern")).toBe(true);
    expect(isAttentionStatus("ready_to_deliver")).toBe(true);
    expect(isAttentionStatus("running")).toBe(false);
    expect(isAttentionStatus("idle")).toBe(false);
    expect(isAttentionStatus("closed")).toBe(false);

    expect(ATTENTION_PRIORITY.needs_attention).toBeLessThan(ATTENTION_PRIORITY.checks_failed);
    expect(ATTENTION_PRIORITY.checks_failed).toBeLessThan(ATTENTION_PRIORITY.review_concern);
    expect(ATTENTION_PRIORITY.review_concern).toBeLessThan(ATTENTION_PRIORITY.ready_to_deliver);
    expect(ATTENTION_PRIORITY.ready_to_deliver).toBeLessThan(ATTENTION_PRIORITY.running);

    const state: InboxSourceStateInput = {
      generalWorkspace: {
        id: GENERAL_WORKSPACE_ID,
        name: GENERAL_WORKSPACE_NAME,
        openTasks: [
          makeTask("task-gen-run", { derivedStatus: "running", isRunning: true, updatedAt: 500 }),
          makeTask("task-gen-idle", { derivedStatus: "idle", updatedAt: 999 }),
          makeTask("task-gen-closed", { status: "closed", derivedStatus: "needs_attention", updatedAt: 9999 }),
        ],
      },
      projects: [
        {
          id: "proj-a",
          name: "Project A",
          nodeId: "local",
          nodeName: "Local",
          openTasks: [
            makeTask("task-ready-new", { derivedStatus: "ready_to_deliver", updatedAt: 300 }),
            makeTask("task-ready-old", { derivedStatus: "ready_to_deliver", updatedAt: 100 }),
            makeTask("task-review", { derivedStatus: "review_concern", updatedAt: 50 }),
            makeTask("task-checks", { derivedStatus: "checks_failed", updatedAt: 10 }),
            makeTask("task-attn", { derivedStatus: "needs_attention", updatedAt: 5 }),
            makeTask("task-run-fast", { derivedStatus: "running", isRunning: true, updatedAt: 900 }),
          ],
        },
      ],
    };

    const result = collectInboxTasks(state);
    expect(result.attention.map((i) => i.task.id)).toEqual([
      "task-attn",
      "task-checks",
      "task-review",
      "task-ready-new",
      "task-ready-old",
    ]);
    expect(result.running.map((i) => i.task.id)).toEqual(["task-run-fast", "task-gen-run"]);
    expect(result.allActive.map((i) => i.task.id)).toEqual([
      "task-attn",
      "task-checks",
      "task-review",
      "task-ready-new",
      "task-ready-old",
      "task-run-fast",
      "task-gen-run",
    ]);
    expect(result.attentionCount).toBe(5);
    expect(result.runningCount).toBe(2);
    expect(result.running[1]?.isGeneral).toBe(true);
    expect(result.running[1]?.projectId).toBe(GENERAL_WORKSPACE_ID);
  });

  test("overlays live runs and pending elicitations without leaking across different projects", () => {
    const state: InboxSourceStateInput = {
      projects: [
        {
          id: "proj-1",
          name: "Project 1",
          openTasks: [
            makeTask("task-same", { derivedStatus: "idle", updatedAt: 200 }),
            makeTask("task-run-1", { derivedStatus: "idle", updatedAt: 150 }),
          ],
        },
        {
          id: "proj-2",
          name: "Project 2",
          openTasks: [makeTask("task-same", { derivedStatus: "idle", updatedAt: 200 })],
        },
      ],
      activeRuns: [{ status: "running", projectId: "proj-1", taskId: "task-run-1" }],
      pendingElicitations: [],
    };

    const snapshot = collectInboxTasks(
      state,
      { "r-live": { status: "running", projectId: "proj-1", taskId: "task-same" } },
      [{ projectId: "proj-1", taskId: "task-same" }],
    );

    // proj-1/task-same has BOTH live elicitation + live run => elevated to needs_attention with isRunning=true.
    expect(snapshot.attention).toHaveLength(1);
    expect(snapshot.attention[0]?.projectId).toBe("proj-1");
    expect(snapshot.attention[0]?.task.id).toBe("task-same");
    expect(snapshot.attention[0]?.derivedStatus).toBe("needs_attention");
    expect(snapshot.attention[0]?.isRunning).toBe(true);

    // proj-2/task-same must NOT be contaminated by proj-1's live run/elicitation.
    expect(snapshot.running.map((i) => `${i.projectId}/${i.task.id}`)).toEqual(["proj-1/task-run-1"]);
  });

  test("breaks ties deterministically by (nodeId, projectId, taskId) regardless of input order", () => {
    const sameTs = 5_000;
    const stateForward: InboxSourceStateInput = {
      projects: [
        {
          id: "proj-b",
          name: "B",
          nodeId: "wsl",
          openTasks: [
            makeTask("task-2", { derivedStatus: "checks_failed", updatedAt: sameTs }),
            makeTask("task-1", { derivedStatus: "checks_failed", updatedAt: sameTs }),
          ],
        },
        {
          id: "proj-a",
          name: "A",
          nodeId: "local",
          openTasks: [makeTask("task-9", { derivedStatus: "checks_failed", updatedAt: sameTs })],
        },
        {
          id: "proj-a",
          name: "A on wsl",
          nodeId: "wsl",
          openTasks: [makeTask("task-3", { derivedStatus: "checks_failed", updatedAt: sameTs })],
        },
      ],
    };

    // Reverse project & task input order
    const stateReversed: InboxSourceStateInput = {
      projects: [...stateForward.projects].reverse().map((p) => ({
        ...p,
        openTasks: [...(p.openTasks ?? [])].reverse(),
      })),
    };

    // Note: proj-a appears twice with same id in stateForward (deduped by projectId::taskId, different taskIds so both kept).
    const orderA = collectInboxTasks(stateForward).attention.map((i) => `${i.nodeId ?? ""}:${i.projectId}:${i.task.id}`);
    const orderB = collectInboxTasks(stateReversed).attention.map((i) => `${i.nodeId ?? ""}:${i.projectId}:${i.task.id}`);

    expect(orderA).toEqual([
      "local:proj-a:task-9",
      "wsl:proj-a:task-3",
      "wsl:proj-b:task-1",
      "wsl:proj-b:task-2",
    ]);
    expect(orderB).toEqual(orderA);

    // Direct comparator tie-breaker check for running items too.
    const r1 = {
      projectId: "demo",
      projectName: "demo",
      nodeId: "local",
      isGeneral: false,
      task: makeTask("task-a", { derivedStatus: "running", updatedAt: sameTs }),
      derivedStatus: "running" as const,
      isRunning: true,
    };
    const r2 = {
      projectId: "demo",
      projectName: "demo",
      nodeId: "local",
      isGeneral: false,
      task: makeTask("task-b", { derivedStatus: "running", updatedAt: sameTs }),
      derivedStatus: "running" as const,
      isRunning: true,
    };
    expect(compareInboxTaskItems(r1, r2)).toBeLessThan(0);
    expect(compareInboxTaskItems(r2, r1)).toBeGreaterThan(0);
    expect(compareInboxTaskItems(r1, r1)).toBe(0);
  });

  test("is structurally compatible with web HubStateResponse and LiveRunInfo", () => {
    const webState: HubStateResponse = {
      hubMode: true,
      activeProjectId: "demo",
      generalWorkspace: null,
      projects: [
        {
          id: "demo",
          name: "Demo",
          root: "/tmp/demo",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          openTasks: [makeTask("task-1", { derivedStatus: "idle", updatedAt: 42 })],
        },
      ],
      harnesses: [],
      outputLanguage: "zh-CN",
      activeRuns: [],
      pendingElicitations: [],
      cooldownCount: 0,
    };
    const liveRuns: Record<string, LiveRunInfo> = {
      "run-1": {
        id: "run-1",
        taskId: "task-1",
        root: "/tmp/demo",
        projectId: "demo",
        action: "chat",
        harness: "codex",
        model: "gpt-5",
        status: "running",
        startedAt: 10,
        endedAt: null,
        exitCode: null,
        durationMs: 100,
        waitingElicitationCount: 0,
      },
    };
    const snap = collectInboxTasks(webState, liveRuns, []);
    expect(snap.runningCount).toBe(1);
    expect(snap.running[0]?.task.id).toBe("task-1");

    // Web facade (`src/web/lib/inbox.ts`) MUST share the exact single implementation from `src/core/inbox_triage.ts`.
    expect(webCollectInboxTasks).toBe(collectInboxTasks);
    expect(webIsAttentionStatus).toBe(isAttentionStatus);
    expect(webCompareInboxTaskItems).toBe(compareInboxTaskItems);
    expect(WEB_ATTENTION_PRIORITY).toBe(ATTENTION_PRIORITY);
    expect(webCollectInboxTasks(webState, liveRuns, [])).toEqual(snap);
  });
});
