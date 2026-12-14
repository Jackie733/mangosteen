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
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCcw,
  Search,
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
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, queryClient, qk, useHubStateQuery, useProjectQuery, useTasksQuery, useWorktreeOverlapsQuery } from "../../queries.ts";
import { useUiStore, type TaskListFilter } from "../../stores/uiStore.ts";
import { BrandMark } from "../BrandMark.tsx";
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
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { TaskListErrorState, TaskListSkeleton } from "./LoadingStates.tsx";
import { MangosteenPanel } from "./MangosteenPanel.tsx";

function statusDotClass(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "bg-brand animate-pulse shadow-[0_0_0_3px_var(--brand-soft)]";
    case "needs_attention":
    case "checks_failed":
      return "bg-destructive shadow-[0_0_0_3px_var(--danger-soft)]";
    case "review_concern":
      return "bg-warning shadow-[0_0_0_3px_var(--warning-soft)]";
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
  filter,
  searchQuery,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  projectId: string | null;
  isGeneral?: boolean;
  filter: TaskListFilter;
  searchQuery: string;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const apiScope = filter === "closed" ? "closed" : "open";
  const { data, isLoading, isError, error, refetch } = useTasksQuery(projectId, apiScope, searchQuery, true);
  const { data: overlapData } = useWorktreeOverlapsQuery(
    projectId,
    !isGeneral && apiScope === "open" && (data?.items?.length ?? 0) >= 2,
  );
  const overlapsByTask = overlapData?.overlaps ?? {};
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const cancelRenameRef = useRef(false);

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
      <div className="px-3 py-1.5 text-xs text-muted-foreground/70">
        {isGeneral
          ? filter === "attention"
            ? "暂无待处理会话"
            : filter === "closed"
              ? "暂无已关闭会话"
              : "暂无活跃会话"
          : filter === "attention"
            ? "暂无待处理任务"
            : filter === "closed"
              ? "暂无已关闭任务"
              : "暂无活跃任务"}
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
    <div className="flex flex-col gap-0.5 px-2">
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
            <div key={task.id} className="flex items-center gap-1 py-0.5">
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
            }}
            className={cn(
              "group relative flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors",
              isSelected
                ? "bg-accent font-medium text-foreground before:absolute before:inset-y-1.5 before:start-0.5 before:w-0.5 before:rounded-full before:bg-brand"
                : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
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
                <span className="col-start-1 row-start-1 justify-self-end font-mono text-[11px] tabular-nums opacity-85 group-hover:invisible group-focus-within:invisible group-has-[[data-popup-open]]:invisible">
                  <span className="text-success-foreground">+{task.diffStats.additions}</span>
                  {task.diffStats.deletions > 0 && (
                    <span className="ms-1 text-destructive-foreground">-{task.diffStats.deletions}</span>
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
  const toggleTheme = useUiStore((s) => s.toggleTheme);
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
  const searchQuery = useUiStore((s) => s.searchQuery);
  const selectTask = useUiStore((s) => s.selectTask);
  const setTaskFilter = useUiStore((s) => s.setTaskFilter);
  const setSearchQuery = useUiStore((s) => s.setSearchQuery);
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
    focusComposerInput();
  };

  const projects: Array<{ id: string | null; name: string; root: string; runningCount: number; initialized: boolean }> =
    hub?.hubMode
      ? (hub.projects as HubProjectSummary[]).map((p) => ({
          id: p.id,
          name: p.name,
          root: p.root,
          runningCount: p.runningCount,
          initialized: p.initialized,
        }))
      : [
          {
            id: null,
            name: localProject?.project?.name ?? "当前项目",
            root: localProject?.root ?? "",
            runningCount: (localProject?.activeRuns ?? []).length,
            initialized: localProject?.initialized ?? true,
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

  return (
    <MangosteenPanel side="left" open={sidebarOpen} width={sidebarWidth}>
      {/* Top Bar aligned with CenterStage & RightPanel */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 px-2.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="gap-2 px-1.5 font-semibold tracking-tight text-foreground"
          onClick={() => selectTask(null, activeProjectId)}
        >
          <BrandMark className="size-5 shrink-0" />
          <span className="text-[13.5px] font-semibold tracking-[-0.015em]">Mangosteen</span>
        </Button>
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

      {/* Quick New Task, Search & Filter (coss Button + InputGroup + SegmentedControl) */}
      <div className="flex flex-col gap-2 px-2.5 py-2.5">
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
            "w-full justify-between px-2.5 text-xs font-medium",
            isNewTaskCanvasActive && "bg-brand-soft text-brand hover:bg-brand-soft/80",
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <SquarePen aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{isQuickTargetGeneral ? "新建会话" : "新建任务"}</span>
          </span>
          {quickTarget.isMultiProject && quickTarget.projectName && (
            <span
              data-testid="sidebar-new-task-project"
              className="max-w-[120px] truncate font-normal text-muted-foreground"
            >
              {quickTarget.projectName}
            </span>
          )}
        </Button>

        <div className="flex items-center gap-1.5">
          <InputGroup className="flex-1">
            <InputGroupInput
              type="search"
              size="sm"
              aria-label="搜索会话、任务或分支"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索会话、任务或分支..."
              className="text-xs"
            />
            <InputGroupAddon align="inline-start">
              <Search aria-hidden="true" className="size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            {searchQuery && (
              <InputGroupAddon align="inline-end">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="清空搜索"
                  className="size-5"
                  onClick={() => setSearchQuery("")}
                >
                  <X aria-hidden="true" className="size-3" />
                </Button>
              </InputGroupAddon>
            )}
          </InputGroup>
          {hub?.hubMode && (
            <Button
              size="icon-sm"
              variant="ghost"
              title="添加本地项目"
              aria-label="添加本地项目"
              data-testid="sidebar-add-project-btn"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => setAddProjectOpen(true)}
            >
              <FolderPlus aria-hidden="true" className="size-4" />
            </Button>
          )}
        </div>

        <SegmentedControl size="sm" className="w-full" role="radiogroup" aria-label="任务筛选">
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

      {/* General Conversations + Project -> Task Tree inside coss ScrollArea */}
      <ScrollArea className="min-h-0 flex-1" scrollFade>
        <div className="pb-4">
          {generalWorkspace && (
            <Collapsible
              open={!collapsed[GENERAL_WORKSPACE_ID]}
              onOpenChange={(open) => setCollapsed((prev) => ({ ...prev, [GENERAL_WORKSPACE_ID]: !open }))}
              data-testid="sidebar-general-section"
              className="mb-2 border-b border-border/60 pb-2"
            >
              <div className="group flex items-center justify-between gap-1 px-2.5 py-1">
                <CollapsibleTrigger
                  render={
                    <button
                      type="button"
                      className={cn(
                        "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-[11.5px] font-semibold tracking-tight transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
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
                    <Badge size="sm" variant="info" className="ms-1 tabular-nums">
                      {generalWorkspace.runningCount}
                    </Badge>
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
                    className="size-6"
                    onClick={async () => {
                      if (activeProjectId !== GENERAL_WORKSPACE_ID) {
                        await api.activateHubProject(GENERAL_WORKSPACE_ID).catch(() => {});
                      }
                      selectTask(null, GENERAL_WORKSPACE_ID);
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
                  searchQuery={searchQuery}
                  onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                  onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                />
              </CollapsiblePanel>
            </Collapsible>
          )}

          {projects.length === 0 ? (
            <Empty className={generalWorkspace ? "px-4 py-6" : "px-4 py-10"}>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle className={generalWorkspace ? "text-sm" : "text-base"}>尚未纳管项目</EmptyTitle>
                <EmptyDescription className="text-xs">
                  添加一个本地 Git 仓库以解锁并行开发与 Worktree 交付。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" variant={generalWorkspace ? "outline" : "default"} onClick={() => setAddProjectOpen(true)}>
                  <FolderPlus aria-hidden="true" className="size-3.5" />
                  <span>添加本地项目</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            projects.map((proj) => {
              const key = proj.id ?? "__local__";
              const isCollapsed = Boolean(collapsed[key]);
              const isActiveProject = (proj.id ?? null) === (activeProjectId ?? null);

              return (
                <Collapsible
                  key={key}
                  open={!isCollapsed}
                  onOpenChange={(open) => setCollapsed((prev) => ({ ...prev, [key]: !open }))}
                  className="mb-2"
                >
                  <div className="group flex items-center justify-between gap-1 px-2.5 py-1">
                    <CollapsibleTrigger
                      render={
                        <button
                          type="button"
                          className={cn(
                            "flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md py-0.5 text-left text-[11.5px] font-semibold tracking-tight transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            isActiveProject ? "text-foreground" : "text-muted-foreground hover:text-foreground",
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
                      {!proj.initialized && (
                        <Badge size="sm" variant="outline" className="ms-1 font-normal">
                          未初始化
                        </Badge>
                      )}
                      {proj.runningCount > 0 && (
                        <Badge size="sm" variant="info" className="ms-1 tabular-nums">
                          {proj.runningCount}
                        </Badge>
                      )}
                    </CollapsibleTrigger>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {hub?.hubMode && proj.id ? (
                        <Menu>
                          <MenuTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="项目操作"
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
                        data-testid={`new-task-btn-${key}`}
                        aria-label={`在 ${proj.name} 新建任务`}
                        title="新建任务"
                        className="size-6"
                        onClick={async () => {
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
                      filter={taskFilter}
                      searchQuery={searchQuery}
                      onDirtyClosePrompt={(task, pid) => setDirtyCloseTarget({ task, projectId: pid })}
                      onForceDeletePrompt={(task, pid) => setForceDeleteTarget({ task, projectId: pid })}
                    />
                  </CollapsiblePanel>
                </Collapsible>
              );
            })
          )}
        </div>
      </ScrollArea>

      {/* Bottom Bar: Global Settings, Notifications & Theme */}
      <div className="flex shrink-0 items-center justify-between border-t border-border/70 px-2.5 py-2">
        <Button
          size="icon-xs"
          variant="ghost"
          title="全局设置"
          aria-label="全局设置"
          data-testid="sidebar-settings-btn"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => setGlobalSettingsOpen(true)}
        >
          <Settings aria-hidden="true" className="size-4" />
        </Button>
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
          <Button
            size="icon-xs"
            variant="ghost"
            title="切换明暗主题"
            aria-label="切换明暗主题"
            className="text-muted-foreground hover:text-foreground"
            onClick={toggleTheme}
          >
            {theme === "dark" ? (
              <Sun aria-hidden="true" className="size-4" />
            ) : (
              <Moon aria-hidden="true" className="size-4" />
            )}
          </Button>
        </div>
      </div>

      {/* coss AlertDialog: Dirty Worktree Close Decision */}
      <AlertDialog open={Boolean(dirtyCloseTarget)} onOpenChange={(next) => !next && setDirtyCloseTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Worktree 存在未合并代码改动</AlertDialogTitle>
            <AlertDialogDescription>
              任务「{dirtyCloseTarget?.task.title}」的沙箱仍有未合入主干的代码。你可以保留 Worktree 仅关闭任务，或丢弃改动并清理磁盘。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button variant="outline" onClick={() => void finishDirtyClose(false)}>
              保留 Worktree 仅关闭
            </Button>
            <Button variant="destructive" onClick={() => void finishDirtyClose(true)}>
              丢弃改动并清理
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Force Delete Dirty Task */}
      <AlertDialog open={Boolean(forceDeleteTarget)} onOpenChange={(next) => !next && setForceDeleteTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>确认强制删除任务及沙箱？</AlertDialogTitle>
            <AlertDialogDescription>
              任务「{forceDeleteTarget?.task.title}」的 Worktree 还有未合并代码改动，强制删除将永久丢弃这些改动及会话记录。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button variant="destructive" onClick={() => void confirmForceDelete()}>
              确认强制删除
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Remove Project From Hub */}
      <AlertDialog open={Boolean(removeProjectTarget)} onOpenChange={(next) => !next && setRemoveProjectTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>从 Hub 移除项目？</AlertDialogTitle>
            <AlertDialogDescription>
              将项目「{removeProjectTarget?.name}」从 Mangosteen Hub 列表移除。本地仓库目录和 .mangosteen 文件不会被删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button variant="destructive" onClick={() => void confirmRemoveProject()}>
              确认移除
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </MangosteenPanel>
  );
}
