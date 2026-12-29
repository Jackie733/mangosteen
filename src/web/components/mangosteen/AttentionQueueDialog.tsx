import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FolderGit2,
  HelpCircle,
  Inbox,
  MessageSquare,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type PendingElicitationItem, type TaskSummary, type WorkspaceKind } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { DIFF_MINUS_SIGN } from "../../lib/diffLabels.ts";
import { resolveSafeDialogFinalFocus } from "../../lib/focusTrap.ts";
import { cn } from "../../lib/utils.ts";
import { useHubAttentionQuery } from "../../queries.ts";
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
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { ElicitationCard } from "./ElicitationCard.tsx";

export type AttentionQueueTaskInput = TaskSummary & {
  projectId?: string | null;
  projectName?: string;
  workspaceKind?: WorkspaceKind;
};

export type AttentionQueueElicitationInput = PendingElicitationItem & {
  projectName?: string;
  workspaceKind?: WorkspaceKind;
};

export interface AttentionQueueItem {
  key: string;
  priority: number;
  kind: "elicitation" | "needs_attention" | "checks_failed" | "review_concern" | "ready_to_deliver";
  taskId: string;
  projectId: string | null;
  projectName?: string;
  workspaceKind?: WorkspaceKind;
  title: string;
  subtitle: string;
  elicitation?: PendingElicitationItem;
  task?: TaskSummary;
}

export function buildAttentionQueueItems(
  activeProjectId: string | null,
  tasks: readonly AttentionQueueTaskInput[],
  elicitations: readonly AttentionQueueElicitationInput[],
): AttentionQueueItem[] {
  const items: AttentionQueueItem[] = [];
  const makeScopedKey = (pid: string | null, tid: string) => `${pid ?? "__local__"}::${tid}`;
  const taskByScopedKey = new Map<string, AttentionQueueTaskInput>();
  const taskById = new Map<string, AttentionQueueTaskInput>();
  for (const t of tasks) {
    const pid = t.projectId !== undefined ? t.projectId : activeProjectId;
    taskByScopedKey.set(makeScopedKey(pid, t.id), t);
    if (!taskById.has(t.id)) taskById.set(t.id, t);
  }
  const elicitationTaskKeys = new Set<string>();

  for (const el of elicitations) {
    const elProjectId = el.projectId !== undefined ? el.projectId : activeProjectId;
    const scopedKey = makeScopedKey(elProjectId, el.taskId);
    elicitationTaskKeys.add(scopedKey);
    const task = taskByScopedKey.get(scopedKey) ?? taskById.get(el.taskId);
    items.push({
      key: `el:${el.elicitationId}`,
      priority: 0,
      kind: "elicitation",
      taskId: el.taskId,
      projectId: elProjectId,
      projectName: el.projectName ?? task?.projectName,
      workspaceKind: el.workspaceKind ?? task?.workspaceKind,
      title: task?.title || el.taskId,
      subtitle: "",
      elicitation: el,
      task,
    });
  }

  for (const task of tasks) {
    if (task.status === "closed") continue;
    const taskProjectId = task.projectId !== undefined ? task.projectId : activeProjectId;
    const scopedKey = makeScopedKey(taskProjectId, task.id);
    if (task.derivedStatus === "needs_attention") {
      if (elicitationTaskKeys.has(scopedKey) && !task.attentionReason) continue;
      items.push({
        key: `att:${scopedKey}`,
        priority: 1,
        kind: "needs_attention",
        taskId: task.id,
        projectId: taskProjectId,
        projectName: task.projectName,
        workspaceKind: task.workspaceKind,
        title: task.title,
        subtitle: task.attentionReason ?? (task.hasPendingQuestions ? "有待回答的问题" : ""),
        task,
      });
    } else if (task.derivedStatus === "checks_failed") {
      items.push({
        key: `chk:${scopedKey}`,
        priority: 2,
        kind: "checks_failed",
        taskId: task.id,
        projectId: taskProjectId,
        projectName: task.projectName,
        workspaceKind: task.workspaceKind,
        title: task.title,
        subtitle: "",
        task,
      });
    } else if (task.derivedStatus === "review_concern") {
      items.push({
        key: `rev:${scopedKey}`,
        priority: 3,
        kind: "review_concern",
        taskId: task.id,
        projectId: taskProjectId,
        projectName: task.projectName,
        workspaceKind: task.workspaceKind,
        title: task.title,
        subtitle: "",
        task,
      });
    } else if (task.derivedStatus === "ready_to_deliver") {
      items.push({
        key: `rdy:${scopedKey}`,
        priority: 4,
        kind: "ready_to_deliver",
        taskId: task.id,
        projectId: taskProjectId,
        projectName: task.projectName,
        workspaceKind: task.workspaceKind,
        title: task.title,
        subtitle:
          task.diffStats.filesChanged > 0
            ? `+${task.diffStats.additions} ${DIFF_MINUS_SIGN}${task.diffStats.deletions} · ${task.diffStats.filesChanged} 个文件`
            : "",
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
  returnFocusTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const resolvedElicitationIds = useStreamStore((s) => s.resolvedElicitationIds);

  const { data: attentionData } = useHubAttentionQuery(open);
  const mergedElicitations = useMemo<AttentionQueueElicitationInput[]>(() => {
    const byId = new Map<string, AttentionQueueElicitationInput>();
    for (const el of attentionData?.elicitations ?? []) {
      if (el.elicitationId in resolvedElicitationIds) continue;
      byId.set(el.elicitationId, el);
    }
    for (const el of pendingElicitations) {
      if (el.elicitationId in resolvedElicitationIds) continue;
      const existing = byId.get(el.elicitationId);
      byId.set(el.elicitationId, existing ? { ...existing, ...el } : el);
    }
    return Array.from(byId.values());
  }, [attentionData?.elicitations, pendingElicitations, resolvedElicitationIds]);

  const items = useMemo(
    () => buildAttentionQueueItems(activeProjectId, attentionData?.tasks ?? [], mergedElicitations),
    [activeProjectId, attentionData?.tasks, mergedElicitations],
  );

  const decisionItems = useMemo(
    () => items.filter((item) => item.kind !== "ready_to_deliver"),
    [items],
  );
  const readyItems = useMemo(
    () => items.filter((item) => item.kind === "ready_to_deliver"),
    [items],
  );

  const [activeIdx, setActiveIdx] = useState(0);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const closedByJumpRef = useRef(false);

  useEffect(() => {
    if (open) {
      setActiveIdx(0);
      closedByJumpRef.current = false;
      if (popupRef.current && !popupRef.current.contains(document.activeElement)) {
        bodyRef.current?.focus({ preventScroll: true });
      }
      requestAnimationFrame(() => {
        if (popupRef.current && !popupRef.current.contains(document.activeElement)) {
          bodyRef.current?.focus({ preventScroll: true });
        }
      });
    }
  }, [open]);

  useEffect(() => {
    if (activeIdx >= items.length && items.length > 0) {
      setActiveIdx(items.length - 1);
    }
  }, [activeIdx, items.length]);

  const jumpToItem = useCallback(
    (item: AttentionQueueItem) => {
      closedByJumpRef.current = true;
      if (item.projectId && item.projectId !== activeProjectId) {
        void api.activateHubProject(item.projectId).catch(() => {});
      }
      selectTask(item.taskId, item.projectId);
      const isGeneral = item.workspaceKind === "general" || item.projectId === GENERAL_WORKSPACE_ID;
      if (!isGeneral) {
        if (item.kind === "ready_to_deliver" || item.kind === "review_concern") {
          showRightPanelTab("diff");
        } else if (item.kind === "checks_failed") {
          showRightPanelTab("checks");
        }
      }
      onOpenChange(false);
    },
    [activeProjectId, onOpenChange, selectTask, showRightPanelTab],
  );

  useEffect(() => {
    if (!open || items.length === 0) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const insideDialog = Boolean(popupRef.current && target && popupRef.current.contains(target));
      const insideDialogInput =
        insideDialog &&
        Boolean(
          target &&
            (target.tagName === "INPUT" ||
              target.tagName === "TEXTAREA" ||
              target.tagName === "SELECT" ||
              target.isContentEditable),
        );
      if (insideDialogInput) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((idx) => {
          const next = (idx + 1) % items.length;
          itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((idx) => {
          const next = (idx - 1 + items.length) % items.length;
          itemRefs.current[next]?.scrollIntoView({ block: "nearest" });
          return next;
        });
      } else if (e.key === "Home") {
        e.preventDefault();
        setActiveIdx(0);
        itemRefs.current[0]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "End") {
        e.preventDefault();
        const last = items.length - 1;
        setActiveIdx(last);
        itemRefs.current[last]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        if (insideDialog && target && target.closest("button, a, [role='radio'], [role='checkbox']")) return;
        const current = items[activeIdx];
        if (current && current.kind !== "elicitation") {
          e.preventDefault();
          jumpToItem(current);
        }
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [open, items, activeIdx, jumpToItem]);

  const renderItemRow = (item: AttentionQueueItem, idx: number) => {
    const selected = idx === activeIdx;
    return (
      <div
        key={item.key}
        ref={(el) => {
          itemRefs.current[idx] = el;
        }}
        data-testid={`attention-item-${item.taskId}`}
        data-active={selected ? "true" : undefined}
        onMouseEnter={() => setActiveIdx(idx)}
        className={cn(
          "px-3 py-3 transition-colors first:rounded-t-lg last:rounded-b-lg",
          selected ? "bg-accent" : "hover:bg-accent/60",
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            {item.kind === "elicitation" ? (
              <HelpCircle className="mt-0.5 size-4 shrink-0 text-[var(--status-warning-text)]" aria-hidden="true" />
            ) : item.kind === "needs_attention" ? (
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive-foreground" aria-hidden="true" />
            ) : item.kind === "checks_failed" ? (
              <XCircle className="mt-0.5 size-4 shrink-0 text-destructive-foreground" aria-hidden="true" />
            ) : item.kind === "review_concern" ? (
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning-foreground" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-foreground" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">
                  {item.title}
                </span>
                {item.projectName && (
                  <Badge size="sm" variant="outline" className="gap-1 font-normal text-muted-foreground">
                    {item.workspaceKind === "general" || item.projectId === GENERAL_WORKSPACE_ID ? (
                      <MessageSquare aria-hidden="true" className="size-3" />
                    ) : (
                      <FolderGit2 aria-hidden="true" className="size-3" />
                    )}
                    <span className="max-w-[110px] truncate">{item.projectName}</span>
                  </Badge>
                )}
                <Badge
                  size="sm"
                  variant={
                    item.kind === "elicitation"
                      ? "warning"
                      : item.kind === "needs_attention" || item.kind === "checks_failed"
                        ? "error"
                        : item.kind === "review_concern"
                          ? "warning"
                          : "success"
                  }
                >
                  {item.kind === "elicitation"
                    ? "待确认"
                    : item.kind === "needs_attention"
                      ? "待处理"
                      : item.kind === "checks_failed"
                        ? "检查失败"
                        : item.kind === "review_concern"
                          ? "审查建议"
                          : "待交付"}
                </Badge>
              </div>
              {item.subtitle && (
                <p className="mt-1 truncate font-mono text-xs text-muted-foreground tabular-nums">
                  {item.subtitle}
                </p>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="xs"
            variant={selected ? "outline" : "ghost"}
            data-testid={`attention-jump-${item.taskId}`}
            aria-label={`前往 ${item.title}`}
            onClick={() => jumpToItem(item)}
          >
            <span>前往</span>
            <ArrowRight className="size-3" aria-hidden="true" />
          </Button>
        </div>

        {item.elicitation && (
          <div className="mt-3">
            <ElicitationCard item={item.elicitation} projectId={item.projectId} />
          </div>
        )}
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        ref={popupRef}
        className="max-h-[82vh] max-w-xl"
        data-testid="attention-queue-dialog"
        initialFocus={bodyRef}
        finalFocus={() =>
          closedByJumpRef.current ? false : resolveSafeDialogFinalFocus(returnFocusTo)
        }
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <Inbox className="size-4 text-brand" aria-hidden="true" />
            <span>待处理队列</span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            按需要处理与决策、待交付分组显示任务；使用上下方向键选择，回车前往，Esc 关闭。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="pt-2">
          <div ref={bodyRef} tabIndex={-1} className="outline-none">
            {items.length === 0 ? (
              <Empty data-testid="attention-queue-empty" className="gap-2 py-8">
                <EmptyHeader>
                  <EmptyMedia className="mb-1">
                    <CheckCircle2 className="size-6 text-success" aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle className="text-sm font-medium text-muted-foreground">
                    暂无待处理
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="flex flex-col gap-4" data-testid="attention-queue-groups">
                {decisionItems.length > 0 && (
                  <section
                    aria-labelledby="attention-group-decision-heading"
                    data-testid="attention-group-decision"
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between px-1">
                      <h3
                        id="attention-group-decision-heading"
                        className="text-xs font-semibold text-foreground"
                      >
                        需要处理与决策
                      </h3>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {decisionItems.length}
                      </span>
                    </div>
                    <div
                      className="flex flex-col divide-y divide-border rounded-lg border border-border/70"
                      data-testid="attention-queue-list"
                    >
                      {decisionItems.map((item, idx) => renderItemRow(item, idx))}
                    </div>
                  </section>
                )}
                {readyItems.length > 0 && (
                  <section
                    aria-labelledby="attention-group-ready-heading"
                    data-testid="attention-group-ready"
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between px-1">
                      <h3
                        id="attention-group-ready-heading"
                        className="text-xs font-semibold text-foreground"
                      >
                        待交付
                      </h3>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {readyItems.length}
                      </span>
                    </div>
                    <div
                      className="flex flex-col divide-y divide-border rounded-lg border border-border/70"
                      data-testid={
                        decisionItems.length === 0
                          ? "attention-queue-list"
                          : "attention-queue-ready-list"
                      }
                    >
                      {readyItems.map((item, offset) =>
                        renderItemRow(item, decisionItems.length + offset),
                      )}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </DialogPanel>

        <div className="flex items-center justify-between border-t border-border bg-[var(--surface-sunken)] px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-3">
            <span>↑↓ 选择</span>
            <span>↵ 前往</span>
          </span>
          <span>Esc 关闭</span>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
