import { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronRight,
  GitBranch,
  Inbox,
  Laptop,
  MessageSquare,
  Plus,
  Sparkles,
} from "lucide-react";
import { collectInboxTasks, type InboxTaskItem } from "../../lib/inbox.ts";
import { DIFF_MINUS_SIGN } from "../../lib/diffLabels.ts";
import { LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import { makeTaskUnreadKey } from "../../lib/taskStatusIndicator.ts";
import { formatMobileTime, TASK_STATUS_META } from "../../mobile/MobileOverview.tsx";
import { useHubStateQuery } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

type InboxFilter = "all" | "needs_attention" | "checks_failed" | "ready_to_deliver" | "running";

const FILTER_OPTIONS: Array<{ id: InboxFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "needs_attention", label: "等待回复" },
  { id: "checks_failed", label: "检查失败" },
  { id: "ready_to_deliver", label: "待交付" },
  { id: "running", label: "运行中" },
];

function DesktopInboxRow({
  item,
  unread,
  onOpen,
}: {
  item: InboxTaskItem;
  unread: boolean;
  onOpen: () => void;
}) {
  const [label, Icon, tone] = TASK_STATUS_META[item.derivedStatus];
  const stats = item.task.diffStats;
  const hasStats = Boolean(stats && (stats.filesChanged > 0 || stats.additions > 0 || stats.deletions > 0));

  return (
    <button
      type="button"
      data-testid={`desktop-inbox-row-${item.task.id}`}
      onClick={onOpen}
      className="group flex w-full items-center gap-3 rounded-xl border border-transparent px-3.5 py-3 text-left transition-colors hover:border-border/70 hover:bg-surface/70 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className={"grid size-8 shrink-0 place-items-center rounded-lg " + tone}>
        <Icon className="size-4" aria-hidden />
      </span>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{item.task.title}</span>
          {unread && <span aria-label="未读" className="size-1.5 shrink-0 rounded-full bg-brand" />}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/75">{label}</span>
          <span aria-hidden>·</span>
          <span className="inline-flex items-center gap-1 truncate">
            {item.isGeneral && <MessageSquare className="size-3 shrink-0" aria-hidden />}
            {item.projectName}
          </span>
          {item.nodeName && item.nodeId && item.nodeId !== LOCAL_NODE_ID && (
            <span className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 text-[11px]">
              <Laptop className="size-2.5" aria-hidden />
              {item.nodeName}
            </span>
          )}
          {item.task.branch && !item.isGeneral && (
            <span className="hidden items-center gap-1 font-mono text-[11px] sm:inline-flex">
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="max-w-[180px] truncate">{item.task.branch}</span>
            </span>
          )}
        </div>
      </div>

      {hasStats && stats && (
        <span className="hidden shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums md:inline-flex">
          {stats.additions > 0 && <span className="text-success-foreground">+{stats.additions}</span>}
          {stats.deletions > 0 && (
            <span className="text-destructive">
              {DIFF_MINUS_SIGN}
              {stats.deletions}
            </span>
          )}
        </span>
      )}

      <time
        className="shrink-0 text-xs tabular-nums text-muted-foreground"
        title={new Date(item.task.updatedAt).toLocaleString("zh-CN")}
      >
        {formatMobileTime(item.task.updatedAt)}
      </time>
      <ChevronRight
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground"
      />
    </button>
  );
}

export function DesktopInboxView({ onNewTask }: { onNewTask: () => void }) {
  const { data: hub } = useHubStateQuery();
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const taskUnread = useUiStore((s) => s.taskUnread);
  const selectTask = useUiStore((s) => s.selectTask);
  const setDesktopInboxOpen = useUiStore((s) => s.setDesktopInboxOpen);

  const [filter, setFilter] = useState<InboxFilter>("all");

  const inbox = useMemo(
    () => collectInboxTasks(hub, activeRuns, pendingElicitations),
    [hub, activeRuns, pendingElicitations],
  );

  const counts = useMemo(() => {
    const map: Record<InboxFilter, number> = {
      all: inbox.allActive.length,
      needs_attention: 0,
      checks_failed: 0,
      ready_to_deliver: 0,
      running: inbox.running.length,
    };
    for (const item of inbox.attention) {
      if (item.derivedStatus === "needs_attention" || item.derivedStatus === "review_concern") {
        map.needs_attention += 1;
      } else if (item.derivedStatus === "checks_failed") {
        map.checks_failed += 1;
      } else if (item.derivedStatus === "ready_to_deliver") {
        map.ready_to_deliver += 1;
      }
    }
    return map;
  }, [inbox]);

  const filteredItems = useMemo(() => {
    if (filter === "all") return inbox.allActive;
    if (filter === "running") return inbox.running;
    if (filter === "needs_attention") {
      return inbox.attention.filter(
        (i) => i.derivedStatus === "needs_attention" || i.derivedStatus === "review_concern",
      );
    }
    return inbox.attention.filter((i) => i.derivedStatus === filter);
  }, [filter, inbox]);

  const handleOpen = (item: InboxTaskItem) => {
    setDesktopInboxOpen(false);
    selectTask(item.task.id, item.projectId);
  };

  return (
    <ScrollArea className="min-h-0 flex-1" data-testid="desktop-inbox-view">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-7 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-9 place-items-center rounded-xl bg-brand-soft text-brand">
              <Inbox className="size-4.5" aria-hidden />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-foreground">收件箱</h1>
              <p className="text-xs text-muted-foreground tabular-nums">
                {inbox.attentionCount} 项待处理 · {inbox.runningCount} 项运行中
              </p>
            </div>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 rounded-lg"
            onClick={onNewTask}
          >
            <Plus className="size-3.5" aria-hidden />
            新建任务
          </Button>
        </div>

        {/* Segmented filter bar */}
        <div
          role="tablist"
          aria-label="收件箱筛选"
          className="flex flex-wrap items-center gap-1.5 border-b border-border/70 pb-3"
        >
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.id;
            const count = counts[opt.id];
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`desktop-inbox-filter-${opt.id}`}
                onClick={() => setFilter(opt.id)}
                className={
                  "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors " +
                  (active
                    ? "bg-brand-soft text-brand"
                    : "text-muted-foreground hover:bg-surface hover:text-foreground")
                }
              >
                <span>{opt.label}</span>
                <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[11px] tabular-nums">
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {filteredItems.length === 0 ? (
          <div
            role="status"
            className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/80 bg-surface/35 px-6 py-16 text-center"
          >
            <span className="grid size-11 place-items-center rounded-full bg-surface text-muted-foreground">
              {filter === "all" ? (
                <CheckCircle2 className="size-5 text-success-foreground" aria-hidden />
              ) : (
                <Sparkles className="size-5" aria-hidden />
              )}
            </span>
            <div>
              <p className="text-sm font-medium text-foreground">
                {filter === "all" ? "所有任务都已井然有序" : "当前筛选下没有任务"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                需要确认、检查失败、待交付或运行中的任务会自动汇集在这里。
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" className="mt-1 gap-1.5" onClick={onNewTask}>
              <Plus className="size-3.5" aria-hidden />
              新建任务
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {filteredItems.map((item) => (
              <DesktopInboxRow
                key={`${item.projectId}/${item.task.id}`}
                item={item}
                unread={Boolean(taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)])}
                onOpen={() => handleOpen(item)}
              />
            ))}
          </div>
        )}
      </div>
    </ScrollArea>
  );
}
