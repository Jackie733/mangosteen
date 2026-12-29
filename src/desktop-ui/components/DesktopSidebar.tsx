import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  Folder,
  FolderGit2,
  Inbox,
  MessageSquare,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Sun,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskSummary } from "../../core/types.ts";
import { api } from "../../web/api.ts";
import { getGlobalSearchShortcutHint } from "../../web/components/mangosteen/GlobalSearchDialog.tsx";
import { TaskRow } from "../../web/components/mangosteen/navigation/TaskRow.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../web/components/ui/alert-dialog.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "../../web/components/ui/collapsible.tsx";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../web/components/ui/menu.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { sortTasksForSidebar } from "../../web/lib/taskStatusIndicator.ts";
import { getThemeModeLabel, type ThemeMode } from "../../web/lib/theme.ts";
import { cn } from "../../web/lib/utils.ts";
import {
  invalidateProjectTasks,
  useHubStateQuery,
  useTasksQuery,
  useWorktreeOverlapsQuery,
} from "../../web/queries.ts";
import { useUiStore } from "../../web/stores/uiStore.ts";
import {
  connectionStatusMeta,
  type MainView,
  type SettingsSection,
} from "../logic.ts";
import type {
  ActiveDeviceSession,
  HubProfileView,
  WorkspaceProjectSummary,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { StatusDot } from "./StatusPill.tsx";

export interface DesktopSidebarProps {
  open: boolean;
  activeView: MainView;
  settingsOpen: boolean;
  activeSession: ActiveDeviceSession | null;
  sources: WorkspaceSourceSnapshot[];
  unjoinedProfiles: HubProfileView[];
  attentionCount: number;
  refreshing: boolean;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  onNewTask: () => void;
  onSelectView: (view: "inbox" | "devices") => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onOpenGlobalSearch: () => void;
  onOpenAddDevice: () => void;
  onRefreshAll: () => void;
  onAddProjectForDevice: (source: WorkspaceSourceSnapshot) => void;
  onOpenDeviceSettings: (source: WorkspaceSourceSnapshot) => void;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
  onQuickNewTaskInProject: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenProjectSettings: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onTaskSelectedFromActiveDevice: () => void;
}

const GENERAL_PREVIEW_LIMIT = 5;

function ActiveDeviceProjectNode({
  source,
  proj,
  activeView,
  settingsOpen,
  onOpenProject,
  onQuickNewTask,
  onOpenProjectSettings,
  onTaskSelected,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  source: WorkspaceSourceSnapshot;
  proj: WorkspaceProjectSummary;
  activeView: MainView;
  settingsOpen: boolean;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
  onQuickNewTask: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenProjectSettings: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onTaskSelected: () => void;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const syncTaskListUnread = useUiStore((s) => s.syncTaskListUnread);

  const isGeneral = Boolean(proj.isGeneral || proj.id === GENERAL_WORKSPACE_ID);
  const isCurrentProject =
    !settingsOpen && activeView === "workspace" && activeProjectId === proj.id;
  const label = isGeneral ? "通用会话" : proj.name || proj.id;

  const { data } = useTasksQuery(proj.id, "open", "", true);
  const items = useMemo(() => sortTasksForSidebar(data?.items ?? []), [data?.items]);

  const { data: overlapData } = useWorktreeOverlapsQuery(
    proj.id,
    !isGeneral && items.length >= 2,
  );
  const overlapsByTask = overlapData?.overlaps ?? {};

  useEffect(() => {
    if (data?.items) {
      syncTaskListUnread(proj.id, data.items);
    }
  }, [data?.items, proj.id, syncTaskListUnread]);

  const [expanded, setExpanded] = useState(
    () => isCurrentProject || proj.openCount > 0 || proj.attentionCount > 0 || proj.runningCount > 0,
  );
  const [expandedMoreGeneral, setExpandedMoreGeneral] = useState(false);

  // Auto-expand when this project becomes the active project.
  useEffect(() => {
    if (isCurrentProject) {
      setExpanded(true);
    }
  }, [isCurrentProject]);

  const hasTasks = items.length > 0;
  const hasGeneralOverflow = isGeneral && items.length > GENERAL_PREVIEW_LIMIT;
  const visibleItems =
    hasGeneralOverflow && !expandedMoreGeneral
      ? items.slice(0, GENERAL_PREVIEW_LIMIT)
      : items;

  const liveAttentionCount = data
    ? items.filter(
        (t) =>
          t.derivedStatus === "needs_attention" ||
          t.derivedStatus === "checks_failed" ||
          t.derivedStatus === "review_concern",
      ).length
    : proj.attentionCount;
  const liveRunningCount = data
    ? items.filter((t) => t.isRunning || t.derivedStatus === "running").length
    : proj.runningCount;
  const liveOpenCount = data ? items.length : proj.openCount;

  const tooltip = `${source.name} / ${label}${proj.root ? ` — ${proj.root}` : ""}`;

  return (
    <div className="space-y-0.5" data-testid={`sidebar-active-project-${source.profileId}-${proj.id}`}>
      <div
        className={cn(
          "group relative flex h-8 items-center rounded-lg transition-colors",
          isCurrentProject && !selectedTaskId
            ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
            : isCurrentProject
              ? "text-foreground hover:bg-accent/70"
              : "text-foreground/85 hover:bg-accent/70 hover:text-foreground",
        )}
      >
        {hasTasks ? (
          <button
            type="button"
            aria-label={expanded ? `折叠 ${label} 任务` : `展开 ${label} 任务`}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((prev) => !prev);
            }}
            className="ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/75 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {expanded ? (
              <ChevronDown aria-hidden="true" className="size-3" />
            ) : (
              <ChevronRight aria-hidden="true" className="size-3" />
            )}
          </button>
        ) : (
          <span className="ml-1 inline-flex size-5 shrink-0 items-center justify-center">
            {isGeneral ? (
              <MessageSquare aria-hidden="true" className="size-3.5 text-muted-foreground" />
            ) : proj.isGitRepo ? (
              <FolderGit2 aria-hidden="true" className="size-3.5 text-muted-foreground" />
            ) : (
              <Folder aria-hidden="true" className="size-3.5 text-muted-foreground" />
            )}
          </span>
        )}

        <button
          type="button"
          title={tooltip}
          data-testid={`sidebar-project-row-${source.profileId}-${proj.id}`}
          data-active={isCurrentProject ? "true" : undefined}
          onClick={() => {
            setExpanded(true);
            onOpenProject(source, proj);
          }}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {hasTasks &&
            (isGeneral ? (
              <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ) : proj.isGitRepo ? (
              <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ))}
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              isCurrentProject ? "font-medium text-foreground" : "font-normal",
            )}
          >
            {label}
          </span>

          {/* Compact trailing count — hidden on hover when quick action buttons appear */}
          <span className="inline-flex shrink-0 items-center gap-1 pr-1 group-hover:invisible group-focus-within:invisible">
            {liveAttentionCount > 0 ? (
              <span className="inline-flex items-center rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive">
                {liveAttentionCount}
              </span>
            ) : liveRunningCount > 0 ? (
              <span className="inline-flex items-center rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-brand">
                {liveRunningCount}
              </span>
            ) : liveOpenCount > 0 ? (
              <span className="text-[11px] font-normal tabular-nums text-muted-foreground/70">
                {liveOpenCount}
              </span>
            ) : null}
          </span>
        </button>

        {/* Hover quick actions: + quick new task & project settings */}
        <div className="touch-visible pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          {!isGeneral && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              title={`项目设置：${label}`}
              aria-label={`项目设置：${label}`}
              data-testid={`sidebar-project-settings-${proj.id}`}
              className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={(e) => {
                e.stopPropagation();
                onOpenProjectSettings(source, proj.id);
              }}
            >
              <SlidersHorizontal aria-hidden="true" className="size-3" />
            </Button>
          )}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={`在 ${label} 新建任务`}
            aria-label={`在 ${label} 新建任务`}
            data-testid={`new-task-btn-${proj.id}`}
            className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation();
              setExpanded(true);
              onQuickNewTask(source, proj.id);
            }}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {expanded && hasTasks && (
        <div
          className="ml-3 space-y-0.5 border-l border-border/50 pl-1.5"
          onClick={(e) => {
            const target = e.target;
            if (
              target instanceof Element &&
              target.closest('[data-testid^="task-select-btn-"]')
            ) {
              onTaskSelected();
            }
          }}
        >
          {visibleItems.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              projectId={proj.id}
              isGeneral={isGeneral}
              overlaps={overlapsByTask[task.id]}
              onDirtyClosePrompt={onDirtyClosePrompt}
              onForceDeletePrompt={onForceDeletePrompt}
            />
          ))}

          {hasGeneralOverflow && (
            <button
              type="button"
              onClick={() => setExpandedMoreGeneral((prev) => !prev)}
              className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            >
              <span>
                {expandedMoreGeneral
                  ? `收起（共 ${items.length} 条）`
                  : `展开其余 ${items.length - GENERAL_PREVIEW_LIMIT} 条`}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SidebarDeviceTreeGroup({
  source,
  isActiveDevice,
  activeSession,
  activeView,
  settingsOpen,
  onAddProjectForDevice,
  onOpenDeviceSettings,
  onOpenProject,
  onQuickNewTaskInProject,
  onOpenProjectSettings,
  onTaskSelectedFromActiveDevice,
  onDirtyClosePrompt,
  onForceDeletePrompt,
}: {
  source: WorkspaceSourceSnapshot;
  isActiveDevice: boolean;
  activeSession: ActiveDeviceSession | null;
  activeView: MainView;
  settingsOpen: boolean;
  onAddProjectForDevice: (source: WorkspaceSourceSnapshot) => void;
  onOpenDeviceSettings: (source: WorkspaceSourceSnapshot) => void;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
  onQuickNewTaskInProject: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenProjectSettings: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onTaskSelectedFromActiveDevice: () => void;
  onDirtyClosePrompt: (task: TaskSummary, projectId: string | null) => void;
  onForceDeletePrompt: (task: TaskSummary, projectId: string | null) => void;
}) {
  const isOnline = source.status === "online" && !source.stale;
  const [collapsed, setCollapsed] = useState(!isOnline && source.projects.length === 0);
  const stMeta = connectionStatusMeta(source.status);

  // When this device is active, also read live hub state so newly added/renamed projects appear immediately.
  const { data: liveHub } = useHubStateQuery(isActiveDevice && isOnline);

  // Auto-expand when this device becomes the active device.
  useEffect(() => {
    if (isActiveDevice) {
      setCollapsed(false);
    }
  }, [isActiveDevice]);

  const sortedProjects = useMemo(() => {
    const byId = new Map<string, WorkspaceProjectSummary>();
    for (const p of source.projects) {
      byId.set(p.id, p);
    }
    if (isActiveDevice && liveHub?.hubMode) {
      if (liveHub.generalWorkspace && !byId.has(liveHub.generalWorkspace.id)) {
        byId.set(liveHub.generalWorkspace.id, {
          profileId: source.profileId,
          runtimeId: source.runtimeId ?? null,
          profileName: source.name,
          id: liveHub.generalWorkspace.id,
          name: liveHub.generalWorkspace.name || "通用会话",
          root: "",
          isGeneral: true,
          initialized: true,
          isGitRepo: false,
          openCount: liveHub.generalWorkspace.openCount ?? 0,
          attentionCount: liveHub.generalWorkspace.attentionCount ?? 0,
          runningCount: liveHub.generalWorkspace.runningCount ?? 0,
          online: true,
          stale: false,
        });
      }
      for (const p of liveHub.projects) {
        if (p.nodeOnline === false) continue;
        const existing = byId.get(p.id);
        byId.set(p.id, {
          profileId: source.profileId,
          runtimeId: source.runtimeId ?? null,
          profileName: source.name,
          id: p.id,
          name: p.name || p.id,
          root: p.root || existing?.root || "",
          isGeneral: false,
          initialized: p.initialized ?? true,
          isGitRepo: p.isGitRepo ?? existing?.isGitRepo ?? false,
          openCount: p.openCount ?? existing?.openCount ?? 0,
          attentionCount: p.attentionCount ?? existing?.attentionCount ?? 0,
          runningCount: p.runningCount ?? existing?.runningCount ?? 0,
          online: true,
          stale: false,
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => {
      const aGen = Boolean(a.isGeneral || a.id === GENERAL_WORKSPACE_ID);
      const bGen = Boolean(b.isGeneral || b.id === GENERAL_WORKSPACE_ID);
      if (aGen !== bGen) return aGen ? -1 : 1;
      return (a.name || a.id).localeCompare(b.name || b.id, "zh-CN");
    });
  }, [isActiveDevice, liveHub, source.name, source.profileId, source.projects, source.runtimeId]);

  const showActiveBadge = isActiveDevice && !settingsOpen && activeView === "workspace";

  return (
    <Collapsible
      open={!collapsed}
      onOpenChange={(nextOpen) => setCollapsed(!nextOpen)}
      data-testid={`sidebar-device-group-${source.profileId}`}
      data-active-device={isActiveDevice ? "true" : undefined}
      className="mb-1.5"
    >
      <div className="group flex items-center justify-between gap-1 px-4 py-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              title={`${source.name} · ${stMeta.label}${source.error ? `（${source.error}）` : ""}`}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                showActiveBadge
                  ? "font-semibold text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            />
          }
        >
          {collapsed ? (
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          )}
          <StatusDot tone={stMeta.tone} />
          <span className="truncate">{source.name}</span>
        </CollapsibleTrigger>

        {isOnline && (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="icon-xs"
              variant="ghost"
              title={`在 ${source.name} 添加项目`}
              aria-label={`在 ${source.name} 添加项目`}
              data-testid={`sidebar-device-add-project-${source.profileId}`}
              className="touch-visible size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              onClick={() => onAddProjectForDevice(source)}
            >
              <Plus aria-hidden="true" className="size-3.5" />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              title={`${source.name} 设备服务设置（模型 / Harness / MCP / 飞书）`}
              aria-label={`${source.name} 设备服务设置`}
              data-testid={`sidebar-device-settings-${source.profileId}`}
              className="touch-visible size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              onClick={() => onOpenDeviceSettings(source)}
            >
              <Settings aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      <CollapsiblePanel>
        {sortedProjects.length === 0 ? (
          <div className="py-1 pl-7 pr-3 text-xs text-muted-foreground/65">
            {isOnline ? "暂无项目" : stMeta.label}
          </div>
        ) : isActiveDevice && isOnline && activeSession ? (
          <div
            key={`${activeSession.profileId}:${activeSession.generation}`}
            className="ml-3 mr-2 space-y-0.5 border-l border-border/60 pl-1"
          >
            {sortedProjects.map((proj) => (
              <ActiveDeviceProjectNode
                key={proj.id}
                source={source}
                proj={proj}
                activeView={activeView}
                settingsOpen={settingsOpen}
                onOpenProject={onOpenProject}
                onQuickNewTask={onQuickNewTaskInProject}
                onOpenProjectSettings={onOpenProjectSettings}
                onTaskSelected={onTaskSelectedFromActiveDevice}
                onDirtyClosePrompt={onDirtyClosePrompt}
                onForceDeletePrompt={onForceDeletePrompt}
              />
            ))}
          </div>
        ) : (
          <div className="ml-3 mr-2 space-y-0.5 border-l border-border/60 pl-1.5">
            {sortedProjects.map((proj) => {
              const isGeneral = Boolean(proj.isGeneral || proj.id === GENERAL_WORKSPACE_ID);
              const isStale = !isOnline || Boolean(proj.stale) || proj.online === false;
              const label = isGeneral ? "通用会话" : proj.name || proj.id;
              const tooltip = isStale
                ? `${source.name} / ${label}（已过期 · 设备离线不可写入）`
                : `${source.name} / ${label}${proj.root ? ` — ${proj.root}` : ""}`;

              return (
                <button
                  key={`${source.profileId}:${proj.id}`}
                  type="button"
                  disabled={isStale}
                  title={tooltip}
                  data-testid={`sidebar-project-row-${source.profileId}-${proj.id}`}
                  data-stale={isStale ? "true" : undefined}
                  onClick={() => {
                    if (!isStale) onOpenProject(source, proj);
                  }}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isStale
                      ? "cursor-not-allowed text-muted-foreground/55 opacity-65"
                      : "cursor-pointer text-foreground/85 hover:bg-accent hover:text-foreground",
                  )}
                >
                  {isGeneral ? (
                    <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : proj.isGitRepo ? (
                    <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{label}</span>

                  {isStale ? (
                    <span className="shrink-0 text-[10px] font-normal text-muted-foreground/75">
                      已过期
                    </span>
                  ) : proj.attentionCount > 0 ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive">
                      {proj.attentionCount}
                    </span>
                  ) : proj.runningCount > 0 ? (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-brand">
                      {proj.runningCount}
                    </span>
                  ) : proj.openCount > 0 ? (
                    <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground/70">
                      {proj.openCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function DesktopSidebar({
  open,
  activeView,
  settingsOpen,
  activeSession,
  sources,
  unjoinedProfiles,
  attentionCount,
  refreshing,
  themeMode,
  onSetThemeMode,
  onNewTask,
  onSelectView,
  onOpenSettings,
  onOpenGlobalSearch,
  onOpenAddDevice,
  onRefreshAll,
  onAddProjectForDevice,
  onOpenDeviceSettings,
  onOpenProject,
  onQuickNewTaskInProject,
  onOpenProjectSettings,
  onTaskSelectedFromActiveDevice,
}: DesktopSidebarProps) {
  const [dirtyCloseTarget, setDirtyCloseTarget] = useState<{
    task: TaskSummary;
    projectId: string | null;
  } | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{
    task: TaskSummary;
    projectId: string | null;
  } | null>(null);

  const onlineCount = sources.filter((s) => s.status === "online" && !s.stale).length;
  const hasUnreachable = sources.some(
    (s) => (s.status !== "online" || s.stale) && s.status !== "connecting",
  );
  const searchShortcutHint = getGlobalSearchShortcutHint();

  const finishDirtyClose = async (discardWorktree: boolean) => {
    const target = dirtyCloseTarget;
    if (!target) return;
    setDirtyCloseTarget(null);
    const ui = useUiStore.getState();
    try {
      await api.closeTask(target.task.id, { discardWorktree }, target.projectId);
      ui.markTaskRead(target.projectId, target.task.id, target.task.messageCount, target.task.updatedAt);
      invalidateProjectTasks(target.projectId, target.task.id);
      if (ui.selectedTaskId === target.task.id && (ui.activeProjectId ?? null) === (target.projectId ?? null)) {
        ui.selectTask(null, target.projectId, { history: "none" });
      }
      ui.showToast(
        discardWorktree ? "已关闭任务并丢弃未合入改动" : "已关闭任务（保留 Worktree）",
        "success",
      );
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : "关闭任务失败", "error");
    }
  };

  const confirmForceDelete = async () => {
    const target = forceDeleteTarget;
    if (!target) return;
    setForceDeleteTarget(null);
    const ui = useUiStore.getState();
    try {
      await api.deleteTask(target.task.id, true, target.projectId);
      ui.markTaskRead(target.projectId, target.task.id, target.task.messageCount, target.task.updatedAt);
      invalidateProjectTasks(target.projectId, target.task.id);
      if (ui.selectedTaskId === target.task.id && (ui.activeProjectId ?? null) === (target.projectId ?? null)) {
        ui.selectTask(null, target.projectId, { history: "none" });
      }
      ui.showToast("已强制删除任务", "success");
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : "强制删除失败", "error");
    }
  };

  return (
    <aside
      id="mgs-desktop-sidebar"
      aria-label="桌面工作空间导航"
      data-testid="desktop-sidebar"
      data-side="left"
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      className="mangosteen-panel h-full"
      style={{ "--mangosteen-panel-size": "260px" } as CSSProperties}
    >
      <div className="mangosteen-panel-inner">
        {/* Top Flat Actions on --surface-navigator (16px One Content Edge) */}
        <div className="shrink-0 space-y-0.5 px-2 pt-2 pb-2">
          <button
            type="button"
            data-testid="sidebar-new-task-btn"
            onClick={onNewTask}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium text-foreground/80 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SquarePen aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">新建任务</span>
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-inbox"
            aria-current={!settingsOpen && activeView === "inbox" ? "page" : undefined}
            onClick={() => onSelectView("inbox")}
            className={cn(
              "relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !settingsOpen && activeView === "inbox"
                ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
                : "text-foreground/80 hover:bg-accent hover:text-foreground",
            )}
          >
            <Inbox
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                !settingsOpen && activeView === "inbox" ? "text-brand" : "text-muted-foreground",
              )}
            />
            <span className="min-w-0 flex-1 truncate text-left">收件箱</span>
            {attentionCount > 0 && (
              <span
                data-testid="sidebar-inbox-count"
                className="inline-flex shrink-0 items-center rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive"
              >
                {attentionCount}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-devices"
            aria-current={!settingsOpen && activeView === "devices" ? "page" : undefined}
            onClick={() => onSelectView("devices")}
            className={cn(
              "relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !settingsOpen && activeView === "devices"
                ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
                : "text-foreground/80 hover:bg-accent hover:text-foreground",
            )}
          >
            <Cpu
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                !settingsOpen && activeView === "devices" ? "text-brand" : "text-muted-foreground",
              )}
            />
            <span className="min-w-0 flex-1 truncate text-left">设备</span>
            {sources.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">
                {hasUnreachable && <StatusDot tone="warn" />}
                <span>
                  {onlineCount}/{sources.length}
                </span>
              </span>
            )}
          </button>
        </div>

        {/* Scrollable Middle: Multi-Device -> Project -> Task Tree */}
        <ScrollArea className="min-h-0 flex-1">
          <div className="pb-4 pt-1">
            {sources.length === 0 ? (
              <div className="px-4 py-6 text-center">
                <p className="text-xs text-muted-foreground">尚未加入工作空间设备</p>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="sidebar-empty-add-device-btn"
                  className="mt-3"
                  onClick={onOpenAddDevice}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加设备</span>
                </Button>
              </div>
            ) : (
              sources.map((source) => (
                <SidebarDeviceTreeGroup
                  key={source.profileId}
                  source={source}
                  isActiveDevice={activeSession?.profileId === source.profileId}
                  activeSession={activeSession}
                  activeView={activeView}
                  settingsOpen={settingsOpen}
                  onAddProjectForDevice={onAddProjectForDevice}
                  onOpenDeviceSettings={onOpenDeviceSettings}
                  onOpenProject={onOpenProject}
                  onQuickNewTaskInProject={onQuickNewTaskInProject}
                  onOpenProjectSettings={onOpenProjectSettings}
                  onTaskSelectedFromActiveDevice={onTaskSelectedFromActiveDevice}
                  onDirtyClosePrompt={(task, projectId) => setDirtyCloseTarget({ task, projectId })}
                  onForceDeletePrompt={(task, projectId) => setForceDeleteTarget({ task, projectId })}
                />
              ))
            )}

            {unjoinedProfiles.length > 0 && (
              <div className="mt-2 px-2">
                <button
                  type="button"
                  data-testid="sidebar-unjoined-link"
                  onClick={() => onOpenSettings("connections")}
                  className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="truncate">{unjoinedProfiles.length} 台未加入设备 · 去设置</span>
                  <ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                </button>
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Bottom Footer Bar: Desktop Settings, Global Search, Refresh & Theme */}
        <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-2">
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title="桌面设置"
              aria-label="桌面设置"
              aria-pressed={settingsOpen}
              data-testid="sidebar-settings-btn"
              className={cn(
                "text-muted-foreground hover:text-foreground",
                settingsOpen && "bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
              )}
              onClick={() => onOpenSettings()}
            >
              <Settings aria-hidden="true" className="size-4" />
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!activeSession}
              title={
                activeSession
                  ? `全局搜索 (${searchShortcutHint})`
                  : "请先打开一台设备的工作台以搜索"
              }
              aria-label="全局搜索"
              data-testid="sidebar-search-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={onOpenGlobalSearch}
            >
              <Search aria-hidden="true" className="size-3.5" />
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              title="刷新全部设备"
              aria-label="刷新全部设备"
              disabled={refreshing}
              data-testid="sidebar-refresh-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={onRefreshAll}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
              />
            </Button>
          </div>

          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title={`界面主题：${getThemeModeLabel(themeMode)}`}
                  aria-label={`界面主题：${getThemeModeLabel(themeMode)}`}
                  data-testid="sidebar-theme-btn"
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              {themeMode === "system" ? (
                <Monitor aria-hidden="true" className="size-4" />
              ) : themeMode === "dark" ? (
                <Moon aria-hidden="true" className="size-4" />
              ) : (
                <Sun aria-hidden="true" className="size-4" />
              )}
            </MenuTrigger>
            <MenuPopup side="top" align="end">
              <MenuRadioGroup
                value={themeMode}
                onValueChange={(value) => {
                  if (value === "light" || value === "dark" || value === "system") {
                    onSetThemeMode(value);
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
                    <span>跟随系统</span>
                  </span>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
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
      </div>
    </aside>
  );
}
