import { useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  Archive,
  ArrowLeft,
  Bell,
  BellOff,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  FolderGit2,
  FolderPlus,
  Inbox,
  Laptop,
  Loader2,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  Server,
  Settings,
  Smartphone,
  SquarePen,
  Sun,
  Trash2,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus, type TaskSummary } from "../../../core/types.ts";
import { api, type HubGeneralWorkspaceSummary, type HubProjectSummary, type HubStateResponse, type NodeSummary } from "../../api.ts";
import { isDesktopApp, openDesktopOverview } from "../../lib/desktopBridge.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { hasOpenFloatingPopup, hasOpenModalDialog, resolveSafeDialogFinalFocus, trapTabKey } from "../../lib/focusTrap.ts";
import { isMultiNodeHub, LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { getThemeModeLabel } from "../../lib/theme.ts";
import { sortTasksForSidebar } from "../../lib/taskStatusIndicator.ts";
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
import { hasUnsentDraftContent, useDraftStore } from "../../stores/draftStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useUiStore,
  type TaskListFilter,
} from "../../stores/uiStore.ts";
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
import { Menu, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { getGlobalSearchShortcutHint } from "./GlobalSearchDialog.tsx";
import { HubStateErrorState, HubStateLoadingState, TaskListErrorState } from "./LoadingStates.tsx";
import { MangosteenPanel } from "./MangosteenPanel.tsx";
import { TaskRow, type TaskOverlapInfo } from "./navigation/TaskRow.tsx";
import { countSidebarInboxFromTaskKeys } from "./navigation/taskRowModel.ts";
import { requestCloseSettingsBeforeAction } from "./SettingsDialogLayout.tsx";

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
  runtimeId?: string;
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
  overlapsByTask?: Record<string, TaskOverlapInfo[]>;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  return (
    <div
      className={cn(
        "space-y-0.5",
        isGeneral ? "px-2" : nested ? "ml-3 mr-2 border-l border-border/60 pl-1.5" : "px-2",
      )}
    >
      {items.map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          projectId={projectId}
          isGeneral={isGeneral}
          overlaps={overlapsByTask[task.id]}
          onDirtyClosePrompt={onDirtyClosePrompt}
          onForceDeletePrompt={onForceDeletePrompt}
        />
      ))}
    </div>
  );
}

function SidebarResizer() {
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const resetSidebarWidth = useUiStore((s) => s.resetSidebarWidth);
  const dragRef = useRef<{ id: number; startX: number; startWidth: number } | null>(null);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragRef.current) return;
    const handle = event.currentTarget;
    dragRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarWidth,
    };
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = "true";
    handle.focus({ preventScroll: true });
    event.preventDefault();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start || start.id !== event.pointerId) return;
    setSidebarWidth(start.startWidth + (event.clientX - start.startX));
  };

  const handlePointerStop = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id !== event.pointerId) return;
    dragRef.current = null;
    delete event.currentTarget.dataset.dragging;
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowRight":
        setSidebarWidth(sidebarWidth + 16);
        break;
      case "ArrowLeft":
        setSidebarWidth(sidebarWidth - 16);
        break;
      case "Home":
        setSidebarWidth(SIDEBAR_MIN_WIDTH);
        break;
      case "End":
        setSidebarWidth(SIDEBAR_MAX_WIDTH);
        break;
      case "0":
      case "Enter":
        resetSidebarWidth();
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整导航栏宽度（双击重置）"
      aria-controls="mgs-sidebar"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuenow={sidebarWidth}
      tabIndex={0}
      title="拖拽调整宽度，双击重置"
      data-testid="sidebar-resizer"
      className="left-panel-resizer"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerStop}
      onPointerCancel={handlePointerStop}
      onDoubleClick={() => resetSidebarWidth()}
      onKeyDown={handleKeyDown}
    />
  );
}

function SidebarInboxButton({
  hub,
  isDrawerOverlay,
}: {
  hub: HubStateResponse | undefined;
  isDrawerOverlay: boolean;
}) {
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
  const setDesktopInboxOpen = useUiStore((s) => s.setDesktopInboxOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const activeRunStatusByTaskKey = useStreamStore((s) => s.activeRunStatusByTaskKey);
  const pendingElicitationCountByTaskKey = useStreamStore((s) => s.pendingElicitationCountByTaskKey);

  const inboxSummary = useMemo(
    () => countSidebarInboxFromTaskKeys(hub, activeRunStatusByTaskKey, pendingElicitationCountByTaskKey),
    [hub, activeRunStatusByTaskKey, pendingElicitationCountByTaskKey],
  );

  if (!hub?.hubMode) return null;

  return (
    <button
      type="button"
      data-testid="sidebar-inbox-btn"
      aria-pressed={desktopInboxOpen}
      title="收件箱：查看所有项目的待处理与运行中任务 (⌘⇧I)"
      onClick={() => {
        setDesktopInboxOpen(!desktopInboxOpen);
        if (isDrawerOverlay) {
          setSidebarOpen(false, { restoreFocus: false });
        }
      }}
      className={cn(
        "relative flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        desktopInboxOpen
          ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
          : "text-foreground/80 hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Inbox
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", desktopInboxOpen ? "text-brand" : "text-muted-foreground")}
        />
        <span className="truncate">收件箱</span>
      </span>
      {inboxSummary.totalCount > 0 && (
        <span
          data-testid="sidebar-inbox-count"
          className={cn(
            "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-medium tabular-nums",
            inboxSummary.attentionCount > 0
              ? "bg-brand-soft text-brand"
              : "bg-[var(--success-soft)] text-success-foreground",
          )}
        >
          {inboxSummary.totalCount}
        </span>
      )}
    </button>
  );
}

function SidebarGeneralSection({
  generalWorkspace,
  filter,
  isDrawerOverlay,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  generalWorkspace: HubGeneralWorkspaceSummary;
  filter: TaskListFilter;
  isDrawerOverlay: boolean;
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
      className="mb-1.5 border-b border-border/60 pb-1.5"
    >
      <div className="group flex items-center justify-between gap-1 px-4 py-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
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
              if (isDrawerOverlay) setSidebarOpen(false, { restoreFocus: false });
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
  isDrawerOverlay,
  onRemoveProject,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  proj: SidebarProjectView;
  hubMode: boolean;
  nested: boolean;
  filter: TaskListFilter;
  isDrawerOverlay: boolean;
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
    if (isDrawerOverlay) {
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
    "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-0 py-1 text-left text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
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

  const projectTooltip = proj.runtimeId
    ? `${proj.name} (runtime: ${proj.runtimeId})`
    : proj.name;

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={(open) => setSidebarSectionCollapsed(collapseStorageKey, !open)}
      data-closed-visible={filter === "closed" ? "true" : undefined}
      className="mb-1"
    >
      <div
        className={cn(
          "group flex items-center justify-between gap-1 rounded-lg py-0.5 transition-colors hover:bg-accent/60",
          nested ? "ml-3 mr-2 pl-2 pr-1" : "mx-2 pl-2 pr-1",
        )}
      >
        {isTrulyEmptyOpenProject ? (
          <button
            type="button"
            data-testid={`project-toggle-${key}`}
            data-empty-state="empty"
            title={proj.nodeOnline ? `在 ${projectTooltip} 新建任务` : projectTooltip}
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
                title={proj.runtimeId ? projectTooltip : undefined}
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
                    className="touch-visible size-6 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100"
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
              className="touch-visible size-6 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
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
            className="touch-visible size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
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
                <div className="mt-0.5 mb-0.5">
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
  isDrawerOverlay,
  onAddProjectForNode,
  onRemoveProject,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  node: NodeSummary;
  projects: SidebarProjectView[];
  hubMode: boolean;
  filter: TaskListFilter;
  isDrawerOverlay: boolean;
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
      className="mb-1.5"
    >
      <div className="group flex items-center justify-between gap-1 px-4 py-1">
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
              isDrawerOverlay={isDrawerOverlay}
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

export function Sidebar({ tabletDrawerMode = false }: { tabletDrawerMode?: boolean } = {}) {
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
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
  const [leaveWorkspaceConfirm, setLeaveWorkspaceConfirm] = useState<{ hasDraft: boolean; hasPlanEdit: boolean } | null>(
    null,
  );
  const panelRef = useRef<HTMLDivElement | null>(null);
  const collapseButtonRef = useRef<HTMLButtonElement | null>(null);
  const backToWorkspaceBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastRevealedSelectionRef = useRef(0);
  const isDesktop = isDesktopApp();
  const isNarrowViewport = useIsNarrowViewport();
  const isDrawerOverlay = isNarrowViewport || tabletDrawerMode;
  const isMobileOverlay = isDrawerOverlay && sidebarOpen;

  const handleBackToWorkspace = () => {
    const proceedAfterSettings = () => {
      const hasDraft = Object.values(useDraftStore.getState().draftsByKey).some(hasUnsentDraftContent);
      const hasPlanEdit = useUiStore.getState().hasUnsavedPlanEdit;
      if (hasDraft || hasPlanEdit) {
        setLeaveWorkspaceConfirm({ hasDraft, hasPlanEdit });
        return;
      }
      void openDesktopOverview();
    };
    requestCloseSettingsBeforeAction(proceedAfterSettings);
  };

  const confirmLeaveToWorkspace = () => {
    setLeaveWorkspaceConfirm(null);
    void openDesktopOverview();
  };

  useEffect(() => {
    if (!isDrawerOverlay || sidebarToggleFocus !== "collapse") return;
    collapseButtonRef.current?.focus();
    consumeSidebarToggleFocus();
  }, [isDrawerOverlay, sidebarToggleFocus, consumeSidebarToggleFocus]);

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
  const isQuickTargetGeneral = quickTarget.projectId === GENERAL_WORKSPACE_ID;
  const generalWorkspace = hub?.hubMode ? (hub.generalWorkspace ?? null) : null;

  const handleQuickNewTask = () => {
    if (quickNewTaskDisabled) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    selectTask(null, quickTarget.projectId);
    if (isDrawerOverlay) {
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
          runtimeId: p.runtimeId,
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
    if (isDrawerOverlay) {
      setSidebarOpen(false, { restoreFocus });
    }
  };

  return (
    <>
      {sidebarOpen && tabletDrawerMode && (
        <div
          aria-hidden="true"
          data-testid="tablet-sidebar-backdrop"
          className="absolute inset-0 z-[calc(var(--z-drawer)-1)] bg-backdrop"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      {sidebarOpen && !tabletDrawerMode && (
        <div
          aria-hidden="true"
          data-testid="mobile-sidebar-backdrop"
          className="absolute inset-0 z-30 bg-backdrop sm:hidden"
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
        <SidebarResizer />
        {isDrawerOverlay && (
          <div className="flex h-10 shrink-0 select-none items-center justify-between gap-2 border-b border-border/60 pl-4 pr-2.5">
            <span className="text-xs font-semibold text-muted-foreground">项目与任务</span>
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
        )}

        {/* Primary Navigation — Flush on --surface-navigator, starts directly below AppTopBar */}
        <div className="flex flex-col gap-0.5 px-2 pb-2 pt-1">
          {isDesktop && (
            <button
              ref={backToWorkspaceBtnRef}
              type="button"
              data-testid="sidebar-back-to-workspace-btn"
              title="返回桌面工作空间总览"
              onClick={handleBackToWorkspace}
              className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium text-foreground/80 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <ArrowLeft aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">返回工作空间</span>
            </button>
          )}
          <button
            type="button"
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
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
              isNewTaskCanvasActive
                ? "bg-accent text-foreground"
                : "text-foreground/80 hover:bg-accent/70 hover:text-foreground",
            )}
          >
            <SquarePen
              aria-hidden="true"
              className={cn("size-3.5 shrink-0", isNewTaskCanvasActive ? "text-brand" : "text-muted-foreground")}
            />
            <span className="truncate">{isQuickTargetGeneral ? "新建会话" : "新建任务"}</span>
          </button>

          <SidebarInboxButton hub={hub} isDrawerOverlay={isDrawerOverlay} />

          {taskFilter === "closed" && (
            <div
              data-testid="sidebar-closed-banner"
              className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-surface px-2 py-1.5 text-xs"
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
                    isDrawerOverlay={isDrawerOverlay}
                    onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                    onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                  />
                )}

                {hub?.hubMode && !multiNode && taskFilter === "open" && (
                  <div className="flex items-center justify-between gap-2 px-4 py-1">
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
                      isDrawerOverlay={isDrawerOverlay}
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
                      isDrawerOverlay={isDrawerOverlay}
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

        {/* coss AlertDialog: Unsaved Edits Guard Before Leaving Desktop Detail View */}
        <AlertDialog
          open={Boolean(leaveWorkspaceConfirm)}
          onOpenChange={(next) => !next && setLeaveWorkspaceConfirm(null)}
        >
          <AlertDialogPopup
            data-testid="sidebar-leave-workspace-dialog"
            finalFocus={() => resolveSafeDialogFinalFocus(backToWorkspaceBtnRef.current)}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>放弃未保存的编辑并返回工作空间？</AlertDialogTitle>
              <AlertDialogDescription>
                {leaveWorkspaceConfirm?.hasPlanEdit && leaveWorkspaceConfirm?.hasDraft
                  ? "当前有未保存的计划编辑与未发送的输入草稿，返回工作空间后这些内容将会丢失。"
                  : leaveWorkspaceConfirm?.hasPlanEdit
                    ? "当前有未保存的计划文档编辑，返回工作空间后这些修改将会丢失。"
                    : "当前有未发送的输入草稿，返回工作空间后这些内容将会丢失。"}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    data-testid="sidebar-leave-workspace-stay-btn"
                  />
                }
              >
                继续编辑
              </AlertDialogClose>
              <Button
                type="button"
                variant="destructive"
                data-testid="sidebar-leave-workspace-confirm-btn"
                onClick={confirmLeaveToWorkspace}
              >
                返回工作空间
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
