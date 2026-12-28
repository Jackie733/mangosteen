import { useEffect, useState, useSyncExternalStore } from "react";
import type { Query, QueryKey } from "@tanstack/react-query";
import { AlertTriangle, WifiOff } from "lucide-react";
import { queryClient } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { Alert, AlertAction, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";

/**
 * Only surface a disconnected/offline banner after disconnection persists for
 * at least 3 seconds so transient WebSocket reconnects stay completely quiet.
 */
export const OFFLINE_NOTICE_DELAY_MS = 3_000;

const RESOURCE_LABELS: Record<string, string> = {
  hub: "工作台状态",
  project: "项目配置",
  tasks: "任务列表",
  task: "任务详情",
  taskDiff: "代码差异",
  taskFiles: "工作区文件",
};

export function matchesMangosteenQueryScope(
  queryKey: QueryKey,
  scope: { projectId: string | null; taskId: string | null },
): boolean {
  const head = String(queryKey[0] ?? "");
  if (head === "hub") return true;
  const projectSlot = scope.projectId ?? "__local__";
  if (head === "project" || head === "tasks") {
    return queryKey[1] === projectSlot;
  }
  if (head === "task" || head === "taskDiff" || head === "taskFiles") {
    if (!scope.taskId) return false;
    return queryKey[1] === projectSlot && queryKey[2] === scope.taskId;
  }
  return false;
}

export interface QueryRefreshNoticeState {
  visible: boolean;
  severeOffline: boolean;
  failedQueries: Query[];
}

export function useQueryRefreshNoticeState(
  projectId: string | null,
  taskId: string | null,
  offlineDelayMs = OFFLINE_NOTICE_DELAY_MS,
): QueryRefreshNoticeState {
  const wsConnected = useStreamStore((s) => s.wsConnected);
  const [browserOnline, setBrowserOnline] = useState(
    () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
  );
  const [severeOffline, setSevereOffline] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const isConnected = wsConnected && browserOnline;

  useEffect(() => {
    if (isConnected) {
      setSevereOffline(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setSevereOffline(true);
    }, offlineDelayMs);
    return () => window.clearTimeout(timer);
  }, [isConnected, offlineDelayMs]);

  const cache = queryClient.getQueryCache();
  const findFailed = () =>
    cache.findAll({
      predicate: (query) =>
        query.isActive() &&
        query.state.status === "error" &&
        query.state.data !== undefined &&
        matchesMangosteenQueryScope(query.queryKey, { projectId, taskId }),
    });

  useSyncExternalStore(
    (notify) => cache.subscribe(notify),
    () =>
      findFailed()
        .map((q) => `${q.queryHash}:${q.state.errorUpdatedAt}`)
        .sort()
        .join("\n"),
    () => "",
  );

  const failedQueries = findFailed();
  // During transient reconnects (< 3s), keep quiet even if a background poll transiently errored.
  const visible = severeOffline || (isConnected && failedQueries.length > 0);
  return { visible, severeOffline, failedQueries };
}

/**
 * 保留已有缓存数据：仅在断连持续 >= 3 秒或在线状态下局部刷新失败时，
 * 渲染单条互斥提示条（永不堆叠多条告警），支持一键重试。
 */
export function QueryRefreshNotice({
  projectId,
  taskId,
  state,
}: {
  projectId: string | null;
  taskId: string | null;
  state?: QueryRefreshNoticeState;
}) {
  const internalState = useQueryRefreshNoticeState(projectId, taskId);
  const resolved = state ?? internalState;

  if (!resolved.visible) return null;

  const { severeOffline, failedQueries } = resolved;
  const primaryQuery = failedQueries[0] ?? null;
  const primaryLabel = primaryQuery
    ? (RESOURCE_LABELS[String(primaryQuery.queryKey[0] ?? "")] ?? "相关数据")
    : null;

  const message = severeOffline
    ? primaryLabel
      ? `与服务连接已断开，${primaryLabel}可能不是最新`
      : "与服务连接已断开，当前显示的数据可能不是最新"
    : failedQueries.length > 1
      ? `${primaryLabel}等 ${failedQueries.length} 项刷新失败`
      : `${primaryLabel ?? "相关数据"}刷新失败`;

  const handleRetry = async () => {
    if (failedQueries.length > 0) {
      await Promise.all(
        failedQueries.map((query) =>
          queryClient.refetchQueries({ queryKey: query.queryKey, exact: true }, { throwOnError: true }),
        ),
      );
      return;
    }
    await queryClient.refetchQueries({ type: "active" });
  };

  return (
    <div
      className={`shrink-0 border-b border-border/70 px-3 py-1.5 sm:px-4 ${
        severeOffline ? "bg-[var(--status-warning-soft)]" : "bg-[var(--status-danger-soft)]"
      }`}
      data-testid="query-refresh-notices"
    >
      <Alert
        variant={severeOffline ? "warning" : "error"}
        data-testid="query-refresh-error"
        data-notice-kind={severeOffline ? "offline" : "refresh_error"}
        className="border-0 bg-transparent p-0 text-xs shadow-none"
      >
        {severeOffline ? (
          <WifiOff aria-hidden="true" />
        ) : (
          <AlertTriangle aria-hidden="true" />
        )}
        <AlertDescription className="text-foreground">
          {message}
        </AlertDescription>
        <AlertAction>
          <AsyncButton
            size="xs"
            variant="outline"
            type="button"
            data-testid="query-refresh-retry-btn"
            onAction={handleRetry}
          >
            重试
          </AsyncButton>
        </AlertAction>
      </Alert>
    </div>
  );
}
