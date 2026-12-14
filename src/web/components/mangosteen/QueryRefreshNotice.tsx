import { useSyncExternalStore } from "react";
import type { QueryKey } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { queryClient } from "../../queries.ts";
import { Alert, AlertAction, AlertDescription } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";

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

/**
 * 保留已有缓存数据：后台静默刷新失败时在局部弹出无侵入提示，只重试失败的那个查询。
 * 首次加载失败（尚无 data）由对应区域的 inline error state 承接，不在此重复提示。
 */
export function QueryRefreshNotice({
  projectId,
  taskId,
}: {
  projectId: string | null;
  taskId: string | null;
}) {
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

  const failed = findFailed();
  if (failed.length === 0) return null;

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2 sm:px-4" data-testid="query-refresh-notices">
      {failed.map((query) => {
        const label = RESOURCE_LABELS[String(query.queryKey[0] ?? "")] ?? "相关数据";
        return (
          <Alert variant="error" key={query.queryHash} data-testid="query-refresh-error" className="py-2 text-xs">
            <AlertTriangle aria-hidden="true" />
            <AlertDescription className="text-foreground">
              {label}刷新失败，当前保留上次内容。
            </AlertDescription>
            <AlertAction>
              <AsyncButton
                size="xs"
                variant="outline"
                type="button"
                data-testid="query-refresh-retry-btn"
                onAction={() =>
                  queryClient.refetchQueries({ queryKey: query.queryKey, exact: true }, { throwOnError: true })
                }
              >
                重试
              </AsyncButton>
            </AlertAction>
          </Alert>
        );
      })}
    </div>
  );
}
