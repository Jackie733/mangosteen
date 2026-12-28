import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  FolderGit2,
  FolderPlus,
  Laptop,
  MessageCircleQuestion,
  MessageSquare,
  PackageCheck,
  Pin,
  Radio,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus } from "../../core/types.ts";
import type { HubProjectSummary, HubStateResponse } from "../api.ts";
import { Button } from "../components/ui/button.tsx";
import { DIFF_MINUS_SIGN, resolveDiffScopeStats } from "../lib/diffLabels.ts";
import { collectInboxTasks, type InboxTaskItem } from "../lib/inbox.ts";
import { LOCAL_NODE_ID } from "../lib/nodeScope.ts";
import { makeTaskUnreadKey } from "../lib/taskStatusIndicator.ts";
import { cn } from "../lib/utils.ts";
import { qk } from "../queries.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";

export const TASK_STATUS_META: Record<TaskDerivedStatus, [string, LucideIcon, string]> = {
  needs_attention: ["等待回复", MessageCircleQuestion, "text-warning-foreground bg-[var(--warning-soft)]"],
  checks_failed: ["检查失败", CircleX, "text-destructive bg-[var(--danger-soft)]"],
  review_concern: ["审查有疑问", CircleAlert, "text-warning-foreground bg-[var(--warning-soft)]"],
  ready_to_deliver: ["待交付", PackageCheck, "text-brand bg-brand-soft"],
  running: ["运行中", Radio, "text-success-foreground bg-[var(--success-soft)]"],
  idle: ["空闲", CircleDashed, "text-muted-foreground bg-surface"],
  closed: ["已关闭", CircleCheck, "text-muted-foreground bg-surface"],
};

export type InboxFilterChip = "all" | "attention" | "running" | "ready_to_deliver";

export function formatMobileTime(at: number): string {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return today
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function InboxRow({
  item,
  unread,
  onSelect,
}: {
  item: InboxTaskItem;
  unread: boolean;
  onSelect: () => void;
}) {
  const [label, Icon, tone] = TASK_STATUS_META[item.derivedStatus];
  const diffStats = item.task.diffStats
    ? resolveDiffScopeStats({ stats: item.task.diffStats })
    : null;

  return (
    <button
      type="button"
      className="mobile-row"
      data-testid={`mobile-inbox-row-${item.task.id}`}
      onClick={onSelect}
    >
      <span className={"mobile-icon " + tone}>
        <Icon aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-start gap-1.5">
          <span
            className={cn(
              "line-clamp-2 flex-1 text-base leading-snug [overflow-wrap:anywhere]",
              unread ? "font-semibold text-foreground" : "font-medium text-foreground",
            )}
          >
            {item.task.title}
          </span>
          {unread && (
            <span
              aria-label="未读"
              className="mt-1.5 size-2 shrink-0 rounded-full bg-brand"
            />
          )}
        </span>
        <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0 font-medium">{label}</span>
          <span aria-hidden="true">·</span>
          <span className="truncate">{item.projectName}</span>
          {item.nodeName && item.nodeId && item.nodeId !== LOCAL_NODE_ID && (
            <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[11px]">
              {item.nodeName}
            </span>
          )}
          {diffStats?.hasChanges && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
              {item.task.diffStats!.additions > 0 && (
                <span className="text-success-foreground">+{item.task.diffStats!.additions}</span>
              )}
              {item.task.diffStats!.deletions > 0 && (
                <span className="text-destructive">
                  {DIFF_MINUS_SIGN}
                  {item.task.diffStats!.deletions}
                </span>
              )}
            </span>
          )}
          <time
            className="ml-auto shrink-0 tabular-nums"
            title={new Date(item.task.updatedAt).toLocaleString("zh-CN")}
          >
            {formatMobileTime(item.task.updatedAt)}
          </time>
        </span>
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

function ProjectRow({
  project,
  onSelect,
}: {
  project: HubProjectSummary;
  onSelect: () => void;
}) {
  return (
    <button type="button" className="mobile-row" onClick={onSelect}>
      <span className="mobile-icon bg-brand-soft text-brand">
        <FolderGit2 aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-base font-medium">{project.name}</span>
          {project.pinned && (
            <Pin aria-label="已置顶" className="size-3.5 shrink-0 text-brand" />
          )}
        </span>
        <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span>{project.openCount} 个活跃</span>
          {project.attentionCount > 0 && (
            <span className="font-medium text-warning-foreground">
              {project.attentionCount} 待处理
            </span>
          )}
          {project.runningCount > 0 && (
            <span className="font-medium text-success-foreground">
              {project.runningCount} 运行中
            </span>
          )}
        </span>
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

export function MobileOverview({
  hub,
  onOpenTask,
}: {
  hub: HubStateResponse;
  onOpenTask: (projectId: string, taskId: string) => void;
}) {
  const client = useQueryClient();
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const taskUnread = useUiStore((s) => s.taskUnread);
  const showToast = useUiStore((s) => s.showToast);

  const [filter, setFilter] = useState<InboxFilterChip>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [pullOffset, setPullOffset] = useState(0);
  const scrollRef = useRef<HTMLElement | null>(null);
  const touchStartYRef = useRef<number | null>(null);

  const inbox = useMemo(
    () => collectInboxTasks(hub, activeRuns, pendingElicitations),
    [hub, activeRuns, pendingElicitations],
  );

  const readyToDeliver = useMemo(
    () => inbox.attention.filter((item) => item.derivedStatus === "ready_to_deliver"),
    [inbox.attention],
  );
  const urgentAttention = useMemo(
    () => inbox.attention.filter((item) => item.derivedStatus !== "ready_to_deliver"),
    [inbox.attention],
  );

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        client.refetchQueries({ queryKey: qk.hub }),
        client.refetchQueries({ queryKey: qk.hubAttention }),
      ]);
      showToast("已刷新收件箱", "info");
    } finally {
      setRefreshing(false);
    }
  };

  const groups = useMemo(() => {
    if (filter === "attention") {
      return inbox.attention.length > 0
        ? [{ id: "attention", testId: "mobile-inbox-attention", label: "待处理", items: inbox.attention }]
        : [];
    }
    if (filter === "running") {
      return inbox.running.length > 0
        ? [{ id: "running", testId: "mobile-inbox-running", label: "运行中", items: inbox.running }]
        : [];
    }
    if (filter === "ready_to_deliver") {
      return readyToDeliver.length > 0
        ? [{ id: "ready", testId: "mobile-inbox-ready", label: "待交付", items: readyToDeliver }]
        : [];
    }
    // "all": hide empty groups automatically
    const allGroups: Array<{ id: string; testId: string; label: string; items: InboxTaskItem[] }> = [];
    if (urgentAttention.length > 0) {
      allGroups.push({
        id: "attention",
        testId: "mobile-inbox-attention",
        label: "待处理",
        items: urgentAttention,
      });
    }
    if (inbox.running.length > 0) {
      allGroups.push({
        id: "running",
        testId: "mobile-inbox-running",
        label: "运行中",
        items: inbox.running,
      });
    }
    if (readyToDeliver.length > 0) {
      allGroups.push({
        id: "ready",
        testId: "mobile-inbox-ready",
        label: "待交付",
        items: readyToDeliver,
      });
    }
    return allGroups;
  }, [filter, inbox.attention, inbox.running, readyToDeliver, urgentAttention]);

  const filterChips: ReadonlyArray<{ id: InboxFilterChip; label: string; count: number }> = [
    { id: "all", label: "全部", count: inbox.allActive.length },
    { id: "attention", label: "待处理", count: inbox.attention.length },
    { id: "running", label: "运行中", count: inbox.running.length },
    { id: "ready_to_deliver", label: "待交付", count: readyToDeliver.length },
  ];

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Horizontal Filter Chips Bar */}
      <div
        role="tablist"
        aria-label="收件箱筛选"
        data-testid="mobile-inbox-filters"
        className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/80 bg-[var(--surface-paper)] px-4 py-2 [scrollbar-width:none]"
      >
        {filterChips.map((chip) => {
          const active = filter === chip.id;
          return (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`mobile-inbox-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors",
                active
                  ? "border-brand/40 bg-brand-soft font-semibold text-brand"
                  : "border-border bg-[var(--surface-sunken)] text-muted-foreground active:bg-accent",
              )}
            >
              <span>{chip.label}</span>
              {chip.count > 0 && (
                <span className="text-[11px] tabular-nums opacity-85">{chip.count}</span>
              )}
            </button>
          );
        })}

        <Button
          type="button"
          variant="ghost"
          size="icon-xl"
          aria-label="刷新收件箱"
          data-testid="mobile-inbox-refresh"
          disabled={refreshing}
          className="ml-auto size-8 shrink-0 rounded-full text-muted-foreground"
          onClick={() => void handleRefresh()}
        >
          <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshing && "animate-spin")} />
        </Button>
      </div>

      {/* Scrollable Inbox List with Pull-to-Refresh */}
      <section
        ref={scrollRef}
        className="mobile-scroll pb-28"
        data-testid="mobile-overview"
        onTouchStart={(e) => {
          if (scrollRef.current && scrollRef.current.scrollTop <= 0 && e.touches.length === 1) {
            touchStartYRef.current = e.touches[0]!.clientY;
          } else {
            touchStartYRef.current = null;
          }
        }}
        onTouchMove={(e) => {
          if (touchStartYRef.current === null || e.touches.length !== 1) return;
          const dy = e.touches[0]!.clientY - touchStartYRef.current;
          if (dy > 0 && scrollRef.current && scrollRef.current.scrollTop <= 0) {
            setPullOffset(Math.min(64, dy * 0.45));
          } else {
            setPullOffset(0);
          }
        }}
        onTouchEnd={() => {
          if (pullOffset >= 48) {
            void handleRefresh();
          }
          touchStartYRef.current = null;
          setPullOffset(0);
        }}
      >
        {(pullOffset > 12 || refreshing) && (
          <div className="mb-2 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <RefreshCw
              aria-hidden="true"
              className={cn("size-3.5", refreshing && "animate-spin")}
            />
            <span>{refreshing ? "正在同步…" : pullOffset >= 48 ? "松开刷新" : "下拉刷新"}</span>
          </div>
        )}

        <div className="flex items-baseline justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight">收件箱</h1>
          <span className="text-xs text-muted-foreground">
            {new Date().toLocaleDateString("zh-CN", {
              month: "long",
              day: "numeric",
              weekday: "short",
            })}
          </span>
        </div>

        {groups.length > 0 ? (
          groups.map((group) => (
            <div key={group.id}>
              <h2 className="mobile-section">
                {group.label}
                <span>{group.items.length}</span>
              </h2>
              <div className="mobile-group" data-testid={group.testId}>
                {group.items.map((item) => (
                  <InboxRow
                    key={`${item.projectId}/${item.task.id}`}
                    item={item}
                    unread={Boolean(
                      taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)],
                    )}
                    onSelect={() => onOpenTask(item.projectId, item.task.id)}
                  />
                ))}
              </div>
            </div>
          ))
        ) : (
          <div
            data-testid="mobile-inbox-empty"
            className="mobile-group mt-4 flex flex-col items-center gap-2 px-5 py-10 text-center"
          >
            <CircleCheck aria-hidden="true" className="size-7 text-success-foreground/80" />
            <p className="text-sm font-medium text-foreground">
              {filter === "all"
                ? "收件箱已清空"
                : filter === "attention"
                  ? "暂无待处理任务"
                  : filter === "running"
                    ? "当前没有运行中的任务"
                    : "暂无待交付任务"}
            </p>
            <p className="text-xs text-muted-foreground">
              点击右下角「新建」或前往「项目」标签查看全部任务。
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

export function MobileProjectsTab({
  hub,
  onOpenProject,
}: {
  hub: HubStateResponse;
  onOpenProject: (projectId: string) => void;
}) {
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);

  const sortedProjects = useMemo(() => {
    return [...hub.projects].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
  }, [hub.projects]);

  const pinnedProjects = useMemo(
    () => sortedProjects.filter((p) => p.pinned),
    [sortedProjects],
  );
  const unpinnedProjects = useMemo(
    () => sortedProjects.filter((p) => !p.pinned),
    [sortedProjects],
  );

  const nodeGroups = useMemo(() => {
    const remoteNodes = (hub.nodes ?? []).filter((n) => n.id !== LOCAL_NODE_ID);
    const hasRemoteProjects = unpinnedProjects.some(
      (p) => p.nodeId && p.nodeId !== LOCAL_NODE_ID,
    );
    if (remoteNodes.length === 0 && !hasRemoteProjects) return null;

    const groups: Array<{
      id: string;
      name: string;
      online: boolean;
      projects: HubProjectSummary[];
    }> = [];

    const localProjects = unpinnedProjects.filter(
      (p) => !p.nodeId || p.nodeId === LOCAL_NODE_ID,
    );
    groups.push({ id: LOCAL_NODE_ID, name: "本机", online: true, projects: localProjects });

    for (const node of remoteNodes) {
      groups.push({
        id: node.id,
        name: node.name || node.id,
        online: node.online,
        projects: unpinnedProjects.filter((p) => p.nodeId === node.id),
      });
    }
    return groups.filter((g) => g.projects.length > 0 || g.id === LOCAL_NODE_ID);
  }, [hub.nodes, unpinnedProjects]);

  const general = hub.generalWorkspace;

  return (
    <section className="mobile-scroll pb-28" data-testid="mobile-projects-tab">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-tight">项目</h1>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="mobile-add-project-btn"
          className="h-10 shrink-0 gap-1.5 rounded-full px-3.5 text-xs font-medium"
          onClick={() => setAddProjectOpen(true)}
        >
          <FolderPlus aria-hidden="true" className="size-4 text-brand" />
          <span>添加项目</span>
        </Button>
      </div>

      {general && (
        <>
          <h2 className="mobile-section">通用会话</h2>
          <div className="mobile-group">
            <button
              type="button"
              className="mobile-row"
              data-testid="mobile-general-row"
              onClick={() => onOpenProject(general.id ?? GENERAL_WORKSPACE_ID)}
            >
              <span className="mobile-icon bg-surface text-foreground">
                <MessageSquare aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base font-medium">
                  {general.name || "通用会话"}
                </span>
                <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                  <span>{general.openCount} 个活跃</span>
                  {general.attentionCount > 0 && (
                    <span className="font-medium text-warning-foreground">
                      {general.attentionCount} 待处理
                    </span>
                  )}
                  {general.runningCount > 0 && (
                    <span className="font-medium text-success-foreground">
                      {general.runningCount} 运行中
                    </span>
                  )}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
            </button>
          </div>
        </>
      )}

      {pinnedProjects.length > 0 && (
        <>
          <h2 className="mobile-section">
            <Pin aria-hidden="true" className="size-4 text-brand" />
            已置顶
            <span>{pinnedProjects.length}</span>
          </h2>
          <div className="mobile-group" data-testid="mobile-pinned-projects">
            {pinnedProjects.map((p) => (
              <ProjectRow key={p.id} project={p} onSelect={() => onOpenProject(p.id)} />
            ))}
          </div>
        </>
      )}

      {nodeGroups ? (
        <div data-testid="mobile-projects">
          {nodeGroups.map((group) => (
            <div key={group.id}>
              <h2 className="mobile-section">
                <Laptop className="size-4 text-muted-foreground" aria-hidden="true" />
                {group.name}
                <span>{group.projects.length}</span>
                {group.id !== LOCAL_NODE_ID && (
                  <span
                    className={
                      "ml-auto rounded-full px-2 py-0.5 text-[11px] font-medium " +
                      (group.online
                        ? "bg-[var(--success-soft)] text-success-foreground"
                        : "bg-surface text-muted-foreground")
                    }
                  >
                    {group.online ? "在线" : "离线"}
                  </span>
                )}
              </h2>
              <div className="mobile-group">
                {group.projects.map((p) => (
                  <ProjectRow key={p.id} project={p} onSelect={() => onOpenProject(p.id)} />
                ))}
                {group.projects.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">暂无项目</p>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <h2 className="mobile-section">
            项目<span>{unpinnedProjects.length}</span>
          </h2>
          <div className="mobile-group" data-testid="mobile-projects">
            {unpinnedProjects.map((p) => (
              <ProjectRow key={p.id} project={p} onSelect={() => onOpenProject(p.id)} />
            ))}
            {unpinnedProjects.length === 0 && pinnedProjects.length === 0 && (
              <div className="flex flex-col items-center gap-3 p-6 text-center">
                <p className="text-sm text-muted-foreground">暂无已注册的项目。</p>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 gap-1.5"
                  onClick={() => setAddProjectOpen(true)}
                >
                  <FolderPlus className="size-4" />
                  添加第一个项目
                </Button>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
