import { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GitBranch,
  Inbox,
  Laptop,
  MessageSquare,
  Plus,
  Sparkles,
  Zap,
} from "lucide-react";
import type { PendingElicitationItem } from "../../../core/types.ts";
import { collectInboxTasks, type InboxTaskItem } from "../../lib/inbox.ts";
import { DIFF_MINUS_SIGN } from "../../lib/diffLabels.ts";
import { LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import { makeTaskUnreadKey } from "../../lib/taskStatusIndicator.ts";
import { cn } from "../../lib/utils.ts";
import { formatMobileTime, TASK_STATUS_META } from "../../mobile/MobileOverview.tsx";
import { useHubAttentionQuery, useHubStateQuery } from "../../queries.ts";
import { streamTaskKey, useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { ElicitationCard } from "./ElicitationCard.tsx";

type InboxFilter = "all" | "needs_attention" | "running" | "checks_failed" | "ready_to_deliver";

const FILTER_OPTIONS: Array<{ id: InboxFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "needs_attention", label: "待处理" },
  { id: "running", label: "运行中" },
  { id: "checks_failed", label: "检查失败" },
  { id: "ready_to_deliver", label: "待交付" },
];

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function triggerQuickTriageShortcut(): void {
  if (typeof window === "undefined") return;
  const mac = isMacPlatform();
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "J",
      code: "KeyJ",
      metaKey: mac,
      ctrlKey: !mac,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function DesktopInboxCard({
  item,
  unread,
  elicitations,
  onOpen,
  onOpenTab,
}: {
  item: InboxTaskItem;
  unread: boolean;
  elicitations: readonly PendingElicitationItem[];
  onOpen: () => void;
  onOpenTab?: (tab: "diff" | "checks") => void;
}) {
  const [label, Icon, tone] = TASK_STATUS_META[item.derivedStatus];
  const stats = item.task.diffStats;
  const hasStats = Boolean(stats && (stats.filesChanged > 0 || stats.additions > 0 || stats.deletions > 0));
  const hasElicitations = elicitations.length > 0;
  const [inlineExpanded, setInlineExpanded] = useState(true);
  const [pagerIndex, setPagerIndex] = useState(0);

  const safeIndex = elicitations.length > 0 ? Math.min(pagerIndex, elicitations.length - 1) : 0;
  const activeElicitation = elicitations[safeIndex] ?? null;

  return (
    <div
      data-testid={`desktop-inbox-card-${item.task.id}`}
      data-has-elicitation={hasElicitations ? "true" : undefined}
      className={cn(
        "overflow-hidden rounded-xl border bg-[var(--surface-raised)] transition-colors",
        hasElicitations
          ? "border-[var(--status-warning-raw)]/45 shadow-[0_0_0_2px_var(--status-warning-soft),var(--elev-1)]"
          : "border-border shadow-[var(--elev-1)] hover:border-[var(--border-strong)]",
      )}
    >
      <div className="flex items-center gap-2 pr-3">
        <button
          type="button"
          data-testid={`desktop-inbox-row-${item.task.id}`}
          onClick={onOpen}
          className="group flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-[-2px]"
        >
          <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", tone)}>
            <Icon className="size-4" aria-hidden />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{item.task.title}</span>
              {unread && <span aria-label="未读" className="size-1.5 shrink-0 rounded-full bg-brand" />}
              {hasElicitations && (
                <Badge size="sm" variant="warning" className="tabular-nums">
                  等待确认{elicitations.length > 1 ? ` · ${safeIndex + 1}/${elicitations.length}` : ""}
                </Badge>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-tertiary)]">
              <span className="font-medium text-foreground/75">{label}</span>
              <span aria-hidden>·</span>
              <span className="inline-flex items-center gap-1 truncate">
                {item.isGeneral && <MessageSquare className="size-3 shrink-0" aria-hidden />}
                {item.projectName}
              </span>
              {item.nodeName && item.nodeId && item.nodeId !== LOCAL_NODE_ID && (
                <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 text-[11px]">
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
              {stats.additions > 0 && (
                <span className="text-[var(--status-success-text)]">+{stats.additions}</span>
              )}
              {stats.deletions > 0 && (
                <span className="text-[var(--status-danger-text)]">
                  {DIFF_MINUS_SIGN}
                  {stats.deletions}
                </span>
              )}
            </span>
          )}

          <time
            className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]"
            title={new Date(item.task.updatedAt).toLocaleString("zh-CN")}
          >
            {formatMobileTime(item.task.updatedAt)}
          </time>
          <ChevronRight
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground/45 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground"
          />
        </button>

        {hasElicitations && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={`desktop-inbox-toggle-elicitation-${item.task.id}`}
            aria-expanded={inlineExpanded}
            className="shrink-0 gap-1"
            onClick={() => setInlineExpanded((prev) => !prev)}
          >
            <span>{inlineExpanded ? "收起" : "内联答复"}</span>
            {inlineExpanded ? (
              <ChevronUp className="size-3" aria-hidden />
            ) : (
              <ChevronDown className="size-3" aria-hidden />
            )}
          </Button>
        )}

        {!hasElicitations && !item.isGeneral && item.derivedStatus === "checks_failed" && onOpenTab && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="hidden shrink-0 sm:inline-flex"
            onClick={() => onOpenTab("checks")}
          >
            查看检查
          </Button>
        )}

        {!hasElicitations && !item.isGeneral && item.derivedStatus === "ready_to_deliver" && onOpenTab && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="hidden shrink-0 sm:inline-flex"
            onClick={() => onOpenTab("diff")}
          >
            审阅交付
          </Button>
        )}
      </div>

      {hasElicitations && inlineExpanded && activeElicitation && (
        <div
          data-testid={`desktop-inbox-inline-elicitation-${item.task.id}`}
          className="border-t border-border/70 bg-[var(--surface-sunken)] px-4 py-3"
        >
          <ElicitationCard
            item={activeElicitation}
            projectId={item.projectId}
            variant="standalone"
            pager={
              elicitations.length > 1
                ? {
                    index: safeIndex,
                    total: elicitations.length,
                    onPrev: () =>
                      setPagerIndex((idx) => (idx - 1 + elicitations.length) % elicitations.length),
                    onNext: () => setPagerIndex((idx) => (idx + 1) % elicitations.length),
                  }
                : undefined
            }
          />
        </div>
      )}
    </div>
  );
}

export function DesktopInboxView({ onNewTask }: { onNewTask: () => void }) {
  const { data: hub } = useHubStateQuery();
  const { data: attentionData } = useHubAttentionQuery(true);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const resolvedElicitationIds = useStreamStore((s) => s.resolvedElicitationIds);
  const taskUnread = useUiStore((s) => s.taskUnread);
  const selectTask = useUiStore((s) => s.selectTask);
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const setDesktopInboxOpen = useUiStore((s) => s.setDesktopInboxOpen);

  const [filter, setFilter] = useState<InboxFilter>("all");
  const quickTriageShortcutLabel = isMacPlatform() ? "⌘⇧J" : "Ctrl+Shift+J";

  // Merge pending elicitations across hub attention, hub snapshot, and live WS stream,
  // preserving full field schemas for inline replies while excluding resolved items.
  const mergedElicitations = useMemo<PendingElicitationItem[]>(() => {
    const byId = new Map<string, PendingElicitationItem>();
    for (const el of hub?.pendingElicitations ?? []) {
      if (el.elicitationId in resolvedElicitationIds) continue;
      byId.set(el.elicitationId, el);
    }
    for (const el of attentionData?.elicitations ?? []) {
      if (el.elicitationId in resolvedElicitationIds) continue;
      const prev = byId.get(el.elicitationId);
      byId.set(el.elicitationId, prev ? { ...prev, ...el } : el);
    }
    for (const el of pendingElicitations) {
      if (el.elicitationId in resolvedElicitationIds) continue;
      const prev = byId.get(el.elicitationId);
      byId.set(el.elicitationId, prev ? { ...prev, ...el } : el);
    }
    return Array.from(byId.values());
  }, [hub?.pendingElicitations, attentionData?.elicitations, pendingElicitations, resolvedElicitationIds]);

  const elicitationsByTaskKey = useMemo(() => {
    const map = new Map<string, PendingElicitationItem[]>();
    for (const el of mergedElicitations) {
      const key = streamTaskKey(el.projectId, el.taskId);
      const list = map.get(key);
      if (list) list.push(el);
      else map.set(key, [el]);
    }
    return map;
  }, [mergedElicitations]);

  const inbox = useMemo(
    () => collectInboxTasks(hub, activeRuns, mergedElicitations),
    [hub, activeRuns, mergedElicitations],
  );

  const counts = useMemo(() => {
    const map: Record<InboxFilter, number> = {
      all: inbox.allActive.length,
      needs_attention: 0,
      running: inbox.running.length,
      checks_failed: 0,
      ready_to_deliver: 0,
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

  const handleOpen = (item: InboxTaskItem, tab?: "diff" | "checks") => {
    setDesktopInboxOpen(false);
    selectTask(item.task.id, item.projectId);
    if (tab && !item.isGeneral) {
      showRightPanelTab(tab);
    }
  };

  return (
    <ScrollArea className="min-h-0 flex-1 bg-[var(--surface-paper)]" data-testid="desktop-inbox-view">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-7 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-9 place-items-center rounded-xl bg-brand-soft text-brand">
              <Inbox className="size-4.5" aria-hidden />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-foreground">统一收件箱</h1>
              <p className="text-xs text-[var(--text-tertiary)] tabular-nums">
                {inbox.attentionCount} 项待处理 · {inbox.runningCount} 项运行中 · 支持卡片内联审批
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="desktop-inbox-quick-triage-btn"
              title={`在任意任务中按 ${quickTriageShortcutLabel} 打开键盘快速分诊浮层`}
              className="gap-1.5 rounded-lg text-xs text-muted-foreground hover:text-foreground"
              onClick={triggerQuickTriageShortcut}
            >
              <Zap className="size-3.5 text-brand" aria-hidden />
              <span className="font-mono text-[11px]">{quickTriageShortcutLabel}</span>
              <span>快速分诊</span>
            </Button>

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
        </div>

        {/* 5 Filter Pills */}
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
                className={cn(
                  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  active
                    ? "bg-brand-soft font-semibold text-brand"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span>{opt.label}</span>
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[11px] tabular-nums",
                    active ? "bg-[var(--surface-paper)]/85 text-brand" : "bg-[var(--surface-sunken)] text-muted-foreground",
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {filteredItems.length === 0 ? (
          <div
            role="status"
            className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/80 bg-[var(--surface-sunken)]/60 px-6 py-16 text-center"
          >
            <span className="grid size-11 place-items-center rounded-full bg-[var(--surface-raised)] text-muted-foreground shadow-[var(--elev-1)]">
              {filter === "all" ? (
                <CheckCircle2 className="size-5 text-[var(--status-success-text)]" aria-hidden />
              ) : (
                <Sparkles className="size-5" aria-hidden />
              )}
            </span>
            <div>
              <p className="text-sm font-medium text-foreground">
                {filter === "all" ? "所有任务都已井然有序" : "当前筛选下没有任务"}
              </p>
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                需要确认、运行中、检查失败或待交付的任务会自动汇集在这里。
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" className="mt-1 gap-1.5" onClick={onNewTask}>
              <Plus className="size-3.5" aria-hidden />
              新建任务
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {filteredItems.map((item) => {
              const taskKey = streamTaskKey(item.projectId, item.task.id);
              const fallbackKey = streamTaskKey(null, item.task.id);
              const taskElicitations =
                elicitationsByTaskKey.get(taskKey) ?? elicitationsByTaskKey.get(fallbackKey) ?? [];
              return (
                <DesktopInboxCard
                  key={`${item.projectId}/${item.task.id}`}
                  item={item}
                  unread={Boolean(taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)])}
                  elicitations={taskElicitations}
                  onOpen={() => handleOpen(item)}
                  onOpenTab={(tab) => handleOpen(item, tab)}
                />
              );
            })}
          </div>
        )}
      </div>
    </ScrollArea>
  );
}
