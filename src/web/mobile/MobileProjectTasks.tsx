import { useState } from "react";
import { ChevronRight, GitBranch, Plus, Search, X } from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskSummary } from "../../core/types.ts";
import { Button } from "../components/ui/button.tsx";
import { DIFF_MINUS_SIGN, resolveDiffScopeStats } from "../lib/diffLabels.ts";
import { makeTaskUnreadKey } from "../lib/taskStatusIndicator.ts";
import { useTasksQuery } from "../queries.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { formatMobileTime, TASK_STATUS_META } from "./MobileOverview.tsx";

function MobileTaskListRow({
  projectId,
  task,
  unread,
  onSelect,
}: {
  projectId: string;
  task: TaskSummary;
  unread: boolean;
  onSelect: () => void;
}) {
  const [label, Icon, tone] = TASK_STATUS_META[task.derivedStatus];
  const diffStats = task.diffStats ? resolveDiffScopeStats({ stats: task.diffStats }) : null;

  return (
    <button type="button" className="mobile-row" onClick={onSelect}>
      <span className={"mobile-icon " + tone}>
        <Icon aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-start gap-1.5">
          <span className="line-clamp-2 flex-1 text-base font-medium leading-snug [overflow-wrap:anywhere]">
            {task.title}
          </span>
          {unread && (
            <span aria-label="未读" className="mt-1.5 size-2 shrink-0 rounded-full bg-brand" />
          )}
        </span>
        <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">{label}</span>
          {task.branch && projectId !== GENERAL_WORKSPACE_ID && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex min-w-0 items-center gap-0.5 truncate font-mono">
                <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{task.branch}</span>
              </span>
            </>
          )}
          {diffStats?.hasChanges && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
              {task.diffStats!.additions > 0 && (
                <span className="text-success-foreground">+{task.diffStats!.additions}</span>
              )}
              {task.diffStats!.deletions > 0 && (
                <span className="text-destructive-foreground">
                  {DIFF_MINUS_SIGN}
                  {task.diffStats!.deletions}
                </span>
              )}
            </span>
          )}
          <time
            className="ml-auto shrink-0 tabular-nums"
            title={new Date(task.updatedAt).toLocaleString("zh-CN")}
          >
            {formatMobileTime(task.updatedAt)}
          </time>
        </span>
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

export function MobileProjectTasks({
  projectId,
  projectName,
  onSelectTask,
  onNewTask,
}: {
  projectId: string;
  projectName: string;
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
}) {
  const [closed, setClosed] = useState(false);
  const [filter, setFilter] = useState("");
  const taskUnread = useUiStore((s) => s.taskUnread);

  const scope = closed ? "closed" : "open";
  const { data, isPending, isError, refetch } = useTasksQuery(projectId, scope, "");
  const items = data?.items ?? [];
  const query = filter.trim().toLowerCase();
  const matches = query
    ? items.filter(
        (t) =>
          t.title.toLowerCase().includes(query) ||
          (t.branch?.toLowerCase().includes(query) ?? false),
      )
    : items;

  return (
    <section className="mobile-scroll pb-24" data-testid="mobile-project-tasks">
      <div className="mb-3 flex items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-border/70 bg-[var(--surface-sunken)] px-3 text-muted-foreground focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
          <Search aria-hidden="true" className="size-4 shrink-0" />
          <input
            type="search"
            className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
            aria-label={`在 ${projectName} 中筛选任务`}
            placeholder="筛选任务标题或分支…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              className="-mr-2 size-11"
              aria-label="清除筛选"
              onClick={() => setFilter("")}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          className="mobile-primary h-11 shrink-0 gap-1 rounded-full px-4"
          onClick={onNewTask}
        >
          <Plus className="size-4" aria-hidden="true" />
          新建
        </Button>
      </div>

      <div className="mobile-segments mb-4" role="group" aria-label="任务范围">
        {[
          { value: false, label: "活跃" },
          { value: true, label: "已关闭" },
        ].map((opt) => (
          <Button
            key={opt.label}
            type="button"
            variant="ghost"
            aria-pressed={closed === opt.value}
            onClick={() => setClosed(opt.value)}
          >
            {opt.label}
          </Button>
        ))}
      </div>

      {isError ? (
        <div role="alert" className="mobile-group flex flex-col items-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">无法加载任务列表，请检查网络连接。</p>
          <Button type="button" variant="outline" onClick={() => void refetch()}>
            重试
          </Button>
        </div>
      ) : isPending && !data ? (
        <p role="status" className="p-6 text-center text-sm text-muted-foreground">
          正在加载任务…
        </p>
      ) : (
        <div className="mobile-group">
          {matches.map((task) => (
            <MobileTaskListRow
              key={task.id}
              projectId={projectId}
              task={task}
              unread={Boolean(taskUnread.unread[makeTaskUnreadKey(projectId, task.id)])}
              onSelect={() => onSelectTask(task.id)}
            />
          ))}
          {matches.length === 0 && (
            <div role="status" className="flex flex-col items-center gap-3 p-6 text-center">
              <p className="text-sm text-muted-foreground">
                {query
                  ? "没有匹配的任务。"
                  : closed
                    ? "这里还没有已关闭的任务。"
                    : "这里还没有活跃任务。"}
              </p>
              {!query && !closed && (
                <Button type="button" variant="outline" className="h-11 gap-1.5" onClick={onNewTask}>
                  <Plus className="size-4" />
                  新建第一个任务
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
