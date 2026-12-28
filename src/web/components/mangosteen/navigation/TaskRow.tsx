import { memo, useRef, useState } from "react";
import {
  Archive,
  Check,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { TaskSummary } from "../../../../core/types.ts";
import { api } from "../../../api.ts";
import { ApiError } from "../../../api_error.ts";
import { DIFF_MINUS_SIGN } from "../../../lib/diffLabels.ts";
import {
  makeTaskUnreadKey,
  resolveTaskIndicator,
  type TaskIndicatorTone,
} from "../../../lib/taskStatusIndicator.ts";
import { cn } from "../../../lib/utils.ts";
import { invalidateProjectTasks } from "../../../queries.ts";
import { streamTaskKey, useStreamStore } from "../../../stores/streamStore.ts";
import { useUiStore } from "../../../stores/uiStore.ts";
import { Button } from "../../ui/button.tsx";
import { Input } from "../../ui/input.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu.tsx";
import {
  formatPrStateLabel,
  formatRelativeTime,
  resolveTaskRowSubtitle,
} from "./taskRowModel.ts";

export interface TaskOverlapInfo {
  taskId: string;
  taskTitle: string;
  files: string[];
}

export interface TaskRowProps {
  task: TaskSummary;
  projectId: string | null;
  isGeneral?: boolean;
  overlaps?: TaskOverlapInfo[];
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}

function glyphDotClass(tone: Exclude<TaskIndicatorTone, "running">): string {
  switch (tone) {
    case "decision":
      return "bg-[var(--status-warning-raw)] shadow-[0_0_0_3px_var(--status-warning-soft)]";
    case "error":
      return "bg-[var(--status-danger-raw)] shadow-[0_0_0_3px_var(--status-danger-soft)]";
    case "ready":
      return "bg-[var(--status-success-raw)]";
    case "unread":
      return "bg-brand";
    case "closed":
    case "idle":
    default:
      return "bg-muted-foreground/40";
  }
}

function subtitlePriorityClass(priority: "needs" | "running" | "failed" | "ready" | "preview"): string {
  switch (priority) {
    case "needs":
      return "font-medium text-[var(--status-warning-text)]";
    case "running":
      return "font-medium text-[var(--status-info-text)]";
    case "failed":
      return "font-medium text-[var(--status-danger-text)]";
    case "ready":
      return "font-medium text-[var(--status-success-text)]";
    case "preview":
    default:
      return "text-[var(--text-tertiary)]";
  }
}

export const TaskRow = memo(function TaskRow({
  task,
  projectId,
  isGeneral = false,
  overlaps,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: TaskRowProps) {
  const taskKey = streamTaskKey(projectId, task.id);
  const unreadKey = makeTaskUnreadKey(projectId, task.id);

  // Subscribe ONLY to lightweight per-task primitive slices — NEVER activeRuns/deltasByRun/tracesByRun.
  const liveRunStatus = useStreamStore((s) => s.activeRunStatusByTaskKey[taskKey]);
  const liveElicitationCount = useStreamStore((s) => s.pendingElicitationCountByTaskKey[taskKey] ?? 0);

  const isSelected = useUiStore(
    (s) => s.selectedTaskId === task.id && (s.activeProjectId ?? null) === (projectId ?? null),
  );
  const isUnread = useUiStore((s) => Boolean(s.taskUnread.unread[unreadKey]));

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const cancelRenameRef = useRef(false);

  const commitRename = async () => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const clean = renameText.trim();
    setRenaming(false);
    if (!clean || clean === task.title) return;
    try {
      await api.updateTask(task.id, { title: clean }, projectId);
      invalidateProjectTasks(projectId, task.id);
    } catch (err) {
      useUiStore.getState().showToast(err instanceof Error ? err.message : "重命名失败", "error");
    }
  };

  const handleTogglePin = async () => {
    const nextPinned = !task.pinned;
    try {
      await api.updateTask(task.id, { pinned: nextPinned }, projectId);
      invalidateProjectTasks(projectId, task.id);
      useUiStore.getState().showToast(
        nextPinned
          ? isGeneral
            ? "已置顶会话"
            : "已置顶任务"
          : isGeneral
            ? "已取消置顶会话"
            : "已取消置顶",
        "success",
      );
    } catch (err) {
      useUiStore.getState().showToast(err instanceof Error ? err.message : "置顶操作失败", "error");
    }
  };

  const handleClose = async () => {
    const ui = useUiStore.getState();
    try {
      const res = await api.closeTask(task.id, {}, projectId);
      ui.markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        liveUi.selectTask(null, projectId);
      }
      liveUi.showToast(
        isGeneral ? "已关闭会话" : res.worktreeCleaned ? "已关闭并自动清理空 Worktree" : "已关闭任务",
        "success",
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.details?.needsWorktreeDecision) {
        onDirtyClosePrompt(task, projectId);
        return;
      }
      ui.showToast(err instanceof Error ? err.message : "关闭失败", "error");
    }
  };

  const handleReopen = async () => {
    const ui = useUiStore.getState();
    try {
      await api.reopenTask(task.id, projectId);
      invalidateProjectTasks(projectId, task.id);
      ui.selectTask(task.id, projectId);
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : "重新打开失败", "error");
    }
  };

  const handleDelete = async () => {
    const ui = useUiStore.getState();
    try {
      await api.deleteTask(task.id, false, projectId);
      ui.markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        liveUi.selectTask(null, projectId, { history: "replace" });
      }
      liveUi.showToast(isGeneral ? "已删除会话" : "已删除任务", "success");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onForceDeletePrompt(task, projectId);
        return;
      }
      ui.showToast(err instanceof Error ? err.message : "删除失败", "error");
    }
  };

  if (renaming) {
    return (
      <div className="flex items-center gap-1 px-2 py-1" data-testid={`sidebar-task-${task.id}`}>
        <Input
          size="sm"
          autoFocus
          aria-label="编辑任务标题"
          value={renameText}
          onChange={(e) => setRenameText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commitRename();
            if (e.key === "Escape") {
              cancelRenameRef.current = true;
              setRenaming(false);
            }
          }}
          onBlur={() => void commitRename()}
          className="flex-1 text-xs"
        />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="保存标题"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void commitRename()}
        >
          <Check aria-hidden="true" className="size-3.5" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="取消重命名"
          onMouseDown={(e) => {
            e.preventDefault();
            cancelRenameRef.current = true;
          }}
          onClick={() => setRenaming(false)}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
    );
  }

  const liveRunning = liveRunStatus === "running";
  const effectiveElicitationCount = Math.max(liveElicitationCount, task.waitingElicitationCount ?? 0);
  const indicator = resolveTaskIndicator(
    {
      ...task,
      isRunning: Boolean(liveRunning || task.isRunning),
      waitingElicitationCount: effectiveElicitationCount,
    },
    { isUnread },
  );

  const pr = !isGeneral ? (task.pr ?? null) : null;
  const prStateText = pr ? formatPrStateLabel(pr) : "";
  const prTitlePart = pr ? ` · PR #${pr.number}（${prStateText}）` : "";
  const branchTitlePart = !isGeneral
    ? task.branchMode === "attach" && task.branch
      ? ` · 续写 ${task.branch}`
      : task.branch
        ? ` · ${task.branch}${task.baseBranch ? ` → ${task.baseBranch}` : ""}`
        : ""
    : "";

  const overlapCount = isGeneral ? 0 : (overlaps?.length ?? 0);
  const overlapTooltip = overlapCount
    ? `与 ${overlapCount} 个并行任务共享修改文件：\n${overlaps!
        .map(
          (o) =>
            `• ${o.taskTitle}（${o.files.slice(0, 3).join(", ")}${o.files.length > 3 ? ` 等 ${o.files.length} 个文件` : ""}）`,
        )
        .join("\n")}`
    : undefined;

  const subtitle = resolveTaskRowSubtitle({
    task,
    isGeneral,
    liveRunning,
    liveElicitationCount,
  });

  const hasDiffStats =
    subtitle.priority === "ready" &&
    ((subtitle.diffAdditions ?? 0) > 0 || (subtitle.diffDeletions ?? 0) > 0);

  return (
    <div
      data-testid={`sidebar-task-${task.id}`}
      data-selected={isSelected ? "true" : undefined}
      data-unread={isUnread ? "true" : undefined}
      title={`${task.title}${task.pinned ? " · 已置顶" : ""}${prTitlePart}${branchTitlePart} · ${formatRelativeTime(task.updatedAt)}`}
      className={cn(
        "group relative flex items-stretch rounded-lg transition-colors",
        isSelected
          ? "bg-accent text-foreground before:absolute before:inset-y-2 before:start-0 before:w-[2.5px] before:rounded-full before:bg-brand"
          : "text-foreground/90 hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <button
        type="button"
        data-testid={`task-select-btn-${task.id}`}
        aria-current={isSelected ? "page" : undefined}
        onClick={() => {
          const ui = useUiStore.getState();
          if (projectId && projectId !== ui.activeProjectId) {
            void api.activateHubProject(projectId).catch(() => {});
          }
          ui.markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
          ui.selectTask(task.id, projectId);
          if (typeof window !== "undefined" && window.innerWidth < 640) {
            ui.setSidebarOpen(false);
          }
        }}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* Leading workflow status glyph */}
        <span
          data-testid={`task-status-indicator-${task.id}`}
          data-status-tone={indicator.tone}
          className="flex h-[18px] w-3.5 shrink-0 items-center justify-center"
          title={indicator.label}
        >
          {indicator.tone === "running" ? (
            <Loader2
              aria-hidden="true"
              className="size-3 animate-spin text-[var(--status-info-text)] motion-reduce:animate-none"
            />
          ) : (
            <span className={cn("size-[7px] rounded-full", glyphDotClass(indicator.tone))} />
          )}
        </span>

        {/* 2-line single-slot body */}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* Line 1: Title (bold ONLY when unread; active uses fill without bolding) + top-right meta */}
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[13px] leading-[18px] text-foreground",
                isUnread ? "font-semibold" : "font-normal",
              )}
            >
              {task.title}
            </span>
            {task.pinned && (
              <span
                className="shrink-0 text-brand/75"
                title="已置顶"
                data-testid={`task-pinned-icon-${task.id}`}
              >
                <Pin aria-hidden="true" className="size-3 rotate-45" />
              </span>
            )}
            {overlapCount > 0 && (
              <span
                className="shrink-0 text-warning"
                title={overlapTooltip}
                data-testid={`sidebar-overlap-${task.id}`}
              >
                <GitCompareArrows aria-hidden="true" className="size-3" />
              </span>
            )}
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-[18px] tabular-nums text-[var(--text-tertiary)] group-hover:invisible group-focus-within:invisible group-has-[[data-popup-open]]:invisible">
              {pr && (
                <span
                  data-testid={`sidebar-task-pr-${task.id}`}
                  data-pr-state={pr.state}
                  data-pr-ci={pr.ciStatus ?? ""}
                  title={`PR #${pr.number} · ${prStateText}`}
                  className={cn(
                    "inline-flex items-center justify-center",
                    pr.state === "merged"
                      ? "text-brand/80"
                      : pr.state === "closed"
                        ? "text-muted-foreground/60"
                        : pr.ciStatus === "failure"
                          ? "text-destructive"
                          : "text-success-foreground/80",
                  )}
                >
                  {pr.state === "merged" ? (
                    <GitMerge aria-hidden="true" className="size-3" />
                  ) : (
                    <GitPullRequest aria-hidden="true" className="size-3" />
                  )}
                </span>
              )}
              {isUnread && (
                <span aria-label="未读" className="size-1.5 shrink-0 rounded-full bg-brand" />
              )}
              <span>{formatRelativeTime(task.updatedAt)}</span>
            </span>
          </span>

          {/* Line 2: Strict single-line priority subtitle */}
          <span
            data-testid={`task-row-subtitle-${task.id}`}
            data-subtitle-priority={subtitle.priority}
            className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-[11.5px] leading-4 text-[var(--text-tertiary)]"
          >
            {subtitle.label && (
              <span
                className={cn(
                  "truncate",
                  subtitlePriorityClass(subtitle.priority),
                  subtitle.isMono && "font-mono text-[11px]",
                )}
              >
                {subtitle.label}
              </span>
            )}
            {hasDiffStats && (
              <>
                <span aria-hidden="true" className="shrink-0 opacity-60">
                  ·
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                  {(subtitle.diffAdditions ?? 0) > 0 && (
                    <span className="text-[var(--status-success-text)]">+{subtitle.diffAdditions}</span>
                  )}
                  {(subtitle.diffDeletions ?? 0) > 0 && (
                    <span className="text-[var(--status-danger-text)]">
                      {DIFF_MINUS_SIGN}
                      {subtitle.diffDeletions}
                    </span>
                  )}
                </span>
              </>
            )}
            {subtitle.branchBadge && (
              <>
                {(subtitle.label || hasDiffStats) && (
                  <span aria-hidden="true" className="shrink-0 opacity-60">
                    ·
                  </span>
                )}
                <span
                  data-testid={`sidebar-task-branch-${task.id}`}
                  title={branchTitlePart.replace(/^ · /, "")}
                  className="max-w-[96px] shrink-0 truncate font-mono text-[10.5px] text-muted-foreground"
                >
                  {subtitle.branchBadge}
                </span>
              </>
            )}
          </span>
        </span>
      </button>

      {/* Sibling overflow menu button — NEVER nested inside <button>; touch-visible on coarse pointers */}
      <div
        className="touch-visible pointer-events-none absolute top-1.5 right-1.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100"
        onClick={(e) => e.stopPropagation()}
      >
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="任务操作"
                data-testid={`task-menu-btn-${task.id}`}
                className="size-5 rounded-md bg-[var(--surface-navigator)]/90 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <MoreHorizontal aria-hidden="true" className="size-3.5" />
              </Button>
            }
          />
          <MenuPopup align="end" sideOffset={4} className="min-w-36">
            <MenuItem
              data-testid={`task-pin-item-${task.id}`}
              onClick={() => void handleTogglePin()}
            >
              {task.pinned ? (
                <>
                  <PinOff aria-hidden="true" className="size-3.5" />
                  <span>取消置顶</span>
                </>
              ) : (
                <>
                  <Pin aria-hidden="true" className="size-3.5" />
                  <span>{isGeneral ? "置顶会话" : "置顶任务"}</span>
                </>
              )}
            </MenuItem>
            <MenuItem
              onClick={() => {
                setRenaming(true);
                setRenameText(task.title);
              }}
            >
              <Pencil aria-hidden="true" className="size-3.5" />
              <span>重命名</span>
            </MenuItem>
            {task.status === "open" ? (
              <MenuItem onClick={() => void handleClose()}>
                <Archive aria-hidden="true" className="size-3.5" />
                <span>{isGeneral ? "关闭会话" : "关闭任务"}</span>
              </MenuItem>
            ) : (
              <MenuItem onClick={() => void handleReopen()}>
                <RotateCcw aria-hidden="true" className="size-3.5" />
                <span>重新打开</span>
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem variant="destructive" onClick={() => void handleDelete()}>
              <Trash2 aria-hidden="true" className="size-3.5" />
              <span>删除</span>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
});
