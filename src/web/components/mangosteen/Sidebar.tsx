import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderPlus,
  GitCompareArrows,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Server,
  Settings,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus, type TaskSummary } from "../../../core/types.ts";
import { api, type HubProjectSummary } from "../../api.ts";
import { ApiError } from "../../api_error.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { isMultiNodeHub, LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { getThemeModeLabel } from "../../lib/theme.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, queryClient, qk, useHubStateQuery, useProjectQuery, useTasksQuery, useWorktreeOverlapsQuery } from "../../queries.ts";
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
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { getGlobalSearchShortcutHint } from "./GlobalSearchDialog.tsx";
import { TaskListErrorState, TaskListSkeleton } from "./LoadingStates.tsx";
import { MangosteenPanel } from "./MangosteenPanel.tsx";

function statusDotClass(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "bg-brand animate-pulse";
    case "needs_attention":
    case "checks_failed":
      return "bg-destructive";
    case "review_concern":
      return "bg-warning";
    case "ready_to_deliver":
      return "bg-success";
    default:
      return "bg-muted-foreground/45";
  }
}

function statusTooltip(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "后台运行中";
    case "needs_attention":
      return "需要你处理或审批";
    case "checks_failed":
      return "项目检查未通过";
    case "review_concern":
      return "有异构审查建议";
    case "ready_to_deliver":
      return "有改动待交付";
    case "closed":
      return "已关闭/已合并";
    default:
      return "空闲";
  }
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

function ProjectTaskRows({
  projectId,
  isGeneral = false,
  nodeOnline = true,
  filter,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  projectId: string | null;
  isGeneral?: boolean;
  nodeOnline?: boolean;
  filter: TaskListFilter;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const showToast = useUiStore((s) => s.showToast);

  const apiScope = filter === "closed" ? "closed" : "open";
  const { data, isLoading, isError, error, refetch } = useTasksQuery(projectId, apiScope, "", nodeOnline);
  const { data: overlapData } = useWorktreeOverlapsQuery(
    projectId,
    nodeOnline && !isGeneral && apiScope === "open" && (data?.items?.length ?? 0) >= 2,
  );
  const overlapsByTask = overlapData?.overlaps ?? {};
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const cancelRenameRef = useRef(false);

  if (!nodeOnline) {
    return <div className="px-6 py-1.5 text-xs text-muted-foreground">设备离线，上线后自动同步任务</div>;
  }

  if (isLoading && !data) {
    return <TaskListSkeleton rows={3} />;
  }

  if (isError && !data) {
    return (
      <TaskListErrorState
        message={error instanceof Error ? error.message : undefined}
        onRetry={() => refetch()}
      />
    );
  }

  const rawItems = data?.items ?? [];
  const items =
    filter === "attention"
      ? rawItems.filter(
          (t) =>
            t.derivedStatus === "needs_attention" ||
            t.derivedStatus === "checks_failed" ||
            t.derivedStatus === "review_concern",
        )
      : rawItems;

  if (items.length === 0) {
    return (
      <div className="px-3 py-1 text-xs text-muted-foreground">
        暂无
      </div>
    );
  }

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

  const handleClose = async (task: TaskSummary) => {
    try {
      const res = await api.closeTask(task.id, {}, projectId);
      invalidateProjectTasks(projectId, task.id);
      if (selectedTaskId === task.id) selectTask(null, projectId);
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
      invalidateProjectTasks(projectId, task.id);
      if (selectedTaskId === task.id) selectTask(null, projectId, { history: "replace" });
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
    <div className="flex flex-col gap-1 px-2">
      {items.map((task) => {
        const isSelected = selectedTaskId === task.id && (activeProjectId ?? null) === (projectId ?? null);
        const hasDiff =
          !isGeneral && (task.diffStats.additions > 0 || task.diffStats.deletions > 0 || task.diffStats.filesChanged > 0);
        const overlaps = isGeneral ? undefined : overlapsByTask[task.id];
        const overlapCount = overlaps?.length ?? 0;
        const overlapTooltip = overlapCount
          ? `与 ${overlapCount} 个并行任务共享修改文件：\n${overlaps!
              .map((o) => `• ${o.taskTitle}（${o.files.slice(0, 3).join(", ")}${o.files.length > 3 ? ` 等 ${o.files.length} 个文件` : ""}）`)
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

        return (
          <div
            key={task.id}
            data-testid={`sidebar-task-${task.id}`}
            title={`${task.title}${task.branch ? ` · ${task.branch}` : ""} · ${formatRelative(task.updatedAt)}`}
            onClick={() => {
              if (projectId && projectId !== activeProjectId) {
                void api.activateHubProject(projectId).catch(() => {});
              }
              selectTask(task.id, projectId);
              if (typeof window !== "undefined" && window.innerWidth < 640) {
                setSidebarOpen(false);
              }
            }}
            className={cn(
              "group relative flex cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-sm transition-colors",
              isSelected
                ? "bg-accent font-medium text-foreground before:absolute before:inset-y-1 before:start-0 before:w-0.5 before:rounded-full before:bg-brand"
                : "text-foreground/80 hover:bg-accent hover:text-foreground",
            )}
          >
            <span
              className={cn("size-2 shrink-0 rounded-full", statusDotClass(task.derivedStatus))}
              title={statusTooltip(task.derivedStatus)}
            />
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            {overlapCount > 0 && (
              <span
                className="shrink-0 text-warning"
                title={overlapTooltip}
                data-testid={`sidebar-overlap-${task.id}`}
              >
                <GitCompareArrows aria-hidden="true" className="size-3.5" />
              </span>
            )}
            <div className="grid shrink-0 items-center">
              {hasDiff && (
                <span className="col-start-1 row-start-1 justify-self-end font-mono text-xs tabular-nums group-hover:invisible group-focus-within:invisible group-has-[[data-popup-open]]:invisible">
                  <span className="text-success-foreground">+{task.diffStats.additions}</span>
                  {task.diffStats.deletions > 0 && (
                    <span className="ms-1 text-destructive">-{task.diffStats.deletions}</span>
                  )}
                </span>
              )}
              <div className="pointer-events-none col-start-1 row-start-1 flex justify-self-end" onClick={(e) => e.stopPropagation()}>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label="任务操作"
                        className="size-6 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 data-popup-open:opacity-100"
                      >
                        <MoreHorizontal aria-hidden="true" className="size-3.5" />
                      </Button>
                    }
                  />
                  <MenuPopup align="end" sideOffset={4} className="min-w-36">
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

export function Sidebar() {
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUiStore((s) => s.setDesktopNotifications);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const sidebarToggleFocus = useUiStore((s) => s.sidebarToggleFocus);
  const consumeSidebarToggleFocus = useUiStore((s) => s.consumeSidebarToggleFocus);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskFilter = useUiStore((s) => s.taskFilter);
  const selectTask = useUiStore((s) => s.selectTask);
  const setTaskFilter = useUiStore((s) => s.setTaskFilter);
  const setSearchDialogOpen = useUiStore((s) => s.setSearchDialogOpen);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery();
  const { data: localProject } = useProjectQuery(activeProjectId, !hub?.hubMode);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [dirtyCloseTarget, setDirtyCloseTarget] = useState<{ task: TaskSummary; projectId: string | null } | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{ task: TaskSummary; projectId: string | null } | null>(null);
  const [removeProjectTarget, setRemoveProjectTarget] = useState<{ id: string; name: string } | null>(null);
  const collapseButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (sidebarToggleFocus !== "collapse") return;
    collapseButtonRef.current?.focus();
    consumeSidebarToggleFocus();
  }, [sidebarToggleFocus, consumeSidebarToggleFocus]);

  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const quickShortcutHint = getQuickNewTaskShortcutHint();
  const searchShortcutHint = getGlobalSearchShortcutHint();
  const quickNewTaskTooltip = formatQuickNewTaskTooltip(quickTarget, quickShortcutHint);
  const isNewTaskCanvasActive = selectedTaskId === null && !quickTarget.disabled;
  const isQuickTargetGeneral = quickTarget.projectId === GENERAL_WORKSPACE_ID;
  const generalWorkspace = hub?.hubMode ? (hub.generalWorkspace ?? null) : null;

  const handleQuickNewTask = () => {
    if (quickTarget.disabled) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    selectTask(null, quickTarget.projectId);
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false);
    }
    focusComposerInput();
  };

  const multiNode = isMultiNodeHub(hub);
  const projects: Array<{
    id: string | null;
    name: string;
    root: string;
    runningCount: number;
    initialized: boolean;
    nodeId: string;
    nodeName: string;
    nodeOnline: boolean;
  }> = hub?.hubMode
    ? (hub.projects as HubProjectSummary[]).map((p) => ({
        id: p.id,
        name: p.name,
        root: p.root,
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
          runningCount: (localProject?.activeRuns ?? []).length,
          initialized: localProject?.initialized ?? true,
          nodeId: LOCAL_NODE_ID,
          nodeName: "本机",
          nodeOnline: true,
        },
      ];

  const finishDirtyClose = async (discardWorktree: boolean) => {
    if (!dirtyCloseTarget) return;
    const { task, projectId } = dirtyCloseTarget;
    setDirtyCloseTarget(null);
    try {
      await api.closeTask(task.id, { discardWorktree }, projectId);
      invalidateProjectTasks(projectId, task.id);
      if (useUiStore.getState().selectedTaskId === task.id) selectTask(null, projectId);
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
      invalidateProjectTasks(projectId, task.id);
      if (useUiStore.getState().selectedTaskId === task.id) selectTask(null, projectId, { history: "replace" });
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
      if (activeProjectId === target.id) {
        selectTask(null, res.activeProjectId ?? null, { history: "replace" });
      }
      showToast(`已从 Hub 移除项目：${target.name}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "移除项目失败", "error");
    }
  };

  const closeMobileSidebar = () => {
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false);
    }
  };
  const { isDesktop, showMacTrafficLightInset } = useDesktopRuntimeInfo();

  return (
    <>
      {sidebarOpen && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-30 bg-backdrop sm:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}
    <MangosteenPanel side="left" open={sidebarOpen} width={sidebarWidth}>
      {/* Top Bar aligned with CenterStage & RightPanel */}
      <div
        data-tauri-drag-region={isDesktop ? "" : undefined}
        onDoubleClick={handleDesktopHeaderDoubleClick}
        className={cn(
          "flex h-12 shrink-0 select-none items-center justify-between gap-1 border-b border-border pr-3",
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

      {/* Quick New Task & Filter */}
      <div className="flex flex-col gap-2 px-3 py-3">
        <Button
          size="sm"
          variant={isNewTaskCanvasActive ? "secondary" : "outline"}
          disabled={quickTarget.disabled}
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
            "h-8 w-full justify-start gap-2 px-3 text-sm font-medium",
            isNewTaskCanvasActive && "border-brand/30 bg-brand-soft text-brand hover:bg-brand-soft",
          )}
        >
          <SquarePen aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{isQuickTargetGeneral ? "新建会话" : "新建任务"}</span>
        </Button>

        <SegmentedControl size="sm" className="w-full border border-border bg-background" role="radiogroup" aria-label="任务筛选">
          {(
            [
              ["open", "活跃"],
              ["attention", "待处理"],
              ["closed", "已关闭"],
            ] as const
          ).map(([val, label]) => (
            <SegmentedControlItem
              key={val}
              role="radio"
              aria-checked={taskFilter === val}
              data-testid={`sidebar-filter-${val}`}
              data-checked={taskFilter === val ? "" : undefined}
              onClick={() => setTaskFilter(val)}
              className="grow text-xs"
            >
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      {/* General Conversations + Project -> Task Tree */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="pb-4">
          {generalWorkspace && (
            <Collapsible
              open={!collapsed[GENERAL_WORKSPACE_ID]}
              onOpenChange={(open) => setCollapsed((prev) => ({ ...prev, [GENERAL_WORKSPACE_ID]: !open }))}
              data-testid="sidebar-general-section"
              className="mb-2 border-b border-border pb-2"
            >
              <div className="group flex items-center justify-between gap-1 px-3 py-1">
                <CollapsibleTrigger
                  render={
                    <button
                      type="button"
                      className={cn(
                        "flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md py-1 text-left text-xs font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        activeProjectId === GENERAL_WORKSPACE_ID
                          ? "text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    />
                  }
                >
                  {collapsed[GENERAL_WORKSPACE_ID] ? (
                    <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                  ) : (
                    <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
                  )}
                  <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
                  <span className="truncate">{generalWorkspace.name}</span>
                  {generalWorkspace.runningCount > 0 && (
                    <Badge size="sm" variant="brand" className="ms-1 tabular-nums">
                      {generalWorkspace.runningCount}
                    </Badge>
                  )}
                </CollapsibleTrigger>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    data-testid={`new-task-btn-${GENERAL_WORKSPACE_ID}`}
                    aria-label={`新建${generalWorkspace.name}`}
                    title={`新建${generalWorkspace.name}`}
                    className="size-6"
                    onClick={async () => {
                      if (activeProjectId !== GENERAL_WORKSPACE_ID) {
                        await api.activateHubProject(GENERAL_WORKSPACE_ID).catch(() => {});
                      }
                      selectTask(null, GENERAL_WORKSPACE_ID);
                      if (typeof window !== "undefined" && window.innerWidth < 640) setSidebarOpen(false);
                      focusComposerInput();
                    }}
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                  </Button>
                </div>
              </div>
              <CollapsiblePanel>
                <ProjectTaskRows
                  projectId={GENERAL_WORKSPACE_ID}
                  isGeneral
                  filter={taskFilter}
                  onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                  onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                />
              </CollapsiblePanel>
            </Collapsible>
          )}

          {hub?.hubMode && (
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
                  setAddProjectOpen(true);
                }}
              >
                <FolderPlus aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          )}

          {projects.length === 0 && !multiNode ? (
            <Empty className={generalWorkspace ? "gap-3 px-4 py-6" : "gap-3 px-4 py-8"}>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">尚未纳管项目</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" variant={generalWorkspace ? "outline" : "default"} onClick={() => setAddProjectOpen(true)}>
                  <FolderPlus aria-hidden="true" className="size-3.5" />
                  <span>添加本地项目</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            (() => {
              const renderProjectItem = (proj: (typeof projects)[number]) => {
                const key = proj.id ?? "__local__";
                const isCollapsed = Boolean(collapsed[key] ?? !proj.nodeOnline);
                const isActiveProject = (proj.id ?? null) === (activeProjectId ?? null);

                return (
                  <Collapsible
                    key={key}
                    open={!isCollapsed}
                    onOpenChange={(open) => setCollapsed((prev) => ({ ...prev, [key]: !open }))}
                    className="mb-2"
                  >
                    <div className="group flex items-center justify-between gap-1 px-3 py-1">
                      <CollapsibleTrigger
                        render={
                          <button
                            type="button"
                            className={cn(
                              "flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md py-1 text-left text-xs font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                              !proj.nodeOnline
                                ? "text-muted-foreground/65"
                                : isActiveProject
                                  ? "text-foreground"
                                  : "text-muted-foreground hover:text-foreground",
                            )}
                          />
                        }
                      >
                        {isCollapsed ? (
                          <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                        ) : (
                          <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
                        )}
                        <span className="truncate">{proj.name}</span>
                        {!proj.nodeOnline && (
                          <Badge size="sm" variant="outline" className="ms-1 font-normal opacity-75">
                            离线
                          </Badge>
                        )}
                        {proj.nodeOnline && !proj.initialized && (
                          <Badge size="sm" variant="outline" className="ms-1 font-normal">
                            未初始化
                          </Badge>
                        )}
                        {proj.nodeOnline && proj.runningCount > 0 && (
                          <Badge size="sm" variant="brand" className="ms-1 tabular-nums">
                            {proj.runningCount}
                          </Badge>
                        )}
                      </CollapsibleTrigger>

                      <div className="flex shrink-0 items-center gap-1">
                        {hub?.hubMode && proj.id ? (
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
                                data-testid={`project-menu-settings-${key}`}
                                onClick={() => setSettingsOpen(true, proj.id)}
                              >
                                <Settings aria-hidden="true" className="size-3.5" />
                                <span>项目设置</span>
                              </MenuItem>
                              <MenuSeparator />
                              <MenuItem
                                variant="destructive"
                                onClick={() => setRemoveProjectTarget({ id: proj.id!, name: proj.name })}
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
                          className="size-6"
                          onClick={async () => {
                            if (!proj.nodeOnline) return;
                            if (hub?.hubMode && proj.id && proj.id !== activeProjectId) {
                              await api.activateHubProject(proj.id).catch(() => {});
                            }
                            selectTask(null, proj.id);
                            focusComposerInput();
                          }}
                        >
                          <Plus aria-hidden="true" className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                    <CollapsiblePanel>
                      <ProjectTaskRows
                        projectId={proj.id}
                        nodeOnline={proj.nodeOnline}
                        filter={taskFilter}
                        onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                        onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                      />
                    </CollapsiblePanel>
                  </Collapsible>
                );
              };

              if (!multiNode) {
                return projects.map(renderProjectItem);
              }

              const nodeList = hub?.nodes ?? [];
              return nodeList.map((node) => {
                const nodeProjects = projects.filter((p) => p.nodeId === node.id);
                return (
                  <div
                    key={node.id}
                    data-testid={`sidebar-node-group-${node.id}`}
                    className="mb-3"
                  >
                    <div className="flex items-center justify-between gap-2 px-3 py-1 text-[11px] font-medium text-muted-foreground">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            node.online ? "bg-success" : "bg-muted-foreground/45",
                          )}
                        />
                        <Server aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                        <span className="truncate">{node.isLocal ? `${node.name}（本机）` : node.name}</span>
                      </div>
                      {!node.isLocal && (
                        <span className={cn("shrink-0 text-[10px]", node.online ? "text-success" : "text-muted-foreground/70")}>
                          {node.online ? "在线" : "离线"}
                        </span>
                      )}
                    </div>
                    {nodeProjects.length === 0 ? (
                      <div className="px-6 py-1 text-xs text-muted-foreground/70">
                        {node.online ? "暂无项目" : "设备离线"}
                      </div>
                    ) : (
                      nodeProjects.map(renderProjectItem)
                    )}
                  </div>
                );
              });
            })()
          )}
        </div>
      </ScrollArea>

      {/* Bottom Bar: Global Settings, Search, Notifications & Theme */}
      <div className="flex shrink-0 items-center justify-between border-t border-border px-3 py-2">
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
            <AlertDialogDescription>
              未合并改动和会话记录将被永久清除。
            </AlertDialogDescription>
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
            <AlertDialogDescription>
              不删除本地仓库文件。
            </AlertDialogDescription>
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
