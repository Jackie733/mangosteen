import { keepPreviousData, MutationCache, QueryCache, QueryClient, useQuery } from "@tanstack/react-query";
import { api, type HubAttentionResponse, type HubStateResponse, type LiveRunInfo, type TaskDetailResponse } from "./api.ts";
import { ApiError } from "./api_error.ts";
import { gatewayAuthRequired, isGatewayAuthResponse, reloadForGatewayAuth } from "./lib/gatewayAuth.ts";
import {
  getRuntimeFetchCredentials,
  getRuntimeRequestHeaders,
  getRuntimeTransport,
  resolveApiUrl,
  resolveNextRuntimeTransport,
  resolveWsUrl,
  setRuntimeTransport,
  subscribeRuntimeTransport,
  type RuntimeTransportConfig,
} from "./lib/runtimeTransport.ts";
import {
  buildAttentionNotification,
  buildElicitationNotification,
  buildRunEndedNotification,
  deliverDesktopNotification,
} from "./lib/desktopNotifications.ts";
import { shouldMarkRunEndedUnread } from "./lib/taskStatusIndicator.ts";
import { useLastBranchStore } from "./stores/lastBranchStore.ts";
import { useLastModelStore } from "./stores/lastModelStore.ts";
import { useModelFavoritesStore } from "./stores/modelFavoritesStore.ts";
import { normalizeRuntimeStorageId } from "./stores/storageHelpers.ts";
import { pipelinePhaseKey, useStreamStore } from "./stores/streamStore.ts";
import { useUiStore } from "./stores/uiStore.ts";
import {
  GENERAL_WORKSPACE_ID,
  type AgentAction,
  type PendingElicitationItem,
  type RunToolCategory,
  type RunTraceEvent,
  type TaskDetail,
  type TaskDiffStats,
  type TaskInteractionMode,
  type TaskSummary,
} from "../core/types.ts";

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.queryKey[0] !== "auth" && gatewayAuthRequired(error)) reloadForGatewayAuth();
    },
  }),
  mutationCache: new MutationCache({
    onError: (error) => {
      if (gatewayAuthRequired(error)) reloadForGatewayAuth();
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) => !gatewayAuthRequired(error) && count < 1,
      refetchOnWindowFocus: false,
    },
  },
});

export const qk = {
  auth: ["auth"] as const,
  hub: ["hub"] as const,
  feishu: ["hub", "feishu"] as const,
  hubMcp: (nodeId?: string) => ["hub", "mcp", nodeId ?? "local"] as const,
  hubAttention: ["hubAttention"] as const,
  project: (projectId: string | null) => ["project", projectId ?? "__local__"] as const,
  projectMcp: (projectId: string | null) => ["projectMcp", projectId ?? "__local__"] as const,
  projectBranches: (projectId: string | null) => ["projectBranches", projectId ?? "__local__"] as const,
  tasks: (projectId: string | null, scope: string, q: string) => ["tasks", projectId ?? "__local__", scope, q] as const,
  task: (projectId: string | null, taskId: string | null) => ["task", projectId ?? "__local__", taskId ?? "__none__"] as const,
  taskDiff: (projectId: string | null, taskId: string | null) => ["taskDiff", projectId ?? "__local__", taskId ?? "__none__"] as const,
  taskFiles: (projectId: string | null, taskId: string | null, q: string) => ["taskFiles", projectId ?? "__local__", taskId ?? "__none__", q] as const,
  scratchFiles: (projectId: string | null, taskId: string | null) => ["scratchFiles", projectId ?? "__local__", taskId ?? "__none__"] as const,
  scratchFilePreview: (projectId: string | null, taskId: string | null, relPath: string | null) =>
    ["scratchFilePreview", projectId ?? "__local__", taskId ?? "__none__", relPath ?? ""] as const,
  repoFile: (projectId: string | null, taskId: string | null, relPath: string | null) =>
    ["repoFile", projectId ?? "__local__", taskId ?? "__none__", relPath ?? ""] as const,
  taskContextPreview: (
    projectId: string | null,
    taskId: string | null,
    revision: number,
    targetKey: string,
    mode: TaskInteractionMode,
  ) => ["taskContextPreview", projectId ?? "__local__", taskId ?? "__none__", revision, targetKey, mode] as const,
  runContext: (projectId: string | null, taskId: string | null, runId: string | null) =>
    ["runContext", projectId ?? "__local__", taskId ?? "__none__", runId ?? ""] as const,
  worktreeOverlaps: (projectId: string | null) => ["worktreeOverlaps", projectId ?? "__local__"] as const,
};

export function useAuthQuery() {
  return useQuery({
    queryKey: qk.auth,
    queryFn: ({ signal }) => api.authStatus(signal),
    retry: false,
    refetchOnReconnect: false,
  });
}

export function useFeishuSettingsQuery(enabled = true) {
  return useQuery({ queryKey: qk.feishu, enabled, queryFn: () => api.feishuSettings() });
}

/**
 * Pre-populates cold per-project open task list caches from `/api/hub/state`
 * using stale-while-revalidate (`updatedAt: 0`) so the sidebar renders
 * immediately on page load/refresh without vertical layout shifts while still
 * silently revalidating against fresh `/api/tasks` responses in the background.
 * Existing cache entries are never overwritten so fresher client mutations
 * cannot be rolled back by the short-lived server snapshot TTL.
 */
export function seedHubOpenTasksCache(data: HubStateResponse, client: QueryClient = queryClient): void {
  if (!data.hubMode) return;
  if (data.generalWorkspace && Array.isArray(data.generalWorkspace.openTasks)) {
    const key = qk.tasks(GENERAL_WORKSPACE_ID, "open", "");
    if (client.getQueryData(key) === undefined) {
      client.setQueryData<{ items: TaskSummary[] }>(key, { items: data.generalWorkspace.openTasks }, { updatedAt: 0 });
    }
  }
  for (const proj of data.projects) {
    if (proj.nodeOnline === false || !Array.isArray(proj.openTasks)) continue;
    const key = qk.tasks(proj.id, "open", "");
    if (client.getQueryData(key) === undefined) {
      client.setQueryData<{ items: TaskSummary[] }>(key, { items: proj.openTasks }, { updatedAt: 0 });
    }
  }
}

export function syncRuntimeStorageScope(runtimeId: string | null | undefined): void {
  const normalized = normalizeRuntimeStorageId(runtimeId);
  useLastModelStore.getState().setRuntimeId(normalized);
  useLastBranchStore.getState().setRuntimeId(normalized);
  useModelFavoritesStore.getState().setRuntimeId(normalized);
  useUiStore.getState().setRuntimeId(normalized);
}

export interface SwitchRuntimeTransportOptions {
  projectId?: string | null;
  taskId?: string | null;
}

/**
 * Switches the active runtime transport target (e.g. changing active device/profile
 * or bridge generation in unified desktop mode). Clears cached queries and live stream
 * buffers before activating the new transport so zero state from Device A can leak
 * into Device B.
 */
export function switchActiveRuntimeTransport(
  next: Partial<RuntimeTransportConfig> | null,
  options?: SwitchRuntimeTransportOptions,
): Readonly<RuntimeTransportConfig> {
  const prev = getRuntimeTransport();
  const target = resolveNextRuntimeTransport(prev, next);
  const transportChanged =
    prev.apiBaseUrl !== target.apiBaseUrl ||
    prev.profileId !== target.profileId ||
    prev.generation !== target.generation ||
    prev.scopeLocal !== target.scopeLocal;

  if (!transportChanged) {
    if (prev.runtimeId !== target.runtimeId) {
      const applied = setRuntimeTransport(next);
      syncRuntimeStorageScope(applied.runtimeId);
      return applied;
    }
    return prev;
  }

  void queryClient.cancelQueries();
  queryClient.clear();
  useStreamStore.getState().resetAll();

  const endpointChanged = prev.apiBaseUrl !== target.apiBaseUrl || prev.profileId !== target.profileId;
  const normalizedNext: Partial<RuntimeTransportConfig> | null =
    next === null
      ? null
      : {
          ...next,
          ...(next.runtimeId === undefined && endpointChanged ? { runtimeId: null } : {}),
        };
  const applied = setRuntimeTransport(normalizedNext);
  syncRuntimeStorageScope(applied.runtimeId);
  useUiStore
    .getState()
    .selectTask(options?.taskId ?? null, options?.projectId ?? null, { history: "none" });
  return applied;
}

export function useHubStateQuery(enabled = true) {
  return useQuery({
    queryKey: qk.hub,
    enabled,
    queryFn: async () => {
      const startedAt = Date.now();
      const data = await api.hubState(false);
      syncRuntimeStorageScope(data.runtimeId);
      seedHubOpenTasksCache(data);
      useStreamStore.getState().syncSnapshot({
        runs: data.activeRuns,
        elicitations: data.pendingElicitations,
        snapshotAt: startedAt,
      });
      return data;
    },
  });
}

export function useProjectQuery(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.project(projectId),
    enabled,
    queryFn: async () => {
      const startedAt = Date.now();
      const data = await api.getProject(projectId);
      const taggedRuns = projectId
        ? data.activeRuns.map((r) => (r.projectId ? r : { ...r, projectId }))
        : data.activeRuns;
      const taggedElicitations = projectId
        ? data.pendingElicitations.map((e) => (e.projectId ? e : { ...e, projectId }))
        : data.pendingElicitations;
      useStreamStore.getState().syncSnapshot({
        runs: taggedRuns,
        elicitations: taggedElicitations,
        snapshotAt: startedAt,
        scopeProjectId: projectId ?? undefined,
      });
      return data;
    },
  });
}

export function useTasksQuery(projectId: string | null, scope: "open" | "closed" | "all", q: string, enabled = true) {
  return useQuery({
    queryKey: qk.tasks(projectId, scope, q),
    enabled,
    queryFn: () => api.listTasks(projectId, scope, q),
  });
}

export function useWorktreeOverlapsQuery(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.worktreeOverlaps(projectId),
    enabled,
    staleTime: 5_000,
    queryFn: () => api.getWorktreeOverlaps(projectId),
  });
}

export function useProjectBranchesQuery(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.projectBranches(projectId),
    enabled,
    staleTime: 5_000,
    queryFn: () => api.listProjectBranches(projectId),
  });
}

export function useProjectMcpQuery(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.projectMcp(projectId),
    enabled,
    staleTime: 5_000,
    queryFn: () => api.getProjectMcp(projectId),
  });
}

export function useHubMcpQuery(nodeId?: string, enabled = true) {
  return useQuery({
    queryKey: qk.hubMcp(nodeId),
    enabled,
    staleTime: 5_000,
    queryFn: () => api.getHubMcp(nodeId),
  });
}

export function useTaskDetailQuery(projectId: string | null, taskId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.task(projectId, taskId),
    enabled: enabled && Boolean(taskId),
    retry: (failureCount, error) => {
      if (error instanceof ApiError && (error.status === 404 || error.code === "not_found")) {
        return false;
      }
      return failureCount < 1;
    },
    queryFn: async () => {
      const incoming = await api.getTask(taskId!, projectId);
      const existing = queryClient.getQueryData<TaskDetailResponse>(qk.task(projectId, taskId));
      if (
        existing &&
        existing.detail.state.id === incoming.detail.state.id &&
        incoming.detail.state.revision < existing.detail.state.revision
      ) {
        return existing;
      }
      return incoming;
    },
  });
}

function buildTaskSummaryFromDetail(detail: TaskDetail): TaskSummary {
  const s = detail.state;
  const isClosed = s.status === "closed";
  const pr = s.delivery?.pr
    ? {
        provider: s.delivery.pr.provider,
        number: s.delivery.pr.number,
        url: s.delivery.pr.url,
        state: s.delivery.pr.state,
        ...(s.delivery.pr.ciStatus !== undefined ? { ciStatus: s.delivery.pr.ciStatus } : {}),
      }
    : null;
  const openPrDeliveredAt =
    !isClosed && s.delivery?.mode === "pr" && s.delivery.pr?.state === "open"
      ? s.delivery.deliveredAt
      : null;

  const checksFailedCoveredByPr = Boolean(
    openPrDeliveredAt !== null &&
      s.latestChecks &&
      !s.latestChecks.allPassed &&
      s.latestChecks.ranAt <= openPrDeliveredAt,
  );
  const checksAllPassed =
    s.latestChecks && !detail.checksStale && !checksFailedCoveredByPr
      ? s.latestChecks.allPassed
        ? s.latestChecks.partial
          ? null
          : true
        : false
      : null;

  const rawReviewVerdict =
    s.latestReview && !detail.reviewStale
      ? Array.isArray(s.latestReview.findings) &&
        s.latestReview.findings.length > 0 &&
        s.latestReview.findings.every((f) => f.disposition === "waived")
        ? ("pass" as const)
        : s.latestReview.verdict
      : null;
  const reviewVerdict =
    rawReviewVerdict &&
    (rawReviewVerdict === "concern" || rawReviewVerdict === "block") &&
    openPrDeliveredAt !== null &&
    s.latestReview &&
    s.latestReview.reviewedAt <= openPrDeliveredAt
      ? null
      : rawReviewVerdict;

  let pendingQuestionAt: number | null = null;
  if (!isClosed) {
    for (let i = s.messages.length - 1; i >= 0; i -= 1) {
      const msg = s.messages[i]!;
      if (msg.role === "system") continue;
      if (msg.role === "assistant" && Array.isArray(msg.questions) && msg.questions.length > 0) {
        pendingQuestionAt = msg.at;
      }
      break;
    }
  }
  const hasPendingQuestions = Boolean(
    pendingQuestionAt !== null && (openPrDeliveredAt === null || pendingQuestionAt > openPrDeliveredAt),
  );

  let hasUndeliveredChanges = false;
  if (openPrDeliveredAt !== null && s.delivery) {
    if (detail.currentCodeTreeHash && s.delivery.codeTreeHash) {
      hasUndeliveredChanges = detail.currentCodeTreeHash !== s.delivery.codeTreeHash;
    } else {
      hasUndeliveredChanges = s.runs.some(
        (r) => !r.rewound && r.codeChanged === true && (r.endedAt ?? r.startedAt) > openPrDeliveredAt,
      );
    }
  }

  return {
    id: s.id,
    title: s.title,
    status: s.status,
    ...(s.pinned ? { pinned: true } : {}),
    mode: s.mode,
    tier: s.tier,
    branch: s.worktree.branch,
    baseBranch: s.worktree.baseBranch,
    branchMode: s.worktree.branchMode,
    worktreePath: s.worktree.path,
    hasPlan: Boolean(detail.planMarkdown),
    messageCount: s.messages.length,
    queuedCount: s.queuedTurns.length,
    checksAllPassed,
    reviewVerdict,
    hasDelivery: Boolean(s.delivery),
    pr,
    ...(hasUndeliveredChanges ? { hasUndeliveredChanges: true } : {}),
    attentionReason: s.attentionReason ?? null,
    ...(hasPendingQuestions ? { hasPendingQuestions: true } : {}),
    diffStats: detail.diffStats,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.closedAt !== undefined ? { closedAt: s.closedAt } : {}),
    derivedStatus: detail.derivedStatus,
    isRunning: detail.isRunning,
    waitingElicitationCount: detail.waitingElicitationCount,
  };
}

/**
 * Directly populates the TanStack Query task detail cache from a mutation response
 * (`POST /api/tasks` or `POST /api/tasks/:id/turns`) with monotonic `revision` protection,
 * eliminating redundant GET waterfalls and new-task loading skeleton flashes.
 */
export function applyAuthoritativeTaskDetail(
  projectId: string | null,
  detail: TaskDetail,
  opts: {
    activeRun?: LiveRunInfo | null;
    preserveWorkspaceDerivedStats?: boolean;
    upsertTaskList?: boolean;
  } = {},
): boolean {
  const taskId = detail.state.id;
  const detailKey = qk.task(projectId, taskId);
  const existing = queryClient.getQueryData<TaskDetailResponse>(detailKey);

  if (
    existing &&
    existing.detail.state.id === taskId &&
    detail.state.revision < existing.detail.state.revision
  ) {
    return false;
  }

  const mergedDetail: TaskDetail =
    opts.preserveWorkspaceDerivedStats && existing
      ? {
          ...detail,
          diffStats: existing.detail.diffStats,
          currentCodeTreeHash: existing.detail.currentCodeTreeHash,
          behindCommits: existing.detail.behindCommits,
          currentBaseBranchHead: existing.detail.currentBaseBranchHead,
          checksStale: existing.detail.checksStale,
          reviewStale: existing.detail.reviewStale,
          checksBaseDrifted: existing.detail.checksBaseDrifted,
          reviewBaseDrifted: existing.detail.reviewBaseDrifted,
        }
      : detail;

  const nextResponse: TaskDetailResponse = {
    detail: mergedDetail,
    activeRun: opts.activeRun !== undefined ? opts.activeRun : (existing?.activeRun ?? null),
    ...(existing?.activeOracleRun !== undefined ? { activeOracleRun: existing.activeOracleRun } : {}),
    ...(existing?.pipelinePhase !== undefined ? { pipelinePhase: existing.pipelinePhase } : {}),
    preview: existing?.preview ?? { taskId, state: "idle" },
  };
  queryClient.setQueryData<TaskDetailResponse>(detailKey, nextResponse);

  if (opts.upsertTaskList) {
    const projectKey = projectId ?? "__local__";
    const summary = buildTaskSummaryFromDetail(mergedDetail);
    for (const [queryKey, data] of queryClient.getQueriesData<{ items: TaskSummary[] }>({ queryKey: ["tasks"] })) {
      if (queryKey[1] !== projectKey) continue;
      const scope = queryKey[2];
      const q = typeof queryKey[3] === "string" ? queryKey[3] : "";
      if (q.trim() !== "") continue;
      if (scope !== "open" && scope !== "all") continue;
      const items = data?.items ?? [];
      const existsIdx = items.findIndex((item) => item.id === taskId);
      const nextItems =
        existsIdx >= 0
          ? items.map((item, i) => (i === existsIdx ? summary : item))
          : [summary, ...items];
      queryClient.setQueryData<{ items: TaskSummary[] }>(queryKey, { ...data, items: nextItems });
    }
  }

  return true;
}

/** Agent 连续写文件时，Diff 刷新最多每秒一次（trailing throttle 合并突发）。 */
export const LIVE_DIFF_REFRESH_WINDOW_MS = 1_000;
/** 运行期轮询兜底间隔：覆盖无结构化工具事件、分类外写入等未被事件驱动漏掉的情况。 */
export const LIVE_DIFF_POLL_MS = 3_000;

const READ_ONLY_TOOL_CATEGORIES: ReadonlySet<RunToolCategory> = new Set(["read", "search", "web"]);

/** 工具结束事件是否可能改动了工作区代码（写类 / 命令类 / MCP / 子代理 / 未知工具）。 */
export function traceEventMayHaveChangedCode(event: RunTraceEvent): boolean {
  return event.type === "tool.end" && !READ_ONLY_TOOL_CATEGORIES.has(event.category);
}

export interface ThrottledScheduler {
  schedule(key: string, fire: () => void): void;
  flush(key: string, fire: () => void): void;
  dispose(): void;
}

/**
 * Per-key trailing throttle: the first call fires on the next tick, bursts
 * coalesce into one fire per window, and a trailing fire is always scheduled
 * so the latest state is never dropped.
 */
export function createThrottledScheduler(windowMs: number): ThrottledScheduler {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; fire: () => void }>();
  const lastFiredAt = new Map<string, number>();
  return {
    schedule(key, fire) {
      const existing = pending.get(key);
      if (existing) {
        existing.fire = fire;
        return;
      }
      const elapsed = Date.now() - (lastFiredAt.get(key) ?? 0);
      const entry: { timer: ReturnType<typeof setTimeout>; fire: () => void } = {
        fire,
        timer: setTimeout(() => {
          pending.delete(key);
          lastFiredAt.set(key, Date.now());
          entry.fire();
        }, Math.max(0, windowMs - elapsed)),
      };
      pending.set(key, entry);
    },
    flush(key, fire) {
      const existing = pending.get(key);
      if (existing) {
        clearTimeout(existing.timer);
        pending.delete(key);
      }
      lastFiredAt.set(key, Date.now());
      fire();
    },
    dispose() {
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
      lastFiredAt.clear();
    },
  };
}

function diffStatsEqual(a: TaskDiffStats, b: TaskDiffStats): boolean {
  return a.additions === b.additions && a.deletions === b.deletions && a.filesChanged === b.filesChanged;
}

/**
 * 把最新 Diff 的统计同步进顶栏与侧边栏依赖的缓存：顶栏 pill 读任务详情的
 * `detail.diffStats`，侧边栏读任务列表。轮询兜底（Agent 未发送结构化工具
 * 事件）只刷新 taskDiff 时不做同步，面板已更新而顶栏仍是旧行数。统计未
 * 变化时不动缓存，避免每次轮询都触发无意义的重渲染。
 */
export function syncTaskDiffStatsCache(projectId: string | null, taskId: string, diffStats: TaskDiffStats): void {
  const detailKey = qk.task(projectId, taskId);
  const detailData = queryClient.getQueryData<TaskDetailResponse>(detailKey);
  if (detailData && !diffStatsEqual(detailData.detail.diffStats, diffStats)) {
    queryClient.setQueryData<TaskDetailResponse>(detailKey, {
      ...detailData,
      detail: { ...detailData.detail, diffStats: { ...diffStats } },
    });
  }
  const projectKey = projectId ?? "__local__";
  for (const [queryKey, data] of queryClient.getQueriesData<{ items: TaskSummary[] }>({ queryKey: ["tasks"] })) {
    if (queryKey[1] !== projectKey) continue;
    const items = data?.items;
    if (!items?.some((item) => item.id === taskId && !diffStatsEqual(item.diffStats, diffStats))) continue;
    queryClient.setQueryData<{ items: TaskSummary[] }>(queryKey, {
      ...data,
      items: items.map((item) => (item.id === taskId ? { ...item, diffStats: { ...diffStats } } : item)),
    });
  }
}

export function useTaskDiffQuery(projectId: string | null, taskId: string | null, enabled = true) {
  const taskRunning = useStreamStore(
    (s) => Boolean(taskId) && Object.values(s.activeRuns).some((run) => run.taskId === taskId),
  );
  return useQuery({
    queryKey: qk.taskDiff(projectId, taskId),
    enabled: enabled && Boolean(taskId),
    // Diff derives from the live working tree; never serve it from cache, so
    // reopening the panel (or returning to the window) always re-reads git.
    staleTime: 0,
    refetchOnWindowFocus: true,
    // While an agent run is writing files, keep the open Diff panel fresh even
    // if a harness emits no tool events (event-driven refresh handles the rest).
    refetchInterval: enabled && taskRunning ? LIVE_DIFF_POLL_MS : false,
    queryFn: async () => {
      const data = await api.getTaskDiff(taskId!, projectId);
      // 轮询与事件刷新共用此路径：拿到最新统计后同步到任务详情/列表缓存，
      // 顶栏 pill 与侧边栏与 Diff 面板保持一致，不必等运行结束再刷新详情。
      syncTaskDiffStatsCache(projectId, taskId!, data.diffStats);
      return data;
    },
  });
}

export function useHubAttentionQuery(enabled = true) {
  return useQuery({
    queryKey: qk.hubAttention,
    enabled,
    staleTime: 2_000,
    queryFn: () => api.hubAttention(),
  });
}

export function useScratchFilesQuery(projectId: string | null, taskId: string | null, enabled = true) {
  return useQuery({
    queryKey: qk.scratchFiles(projectId, taskId),
    enabled: enabled && Boolean(taskId),
    staleTime: 3_000,
    queryFn: () => api.listScratchFiles(taskId!, projectId),
  });
}

export function useScratchFilePreviewQuery(
  projectId: string | null,
  taskId: string | null,
  relPath: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: qk.scratchFilePreview(projectId, taskId, relPath),
    enabled: enabled && Boolean(taskId) && Boolean(relPath),
    staleTime: 3_000,
    queryFn: () => api.getScratchFilePreview(taskId!, relPath!, projectId),
  });
}

export function useRepoFilePreviewQuery(
  projectId: string | null,
  taskId: string | null,
  relPath: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: qk.repoFile(projectId, taskId, relPath),
    enabled: enabled && Boolean(taskId) && Boolean(relPath),
    staleTime: 5_000,
    retry: false,
    queryFn: () => api.getTaskRepoFile(taskId!, relPath!, projectId),
  });
}

export function useTaskFilesQuery(projectId: string | null, taskId: string | null, q: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.taskFiles(projectId, taskId, q),
    enabled: enabled && Boolean(taskId),
    staleTime: 5_000,
    queryFn: () => api.searchTaskFiles(taskId!, q, projectId),
  });
}

export function useTaskContextPreviewQuery(
  projectId: string | null,
  taskId: string | null,
  revision: number,
  targetKey: string,
  mode: TaskInteractionMode,
  enabled: boolean,
) {
  const [harness, ...modelParts] = targetKey.split("::");
  const model = modelParts.join("::");
  return useQuery({
    queryKey: qk.taskContextPreview(projectId, taskId, revision, targetKey, mode),
    enabled: enabled && Boolean(taskId),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    queryFn: () =>
      api.getTaskContextPreview(
        taskId!,
        {
          ...(harness && model ? { harness, model } : {}),
          mode,
        },
        projectId,
      ),
  });
}

export function useRunContextQuery(
  projectId: string | null,
  taskId: string | null,
  runId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: qk.runContext(projectId, taskId, runId),
    enabled: enabled && Boolean(taskId) && Boolean(runId),
    staleTime: 5 * 60_000,
    queryFn: () => api.getRunContext(taskId!, runId!, projectId),
  });
}

/** 短窗合并同一任务的突发 WS 失效事件（如 run.ended + pipeline.phase + task.updated）。 */
export const WS_TASK_INVALIDATION_COALESCE_MS = 100;

export function pruneResolvedElicitationFromCache(elicitationId: string): void {
  queryClient.setQueryData<HubAttentionResponse>(qk.hubAttention, (prev) => {
    if (!prev) return prev;
    const nextElicitations = prev.elicitations.filter((e) => e.elicitationId !== elicitationId);
    if (nextElicitations.length === prev.elicitations.length) return prev;
    return { ...prev, elicitations: nextElicitations };
  });
}

export function invalidateProjectTasks(projectId: string | null, taskId?: string | null): void {
  if (projectId) {
    void queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
    void queryClient.invalidateQueries({ queryKey: qk.worktreeOverlaps(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.projectBranches(projectId) });
  } else {
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    void queryClient.invalidateQueries({ queryKey: ["worktreeOverlaps"] });
    void queryClient.invalidateQueries({ queryKey: ["projectBranches"] });
  }
  void queryClient.invalidateQueries({ queryKey: qk.hub });
  void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
  if (taskId) {
    if (projectId) {
      void queryClient.invalidateQueries({ queryKey: qk.task(projectId, taskId) });
      void queryClient.invalidateQueries({ queryKey: qk.taskDiff(projectId, taskId) });
      void queryClient.invalidateQueries({ queryKey: qk.scratchFiles(projectId, taskId) });
      void queryClient.invalidateQueries({ queryKey: ["scratchFilePreview", projectId, taskId] });
      void queryClient.invalidateQueries({ queryKey: ["repoFile", projectId, taskId] });
    } else {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          (query.queryKey[0] === "task" ||
            query.queryKey[0] === "taskDiff" ||
            query.queryKey[0] === "scratchFiles" ||
            query.queryKey[0] === "scratchFilePreview" ||
            query.queryKey[0] === "repoFile") &&
          query.queryKey[2] === taskId,
      });
    }
  } else if (projectId) {
    void queryClient.invalidateQueries({ queryKey: ["task", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["taskDiff", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["scratchFiles", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["repoFile", projectId] });
  } else {
    void queryClient.invalidateQueries({ queryKey: ["task"] });
    void queryClient.invalidateQueries({ queryKey: ["taskDiff"] });
    void queryClient.invalidateQueries({ queryKey: ["scratchFiles"] });
    void queryClient.invalidateQueries({ queryKey: ["repoFile"] });
  }
}

/**
 * Live-refresh invalidations while an agent is mid-run: the task list/detail
 * carry the diff stats shown in the header pill and sidebar, so they refresh
 * together with the Diff panel and any open source preview (throttled by the caller).
 */
function invalidateLiveTaskDiff(projectId: string | null, taskId: string): void {
  if (projectId) {
    void queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
    void queryClient.invalidateQueries({ queryKey: qk.task(projectId, taskId) });
    void queryClient.invalidateQueries({ queryKey: qk.taskDiff(projectId, taskId) });
    void queryClient.invalidateQueries({ queryKey: ["repoFile", projectId, taskId] });
  } else {
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    void queryClient.invalidateQueries({
      predicate: (query) =>
        (query.queryKey[0] === "task" || query.queryKey[0] === "taskDiff" || query.queryKey[0] === "repoFile") &&
        query.queryKey[2] === taskId,
    });
  }
}

export function createTaskInvalidationCoalescer(
  invalidateFn: (projectId: string | null, taskId?: string | null) => void,
  windowMs = WS_TASK_INVALIDATION_COALESCE_MS,
): {
  schedule(projectId: string | null, taskId?: string | null): void;
  flush(projectId: string | null, taskId?: string | null): void;
  dispose(): void;
} {
  const scheduler = createThrottledScheduler(windowMs);
  return {
    schedule(projectId, taskId) {
      const key = `${projectId ?? "__all__"}::${taskId ?? "__all__"}`;
      scheduler.schedule(key, () => invalidateFn(projectId, taskId));
    },
    flush(projectId, taskId) {
      const key = `${projectId ?? "__all__"}::${taskId ?? "__all__"}`;
      scheduler.flush(key, () => invalidateFn(projectId, taskId));
    },
    dispose() {
      scheduler.dispose();
    },
  };
}

export function handleRunEndedUnreadEvent(input: {
  projectId: string | null;
  taskId: string;
  action?: AgentAction;
  status?: string;
  ephemeral?: boolean;
  isDocumentVisible?: boolean;
}): boolean {
  const ui = useUiStore.getState();
  const isVisible =
    input.isDocumentVisible ?? (typeof document === "undefined" || document.visibilityState === "visible");
  const isActivelyViewing =
    isVisible &&
    ui.selectedTaskId === input.taskId &&
    (ui.activeProjectId ?? null) === (input.projectId ?? null);
  if (
    !shouldMarkRunEndedUnread({
      action: input.action,
      status: input.status,
      ephemeral: input.ephemeral,
      isActivelyViewing,
    })
  ) {
    return false;
  }
  ui.markTaskUnread(input.projectId, input.taskId);
  return true;
}

export const WS_HEARTBEAT_INTERVAL_MS = 25_000;
export const WS_PONG_TIMEOUT_MS = 8_000;
export const WS_RESUME_PROBE_TIMEOUT_MS = 2_500;
export const WS_BACKOFF_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
export const GATEWAY_KEEPALIVE_INTERVAL_MS = 180_000;

export interface GatewayKeepaliveOptions {
  intervalMs?: number;
  fetchFn?: typeof fetch;
  onGatewayAuthRequired?: () => void;
  isVisible?: () => boolean;
  isOnline?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  doc?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState"> | null;
  win?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
}

export async function sendGatewayKeepalivePing(
  fetchFn?: typeof fetch,
  onGatewayAuthRequired: () => void = reloadForGatewayAuth,
): Promise<"ok" | "auth_required" | "error"> {
  try {
    const doFetch = fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    const runtimeHeaders = getRuntimeRequestHeaders();
    const res = await doFetch(resolveApiUrl("/api/auth/status"), {
      method: "GET",
      cache: "no-store",
      credentials: getRuntimeFetchCredentials(),
      ...(Object.keys(runtimeHeaders).length > 0 ? { headers: runtimeHeaders } : {}),
    });
    if (isGatewayAuthResponse(res)) {
      onGatewayAuthRequired();
      return "auth_required";
    }
    return "ok";
  } catch {
    // Swallow transient network errors silently; never spam toasts.
    return "error";
  }
}

/**
 * Lightweight, battery-friendly foreground HTTP keepalive for reverse-proxy
 * auth gateways (e.g. Nginx `auth_request` + Authelia, whose default 5-minute
 * `inactivity` window is not refreshed by frames over an open WebSocket).
 * Pauses timers while hidden or offline and resumes cleanly on foreground/online.
 */
export function startGatewayKeepalive(options: GatewayKeepaliveOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? GATEWAY_KEEPALIVE_INTERVAL_MS;
  const onGatewayAuthRequired = options.onGatewayAuthRequired ?? reloadForGatewayAuth;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const doc = options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
  const win = options.win !== undefined ? options.win : typeof window !== "undefined" ? window : null;

  const isVisible = options.isVisible ?? (() => !doc || doc.visibilityState === "visible");
  const isOnline = options.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let lastPingAt = now();

  const clearScheduled = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    clearScheduled();
    if (disposed || inFlight || !isVisible() || !isOnline()) return;
    const elapsed = Math.max(0, now() - lastPingAt);
    const delay = Math.max(0, intervalMs - elapsed);
    timer = setTimer(() => {
      timer = null;
      void tick();
    }, delay);
  };

  const tick = async () => {
    if (disposed || inFlight || !isVisible() || !isOnline()) return;
    inFlight = true;
    lastPingAt = now();
    try {
      await sendGatewayKeepalivePing(options.fetchFn, onGatewayAuthRequired);
    } finally {
      inFlight = false;
      if (!disposed) {
        scheduleNext();
      }
    }
  };

  const resume = () => {
    if (disposed || inFlight || !isVisible() || !isOnline()) return;
    if (now() - lastPingAt >= intervalMs) {
      clearScheduled();
      void tick();
    } else {
      scheduleNext();
    }
  };

  const handleVisibilityChange = () => {
    if (isVisible()) {
      resume();
    } else {
      clearScheduled();
    }
  };

  const handlePageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) {
      resume();
    }
  };

  const handleOnline = () => {
    resume();
  };

  const handleOffline = () => {
    clearScheduled();
  };

  doc?.addEventListener("visibilitychange", handleVisibilityChange);
  win?.addEventListener("pageshow", handlePageShow);
  win?.addEventListener("online", handleOnline);
  win?.addEventListener("offline", handleOffline);

  scheduleNext();

  return () => {
    disposed = true;
    clearScheduled();
    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    win?.removeEventListener("pageshow", handlePageShow);
    win?.removeEventListener("online", handleOnline);
    win?.removeEventListener("offline", handleOffline);
  };
}

export function computeWsReconnectDelay(attempt: number, random: () => number = Math.random): number {
  const index = Math.min(Math.max(0, Math.floor(attempt)), WS_BACKOFF_DELAYS_MS.length - 1);
  const base = WS_BACKOFF_DELAYS_MS[index]!;
  // Apply +-20% jitter so reconnecting clients spread out evenly.
  const jitter = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
  return Math.round(base * jitter);
}

export interface ConnectMangosteenWsOptions {
  /**
   * When true (Desktop unified single-app mode), defer opening the WebSocket until
   * `runtimeTransport.apiBaseUrl` is non-empty so we never open `ws://tauri.localhost/ws`.
   */
  waitForBaseUrl?: boolean;
}

function wsTransportKey(cfg: Readonly<RuntimeTransportConfig>): string {
  return `${cfg.apiBaseUrl}\0${cfg.profileId ?? ""}\0${cfg.generation ?? ""}\0${cfg.scopeLocal ? "1" : "0"}`;
}

export function connectMangosteenWs(options: ConnectMangosteenWsOptions = {}): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let activeTransportKey = wsTransportKey(getRuntimeTransport());
  let stopGatewayKeepalive: (() => void) | null = null;
  const diffRefresh = createThrottledScheduler(LIVE_DIFF_REFRESH_WINDOW_MS);
  const taskInvalidation = createTaskInvalidationCoalescer(invalidateProjectTasks, WS_TASK_INVALIDATION_COALESCE_MS);

  const isDocumentVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
  const isNavigatorOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
  const shouldDeferConnect = () => Boolean(options.waitForBaseUrl && !getRuntimeTransport().apiBaseUrl);

  const syncGatewayKeepalive = () => {
    if (closed || shouldDeferConnect()) {
      if (stopGatewayKeepalive) {
        stopGatewayKeepalive();
        stopGatewayKeepalive = null;
      }
      return;
    }
    if (!stopGatewayKeepalive) {
      stopGatewayKeepalive = startGatewayKeepalive();
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const clearPongTimer = () => {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const detachAndCloseSocket = (socket: WebSocket | null = ws) => {
    if (socket && ws === socket) {
      ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        // Ignore already-closed socket errors.
      }
    }
    clearReconnectTimer();
    clearHeartbeatTimer();
    clearPongTimer();
    const store = useStreamStore.getState();
    store.setWsConnected(false);
    store.clearPipelinePhases();
  };

  const invalidateStaleResumeQueries = () => {
    const ui = useUiStore.getState();
    const activeProjectId = ui.activeProjectId;
    const selectedTaskId = ui.selectedTaskId;
    void queryClient.invalidateQueries({ queryKey: qk.hub });
    void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
    if (activeProjectId) {
      void queryClient.invalidateQueries({ queryKey: qk.project(activeProjectId) });
      void queryClient.invalidateQueries({ queryKey: ["tasks", activeProjectId] });
    } else {
      void queryClient.invalidateQueries({ queryKey: ["project"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    }
    if (selectedTaskId) {
      void queryClient.invalidateQueries({ queryKey: qk.task(activeProjectId, selectedTaskId) });
      void queryClient.invalidateQueries({ queryKey: qk.taskDiff(activeProjectId, selectedTaskId) });
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer || !isNavigatorOnline() || shouldDeferConnect()) return;
    const delay = computeWsReconnectDelay(reconnectAttempt);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const forceReconnect = (socket: WebSocket | null) => {
    if (closed) return;
    detachAndCloseSocket(socket);
    if (!isNavigatorOnline() || shouldDeferConnect()) return;
    reconnectAttempt = 0;
    connect();
  };

  const sendPing = (timeoutMs: number) => {
    const socket = ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    clearPongTimer();
    try {
      socket.send(JSON.stringify({ type: "ping" }));
    } catch {
      forceReconnect(socket);
      return;
    }
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (!closed && ws === socket) {
        forceReconnect(socket);
      }
    }, timeoutMs);
  };

  const startHeartbeat = () => {
    clearHeartbeatTimer();
    heartbeatTimer = setInterval(() => {
      if (closed || !isDocumentVisible()) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (!pongTimer) {
        sendPing(WS_PONG_TIMEOUT_MS);
      }
    }, WS_HEARTBEAT_INTERVAL_MS);
  };

  const connect = () => {
    if (closed || shouldDeferConnect()) return;
    if (!isNavigatorOnline()) return;
    clearReconnectTimer();
    clearHeartbeatTimer();
    clearPongTimer();
    const socket = new WebSocket(resolveWsUrl("/ws"));
    ws = socket;

    socket.onopen = () => {
      if (closed || ws !== socket) return;
      reconnectAttempt = 0;
      clearReconnectTimer();
      clearPongTimer();
      startHeartbeat();
      const store = useStreamStore.getState();
      store.setWsConnected(true);
      // Phase knowledge belongs to a single connection; after (re)connect the generic
      // detail.isRunning fallback covers us until the next phase event arrives.
      store.clearPipelinePhases();
      void queryClient.invalidateQueries({ queryKey: qk.hub });
      void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
      void queryClient.invalidateQueries({ queryKey: ["project"] });
      void queryClient.invalidateQueries({ queryKey: ["projectBranches"] });
      void queryClient.invalidateQueries({ queryKey: ["worktreeOverlaps"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["task"] });
      void queryClient.invalidateQueries({ queryKey: ["taskDiff"] });
    };

    socket.onmessage = (evt) => {
      if (closed || ws !== socket) return;
      // Any inbound traffic proves the socket is alive.
      clearPongTimer();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "pong") {
        return;
      }
      // Use browser-local clock for streamStore lifecycle ordering so server-vs-browser
      // clock skew can never block HTTP resync snapshots.
      const at = Date.now();
      const serverAt = typeof msg.at === "number" ? msg.at : at;
      const store = useStreamStore.getState();

      switch (msg.type) {
        case "run.started": {
          const startedProjectId = (msg.projectId as string | undefined) ?? null;
          if (msg.run) {
            const run = msg.run as LiveRunInfo;
            store.handleRunStarted(
              startedProjectId && !run.projectId ? { ...run, projectId: startedProjectId } : run,
              at,
            );
          }
          void queryClient.invalidateQueries({ queryKey: startedProjectId ? ["tasks", startedProjectId] : ["tasks"] });
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          break;
        }
        case "run.phase": {
          const phaseRunId = typeof msg.runId === "string" ? msg.runId : "";
          const phase =
            msg.phase === "spawning" ||
            msg.phase === "initializing" ||
            msg.phase === "resuming_session" ||
            msg.phase === "awaiting_first_token"
              ? msg.phase
              : null;
          const workerMode =
            msg.workerMode === "cold_spawn" ||
            msg.workerMode === "warm_reuse" ||
            msg.workerMode === "ephemeral"
              ? msg.workerMode
              : undefined;
          if (phaseRunId && phase) {
            store.handleRunPhase(phaseRunId, phase, workerMode, at);
          }
          break;
        }
        case "run.ended": {
          const endedProjectId = (msg.projectId as string | undefined) ?? null;
          const endedTaskId = typeof msg.taskId === "string" ? msg.taskId : undefined;
          if (typeof msg.run === "object" && msg.run && "id" in msg.run) {
            const runObj = msg.run as {
              id: string;
              action?: AgentAction;
              status?: string;
              error?: string;
            };
            store.handleRunEnded(String(runObj.id), at, {
              projectId: endedProjectId,
              taskId: endedTaskId,
              action: runObj.action,
              status:
                runObj.status === "succeeded" || runObj.status === "failed" || runObj.status === "cancelled"
                  ? runObj.status
                  : undefined,
              ephemeral: msg.ephemeral === true,
            });
            if (endedTaskId) {
              const ui = useUiStore.getState();
              handleRunEndedUnreadEvent({
                projectId: endedProjectId,
                taskId: endedTaskId,
                action: runObj.action,
                status: runObj.status,
                ephemeral: msg.ephemeral === true,
              });
              const cachedDetail = queryClient.getQueryData<TaskDetailResponse>(qk.task(endedProjectId, endedTaskId));
              const notice = msg.automation !== true && buildRunEndedNotification({
                projectId: endedProjectId,
                taskId: endedTaskId,
                taskTitle: cachedDetail?.detail.state.title,
                runId: String(runObj.id),
                action: runObj.action,
                status: runObj.status,
                error: runObj.error,
              });
              if (notice) {
                deliverDesktopNotification(notice, {
                  enabled: ui.desktopNotifications,
                  onSelectTask: (tid, pid) => ui.selectTask(tid, pid),
                });
              }
            }
          }
          if (endedTaskId) {
            void queryClient.cancelQueries({ queryKey: qk.task(endedProjectId, endedTaskId) });
          }
          taskInvalidation.schedule(endedProjectId, endedTaskId);
          break;
        }
        case "pipeline.phase": {
          if (typeof msg.taskId !== "string" || typeof msg.sourceRunId !== "string") break;
          const phaseProjectId = (msg.projectId as string | undefined) ?? null;
          const phase =
            msg.phase === "wip" || msg.phase === "checks"
              ? msg.phase
              : null;
          const prevPhase = store.phasesByTask[pipelinePhaseKey(phaseProjectId, msg.taskId)];
          store.handlePipelinePhase({
            projectId: phaseProjectId,
            taskId: msg.taskId,
            sourceRunId: msg.sourceRunId,
            phase,
            startedAt: typeof msg.startedAt === "number" ? msg.startedAt : undefined,
            checkName: typeof msg.checkName === "string" ? msg.checkName : undefined,
            at,
          });
          // Per-check updates only touch the store; refreshing the detail immediately when
          // a checks phase ends picks up the Checks card and released busy signal without
          // waiting on coalescing. Skip immediate flush for `wip` (which clears right before
          // `run.ended` + `task.updated`) so we don't fire a redundant cancelled GET.
          if (phase === null && prevPhase?.phase !== "wip") {
            taskInvalidation.flush(phaseProjectId, msg.taskId);
          }
          break;
        }
        case "run.delta":
          if (typeof msg.runId === "string" && (msg.kind === "thinking" || msg.kind === "text") && typeof msg.text === "string") {
            store.handleRunDelta(msg.runId, msg.kind, msg.text, at);
          }
          break;
        case "run.trace": {
          if (typeof msg.runId === "string" && msg.event) {
            const event = msg.event as RunTraceEvent;
            store.handleRunTrace(msg.runId, event, at);
            // The agent just finished a mutating tool call: refresh the open
            // Diff panel now instead of waiting for run.ended.
            if (typeof msg.taskId === "string" && traceEventMayHaveChangedCode(event)) {
              const projectId = (msg.projectId as string | undefined) ?? null;
              if (projectId !== GENERAL_WORKSPACE_ID) {
                const taskId = msg.taskId;
                diffRefresh.schedule(`${projectId ?? "__local__"}/${taskId}`, () =>
                  invalidateLiveTaskDiff(projectId, taskId),
                );
              }
            }
          }
          break;
        }
        case "elicitation.pending": {
          const elProjectId = (msg.item as PendingElicitationItem | undefined)?.projectId ?? (msg.projectId as string | undefined) ?? null;
          if (msg.item) {
            const item = msg.item as PendingElicitationItem;
            store.handleElicitationPending(item, at);
            const cachedDetail = queryClient.getQueryData<TaskDetailResponse>(
              qk.task(item.projectId ?? null, item.taskId),
            );
            const ui = useUiStore.getState();
            deliverDesktopNotification(
              buildElicitationNotification(item, cachedDetail?.detail.state.title),
              {
                enabled: ui.desktopNotifications,
                onSelectTask: (tid, pid) => ui.selectTask(tid, pid),
              },
            );
          }
          void queryClient.invalidateQueries({ queryKey: elProjectId ? ["tasks", elProjectId] : ["tasks"] });
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
          break;
        }
        case "elicitation.resolved": {
          const elProjectId = (msg.projectId as string | undefined) ?? null;
          if (typeof msg.elicitationId === "string") {
            store.handleElicitationResolved(msg.elicitationId, at);
            pruneResolvedElicitationFromCache(msg.elicitationId);
          }
          void queryClient.invalidateQueries({ queryKey: elProjectId ? ["tasks", elProjectId] : ["tasks"] });
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
          break;
        }
        case "task.attention": {
          if (typeof msg.taskId === "string" && typeof msg.title === "string") {
            const notice = buildAttentionNotification({
              kind: typeof msg.kind === "string" ? msg.kind : "attention",
              projectId: (msg.projectId as string | undefined) ?? null,
              taskId: msg.taskId,
              taskTitle: typeof msg.taskTitle === "string" ? msg.taskTitle : undefined,
              title: msg.title,
              body: typeof msg.body === "string" ? msg.body : "",
              at: serverAt,
            });
            if (notice) {
              const ui = useUiStore.getState();
              deliverDesktopNotification(notice, {
                enabled: ui.desktopNotifications,
                onSelectTask: (tid, pid) => ui.selectTask(tid, pid),
              });
            }
          }
          break;
        }
        case "task.updated":
        case "task.deleted":
          taskInvalidation.schedule(
            (msg.projectId as string | undefined) ?? null,
            typeof msg.taskId === "string" ? msg.taskId : undefined,
          );
          break;
        case "project.updated": {
          const updatedProjectId = (msg.projectId as string | undefined) ?? null;
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          if (updatedProjectId) {
            void queryClient.invalidateQueries({ queryKey: qk.project(updatedProjectId) });
            void queryClient.invalidateQueries({ queryKey: qk.projectBranches(updatedProjectId) });
            void queryClient.invalidateQueries({ queryKey: ["tasks", updatedProjectId] });
            void queryClient.invalidateQueries({ queryKey: ["task", updatedProjectId] });
            void queryClient.invalidateQueries({ queryKey: qk.worktreeOverlaps(updatedProjectId) });
          } else {
            void queryClient.invalidateQueries({ queryKey: ["project"] });
            void queryClient.invalidateQueries({ queryKey: ["projectBranches"] });
            void queryClient.invalidateQueries({ queryKey: ["tasks"] });
            void queryClient.invalidateQueries({ queryKey: ["task"] });
          }
          break;
        }
        case "hub.updated": {
          const reason = typeof msg.reason === "string" ? msg.reason : "";
          const eventNodeId = typeof msg.nodeId === "string" ? msg.nodeId : null;
          if (reason === "node.offline" && eventNodeId) {
            queryClient.setQueryData<HubStateResponse>(qk.hub, (prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                nodes: prev.nodes?.map((n) => (n.id === eventNodeId ? { ...n, online: false } : n)),
                projects: prev.projects.map((p) => (p.nodeId === eventNodeId ? { ...p, nodeOnline: false } : p)),
              };
            });
            void queryClient.invalidateQueries({ queryKey: qk.hub });
            void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
            break;
          }
          if (
            (reason === "node.online" || reason === "node.snapshot" || reason === "node.added" || reason === "node.removed" || reason === "node.token_rotated") &&
            eventNodeId
          ) {
            void queryClient.invalidateQueries({ queryKey: qk.hub });
            void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
            if (reason === "node.online" || reason === "node.snapshot") {
              const prefix = `${eventNodeId}::`;
              void queryClient.invalidateQueries({
                predicate: (query) =>
                  (query.queryKey[0] === "tasks" || query.queryKey[0] === "project" || query.queryKey[0] === "task") &&
                  typeof query.queryKey[1] === "string" &&
                  query.queryKey[1].startsWith(prefix),
              });
            }
            break;
          }
          void queryClient.invalidateQueries({ queryKey: qk.hub });
          void queryClient.invalidateQueries({ queryKey: ["project"] });
          void queryClient.invalidateQueries({ queryKey: ["tasks"] });
          // 索引 diffStats 的同步落盘同样以 project.updated/fs 广播；顶栏统计
          // 读任务详情缓存，只失效列表会让详情停在旧值，故一并失效 task 查询
          // （详情接口会实时重算统计，服务端无变化时不重复写索引，不会成环）。
          void queryClient.invalidateQueries({ queryKey: ["task"] });
          break;
        }
        case "channel.updated":
          void queryClient.invalidateQueries({ queryKey: qk.feishu });
          break;
        case "mangosteen.reload_ui":
        case "web.reload":
          window.location.reload();
          break;
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      clearHeartbeatTimer();
      clearPongTimer();
      const store = useStreamStore.getState();
      store.setWsConnected(false);
      store.clearPipelinePhases();
      if (!closed) {
        scheduleReconnect();
      }
    };
  };

  const handleResume = () => {
    if (closed || !isDocumentVisible() || shouldDeferConnect()) return;
    invalidateStaleResumeQueries();
    if (!isNavigatorOnline()) return;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      reconnectAttempt = 0;
      clearReconnectTimer();
      connect();
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      sendPing(WS_RESUME_PROBE_TIMEOUT_MS);
    }
  };

  const handleVisibilityChange = () => {
    if (isDocumentVisible()) {
      handleResume();
    } else {
      // Avoid false zombie reconnects while backgrounded tabs throttle timers.
      clearPongTimer();
    }
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      handleResume();
    }
  };

  const handleOnline = () => {
    reconnectAttempt = 0;
    handleResume();
  };

  const handleOffline = () => {
    clearReconnectTimer();
    clearPongTimer();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  const unsubscribeTransport = subscribeRuntimeTransport((cfg) => {
    if (closed) return;
    const nextKey = wsTransportKey(cfg);
    if (nextKey === activeTransportKey) return;
    activeTransportKey = nextKey;
    diffRefresh.dispose();
    taskInvalidation.dispose();
    detachAndCloseSocket();
    reconnectAttempt = 0;
    syncGatewayKeepalive();
    if (!shouldDeferConnect()) {
      connect();
    }
  });

  syncGatewayKeepalive();
  connect();
  return () => {
    closed = true;
    unsubscribeTransport();
    syncGatewayKeepalive();
    diffRefresh.dispose();
    taskInvalidation.dispose();
    clearReconnectTimer();
    clearHeartbeatTimer();
    clearPongTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    }
    if (ws) {
      const current = ws;
      ws = null;
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      try {
        current.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  };
}
