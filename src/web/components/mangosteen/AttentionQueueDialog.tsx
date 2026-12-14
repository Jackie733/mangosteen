import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  HelpCircle,
  Inbox,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import type { PendingElicitationItem, TaskSummary } from "../../../core/types.ts";
import { useTasksQuery } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ElicitationCard } from "./ComposerDock.tsx";

export interface AttentionQueueItem {
  key: string;
  priority: number;
  kind: "elicitation" | "needs_attention" | "checks_failed" | "review_concern" | "ready_to_deliver";
  taskId: string;
  projectId: string | null;
  title: string;
  subtitle: string;
  elicitation?: PendingElicitationItem;
  task?: TaskSummary;
}

export function buildAttentionQueueItems(
  activeProjectId: string | null,
  tasks: readonly TaskSummary[],
  elicitations: readonly PendingElicitationItem[],
): AttentionQueueItem[] {
  const items: AttentionQueueItem[] = [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const elicitationTaskIds = new Set<string>();

  for (const el of elicitations) {
    elicitationTaskIds.add(el.taskId);
    const task = taskById.get(el.taskId);
    items.push({
      key: `el:${el.elicitationId}`,
      priority: 0,
      kind: "elicitation",
      taskId: el.taskId,
      projectId: el.projectId ?? activeProjectId,
      title: task?.title || el.taskId,
      subtitle: el.message || "Agent 等待你确认信息",
      elicitation: el,
      task,
    });
  }

  for (const task of tasks) {
    if (task.status === "closed") continue;
    if (task.derivedStatus === "needs_attention") {
      if (elicitationTaskIds.has(task.id) && !task.attentionReason) continue;
      items.push({
        key: `att:${task.id}`,
        priority: 1,
        kind: "needs_attention",
        taskId: task.id,
        projectId: activeProjectId,
        title: task.title,
        subtitle: task.attentionReason || "需要人工介入处理",
        task,
      });
    } else if (task.derivedStatus === "checks_failed") {
      items.push({
        key: `chk:${task.id}`,
        priority: 2,
        kind: "checks_failed",
        taskId: task.id,
        projectId: activeProjectId,
        title: task.title,
        subtitle: "项目 Checks 存在失败项",
        task,
      });
    } else if (task.derivedStatus === "review_concern") {
      items.push({
        key: `rev:${task.id}`,
        priority: 3,
        kind: "review_concern",
        taskId: task.id,
        projectId: activeProjectId,
        title: task.title,
        subtitle: "异构代码审查存在阻塞或关注建议",
        task,
      });
    } else if (task.derivedStatus === "ready_to_deliver") {
      items.push({
        key: `rdy:${task.id}`,
        priority: 4,
        kind: "ready_to_deliver",
        taskId: task.id,
        projectId: activeProjectId,
        title: task.title,
        subtitle:
          task.diffStats.filesChanged > 0
            ? `已就绪待交付 · +${task.diffStats.additions} -${task.diffStats.deletions} (${task.diffStats.filesChanged} 文件)`
            : "已就绪待交付",
        task,
      });
    }
  }

  items.sort((a, b) => a.priority - b.priority || (b.task?.updatedAt ?? 0) - (a.task?.updatedAt ?? 0));
  return items;
}

export function AttentionQueueDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);

  const { data: openTasksData } = useTasksQuery(activeProjectId, "open", "", open);
  const items = useMemo(
    () => buildAttentionQueueItems(activeProjectId, openTasksData?.items ?? [], pendingElicitations),
    [activeProjectId, openTasksData?.items, pendingElicitations],
  );

  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (open) setActiveIdx(0);
  }, [open]);

  useEffect(() => {
    if (activeIdx >= items.length && items.length > 0) {
      setActiveIdx(items.length - 1);
    }
  }, [activeIdx, items.length]);

  const jumpToItem = (item: AttentionQueueItem) => {
    selectTask(item.taskId, item.projectId);
    if (item.kind === "ready_to_deliver" || item.kind === "review_concern") {
      showRightPanelTab("diff");
    } else if (item.kind === "checks_failed") {
      showRightPanelTab("checks");
    }
    onOpenChange(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onOpenChange(false);
        return;
      }
      const target = e.target as HTMLElement | null;
      const insideInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (insideInput) return;

      if (items.length === 0) return;
      if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        setActiveIdx((idx) => (idx + 1) % items.length);
      } else if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
        e.preventDefault();
        setActiveIdx((idx) => (idx - 1 + items.length) % items.length);
      } else if (e.key === "Enter") {
        const current = items[activeIdx];
        if (current && current.kind !== "elicitation") {
          e.preventDefault();
          jumpToItem(current);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIdx, items, onOpenChange, open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="attention-queue-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Inbox className="size-4 text-muted-foreground" />
            <span>待处理速审队列</span>
            <Badge size="sm" variant="secondary" className="font-mono text-[10.5px]">
              Mod+Shift+J
            </Badge>
          </DialogTitle>
          <DialogDescription>
            汇总当前需要确认提问、修复失败、复核审查或交付合入的任务。使用 ↑/↓ 或 Tab 切换，Enter 直达任务，Esc 关闭。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="max-h-[60vh] overflow-y-auto pt-2">
          {items.length === 0 ? (
            <div
              data-testid="attention-queue-empty"
              className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-muted-foreground"
            >
              <CheckCircle2 className="size-6 text-emerald-500/80" />
              <div>当前没有待处理事项，所有任务井然有序。</div>
            </div>
          ) : (
            <div className="flex flex-col gap-2" data-testid="attention-queue-list">
              {items.map((item, idx) => {
                const selected = idx === activeIdx;
                return (
                  <div
                    key={item.key}
                    data-testid={`attention-item-${item.taskId}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    className={`rounded-xl border p-3 transition-colors ${
                      selected
                        ? "border-primary/60 bg-accent/50"
                        : "border-border/70 bg-background hover:bg-muted/30"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2">
                        {item.kind === "elicitation" ? (
                          <HelpCircle className="mt-0.5 size-4 shrink-0 text-info" />
                        ) : item.kind === "needs_attention" ? (
                          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
                        ) : item.kind === "checks_failed" ? (
                          <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                        ) : item.kind === "review_concern" ? (
                          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                        ) : (
                          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-foreground">
                              {item.title}
                            </span>
                            <Badge
                              size="sm"
                              variant={
                                item.kind === "elicitation"
                                  ? "info"
                                  : item.kind === "needs_attention" || item.kind === "checks_failed"
                                    ? "error"
                                    : item.kind === "review_concern"
                                      ? "warning"
                                      : "success"
                              }
                            >
                              {item.kind === "elicitation"
                                ? "等待确认"
                                : item.kind === "needs_attention"
                                  ? "需介入"
                                  : item.kind === "checks_failed"
                                    ? "Checks 失败"
                                    : item.kind === "review_concern"
                                      ? "审查建议"
                                      : "待交付"}
                            </Badge>
                          </div>
                          <p className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
                            {item.subtitle}
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant={selected ? "default" : "outline"}
                        data-testid={`attention-jump-${item.taskId}`}
                        onClick={() => jumpToItem(item)}
                      >
                        <span>前往</span>
                        <ArrowRight className="size-3" />
                      </Button>
                    </div>

                    {item.elicitation && (
                      <div className="mt-2.5">
                        <ElicitationCard item={item.elicitation} projectId={item.projectId} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
