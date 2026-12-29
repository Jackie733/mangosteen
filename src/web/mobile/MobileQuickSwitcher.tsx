import { useMemo, useState } from "react";
import { Check, Search, X } from "lucide-react";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, type TaskDerivedStatus, type TaskSummary } from "../../core/types.ts";
import { SnapSheet, SNAP_SHEET_PEEK } from "../components/ui/snap-sheet.tsx";
import { collectInboxTasks } from "../lib/inbox.ts";
import { makeTaskUnreadKey } from "../lib/taskStatusIndicator.ts";
import { useHubStateQuery, useTasksQuery } from "../queries.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { formatMobileTime, TASK_STATUS_META } from "./MobileOverview.tsx";

interface SwitcherItem {
  projectId: string;
  projectName: string;
  task: TaskSummary;
  derivedStatus: TaskDerivedStatus;
}

export function MobileQuickSwitcher({
  open,
  onOpenChange,
  currentProjectId,
  currentTaskId,
  onSelectTask,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentProjectId: string | null;
  currentTaskId: string;
  onSelectTask: (projectId: string, taskId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const { data: hub } = useHubStateQuery(open);
  const { data: projectTasksData } = useTasksQuery(currentProjectId, "open", "", open && Boolean(currentProjectId));
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const taskUnread = useUiStore((s) => s.taskUnread);

  const inbox = useMemo(
    () => collectInboxTasks(hub, activeRuns, pendingElicitations),
    [hub, activeRuns, pendingElicitations],
  );

  const currentProjectName = useMemo(() => {
    if (!currentProjectId) return "当前项目";
    if (currentProjectId === GENERAL_WORKSPACE_ID) {
      return hub?.generalWorkspace?.name || GENERAL_WORKSPACE_NAME;
    }
    return hub?.projects.find((p) => p.id === currentProjectId)?.name ?? "当前项目";
  }, [currentProjectId, hub]);

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (item: SwitcherItem) =>
      !q ||
      item.task.title.toLowerCase().includes(q) ||
      item.projectName.toLowerCase().includes(q) ||
      (item.task.branch?.toLowerCase().includes(q) ?? false);

    const seen = new Set<string>();
    const takeUnique = (items: SwitcherItem[]) => {
      const out: SwitcherItem[] = [];
      for (const item of items) {
        const key = `${item.projectId}::${item.task.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (match(item)) out.push(item);
      }
      return out;
    };

    const attention = takeUnique(
      inbox.attention.map((item) => ({
        projectId: item.projectId,
        projectName: item.projectName,
        task: item.task,
        derivedStatus: item.derivedStatus,
      })),
    );
    const running = takeUnique(
      inbox.running.map((item) => ({
        projectId: item.projectId,
        projectName: item.projectName,
        task: item.task,
        derivedStatus: item.derivedStatus,
      })),
    );
    const recentProject = currentProjectId
      ? takeUnique(
          (projectTasksData?.items ?? []).slice(0, 12).map((task) => ({
            projectId: currentProjectId,
            projectName: currentProjectName,
            task,
            derivedStatus: task.derivedStatus,
          })),
        )
      : [];

    return [
      { id: "attention", label: "待处理", items: attention },
      { id: "running", label: "运行中", items: running },
      { id: "recent", label: `${currentProjectName} · 最近`, items: recentProject },
    ].filter((sec) => sec.items.length > 0);
  }, [inbox, projectTasksData?.items, currentProjectId, currentProjectName, query]);

  const totalCount =
    inbox.attention.length + inbox.running.length + (projectTasksData?.items?.length ?? 0);

  return (
    <SnapSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
      title="快速切换任务"
      description="在待处理、运行中和当前项目最近任务之间快速切换"
      initialSnap={SNAP_SHEET_PEEK}
      closeLabel="关闭任务快切器"
      testId="mobile-quick-switcher"
    >
      {totalCount > 5 && (
        <div data-vaul-no-drag="" className="shrink-0 border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2 rounded-xl border border-border/80 bg-[var(--surface-sunken)] px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <input
              type="search"
              aria-label="搜索任务"
              placeholder="搜索任务标题、项目或分支…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="-mr-2 grid size-11 place-items-center text-muted-foreground"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            )}
          </div>
        </div>
      )}

      <div
        data-vaul-no-drag=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-6"
      >
        {sections.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {query ? "没有找到匹配的任务。" : "暂无可切换的任务。"}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {sections.map((section) => (
              <div key={section.id} data-testid={`quick-switcher-group-${section.id}`}>
                <div className="mb-1.5 flex items-center justify-between px-1 text-xs font-semibold text-muted-foreground">
                  <span>{section.label}</span>
                  <span className="tabular-nums">{section.items.length}</span>
                </div>
                <div className="mobile-group overflow-hidden">
                  {section.items.map((item) => {
                    const [statusLabel, Icon, tone] = TASK_STATUS_META[item.derivedStatus];
                    const isCurrent =
                      item.task.id === currentTaskId &&
                      (item.projectId === currentProjectId || !currentProjectId);
                    const unread = Boolean(
                      taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)],
                    );
                    return (
                      <button
                        key={`${item.projectId}::${item.task.id}`}
                        type="button"
                        data-testid={`quick-switcher-item-${item.task.id}`}
                        onClick={() => {
                          onOpenChange(false);
                          if (!isCurrent) {
                            onSelectTask(item.projectId, item.task.id);
                          }
                        }}
                        className={
                          "mobile-row " + (isCurrent ? "bg-brand-soft/60" : "")
                        }
                      >
                        <span className={"mobile-icon " + tone}>
                          <Icon aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-start gap-1.5">
                            <span className="line-clamp-2 flex-1 text-base font-medium leading-snug [overflow-wrap:anywhere]">
                              {item.task.title}
                            </span>
                            {unread && !isCurrent && (
                              <span
                                aria-label="未读"
                                className="mt-1.5 size-2 shrink-0 rounded-full bg-brand"
                              />
                            )}
                          </span>
                          <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                            <span className="shrink-0">{statusLabel}</span>
                            {section.id !== "recent" && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="truncate">{item.projectName}</span>
                              </>
                            )}
                            <time className="ml-auto shrink-0 tabular-nums">
                              {formatMobileTime(item.task.updatedAt)}
                            </time>
                          </span>
                        </span>
                        {isCurrent && (
                          <Check aria-hidden="true" className="size-4.5 shrink-0 text-brand" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </SnapSheet>
  );
}
