import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  FolderGit2,
  FolderPlus,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  Inbox,
  Laptop,
  Loader2,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Server,
  Settings,
  Smartphone,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus, type TaskSummary } from "../../../core/types.ts";
import { api, type HubGeneralWorkspaceSummary, type HubProjectSummary, type NodeSummary } from "../../api.ts";
import { ApiError } from "../../api_error.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { hasOpenFloatingPopup, hasOpenModalDialog, trapTabKey } from "../../lib/focusTrap.ts";
import { isMultiNodeHub, LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import { collectInboxTasks } from "../../lib/inbox.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { getThemeModeLabel } from "../../lib/theme.ts";
import {
  makeTaskUnreadKey,
  resolveTaskIndicator,
  sortTasksForSidebar,
  taskIndicatorDotClass,
} from "../../lib/taskStatusIndicator.ts";
import { cn } from "../../lib/utils.ts";
import {
  invalidateProjectTasks,
  queryClient,
  qk,
  useHubStateQuery,
  useProjectQuery,
  useTasksQuery,
  useWorktreeOverlapsQuery,
} from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore, type TaskListFilter } from "../../stores/uiStore.ts";
import { BrandMark } from "../BrandMark.tsx";
import {
  DesktopHubSwitcher,
  handleDesktopHeaderDoubleClick,
  useDesktopRuntimeInfo,
} from "./DesktopTitlebar.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Menu, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { getGlobalSearchShortcutHint } from "./GlobalSearchDialog.tsx";
import { HubStateErrorState, HubStateLoadingState, TaskListErrorState } from "./LoadingStates.tsx";
import { MangosteenPanel } from "./MangosteenPanel.tsx";

const GENERAL_PREVIEW_LIMIT = 5;

function nodeCollapseKey(nodeId: string): string {
  return `node:${nodeId}`;
}

function projectCollapseKey(key: string): string {
  return `project:${key}`;
}

function isAttentionStatus(status: TaskDerivedStatus): boolean {
  return status === "needs_attention" || status === "checks_failed" || status === "review_concern";
}

export type HubSidebarStatus = "loading" | "error" | "ready";

export function resolveHubSidebarStatus(input: {
  hasData: boolean;
  isLoading: boolean;
  isError: boolean;
}): HubSidebarStatus {
  if (input.hasData) return "ready";
  if (input.isError) return "error";
  return "loading";
}

export function shouldShowTaskListError(input: {
  isError: boolean;
  hasData: boolean;
  dataUpdatedAt: number;
}): boolean {
  return input.isError && (!input.hasData || input.dataUpdatedAt === 0);
}

function useDelayedLoading(active: boolean, delayMs = 150): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return visible;
}

function useIsNarrowViewport(): boolean {
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 639px)").matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => setIsNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return isNarrow;
}

function sortProjectsForSidebar<T extends { pinned?: boolean }>(items: T[]): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.item.pinned)) - Number(Boolean(a.item.pinned));
      if (pinDiff !== 0) return pinDiff;
      return a.idx - b.idx;
    })
    .map((x) => x.item);
}

function formatRelative(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

interface SidebarProjectView {
  id: string | null;
  name: string;
  root: string;
  pinned: boolean;
  isGitRepo: boolean;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  initialized: boolean;
  nodeId: string;
  nodeName: string;
  nodeOnline: boolean;
}

function AttentionCountPill({ count, title }: { count: number; title?: string }) {
  if (count <= 0) return null;
  return (
    <span
      title={title ?? `${count} 个待处理`}
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive"
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
      <span>{count}</span>
    </span>
  );
}

function TaskRowsList({
  items,
  projectId,
  isGeneral = false,
  nested = false,
  overlapsByTask = {},
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  items: TaskSummary[];
  projectId: string | null;
  isGeneral?: boolean;
  nested?: boolean;
  overlapsByTask?: Record<string, Array<{ taskId: string; taskTitle: string; files: string[] }>>;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const unreadTasks = useUiStore((s) => s.taskUnread.unread);
  const selectTask = useUiStore((s) => s.selectTask);
  const markTaskRead = useUiStore((s) => s.markTaskRead);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const showToast = useUiStore((s) => s.showToast);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const cancelRenameRef = useRef(false);

  const commitRename = async (taskId: string) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }
    const clean = renameText.trim();
    setRenamingId(null);
    if (!clean) return;
    try {
      await api.updateTask(taskId, { title: clean }, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重命名失败", "error");
    }
  };

  const handleTogglePin = async (task: TaskSummary) => {
    const nextPinned = !task.pinned;
    try {
      await api.updateTask(task.id, { pinned: nextPinned }, projectId);
      invalidateProjectTasks(projectId, task.id);
      showToast(
        nextPinned ? (isGeneral ? "已置顶会话" : "已置顶任务") : (isGeneral ? "已取消置顶会话" : "已取消置顶"),
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "置顶操作失败", "error");
    }
  };

  const handleClose = async (task: TaskSummary) => {
    try {
      const res = await api.closeTask(task.id, {}, projectId);
      markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        selectTask(null, projectId);
      }
      showToast(
        isGeneral ? "已关闭会话" : res.worktreeCleaned ? "已关闭并自动清理空 Worktree" : "已关闭任务",
        "success",
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.details?.needsWorktreeDecision) {
        onDirtyClosePrompt(task, projectId);
        return;
      }
      showToast(err instanceof Error ? err.message : "关闭失败", "error");
    }
  };

  const handleReopen = async (task: TaskSummary) => {
    try {
      await api.reopenTask(task.id, projectId);
      invalidateProjectTasks(projectId, task.id);
      selectTask(task.id, projectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重新打开失败", "error");
    }
  };

  const handleDelete = async (task: TaskSummary) => {
    try {
      await api.deleteTask(task.id, false, projectId);
      markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        selectTask(null, projectId, { history: "replace" });
      }
      showToast(isGeneral ? "已删除会话" : "已删除任务", "success");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onForceDeletePrompt(task, projectId);
        return;
      }
      showToast(err instanceof Error ? err.message : "删除失败", "error");
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-0.5",
        isGeneral
          ? "px-2"
          : nested
            ? "ml-[26px] mr-2 border-l border-border/70 pl-2"
            : "ml-[18px] mr-2 border-l border-border/70 pl-2",
      )}
    >
      {items.map((task) => {
        const isSelected = selectedTaskId === task.id && (activeProjectId ?? null) === (projectId ?? null);
        const pr = !isGeneral ? (task.pr ?? null) : null;
        const prStateText = pr
          ? pr.state === "merged"
            ? "已合并"
            : pr.state === "closed"
              ? "已关闭"
              : pr.ciStatus === "failure"
                ? "CI 失败"
                : "开放中"
          : "";
        const prTitlePart = pr ? ` · PR #${pr.number}（${prStateText}）` : "";
        const overlaps = isGeneral ? undefined : overlapsByTask[task.id];
        const overlapCount = overlaps?.length ?? 0;
        const overlapTooltip = overlapCount
          ? `与 ${overlapCount} 个并行任务共享修改文件：\n${overlaps!
              .map(
                (o) =>
                  `• ${o.taskTitle}（${o.files.slice(0, 3).join(", ")}${o.files.length > 3 ? ` 等 ${o.files.length} 个文件` : ""}）`,
              )
              .join("\n")}`
          : undefined;

        if (renamingId === task.id) {
          return (
            <div key={task.id} className="flex items-center gap-1 py-1">
              <Input
                size="sm"
                autoFocus
                aria-label="编辑任务标题"
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitRename(task.id);
                  if (e.key === "Escape") {
                    cancelRenameRef.current = true;
                    setRenamingId(null);
                  }
                }}
                onBlur={() => void commitRename(task.id)}
                className="flex-1 text-xs"
              />
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="保存标题"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void commitRename(task.id)}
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
                onClick={() => setRenamingId(null)}
              >
                <X aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          );
        }

        const sidebarBranchLabel = !isGeneral
          ? task.branchMode === "attach" && task.branch
            ? task.branch
            : task.baseBranch && task.baseBranch !== "main" && task.baseBranch !== "master"
              ? task.baseBranch
              : null
          : null;
        const branchTitlePart = !isGeneral
          ? task.branchMode === "attach" && task.branch
            ? ` · 续写 ${task.branch}`
            : task.branch
              ? ` · ${task.branch}${task.baseBranch ? ` → ${task.baseBranch}` : ""}`
              : ""
          : "";

        const indicator = resolveTaskIndicator(task, {
          isUnread: Boolean(unreadTasks[makeTaskUnreadKey(projectId, task.id)]),
        });

        return (
          <div
            key={task.id}
            data-testid={`sidebar-task-${task.id}`}
            title={`${task.title}${task.pinned ? " · 已置顶" : ""}${prTitlePart}${branchTitlePart} · ${formatRelative(task.updatedAt)}`}
            className={cn(
              "group relative flex items-center gap-1 rounded-md pr-1.5 text-[13px] transition-colors",
              isSelected
                ? "bg-accent font-medium text-foreground before:absolute before:inset-y-1 before:start-0 before:w-0.5 before:rounded-full before:bg-brand"
                : indicator.tone === "unread"
                  ? "text-foreground hover:bg-accent/70"
                  : "text-foreground/80 hover:bg-accent/70 hover:text-foreground",
            )}
          >
            <button
              type="button"
              data-testid={`task-select-btn-${task.id}`}
              aria-current={isSelected ? "page" : undefined}
              onClick={() => {
                if (projectId && projectId !== activeProjectId) {
                  void api.activateHubProject(projectId).catch(() => {});
                }
                markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
                selectTask(task.id, projectId);
                if (typeof window !== "undefined" && window.innerWidth < 640) {
                  setSidebarOpen(false);
                }
              }}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1.5 pl-2 pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                data-testid={`task-status-indicator-${task.id}`}
                data-status-tone={indicator.tone}
                className="flex size-3 shrink-0 items-center justify-center"
                title={indicator.label}
              >
                {indicator.tone === "running" ? (
                  <Loader2
                    aria-hidden="true"
                    className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none"
                  />
                ) : (
                  <span className={cn("size-1.5 rounded-full", taskIndicatorDotClass(indicator.tone))} />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{task.title}</span>
              {sidebarBranchLabel && (
                <span
                  data-testid={`sidebar-task-branch-${task.id}`}
                  title={branchTitlePart.replace(/^ · /, "")}
                  className="max-w-[82px] shrink-0 truncate rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
                >
                  {sidebarBranchLabel}
                </span>
              )}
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
                  <GitCompareArrows aria-hidden="true" className="size-3.5" />
                </span>
              )}
            </button>
            <div className="grid shrink-0 items-center">
              {pr && (
                <span
                  data-testid={`sidebar-task-pr-${task.id}`}
                  data-pr-state={pr.state}
                  data-pr-ci={pr.ciStatus ?? ""}
                  title={`PR #${pr.number} · ${prStateText}`}
                  className={cn(
                    "pointer-events-none col-start-1 row-start-1 flex size-5 items-center justify-center group-hover:invisible group-focus-within:invisible group-has-[[data-popup-open]]:invisible",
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
                    <GitMerge aria-hidden="true" className="size-3.5" />
                  ) : (
                    <GitPullRequest aria-hidden="true" className="size-3.5" />
                  )}
                </span>
              )}
              <div
                className="col-start-1 row-start-1 flex justify-self-end"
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
                        className="size-5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100"
                      >
                        <MoreHorizontal aria-hidden="true" className="size-3.5" />
                      </Button>
                    }
                  />
                  <MenuPopup align="end" sideOffset={4} className="min-w-36">
                    <MenuItem
                      data-testid={`task-pin-item-${task.id}`}
                      onClick={() => void handleTogglePin(task)}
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
                        setRenamingId(task.id);
                        setRenameText(task.title);
                      }}
                    >
                      <Pencil aria-hidden="true" className="size-3.5" />
                      <span>重命名</span>
                    </MenuItem>
                    {task.status === "open" ? (
                      <MenuItem onClick={() => void handleClose(task)}>
                        <Archive aria-hidden="true" className="size-3.5" />
                        <span>{isGeneral ? "关闭会话" : "关闭任务"}</span>
                      </MenuItem>
                    ) : (
                      <MenuItem onClick={() => void handleReopen(task)}>
                        <RotateCcw aria-hidden="true" className="size-3.5" />
                        <span>重新打开</span>
                      </MenuItem>
                    )}
                    <MenuSeparator />
                    <MenuItem variant="destructive" onClick={() => void handleDelete(task)}>
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      <span>删除</span>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SidebarGeneralSection({
  generalWorkspace,
  filter,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  generalWorkspace: HubGeneralWorkspaceSummary;
  filter: TaskListFilter;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskSelectionVersion = useUiStore((s) => s.taskSelectionVersion);
  const selectTask = useUiStore((s) => s.selectTask);
  const syncTaskListUnread = useUiStore((s) => s.syncTaskListUnread);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const isCollapsed = useUiStore((s) => Boolean(s.sidebarCollapsed[GENERAL_WORKSPACE_ID]));
  const setSidebarSectionCollapsed = useUiStore((s) => s.setSidebarSectionCollapsed);

  const [expandedMore, setExpandedMore] = useState(false);
  const lastRevealedGeneralRef = useRef<string | null>(null);

  const apiScope = filter === "closed" ? "closed" : "open";
  const { data, dataUpdatedAt, isLoading, isError, error, refetch } = useTasksQuery(
    GENERAL_WORKSPACE_ID,
    apiScope,
    "",
    true,
  );

  useEffect(() => {
    if (data?.items) {
      syncTaskListUnread(GENERAL_WORKSPACE_ID, data.items);
    }
  }, [data?.items, syncTaskListUnread]);

  const items = useMemo(() => sortTasksForSidebar(data?.items ?? []), [data?.items]);

  const hasOverflow = items.length > GENERAL_PREVIEW_LIMIT;
  const visibleItems = hasOverflow && !expandedMore ? items.slice(0, GENERAL_PREVIEW_LIMIT) : items;

  // Reveal a selected general task beyond the preview tail once per selection, without overriding a later explicit collapse.
  useEffect(() => {
    if (activeProjectId !== GENERAL_WORKSPACE_ID || !selectedTaskId || !data) return;
    const revealKey = `${taskSelectionVersion}:${selectedTaskId}`;
    if (lastRevealedGeneralRef.current === revealKey) return;
    lastRevealedGeneralRef.current = revealKey;
    if (!hasOverflow) return;
    const idx = items.findIndex((t) => t.id === selectedTaskId);
    if (idx >= GENERAL_PREVIEW_LIMIT) {
      setExpandedMore(true);
    }
  }, [activeProjectId, selectedTaskId, taskSelectionVersion, data, hasOverflow, items]);

  const attentionCount = data ? items.filter((t) => isAttentionStatus(t.derivedStatus)).length : generalWorkspace.attentionCount;
  const showInlineLoading = useDelayedLoading(isLoading && !data);
  const showTaskListError = shouldShowTaskListError({ isError, hasData: Boolean(data), dataUpdatedAt });
  const hasContent = showTaskListError || items.length > 0;
  if (filter === "closed" && Boolean(data) && !isLoading && !isError && items.length === 0) {
    return null;
  }

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={(open) => setSidebarSectionCollapsed(GENERAL_WORKSPACE_ID, !open)}
      data-testid="sidebar-general-section"
      data-closed-visible={filter === "closed" ? "true" : undefined}
      className="mb-2 border-b border-border pb-2"
    >
      <div className="group flex items-center justify-between gap-1 px-2.5 py-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-xs font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                activeProjectId === GENERAL_WORKSPACE_ID
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            />
          }
        >
          {showInlineLoading ? (
            <Loader2
              aria-hidden="true"
              data-testid="general-loading-indicator"
              className="size-3 shrink-0 animate-spin text-muted-foreground/75 motion-reduce:animate-none"
            />
          ) : isCollapsed ? (
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          )}
          <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
          <span className="truncate">{generalWorkspace.name}</span>
          {generalWorkspace.runningCount > 0 && (
            <Badge size="sm" variant="brand" className="ms-0.5 tabular-nums">
              {generalWorkspace.runningCount}
            </Badge>
          )}
          {isCollapsed && attentionCount > 0 && <AttentionCountPill count={attentionCount} />}
          {isCollapsed && generalWorkspace.runningCount === 0 && attentionCount === 0 && items.length > 0 && (
            <span className="ms-0.5 text-[11px] font-normal tabular-nums text-muted-foreground/70">
              {items.length}
            </span>
          )}
        </CollapsibleTrigger>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-testid={`new-task-btn-${GENERAL_WORKSPACE_ID}`}
            aria-label={`新建${generalWorkspace.name}`}
            title={`新建${generalWorkspace.name}`}
            className="size-6 text-muted-foreground hover:text-foreground"
            onClick={async () => {
              if (activeProjectId !== GENERAL_WORKSPACE_ID) {
                await api.activateHubProject(GENERAL_WORKSPACE_ID).catch(() => {});
              }
              selectTask(null, GENERAL_WORKSPACE_ID);
              if (typeof window !== "undefined" && window.innerWidth < 640) setSidebarOpen(false, { restoreFocus: false });
              focusComposerInput();
            }}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {hasContent && (
        <CollapsiblePanel>
          {showTaskListError && (
            <TaskListErrorState
              message={error instanceof Error ? error.message : undefined}
              onRetry={() => refetch()}
            />
          )}
          {items.length === 0 ? null : (
            <div>
              {hasOverflow && expandedMore ? (
                <ScrollArea
                  className="h-auto"
                  viewportProps={{
                    className: "max-h-60",
                    "data-testid": "general-scroll-viewport",
                  }}
                  overscrollContain
                >
                  <TaskRowsList
                    items={visibleItems}
                    projectId={GENERAL_WORKSPACE_ID}
                    isGeneral
                    onDirtyClosePrompt={onDirtyClosePrompt}
                    onForceDeletePrompt={onForceDeletePrompt}
                  />
                </ScrollArea>
              ) : (
                <TaskRowsList
                  items={visibleItems}
                  projectId={GENERAL_WORKSPACE_ID}
                  isGeneral
                  onDirtyClosePrompt={onDirtyClosePrompt}
                  onForceDeletePrompt={onForceDeletePrompt}
                />
              )}

              {hasOverflow && (
                <div className="mt-0.5 px-2">
                  <button
                    type="button"
                    data-testid={expandedMore ? "general-collapse-more-btn" : "general-expand-more-btn"}
                    onClick={() => setExpandedMore((prev) => !prev)}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                  >
                    {expandedMore ? (
                      <>
                        <ChevronUp aria-hidden="true" className="size-3 shrink-0" />
                        <span>收起（共 {items.length} 条）</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
                        <span>展开其余 {items.length - GENERAL_PREVIEW_LIMIT} 条</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
}

function SidebarProjectItem({
  proj,
  hubMode,
  nested,
  filter,
  onRemoveProject,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  proj: SidebarProjectView;
  hubMode: boolean;
  nested: boolean;
  filter: TaskListFilter;
  onRemoveProject: (target: { id: string; name: string }) => void;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const syncTaskListUnread = useUiStore((s) => s.syncTaskListUnread);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const showToast = useUiStore((s) => s.showToast);

  const key = proj.id ?? "__local__";
  const collapseStorageKey = projectCollapseKey(key);
  const storedCollapsed = useUiStore((s) => s.sidebarCollapsed[collapseStorageKey]);
  const setSidebarSectionCollapsed = useUiStore((s) => s.setSidebarSectionCollapsed);

  const isCollapsed = storedCollapsed ?? !proj.nodeOnline;
  const isActiveProject = (proj.id ?? null) === (activeProjectId ?? null);

  const apiScope = filter === "closed" ? "closed" : "open";
  const { data, dataUpdatedAt, isLoading, isError, error, refetch } = useTasksQuery(
    proj.id,
    apiScope,
    "",
    proj.nodeOnline,
  );
  const { data: overlapData } = useWorktreeOverlapsQuery(
    proj.id,
    proj.nodeOnline && apiScope === "open" && (data?.items?.length ?? 0) >= 2,
  );
  const overlapsByTask = overlapData?.overlaps ?? {};

  useEffect(() => {
    if (data?.items) {
      syncTaskListUnread(proj.id, data.items);
    }
  }, [data?.items, proj.id, syncTaskListUnread]);

  const items = useMemo(() => sortTasksForSidebar(data?.items ?? []), [data?.items]);

  const liveAttentionCount = data
    ? items.filter((t) => isAttentionStatus(t.derivedStatus)).length
    : proj.attentionCount;
  const hasNoVisibleItems = proj.nodeOnline && Boolean(data) && !isLoading && !isError && items.length === 0;
  const isTrulyEmptyOpenProject = filter === "open" && hasNoVisibleItems;
  const showInlineLoading = useDelayedLoading(proj.nodeOnline && isLoading && !data);
  const showTaskListError = shouldShowTaskListError({ isError, hasData: Boolean(data), dataUpdatedAt });
  const hasCollapsibleBody = !proj.nodeOnline || showTaskListError || items.length > 0;

  if (filter === "closed" && (!proj.nodeOnline || hasNoVisibleItems)) {
    return null;
  }

  const handleOpenNewTask = async () => {
    if (!proj.nodeOnline) return;
    if (hubMode && proj.id && proj.id !== activeProjectId) {
      await api.activateHubProject(proj.id).catch(() => {});
    }
    selectTask(null, proj.id);
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    focusComposerInput();
  };

  const handleTogglePinProject = async () => {
    if (!proj.id || !proj.nodeOnline) return;
    const nextPinned = !proj.pinned;
    try {
      await api.updateHubProject(proj.id, { pinned: nextPinned });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(nextPinned ? `已置顶项目：${proj.name}` : `已取消置顶：${proj.name}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "置顶项目失败", "error");
    }
  };

  const projectHeaderButtonClass = cn(
    "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
    !proj.nodeOnline
      ? "text-muted-foreground/60"
      : isActiveProject
        ? "font-semibold text-foreground"
        : hasNoVisibleItems
          ? "text-muted-foreground/80 hover:text-foreground"
          : "text-foreground/80 hover:text-foreground",
  );

  const headerInner = (
    <>
      {showInlineLoading ? (
        <Loader2
          aria-hidden="true"
          data-testid={`project-loading-${key}`}
          className="size-3 shrink-0 animate-spin text-muted-foreground/75 motion-reduce:animate-none"
        />
      ) : hasNoVisibleItems ? (
        proj.isGitRepo ? (
          <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 opacity-55" />
        ) : (
          <Folder aria-hidden="true" className="size-3.5 shrink-0 opacity-55" />
        )
      ) : isCollapsed ? (
        <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
      ) : (
        <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
      )}
      <span className="truncate">{proj.name}</span>
      {proj.pinned && (
        <span
          className="shrink-0 text-brand/75"
          title="已置顶项目"
          data-testid={`project-pinned-icon-${key}`}
        >
          <Pin aria-hidden="true" className="size-3 rotate-45" />
        </span>
      )}
      {!nested && !proj.nodeOnline && (
        <Badge size="sm" variant="outline" className="ms-0.5 font-normal opacity-75">
          离线
        </Badge>
      )}
      {proj.nodeOnline && !proj.initialized && (
        <Badge size="sm" variant="outline" className="ms-0.5 font-normal">
          未初始化
        </Badge>
      )}
      {proj.nodeOnline && proj.runningCount > 0 && (
        <Badge size="sm" variant="brand" className="ms-0.5 tabular-nums">
          {proj.runningCount}
        </Badge>
      )}
      {proj.nodeOnline && isCollapsed && liveAttentionCount > 0 && (
        <AttentionCountPill count={liveAttentionCount} />
      )}
      {proj.nodeOnline && isCollapsed && proj.runningCount === 0 && liveAttentionCount === 0 && items.length > 0 && (
        <span className="ms-0.5 text-[11px] font-normal tabular-nums text-muted-foreground/65">
          {items.length}
        </span>
      )}
    </>
  );

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={(open) => setSidebarSectionCollapsed(collapseStorageKey, !open)}
      data-closed-visible={filter === "closed" ? "true" : undefined}
      className="mb-0.5"
    >
      <div
        className={cn(
          "group flex items-center justify-between gap-1 rounded-md py-0.5 transition-colors hover:bg-accent/40",
          nested ? "ml-3 mr-1.5 pl-1.5 pr-1" : "mx-1.5 pl-1.5 pr-1",
        )}
      >
        {isTrulyEmptyOpenProject ? (
          <button
            type="button"
            data-testid={`project-toggle-${key}`}
            data-empty-state="empty"
            title={proj.nodeOnline ? `在 ${proj.name} 新建任务` : proj.name}
            onClick={() => void handleOpenNewTask()}
            className={projectHeaderButtonClass}
          >
            {headerInner}
          </button>
        ) : (
          <CollapsibleTrigger
            render={
              <button
                type="button"
                data-testid={`project-toggle-${key}`}
                className={projectHeaderButtonClass}
              />
            }
          >
            {headerInner}
          </CollapsibleTrigger>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {hubMode && proj.id ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="项目操作"
                    disabled={!proj.nodeOnline}
                    data-testid={`project-menu-btn-${key}`}
                    className="size-6 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100"
                  >
                    <MoreHorizontal aria-hidden="true" className="size-3.5" />
                  </Button>
                }
              />
              <MenuPopup align="end" sideOffset={4} className="min-w-36">
                <MenuItem
                  data-testid={`project-menu-pin-${key}`}
                  onClick={() => void handleTogglePinProject()}
                >
                  {proj.pinned ? (
                    <>
                      <PinOff aria-hidden="true" className="size-3.5" />
                      <span>取消置顶</span>
                    </>
                  ) : (
                    <>
                      <Pin aria-hidden="true" className="size-3.5" />
                      <span>置顶项目</span>
                    </>
                  )}
                </MenuItem>
                <MenuItem
                  data-testid={`project-menu-settings-${key}`}
                  onClick={() => setSettingsOpen(true, proj.id)}
                >
                  <Settings aria-hidden="true" className="size-3.5" />
                  <span>项目设置</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  onClick={() => onRemoveProject({ id: proj.id!, name: proj.name })}
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                  <span>从 Hub 移除</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : (
            <Button
              size="icon-xs"
              variant="ghost"
              title="项目设置"
              aria-label="项目设置"
              data-testid={`project-settings-btn-${key}`}
              className="size-6 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              onClick={() => setSettingsOpen(true, proj.id)}
            >
              <Settings aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={!proj.nodeOnline}
            data-testid={`new-task-btn-${key}`}
            aria-label={`在 ${proj.name} 新建任务`}
            title={proj.nodeOnline ? "新建任务" : "设备离线"}
            className="size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
            onClick={() => void handleOpenNewTask()}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {hasCollapsibleBody && (
        <CollapsiblePanel>
          {!proj.nodeOnline ? (
            <div className={cn("py-1 text-xs text-muted-foreground/70", nested ? "pl-8 pr-3" : "pl-6 pr-3")}>
              设备离线，上线后自动同步任务
            </div>
          ) : (
            <>
              {showTaskListError && (
                <div className={nested ? "pl-3" : undefined}>
                  <TaskListErrorState
                    message={error instanceof Error ? error.message : undefined}
                    onRetry={() => refetch()}
                  />
                </div>
              )}
              {items.length > 0 && (
                <div className="mt-0.5 mb-1">
                  <TaskRowsList
                    items={items}
                    projectId={proj.id}
                    nested={nested}
                    overlapsByTask={overlapsByTask}
                    onDirtyClosePrompt={onDirtyClosePrompt}
                    onForceDeletePrompt={onForceDeletePrompt}
                  />
                </div>
              )}
            </>
          )}
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
}

function SidebarNodeGroup({
  node,
  projects,
  hubMode,
  filter,
  onAddProjectForNode,
  onRemoveProject,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  node: NodeSummary;
  projects: SidebarProjectView[];
  hubMode: boolean;
  filter: TaskListFilter;
  onAddProjectForNode: (nodeId: string) => void;
  onRemoveProject: (target: { id: string; name: string }) => void;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const storageKey = nodeCollapseKey(node.id);
  const storedCollapsed = useUiStore((s) => s.sidebarCollapsed[storageKey]);
  const setSidebarSectionCollapsed = useUiStore((s) => s.setSidebarSectionCollapsed);

  const isCollapsed = storedCollapsed ?? !node.online;
  const sortedProjects = useMemo(() => sortProjectsForSidebar(projects), [projects]);

  const runningCount = sortedProjects.reduce((sum, p) => sum + p.runningCount, 0);
  const attentionCount = sortedProjects.reduce((sum, p) => sum + p.attentionCount, 0);

  const closedQueries = useQueries({
    queries:
      filter === "closed" && node.online
        ? sortedProjects.map((proj) => ({
            queryKey: qk.tasks(proj.id, "closed", ""),
            queryFn: () => api.listTasks(proj.id, "closed", ""),
          }))
        : [],
  });
  const closedHasPendingOrError = closedQueries.some((q) => (q.isLoading && !q.data) || (q.isError && !q.data));
  const closedTaskCount = closedQueries.reduce((sum, q) => sum + (q.data?.items.length ?? 0), 0);

  if (
    filter === "closed" &&
    (!node.online || sortedProjects.length === 0 || (!closedHasPendingOrError && closedTaskCount === 0))
  ) {
    return null;
  }

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={(open) => setSidebarSectionCollapsed(storageKey, !open)}
      data-testid={`sidebar-node-group-${node.id}`}
      data-closed-visible={filter === "closed" ? "true" : undefined}
      className="mb-2"
    >
      <div className="group flex items-center justify-between gap-1 px-2.5 py-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              data-testid={`sidebar-node-toggle-${node.id}`}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-[11px] font-semibold tracking-tight transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                node.online
                  ? "text-muted-foreground hover:text-foreground"
                  : "text-muted-foreground/65 hover:text-muted-foreground",
              )}
            />
          }
        >
          {isCollapsed ? (
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-75" />
          )}
          {node.isLocal ? (
            <Laptop aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
          ) : (
            <Server aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
          )}
          <span className="truncate">{node.name}</span>
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              node.online ? "bg-success" : "bg-muted-foreground/50",
            )}
          />
          {node.isLocal && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-normal leading-none text-muted-foreground">
              本机
            </span>
          )}
          {!node.online && (
            <span className="shrink-0 rounded border border-border px-1 py-0.5 text-[10px] font-normal leading-none text-muted-foreground/80">
              离线
            </span>
          )}
        </CollapsibleTrigger>

        <div className="flex shrink-0 items-center gap-1">
          {filter === "closed" ? (
            isCollapsed && closedTaskCount > 0 && (
              <span className="text-[10px] tabular-nums text-muted-foreground/65">
                {closedTaskCount}
              </span>
            )
          ) : (
            <>
              {isCollapsed && node.online && runningCount > 0 && (
                <Badge size="sm" variant="brand" className="tabular-nums">
                  {runningCount}
                </Badge>
              )}
              {isCollapsed && node.online && attentionCount > 0 && (
                <AttentionCountPill count={attentionCount} />
              )}
              {isCollapsed && node.online && runningCount === 0 && attentionCount === 0 && sortedProjects.length > 0 && (
                <span className="text-[10px] tabular-nums text-muted-foreground/65">
                  {sortedProjects.length}
                </span>
              )}
              {node.online && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title={node.isLocal ? "添加本地项目" : `在 ${node.name} 添加项目`}
                  aria-label={node.isLocal ? "添加本地项目" : `在 ${node.name} 添加项目`}
                  data-testid={node.isLocal ? "sidebar-add-project-btn" : `sidebar-add-project-btn-${node.id}`}
                  className="size-6 text-muted-foreground/80 hover:text-foreground"
                  onClick={() => onAddProjectForNode(node.id)}
                >
                  <FolderPlus aria-hidden="true" className="size-3.5" />
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      <CollapsiblePanel>
        {sortedProjects.length === 0 ? (
          <div className="pl-7 pr-3 py-1 text-xs text-muted-foreground/65">
            {node.online ? "暂无项目" : "设备离线"}
          </div>
        ) : (
          sortedProjects.map((proj) => (
            <SidebarProjectItem
              key={proj.id ?? "__local__"}
              proj={proj}
              hubMode={hubMode}
              nested
              filter={filter}
              onRemoveProject={onRemoveProject}
              onDirtyClosePrompt={onDirtyClosePrompt}
              onForceDeletePrompt={onForceDeletePrompt}
            />
          ))
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function Sidebar() {
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
  const setDesktopInboxOpen = useUiStore((s) => s.setDesktopInboxOpen);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUiStore((s) => s.setDesktopNotifications);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const sidebarToggleFocus = useUiStore((s) => s.sidebarToggleFocus);
  const consumeSidebarToggleFocus = useUiStore((s) => s.consumeSidebarToggleFocus);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskSelectionVersion = useUiStore((s) => s.taskSelectionVersion);
  const taskFilter = useUiStore((s) => s.taskFilter);
  const selectTask = useUiStore((s) => s.selectTask);
  const setTaskFilter = useUiStore((s) => s.setTaskFilter);
  const setSearchDialogOpen = useUiStore((s) => s.setSearchDialogOpen);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const expandSidebarSections = useUiStore((s) => s.expandSidebarSections);
  const showToast = useUiStore((s) => s.showToast);

  const {
    data: hub,
    isLoading: hubLoading,
    isError: hubError,
    error: hubFetchError,
    refetch: refetchHub,
  } = useHubStateQuery();
  const hubStatus = resolveHubSidebarStatus({
    hasData: Boolean(hub),
    isLoading: hubLoading,
    isError: hubError,
  });
  const { data: localProject } = useProjectQuery(activeProjectId, Boolean(hub && !hub.hubMode));

  const [dirtyCloseTarget, setDirtyCloseTarget] = useState<{ task: TaskSummary; projectId: string | null } | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{ task: TaskSummary; projectId: string | null } | null>(null);
  const [removeProjectTarget, setRemoveProjectTarget] = useState<{ id: string; name: string } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const collapseButtonRef = useRef<HTMLButtonElement | null>(null);
  const lastRevealedSelectionRef = useRef(0);
  const isNarrowViewport = useIsNarrowViewport();
  const isMobileOverlay = isNarrowViewport && sidebarOpen;

  useEffect(() => {
    if (sidebarToggleFocus !== "collapse") return;
    collapseButtonRef.current?.focus();
    consumeSidebarToggleFocus();
  }, [sidebarToggleFocus, consumeSidebarToggleFocus]);

  // Narrow-screen mobile drawer: move focus into drawer on open, trap Tab, and dismiss on Escape.
  useEffect(() => {
    if (!isMobileOverlay) return;
    const panel = panelRef.current;
    if (panel && !hasOpenModalDialog()) {
      const active = document.activeElement;
      if (!active || !panel.contains(active)) {
        collapseButtonRef.current?.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (hasOpenModalDialog()) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || hasOpenFloatingPopup()) return;
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
        event.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (event.key === "Tab" && !hasOpenFloatingPopup()) {
        trapTabKey(event, panelRef.current);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMobileOverlay, setSidebarOpen]);

  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const quickShortcutHint = getQuickNewTaskShortcutHint();
  const searchShortcutHint = getGlobalSearchShortcutHint();
  const quickNewTaskTooltip = formatQuickNewTaskTooltip(quickTarget, quickShortcutHint);
  const quickNewTaskDisabled = quickTarget.disabled || hubStatus !== "ready";
  const isNewTaskCanvasActive = !desktopInboxOpen && selectedTaskId === null && !quickNewTaskDisabled;
  const inboxSummary = useMemo(
    () => collectInboxTasks(hub, activeRuns, pendingElicitations),
    [hub, activeRuns, pendingElicitations],
  );
  const inboxTotalCount = inboxSummary.attentionCount + inboxSummary.runningCount;
  const isQuickTargetGeneral = quickTarget.projectId === GENERAL_WORKSPACE_ID;
  const generalWorkspace = hub?.hubMode ? (hub.generalWorkspace ?? null) : null;

  const handleQuickNewTask = () => {
    if (quickNewTaskDisabled) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    selectTask(null, quickTarget.projectId);
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    focusComposerInput();
  };

  const multiNode = isMultiNodeHub(hub);
  const projects: SidebarProjectView[] = useMemo(() => {
    if (!hub) return [];
    return hub.hubMode
      ? (hub.projects as HubProjectSummary[]).map((p) => ({
          id: p.id,
          name: p.name,
          root: p.root,
          pinned: Boolean(p.pinned),
          isGitRepo: p.isGitRepo,
          openCount: p.openCount,
          attentionCount: p.attentionCount,
          runningCount: p.runningCount,
          initialized: p.initialized,
          nodeId: p.nodeId ?? LOCAL_NODE_ID,
          nodeName: p.nodeName ?? "本机",
          nodeOnline: p.nodeOnline !== false,
        }))
      : [
          {
            id: null,
            name: localProject?.project?.name ?? "当前项目",
            root: localProject?.root ?? "",
            pinned: false,
            isGitRepo: true,
            openCount: 0,
            attentionCount: 0,
            runningCount: (localProject?.activeRuns ?? []).length,
            initialized: localProject?.initialized ?? true,
            nodeId: LOCAL_NODE_ID,
            nodeName: "本机",
            nodeOnline: true,
          },
        ];
  }, [hub, localProject]);

  const sortedSingleNodeProjects = useMemo(() => sortProjectsForSidebar(projects), [projects]);

  // Auto-expand parent node/project once per explicit navigation, not on subsequent hub snapshots.
  useEffect(() => {
    if (taskSelectionVersion === 0 || taskSelectionVersion === lastRevealedSelectionRef.current) return;
    if (activeProjectId === GENERAL_WORKSPACE_ID) {
      lastRevealedSelectionRef.current = taskSelectionVersion;
      expandSidebarSections([GENERAL_WORKSPACE_ID]);
      return;
    }
    const targetProject = projects.find((p) => (p.id ?? null) === (activeProjectId ?? null));
    if (!targetProject) return;
    lastRevealedSelectionRef.current = taskSelectionVersion;
    const keys = [projectCollapseKey(targetProject.id ?? "__local__")];
    if (multiNode) {
      keys.push(nodeCollapseKey(targetProject.nodeId));
    }
    expandSidebarSections(keys);
  }, [taskSelectionVersion, activeProjectId, multiNode, projects, expandSidebarSections]);

  const finishDirtyClose = async (discardWorktree: boolean) => {
    if (!dirtyCloseTarget) return;
    const { task, projectId } = dirtyCloseTarget;
    setDirtyCloseTarget(null);
    try {
      await api.closeTask(task.id, { discardWorktree }, projectId);
      useUiStore.getState().markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        selectTask(null, projectId);
      }
      showToast(discardWorktree ? "已关闭任务并清理沙箱" : "已关闭任务（保留沙箱）", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    }
  };

  const confirmForceDelete = async () => {
    if (!forceDeleteTarget) return;
    const { task, projectId } = forceDeleteTarget;
    setForceDeleteTarget(null);
    try {
      await api.deleteTask(task.id, true, projectId);
      useUiStore.getState().markTaskRead(projectId, task.id, task.messageCount, task.updatedAt);
      invalidateProjectTasks(projectId, task.id);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === task.id && (liveUi.activeProjectId ?? null) === (projectId ?? null)) {
        selectTask(null, projectId, { history: "replace" });
      }
      showToast("已强制删除任务及沙箱", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "删除失败", "error");
    }
  };

  const confirmRemoveProject = async () => {
    if (!removeProjectTarget) return;
    const target = removeProjectTarget;
    setRemoveProjectTarget(null);
    try {
      const res = await api.removeHubProject(target.id);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      if (useUiStore.getState().activeProjectId === target.id) {
        selectTask(null, res.activeProjectId ?? null, { history: "replace" });
      }
      showToast(`已从 Hub 移除项目：${target.name}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "移除项目失败", "error");
    }
  };

  const closeMobileSidebar = (restoreFocus = false) => {
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false, { restoreFocus });
    }
  };
  const { isDesktop, showMacTrafficLightInset } = useDesktopRuntimeInfo();

  return (
    <>
      {sidebarOpen && (
        <div
          aria-hidden="true"
          data-testid="mobile-sidebar-backdrop"
          className="fixed inset-0 z-30 bg-backdrop sm:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <MangosteenPanel
        side="left"
        open={sidebarOpen}
        width={sidebarWidth}
        modal={isMobileOverlay}
        drawerKind="mobile-sidebar"
        panelRef={panelRef}
      >
        {/* Top Bar aligned with CenterStage & RightPanel */}
        <div
          data-tauri-drag-region={isDesktop ? "" : undefined}
          onDoubleClick={handleDesktopHeaderDoubleClick}
          className={cn(
            "flex h-12 shrink-0 select-none items-center justify-between gap-1 pr-3",
            showMacTrafficLightInset ? "pl-[78px]" : "pl-3",
          )}
        >
          {isDesktop ? (
            <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center">
              <DesktopHubSwitcher />
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="gap-2 px-1 font-semibold tracking-tight text-foreground"
              onClick={() => {
                selectTask(null, activeProjectId);
                if (typeof window !== "undefined" && window.innerWidth < 640) setSidebarOpen(false);
              }}
            >
              <BrandMark className="size-5 shrink-0" />
              <span className="text-sm font-semibold">Mangosteen</span>
            </Button>
          )}
          <Button
            ref={collapseButtonRef}
            size="icon-xs"
            variant="ghost"
            title="折叠侧边栏"
            aria-label="折叠侧边栏"
            aria-controls="mgs-sidebar"
            aria-expanded={sidebarOpen}
            data-testid="sidebar-collapse-btn"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setSidebarOpen(false)}
          >
            <PanelLeftClose aria-hidden="true" className="size-4" />
          </Button>
        </div>

        {/* Primary Navigation: New Task & Global Inbox (+ Closed Archive Banner) */}
        <div className="flex flex-col gap-1.5 px-3 pb-3 pt-1">
          <Button
            size="sm"
            variant={isNewTaskCanvasActive ? "secondary" : "outline"}
            disabled={quickNewTaskDisabled}
            title={quickNewTaskTooltip}
            aria-label={
              isQuickTargetGeneral
                ? `新建会话（${quickTarget.projectName ?? "通用会话"}）`
                : quickTarget.projectName
                  ? `新建任务（${quickTarget.projectName}）`
                  : "新建任务"
            }
            data-testid="sidebar-new-task-btn"
            onClick={handleQuickNewTask}
            className={cn(
              "h-8 w-full justify-start gap-2 rounded-lg border-border/80 bg-background/85 px-2.5 text-sm font-medium shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:bg-background",
              isNewTaskCanvasActive && "border-brand/30 bg-brand-soft text-brand hover:bg-brand-soft",
            )}
          >
            <SquarePen aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{isQuickTargetGeneral ? "新建会话" : "新建任务"}</span>
          </Button>

          {hub?.hubMode && (
            <button
              type="button"
              data-testid="sidebar-inbox-btn"
              aria-pressed={desktopInboxOpen}
              title="收件箱：查看所有项目的待处理与运行中任务 (⌘⇧I)"
              onClick={() => {
                setDesktopInboxOpen(!desktopInboxOpen);
                if (typeof window !== "undefined" && window.innerWidth < 640) {
                  setSidebarOpen(false, { restoreFocus: false });
                }
              }}
              className={cn(
                "flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                desktopInboxOpen
                  ? "bg-brand-soft text-brand"
                  : "text-foreground/80 hover:bg-background/70 hover:text-foreground",
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Inbox aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">收件箱</span>
              </span>
              {inboxTotalCount > 0 && (
                <span
                  data-testid="sidebar-inbox-count"
                  className={cn(
                    "inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-medium tabular-nums",
                    inboxSummary.attentionCount > 0
                      ? "bg-brand-soft text-brand"
                      : "bg-[var(--success-soft)] text-success-foreground",
                  )}
                >
                  {inboxTotalCount}
                </span>
              )}
            </button>
          )}

          {taskFilter === "closed" && (
            <div
              data-testid="sidebar-closed-banner"
              className="flex items-center justify-between gap-2 rounded-md border border-border/80 bg-surface px-2.5 py-1.5 text-xs"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                <Archive aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">已关闭任务</span>
              </span>
              <button
                type="button"
                data-testid="sidebar-filter-open"
                onClick={() => setTaskFilter("open")}
                className="shrink-0 cursor-pointer text-[11px] font-medium text-brand hover:underline"
              >
                返回活跃
              </button>
            </div>
          )}
        </div>

        {/* General Conversations + Device -> Project -> Task Tree */}
        <ScrollArea className="min-h-0 flex-1">
          <div className="group/closed-list pb-4">
            {hubStatus === "loading" ? (
              <HubStateLoadingState />
            ) : hubStatus === "error" ? (
              <HubStateErrorState
                message={hubFetchError instanceof Error ? hubFetchError.message : undefined}
                onRetry={() => refetchHub()}
              />
            ) : (
              <>
                {generalWorkspace && (
                  <SidebarGeneralSection
                    generalWorkspace={generalWorkspace}
                    filter={taskFilter}
                    onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                    onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                  />
                )}

                {hub?.hubMode && !multiNode && taskFilter === "open" && (
                  <div className="flex items-center justify-between gap-2 px-3 py-1">
                    <span className="text-[11px] font-medium text-muted-foreground">项目</span>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      title="添加本地项目"
                      aria-label="添加本地项目"
                      data-testid="sidebar-add-project-btn"
                      className="size-6 text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        closeMobileSidebar();
                        setAddProjectOpen(true, LOCAL_NODE_ID);
                      }}
                    >
                      <FolderPlus aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                )}

                {projects.length === 0 && !multiNode ? (
                  taskFilter === "open" ? (
                    <Empty className={generalWorkspace ? "gap-3 px-4 py-6" : "gap-3 px-4 py-8"}>
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <FolderGit2 aria-hidden="true" />
                        </EmptyMedia>
                        <EmptyTitle className="text-sm">尚未纳管项目</EmptyTitle>
                      </EmptyHeader>
                      <EmptyContent>
                        <Button
                          size="sm"
                          variant={generalWorkspace ? "outline" : "default"}
                          onClick={() => setAddProjectOpen(true, LOCAL_NODE_ID)}
                        >
                          <FolderPlus aria-hidden="true" className="size-3.5" />
                          <span>添加本地项目</span>
                        </Button>
                      </EmptyContent>
                    </Empty>
                  ) : null
                ) : !multiNode ? (
                  sortedSingleNodeProjects.map((proj) => (
                    <SidebarProjectItem
                      key={proj.id ?? "__local__"}
                      proj={proj}
                      hubMode={Boolean(hub?.hubMode)}
                      nested={false}
                      filter={taskFilter}
                      onRemoveProject={setRemoveProjectTarget}
                      onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                      onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                    />
                  ))
                ) : (
                  (hub?.nodes ?? []).map((node) => (
                    <SidebarNodeGroup
                      key={node.id}
                      node={node}
                      projects={projects.filter((p) => p.nodeId === node.id)}
                      hubMode={Boolean(hub?.hubMode)}
                      filter={taskFilter}
                      onAddProjectForNode={(nodeId) => {
                        closeMobileSidebar();
                        setAddProjectOpen(true, nodeId);
                      }}
                      onRemoveProject={setRemoveProjectTarget}
                      onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                      onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                    />
                  ))
                )}
                {taskFilter === "closed" && (
                  <div
                    data-testid="sidebar-closed-empty"
                    className="block px-4 py-8 text-center text-xs text-muted-foreground group-has-[[data-closed-visible]]/closed-list:hidden"
                  >
                    暂无已关闭任务
                  </div>
                )}
              </>
            )}
          </div>
        </ScrollArea>

        {/* Bottom Bar: Global Settings, Search, Closed Archive, Notifications & Theme */}
        <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-2">
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title="全局设置"
              aria-label="全局设置"
              data-testid="sidebar-settings-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => {
                closeMobileSidebar();
                setGlobalSettingsOpen(true);
              }}
            >
              <Settings aria-hidden="true" className="size-4" />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              title={`搜索 (${searchShortcutHint})`}
              aria-label={`搜索 (${searchShortcutHint})`}
              data-testid="sidebar-search-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => {
                closeMobileSidebar();
                setSearchDialogOpen(true);
              }}
            >
              <Search aria-hidden="true" className="size-4" />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              title={taskFilter === "closed" ? "返回活跃任务" : "已关闭任务（归档历史）"}
              aria-label={taskFilter === "closed" ? "返回活跃任务" : "已关闭任务（归档历史）"}
              aria-pressed={taskFilter === "closed"}
              data-testid="sidebar-filter-closed"
              data-active={taskFilter === "closed" ? "true" : undefined}
              className={cn(
                "text-muted-foreground hover:text-foreground",
                taskFilter === "closed" && "bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
              )}
              onClick={() => setTaskFilter(taskFilter === "closed" ? "open" : "closed")}
            >
              <Archive aria-hidden="true" className="size-4" />
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title={desktopNotifications ? "已开启后台桌面提醒（点击关闭）" : "开启后台桌面提醒"}
              aria-label={desktopNotifications ? "关闭后台桌面提醒" : "开启后台桌面提醒"}
              aria-pressed={desktopNotifications}
              data-testid="sidebar-notifications-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={async () => {
                if (desktopNotifications) {
                  setDesktopNotifications(false);
                  showToast("已关闭后台桌面提醒", "info");
                  return;
                }
                const permission = getBrowserNotificationPermission();
                if (permission === "unsupported") {
                  showToast("当前浏览器不支持系统通知", "warning");
                  return;
                }
                if (permission === "denied") {
                  showToast("浏览器已拒绝通知权限，请在站点设置中重新允许", "warning");
                  return;
                }
                const result = permission === "granted" ? "granted" : await Notification.requestPermission();
                if (result === "granted") {
                  setDesktopNotifications(true);
                  showToast("已开启后台桌面提醒（切走标签页时通知）", "success");
                } else {
                  showToast("未获得系统通知权限", "warning");
                }
              }}
            >
              {desktopNotifications ? (
                <Bell aria-hidden="true" className="size-4 text-brand opacity-100" />
              ) : (
                <BellOff aria-hidden="true" className="size-4" />
              )}
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    title={`界面主题：${getThemeModeLabel(theme)}`}
                    aria-label={`界面主题：${getThemeModeLabel(theme)}`}
                    data-testid="sidebar-theme-btn"
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                {theme === "system" ? (
                  <Monitor aria-hidden="true" className="size-4" />
                ) : theme === "dark" ? (
                  <Moon aria-hidden="true" className="size-4" />
                ) : (
                  <Sun aria-hidden="true" className="size-4" />
                )}
              </MenuTrigger>
              <MenuPopup side="top" align="end">
                <MenuRadioGroup
                  value={theme}
                  onValueChange={(value) => {
                    if (value === "light" || value === "dark" || value === "system") {
                      setTheme(value);
                    }
                  }}
                >
                  <MenuRadioItem value="light" closeOnClick data-testid="sidebar-theme-light">
                    <span className="inline-flex items-center gap-2">
                      <Sun aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>浅色</span>
                    </span>
                  </MenuRadioItem>
                  <MenuRadioItem value="dark" closeOnClick data-testid="sidebar-theme-dark">
                    <span className="inline-flex items-center gap-2">
                      <Moon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>深色</span>
                    </span>
                  </MenuRadioItem>
                  <MenuRadioItem value="system" closeOnClick data-testid="sidebar-theme-system">
                    <span className="inline-flex items-center gap-2">
                      <Monitor aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>跟随设备</span>
                    </span>
                  </MenuRadioItem>
                </MenuRadioGroup>
                <MenuSeparator />
                <MenuItem
                  data-testid="sidebar-switch-mobile"
                  onClick={() => setShellPreference("mobile")}
                >
                  <Smartphone aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <span>切换到移动版</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>

        {/* coss AlertDialog: Dirty Worktree Close Decision */}
        <AlertDialog open={Boolean(dirtyCloseTarget)} onOpenChange={(next) => !next && setDirtyCloseTarget(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>「{dirtyCloseTarget?.task.title}」有未合入改动</AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
              <Button variant="outline" onClick={() => void finishDirtyClose(false)}>
                保留 Worktree
              </Button>
              <Button variant="destructive" onClick={() => void finishDirtyClose(true)}>
                丢弃并清理
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>

        {/* coss AlertDialog: Force Delete Dirty Task */}
        <AlertDialog open={Boolean(forceDeleteTarget)} onOpenChange={(next) => !next && setForceDeleteTarget(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>强制删除「{forceDeleteTarget?.task.title}」？</AlertDialogTitle>
              <AlertDialogDescription>未合并改动和会话记录将被永久清除。</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
              <Button variant="destructive" onClick={() => void confirmForceDelete()}>
                强制删除
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>

        {/* coss AlertDialog: Remove Project From Hub */}
        <AlertDialog open={Boolean(removeProjectTarget)} onOpenChange={(next) => !next && setRemoveProjectTarget(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>移除「{removeProjectTarget?.name}」？</AlertDialogTitle>
              <AlertDialogDescription>不删除本地仓库文件。</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
              <Button variant="destructive" onClick={() => void confirmRemoveProject()}>
                移除
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </MangosteenPanel>
    </>
  );
}
