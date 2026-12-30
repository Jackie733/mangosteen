import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  Folder,
  FolderGit2,
  Loader2,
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
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../web/components/ui/menu.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../web/components/ui/segmented-control.tsx";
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
  compareTasksByRecentDesc,
  compareWorkspaceInboxItems,
  getDevicesWarningTone,
  isAttentionStatus,
  makeTaskIdentityKey,
  taskStatusMeta,
  type DesktopSidebarMode,
  type MainView,
  type MergedOnlineWorkspaceInbox,
  type SettingsSection,
} from "../logic.ts";
import type {
  ActiveDeviceSession,
  HubProfileView,
  WorkspaceInboxTaskItem,
  WorkspaceProjectSummary,
  WorkspaceSourceSnapshot,
} from "../types.ts";

const SIDEBAR_MODE_KEY = "mgs.desktopSidebarMode";

function readInitialSidebarMode(): DesktopSidebarMode {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_MODE_KEY);
    return raw === "projects" ? "projects" : "timeline";
  } catch {
    return "timeline";
  }
}

export interface DesktopSidebarProps {
  open: boolean;
  activeView: MainView;
  settingsOpen: boolean;
  activeSession: ActiveDeviceSession | null;
  sources: WorkspaceSourceSnapshot[];
  unjoinedProfiles: HubProfileView[];
  mergedInbox: MergedOnlineWorkspaceInbox;
  refreshing: boolean;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  onNewTask: () => void;
  onNewGeneralChat: () => void;
  onSelectAutomations: () => void;
  automationAttention: number;
  onOpenSettings: (section?: SettingsSection) => void;
  onOpenGlobalSearch: () => void;
  onOpenAddDevice: () => void;
  onRefreshAll: () => void;
  onOpenTask: (target: {
    profileId: string;
    runtimeId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  }) => void;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
  onQuickNewTaskInProject: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenProjectSettings: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onTaskSelectedFromActiveDevice: () => void;
}

function SidebarTaskStatusGlyph({ item }: { item: WorkspaceInboxTaskItem }) {
  const isRunning = item.isRunning || item.derivedStatus === "running";
  if (isRunning) {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center" title="运行中">
        <Loader2
          aria-hidden="true"
          className="size-3 animate-spin text-[var(--status-info-text)] motion-reduce:animate-none"
        />
      </span>
    );
  }
  const hasWaiting = (item.waitingElicitationCount ?? 0) > 0;
  const meta = taskStatusMeta(item.derivedStatus);
  const dotClass =
    hasWaiting || item.derivedStatus === "needs_attention" || item.derivedStatus === "review_concern"
      ? "size-[6.5px] bg-[var(--status-warning-raw)] shadow-[0_0_0_2.5px_var(--status-warning-soft)]"
      : item.derivedStatus === "checks_failed"
        ? "size-[6.5px] bg-[var(--status-danger-raw)] shadow-[0_0_0_2.5px_var(--status-danger-soft)]"
        : item.derivedStatus === "ready_to_deliver"
          ? "size-[6.5px] bg-[var(--status-success-raw)]"
          : Boolean(item.attentionReason)
            ? "size-[6.5px] bg-[var(--status-danger-raw)] shadow-[0_0_0_2.5px_var(--status-danger-soft)]"
            : "size-1.5 bg-muted-foreground/30";

  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center" title={hasWaiting ? "等待确认" : meta.label}>
      <span className={cn("rounded-full", dotClass)} />
    </span>
  );
}

function CrossDeviceTaskRow({
  item,
  selected,
  rightTag,
  testId,
  onClick,
}: {
  item: WorkspaceInboxTaskItem;
  selected: boolean;
  rightTag?: string | null;
  testId: string;
  onClick: () => void;
}) {
  const tooltip = `${item.title}\n${item.isGeneral ? "通用对话" : item.projectName} · ${item.profileName}`;
  return (
    <button
      type="button"
      title={tooltip}
      data-testid={testId}
      data-selected={selected ? "true" : undefined}
      aria-current={selected ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
          : "text-foreground/85 hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <SidebarTaskStatusGlyph item={item} />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-[13px] leading-5",
          selected ? "font-medium text-foreground" : "font-normal",
        )}
      >
        {item.title}
      </span>
      {rightTag && (
        <span className="max-w-[88px] shrink-0 truncate text-[11px] leading-none text-muted-foreground/75">
          {rightTag}
        </span>
      )}
    </button>
  );
}

function ActiveDeviceProjectNode({
  source,
  proj,
  showDeviceTag,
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
  showDeviceTag: boolean;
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

  const isCurrentProject =
    !settingsOpen && activeView === "workspace" && activeProjectId === proj.id;
  const label = proj.name || proj.id;

  const { data } = useTasksQuery(proj.id, "open", "", true);
  const items = useMemo(() => sortTasksForSidebar(data?.items ?? []), [data?.items]);

  const { data: overlapData } = useWorktreeOverlapsQuery(proj.id, items.length >= 2);
  const overlapsByTask = overlapData?.overlaps ?? {};

  useEffect(() => {
    if (data?.items) {
      syncTaskListUnread(proj.id, data.items);
    }
  }, [data?.items, proj.id, syncTaskListUnread]);

  const [expanded, setExpanded] = useState(
    () => isCurrentProject || proj.openCount > 0 || proj.attentionCount > 0 || proj.runningCount > 0,
  );

  useEffect(() => {
    if (isCurrentProject) {
      setExpanded(true);
    }
  }, [isCurrentProject]);

  const hasTasks = items.length > 0;
  const tooltip = `${label} · ${source.name}${proj.root ? ` — ${proj.root}` : ""}`;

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
            {proj.isGitRepo ? (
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
            (proj.isGitRepo ? (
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

          {showDeviceTag && (
            <span className="max-w-[78px] shrink-0 truncate pr-1 text-[11px] font-normal text-muted-foreground/70 group-hover:invisible group-focus-within:invisible">
              {source.name}
            </span>
          )}
        </button>

        {/* Hover quick actions: project settings & + new task */}
        <div className="touch-visible pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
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
          {items.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              projectId={proj.id}
              isGeneral={false}
              overlaps={overlapsByTask[task.id]}
              onDirtyClosePrompt={onDirtyClosePrompt}
              onForceDeletePrompt={onForceDeletePrompt}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SnapshotProjectNode({
  source,
  proj,
  tasks,
  showDeviceTag,
  onOpenProject,
  onQuickNewTask,
  onOpenProjectSettings,
  onOpenTask,
}: {
  source: WorkspaceSourceSnapshot;
  proj: WorkspaceProjectSummary;
  tasks: WorkspaceInboxTaskItem[];
  showDeviceTag: boolean;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
  onQuickNewTask: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenProjectSettings: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  onOpenTask: DesktopSidebarProps["onOpenTask"];
}) {
  const isOnline = source.status === "online" && !source.stale;
  const isStale = !isOnline || Boolean(proj.stale) || proj.online === false;
  const label = proj.name || proj.id;
  const hasTasks = !isStale && tasks.length > 0;
  const [expanded, setExpanded] = useState(() => hasTasks);

  useEffect(() => {
    if (hasTasks) setExpanded(true);
  }, [hasTasks]);

  const tooltip = isStale
    ? `${label} · ${source.name}（已过期 · 设备离线不可写入）`
    : `${label} · ${source.name}${proj.root ? ` — ${proj.root}` : ""}`;

  if (isStale) {
    return (
      <button
        type="button"
        disabled
        title={tooltip}
        data-testid={`sidebar-project-row-${source.profileId}-${proj.id}`}
        data-stale="true"
        className="flex h-8 w-full cursor-not-allowed items-center gap-2 rounded-lg px-2 text-left text-[13px] text-muted-foreground/55 opacity-65 outline-none"
      >
        {proj.isGitRepo ? (
          <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/70" />
        ) : (
          <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/70" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 text-[10px] font-normal text-muted-foreground/75">
          {showDeviceTag ? `${source.name} · 已过期` : "已过期"}
        </span>
      </button>
    );
  }

  return (
    <div className="space-y-0.5">
      <div className="group relative flex h-8 items-center rounded-lg text-foreground/85 transition-colors hover:bg-accent/70 hover:text-foreground">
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
            {proj.isGitRepo ? (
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
          onClick={() => onOpenProject(source, proj)}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {hasTasks &&
            (proj.isGitRepo ? (
              <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            ))}
          <span className="min-w-0 flex-1 truncate">{label}</span>

          {showDeviceTag && (
            <span className="max-w-[78px] shrink-0 truncate pr-1 text-[11px] font-normal text-muted-foreground/70 group-hover:invisible group-focus-within:invisible">
              {source.name}
            </span>
          )}
        </button>

        {/* Hover quick actions */}
        <div className="touch-visible pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={`项目设置：${label}`}
            aria-label={`项目设置：${label}`}
            className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation();
              onOpenProjectSettings(source, proj.id);
            }}
          >
            <SlidersHorizontal aria-hidden="true" className="size-3" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title={`在 ${label} 新建任务`}
            aria-label={`在 ${label} 新建任务`}
            className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation();
              onQuickNewTask(source, proj.id);
            }}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {expanded && hasTasks && (
        <div className="ml-3 space-y-0.5 border-l border-border/50 pl-1.5">
          {tasks.map((task) => (
            <CrossDeviceTaskRow
              key={makeTaskIdentityKey(task)}
              item={task}
              selected={false}
              testId={`sidebar-project-task-${source.profileId}-${task.taskId}`}
              onClick={() =>
                onOpenTask({
                  profileId: task.profileId,
                  runtimeId: task.runtimeId,
                  projectId: task.projectId,
                  taskId: task.taskId,
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function DesktopSidebar({
  open,
  activeView,
  settingsOpen,
  activeSession,
  sources,
  unjoinedProfiles,
  mergedInbox,
  refreshing,
  themeMode,
  onSetThemeMode,
  onNewTask,
  onNewGeneralChat,
  onSelectAutomations,
  automationAttention,
  onOpenSettings,
  onOpenGlobalSearch,
  onOpenAddDevice,
  onRefreshAll,
  onOpenTask,
  onOpenProject,
  onQuickNewTaskInProject,
  onOpenProjectSettings,
  onTaskSelectedFromActiveDevice,
}: DesktopSidebarProps) {
  const [mode, setMode] = useState<DesktopSidebarMode>(() => readInitialSidebarMode());
  const [generalExpanded, setGeneralExpanded] = useState(true);
  const [dirtyCloseTarget, setDirtyCloseTarget] = useState<{
    task: TaskSummary;
    projectId: string | null;
  } | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{
    task: TaskSummary;
    projectId: string | null;
  } | null>(null);

  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const { data: liveHub } = useHubStateQuery(Boolean(activeSession));
  const { data: liveActiveProjectTasks } = useTasksQuery(
    activeProjectId,
    "open",
    "",
    Boolean(activeSession && activeProjectId),
  );

  const handleModeChange = (next: DesktopSidebarMode) => {
    setMode(next);
    try {
      window.localStorage.setItem(SIDEBAR_MODE_KEY, next);
    } catch {
      // Ignore restricted storage
    }
  };

  const onlineSources = useMemo(
    () => sources.filter((s) => s.status === "online" && !s.stale),
    [sources],
  );
  const offlineProfileIds = useMemo(
    () => new Set(sources.filter((s) => s.status !== "online" || s.stale).map((s) => s.profileId)),
    [sources],
  );
  const onlineDeviceCount = onlineSources.length;
  const hasMultipleOnlineDevices = onlineDeviceCount > 1;
  const hasMultipleJoinedDevices = sources.length > 1;
  const deviceWarningTone = useMemo(() => getDevicesWarningTone(sources), [sources]);
  const searchShortcutHint = getGlobalSearchShortcutHint();

  // Combine snapshot merged tasks with live active device tasks (graceful fallback + instant updates).
  const unifiedTasks = useMemo(() => {
    const byKey = new Map<string, WorkspaceInboxTaskItem>();
    for (const t of mergedInbox.allTasks) {
      byKey.set(makeTaskIdentityKey(t), t);
    }

    if (activeSession) {
      const activeSource = sources.find((s) => s.profileId === activeSession.profileId);
      const isActiveOnline = !activeSource || (activeSource.status === "online" && !activeSource.stale);
      if (isActiveOnline) {
        const pushLiveTask = (
          task: Pick<
            TaskSummary,
            "id" | "title" | "status" | "derivedStatus" | "isRunning" | "updatedAt" | "attentionReason" | "waitingElicitationCount" | "branch" | "diffStats"
          >,
          projId: string,
          projName: string,
          isGeneral: boolean,
        ) => {
          if (task.status === "closed" || task.derivedStatus === "closed") return;
          const item: WorkspaceInboxTaskItem = {
            profileId: activeSession.profileId,
            runtimeId: activeSession.runtimeId,
            profileName: activeSession.deviceName,
            generation: activeSession.generation,
            projectId: projId,
            projectName: isGeneral ? "通用对话" : projName,
            isGeneral,
            taskId: task.id,
            title: task.title || task.id,
            derivedStatus: task.derivedStatus || (task.isRunning ? "running" : "idle"),
            isRunning: Boolean(task.isRunning || task.derivedStatus === "running"),
            updatedAt: Number(task.updatedAt ?? 0),
            attentionReason: task.attentionReason ?? null,
            waitingElicitationCount: task.waitingElicitationCount ?? 0,
            task: {
              id: task.id,
              title: task.title,
              branch: task.branch ?? undefined,
              derivedStatus: task.derivedStatus,
              updatedAt: task.updatedAt,
              diffStats: task.diffStats,
            },
          };
          const key = makeTaskIdentityKey(item);
          if (!byKey.has(key)) {
            byKey.set(key, item);
          }
        };

        if (liveHub?.hubMode) {
          for (const t of liveHub.generalWorkspace?.openTasks ?? []) {
            pushLiveTask(t, GENERAL_WORKSPACE_ID, "通用对话", true);
          }
          for (const p of liveHub.projects ?? []) {
            if (p.nodeOnline === false) continue;
            for (const t of p.openTasks ?? []) {
              pushLiveTask(t, p.id, p.name || p.id, false);
            }
          }
        }
        if (activeProjectId && liveActiveProjectTasks?.items) {
          const isGen = activeProjectId === GENERAL_WORKSPACE_ID;
          const matchedProj =
            liveHub?.projects.find((p) => p.id === activeProjectId) ??
            activeSource?.projects.find((p) => p.id === activeProjectId);
          const projName = isGen ? "通用对话" : matchedProj?.name || activeProjectId;
          for (const t of liveActiveProjectTasks.items) {
            pushLiveTask(t, activeProjectId, projName, isGen);
          }
        }
      }
    }

    const attention: WorkspaceInboxTaskItem[] = [];
    const recent: WorkspaceInboxTaskItem[] = [];
    const general: WorkspaceInboxTaskItem[] = [];
    const byProject = new Map<string, WorkspaceInboxTaskItem[]>();

    for (const item of byKey.values()) {
      const isAtt =
        isAttentionStatus(item.derivedStatus) ||
        (item.waitingElicitationCount ?? 0) > 0 ||
        Boolean(item.attentionReason);
      if (isAtt) attention.push(item);
      else recent.push(item);

      if (item.isGeneral || item.projectId === GENERAL_WORKSPACE_ID) {
        general.push(item);
      } else {
        const pk = `${item.profileId}::${item.projectId}`;
        const bucket = byProject.get(pk);
        if (bucket) bucket.push(item);
        else byProject.set(pk, [item]);
      }
    }

    attention.sort(compareWorkspaceInboxItems);
    recent.sort(compareTasksByRecentDesc);
    general.sort(compareTasksByRecentDesc);
    for (const list of byProject.values()) {
      list.sort(compareTasksByRecentDesc);
    }

    return { attention, recent, general, byProject };
  }, [activeProjectId, activeSession, liveActiveProjectTasks?.items, liveHub, mergedInbox.allTasks, sources]);

  // Flat list of non-general projects across ALL joined devices (no device folder wrapper!)
  const flatProjects = useMemo(() => {
    const entries: Array<{
      source: WorkspaceSourceSnapshot;
      proj: WorkspaceProjectSummary;
      isActiveDevice: boolean;
      isStale: boolean;
    }> = [];

    for (const source of sources) {
      const isOnline = source.status === "online" && !source.stale;
      const isActiveDevice = activeSession?.profileId === source.profileId;
      const byId = new Map<string, WorkspaceProjectSummary>();

      for (const p of source.projects) {
        if (p.isGeneral || p.id === GENERAL_WORKSPACE_ID) continue;
        byId.set(p.id, p);
      }
      if (isActiveDevice && isOnline && liveHub?.hubMode) {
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

      for (const proj of byId.values()) {
        const isStale = !isOnline || Boolean(proj.stale) || proj.online === false;
        entries.push({ source, proj, isActiveDevice, isStale });
      }
    }

    entries.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? 1 : -1;
      const cmpName = (a.proj.name || a.proj.id).localeCompare(b.proj.name || b.proj.id, "zh-CN");
      if (cmpName !== 0) return cmpName;
      return a.source.name.localeCompare(b.source.name, "zh-CN");
    });
    return entries;
  }, [activeSession?.profileId, liveHub, sources]);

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

  const isTaskSelected = (item: WorkspaceInboxTaskItem) =>
    !settingsOpen &&
    activeView === "workspace" &&
    activeSession?.profileId === item.profileId &&
    activeProjectId === item.projectId &&
    selectedTaskId === item.taskId;

  const destinations = [
    { id: "automations", title: "自动化", icon: Clock3, count: automationAttention, select: onSelectAutomations },
  ];

  return (
    <aside
      id="mgs-desktop-sidebar"
      aria-label="桌面工作空间导航"
      data-testid="desktop-sidebar"
      data-side="left"
      data-open={open ? "true" : "false"}
      data-sidebar-mode={mode}
      aria-hidden={!open}
      className="mangosteen-panel h-full"
      style={{ "--mangosteen-panel-size": "260px" } as CSSProperties}
    >
      <div className="mangosteen-panel-inner">
        {/* Global actions and views */}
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

          {destinations.map(({ id, title, icon: Icon, count, select }) => {
            const selected = !settingsOpen && activeView === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`sidebar-nav-${id}`}
                aria-current={selected ? "page" : undefined}
                onClick={select}
                className={cn(
                  "relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-accent text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-brand"
                    : "text-foreground/80 hover:bg-accent hover:text-foreground",
                )}
              >
                <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", selected ? "text-brand" : "text-muted-foreground")} />
                <span className="min-w-0 flex-1 truncate text-left">{title}</span>
                {count > 0 && (
                  <span
                    data-testid={`sidebar-${id}-count`}
                    aria-label={`${count} 条待处理`}
                    className="inline-flex shrink-0 items-center rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive"
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Compact 2-way Mode Toggle: 时间流 (default) | 按项目 */}
        {sources.length > 0 && (
          <div className="shrink-0 px-3 pb-2">
            <SegmentedControl size="sm" aria-label="侧边栏视图模式" className="grid w-full grid-cols-2">
              <SegmentedControlItem
                data-testid="sidebar-mode-timeline"
                data-checked={mode === "timeline" ? "" : undefined}
                onClick={() => handleModeChange("timeline")}
                className="justify-center"
              >
                时间流
              </SegmentedControlItem>
              <SegmentedControlItem
                data-testid="sidebar-mode-projects"
                data-checked={mode === "projects" ? "" : undefined}
                onClick={() => handleModeChange("projects")}
                className="justify-center"
              >
                按项目
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
        )}

        {/* Scrollable Middle */}
        <ScrollArea className="min-h-0 flex-1">
          <div className="pb-4 pt-0.5">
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
            ) : mode === "timeline" ? (
              /* MODE A: 时间流 (Thread-First, flat, zero 3-level nesting) */
              <div data-testid="sidebar-timeline-view" className="space-y-3 px-2">
                {unifiedTasks.attention.length > 0 && (
                  <section aria-label="待处理" data-testid="sidebar-timeline-attention" className="space-y-0.5">
                    <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                      待处理 ({unifiedTasks.attention.length})
                    </div>
                    {unifiedTasks.attention.map((item) => {
                      const baseTag = item.isGeneral ? "对话" : item.projectName;
                      const rightTag = item.isGeneral
                        ? offlineProfileIds.has(item.profileId)
                          ? "对话 · 离线"
                          : "对话"
                        : hasMultipleOnlineDevices
                          ? `${baseTag} · ${item.profileName}`
                          : baseTag;
                      return (
                        <CrossDeviceTaskRow
                          key={makeTaskIdentityKey(item)}
                          item={item}
                          selected={isTaskSelected(item)}
                          rightTag={rightTag}
                          testId={`sidebar-timeline-task-${item.profileId}-${item.taskId}`}
                          onClick={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: item.projectId,
                              taskId: item.taskId,
                            })
                          }
                        />
                      );
                    })}
                  </section>
                )}

                <section aria-label="最近会话" data-testid="sidebar-timeline-recent" className="space-y-0.5">
                  <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    最近会话
                  </div>
                  {unifiedTasks.recent.length === 0 ? (
                    <div className="px-2 py-3 text-xs text-muted-foreground/70">
                      {unifiedTasks.attention.length > 0 ? "暂无其他进行中会话" : "暂无进行中的会话"}
                    </div>
                  ) : (
                    unifiedTasks.recent.map((item) => {
                      const baseTag = item.isGeneral ? "对话" : item.projectName;
                      const rightTag = item.isGeneral
                        ? offlineProfileIds.has(item.profileId)
                          ? "对话 · 离线"
                          : "对话"
                        : hasMultipleOnlineDevices
                          ? `${baseTag} · ${item.profileName}`
                          : baseTag;
                      return (
                        <CrossDeviceTaskRow
                          key={makeTaskIdentityKey(item)}
                          item={item}
                          selected={isTaskSelected(item)}
                          rightTag={rightTag}
                          testId={`sidebar-timeline-task-${item.profileId}-${item.taskId}`}
                          onClick={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: item.projectId,
                              taskId: item.taskId,
                            })
                          }
                        />
                      );
                    })
                  )}
                </section>
              </div>
            ) : (
              /* MODE B: 按项目 (Flat 2-level: merged 通用对话 + flat project list without device folder!) */
              <div data-testid="sidebar-projects-view" className="space-y-1.5 px-2">
                {/* Merged 通用对话 group across ALL online devices */}
                <div data-testid="sidebar-projects-general-group" className="space-y-0.5">
                  <div className="group relative flex h-8 items-center rounded-lg text-foreground/85 transition-colors hover:bg-accent/70 hover:text-foreground">
                    <button
                      type="button"
                      aria-label={generalExpanded ? "折叠通用对话" : "展开通用对话"}
                      aria-expanded={generalExpanded}
                      onClick={() => setGeneralExpanded((prev) => !prev)}
                      className="ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/75 transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {generalExpanded ? (
                        <ChevronDown aria-hidden="true" className="size-3" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="size-3" />
                      )}
                    </button>
                    <button
                      type="button"
                      data-testid="sidebar-general-header-btn"
                      onClick={() => setGeneralExpanded((prev) => !prev)}
                      className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1 text-left text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">通用对话</span>
                      {unifiedTasks.general.length > 0 && (
                        <span className="shrink-0 pr-1 text-[11px] font-normal tabular-nums text-muted-foreground/70 group-hover:invisible group-focus-within:invisible">
                          {unifiedTasks.general.length}
                        </span>
                      )}
                    </button>
                    <div className="touch-visible pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        title="新建通用对话"
                        aria-label="新建通用对话"
                        data-testid="sidebar-general-new-btn"
                        disabled={onlineDeviceCount === 0}
                        className="size-6 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={(e) => {
                          e.stopPropagation();
                          setGeneralExpanded(true);
                          onNewGeneralChat();
                        }}
                      >
                        <Plus aria-hidden="true" className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  {generalExpanded && unifiedTasks.general.length > 0 && (
                    <div className="ml-3 space-y-0.5 border-l border-border/50 pl-1.5">
                      {unifiedTasks.general.map((item) => (
                        <CrossDeviceTaskRow
                          key={makeTaskIdentityKey(item)}
                          item={item}
                          selected={isTaskSelected(item)}
                          rightTag={offlineProfileIds.has(item.profileId) ? "离线" : null}
                          testId={`sidebar-general-task-${item.profileId}-${item.taskId}`}
                          onClick={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: GENERAL_WORKSPACE_ID,
                              taskId: item.taskId,
                            })
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* Flat projects across ALL devices (NO extra device folder level!) */}
                <div className="space-y-0.5 pt-1" data-testid="sidebar-projects-flat-list">
                  {flatProjects.length === 0 ? (
                    <div className="px-2 py-2 text-xs text-muted-foreground/70">暂无项目目录</div>
                  ) : (
                    flatProjects.map(({ source, proj, isActiveDevice, isStale }) => {
                      const projectKey = `${source.profileId}::${proj.id}`;
                      const projectTasks = unifiedTasks.byProject.get(projectKey) ?? [];
                      if (isActiveDevice && !isStale && activeSession) {
                        return (
                          <ActiveDeviceProjectNode
                            key={`${activeSession.profileId}:${activeSession.generation}:${proj.id}`}
                            source={source}
                            proj={proj}
                            showDeviceTag={hasMultipleJoinedDevices}
                            activeView={activeView}
                            settingsOpen={settingsOpen}
                            onOpenProject={onOpenProject}
                            onQuickNewTask={onQuickNewTaskInProject}
                            onOpenProjectSettings={onOpenProjectSettings}
                            onTaskSelected={onTaskSelectedFromActiveDevice}
                            onDirtyClosePrompt={(task, projectId) => setDirtyCloseTarget({ task, projectId })}
                            onForceDeletePrompt={(task, projectId) => setForceDeleteTarget({ task, projectId })}
                          />
                        );
                      }
                      return (
                        <SnapshotProjectNode
                          key={projectKey}
                          source={source}
                          proj={proj}
                          tasks={projectTasks}
                          showDeviceTag={hasMultipleJoinedDevices}
                          onOpenProject={onOpenProject}
                          onQuickNewTask={onQuickNewTaskInProject}
                          onOpenProjectSettings={onOpenProjectSettings}
                          onOpenTask={onOpenTask}
                        />
                      );
                    })
                  )}
                </div>
              </div>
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

        {/* Bottom Footer Bar: Desktop Settings (with subtle device status dot), Global Search, Refresh & Theme */}
        <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-2">
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title={
                deviceWarningTone
                  ? "设置（有设备需要关注）"
                  : "设置"
              }
              aria-label="桌面设置"
              aria-pressed={settingsOpen}
              data-testid="sidebar-settings-btn"
              className={cn(
                "relative text-muted-foreground hover:text-foreground",
                settingsOpen && "bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
              )}
              onClick={() => onOpenSettings()}
            >
              <Settings aria-hidden="true" className="size-4" />
              {deviceWarningTone && (
                <span
                  aria-hidden="true"
                  data-testid="sidebar-settings-status-dot"
                  data-tone={deviceWarningTone}
                  className={cn(
                    "absolute top-0.5 right-0.5 size-1.5 rounded-full ring-2 ring-[var(--surface-navigator)]",
                    deviceWarningTone === "err"
                      ? "bg-[var(--status-danger-raw)]"
                      : "bg-[var(--status-warning-raw)]",
                  )}
                />
              )}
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
