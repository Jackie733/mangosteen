import { useMemo } from "react";
import {
  FolderGit2,
  Inbox,
  Monitor,
  Moon,
  Search,
  Settings,
  SquarePen,
  Sun,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID } from "../../../../core/types.ts";
import { api, type HubStateResponse } from "../../../api.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../../lib/quickNewTask.ts";
import { getThemeModeLabel } from "../../../lib/theme.ts";
import { cn } from "../../../lib/utils.ts";
import { useStreamStore } from "../../../stores/streamStore.ts";
import { useUiStore } from "../../../stores/uiStore.ts";
import { BrandMark } from "../../BrandMark.tsx";
import { getGlobalSearchShortcutHint } from "../GlobalSearchDialog.tsx";
import type { HubSidebarStatus } from "../Sidebar.tsx";
import { countSidebarInboxFromTaskKeys } from "./taskRowModel.ts";

export interface TabletIconRailProps {
  hub: HubStateResponse | undefined;
  hubStatus: HubSidebarStatus;
}

export function TabletIconRail({ hub, hubStatus }: TabletIconRailProps) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const theme = useUiStore((s) => s.theme);
  const setDesktopInboxOpen = useUiStore((s) => s.setDesktopInboxOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const setSearchDialogOpen = useUiStore((s) => s.setSearchDialogOpen);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const selectTask = useUiStore((s) => s.selectTask);
  const toggleTheme = useUiStore((s) => s.toggleTheme);

  // Subscribe ONLY to lightweight per-task primitive maps (zero streaming delta/trace re-renders).
  const activeRunStatusByTaskKey = useStreamStore((s) => s.activeRunStatusByTaskKey);
  const pendingElicitationCountByTaskKey = useStreamStore((s) => s.pendingElicitationCountByTaskKey);

  const inboxSummary = useMemo(
    () => countSidebarInboxFromTaskKeys(hub, activeRunStatusByTaskKey, pendingElicitationCountByTaskKey),
    [hub, activeRunStatusByTaskKey, pendingElicitationCountByTaskKey],
  );

  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const quickShortcutHint = getQuickNewTaskShortcutHint();
  const searchShortcutHint = getGlobalSearchShortcutHint();
  const quickNewTaskTooltip = formatQuickNewTaskTooltip(quickTarget, quickShortcutHint);
  const quickNewTaskDisabled = quickTarget.disabled || hubStatus !== "ready";
  const isNewTaskCanvasActive = !desktopInboxOpen && selectedTaskId === null && !quickNewTaskDisabled;
  const isQuickTargetGeneral = quickTarget.projectId === GENERAL_WORKSPACE_ID;

  const handleQuickNewTask = () => {
    if (quickNewTaskDisabled) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    if (sidebarOpen) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    selectTask(null, quickTarget.projectId);
    focusComposerInput();
  };

  const handleToggleDrawer = () => {
    const nextOpen = !sidebarOpen;
    if (nextOpen && rightPanelOpen) {
      setRightPanelOpen(false);
    }
    setSidebarOpen(nextOpen);
  };

  const handleToggleInbox = () => {
    if (sidebarOpen) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    setDesktopInboxOpen(!desktopInboxOpen);
  };

  const handleOpenSearch = () => {
    if (sidebarOpen) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    setSearchDialogOpen(true);
  };

  const handleOpenSettings = () => {
    if (sidebarOpen) {
      setSidebarOpen(false, { restoreFocus: false });
    }
    setGlobalSettingsOpen(true, "general");
  };

  const railBtnClass = (active: boolean) =>
    cn(
      "relative flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-ring",
      active
        ? "bg-brand-soft text-brand"
        : "text-muted-foreground hover:bg-accent hover:text-foreground",
    );

  return (
    <aside
      aria-label="平板导航栏"
      data-testid="tablet-icon-rail"
      className="relative z-[calc(var(--z-drawer)+1)] flex w-14 flex-none flex-col items-center gap-1.5 bg-[var(--surface-navigator)] py-3 select-none"
    >
      <button
        type="button"
        data-testid="tablet-rail-brand-btn"
        title="Mangosteen"
        aria-label="返回新建任务画布"
        onClick={() => {
          if (sidebarOpen) setSidebarOpen(false, { restoreFocus: false });
          selectTask(null, activeProjectId);
        }}
        className="mb-1 flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
      >
        <BrandMark className="size-6 shrink-0" />
      </button>

      {hub?.hubMode !== false && (
        <button
          type="button"
          data-testid="tablet-rail-inbox-btn"
          aria-pressed={desktopInboxOpen}
          aria-label={
            inboxSummary.totalCount > 0
              ? `收件箱（${inboxSummary.totalCount} 项待关注）`
              : "收件箱"
          }
          title="收件箱 (⌘⇧I)"
          onClick={handleToggleInbox}
          className={railBtnClass(desktopInboxOpen)}
        >
          <Inbox aria-hidden="true" className="size-[19px]" />
          {inboxSummary.totalCount > 0 && (
            <span
              data-testid="tablet-rail-inbox-badge"
              className={cn(
                "pointer-events-none absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums",
                inboxSummary.attentionCount > 0
                  ? "bg-brand text-brand-foreground"
                  : "bg-[var(--status-success-solid)] text-[var(--status-success-on-solid)]",
              )}
            >
              {inboxSummary.totalCount > 99 ? "99+" : inboxSummary.totalCount}
            </span>
          )}
        </button>
      )}

      <button
        type="button"
        data-testid="tablet-rail-new-task-btn"
        disabled={quickNewTaskDisabled}
        title={quickNewTaskTooltip}
        aria-label={
          isQuickTargetGeneral
            ? `新建会话（${quickTarget.projectName ?? "通用会话"}）`
            : quickTarget.projectName
              ? `新建任务（${quickTarget.projectName}）`
              : "新建任务"
        }
        onClick={handleQuickNewTask}
        className={cn(
          railBtnClass(isNewTaskCanvasActive),
          quickNewTaskDisabled && "pointer-events-none opacity-45",
        )}
      >
        <SquarePen aria-hidden="true" className="size-[19px]" />
      </button>

      <button
        type="button"
        data-testid="tablet-rail-search-btn"
        title={`全局搜索 (${searchShortcutHint})`}
        aria-label={`全局搜索 (${searchShortcutHint})`}
        onClick={handleOpenSearch}
        className={railBtnClass(false)}
      >
        <Search aria-hidden="true" className="size-[18px]" />
      </button>

      <button
        type="button"
        data-testid="tablet-rail-projects-btn"
        aria-expanded={sidebarOpen}
        aria-controls="mgs-sidebar"
        aria-label={sidebarOpen ? "收起项目抽屉" : "展开项目抽屉"}
        title={sidebarOpen ? "收起项目抽屉" : "展开项目抽屉"}
        onClick={handleToggleDrawer}
        className={railBtnClass(sidebarOpen)}
      >
        <FolderGit2 aria-hidden="true" className="size-[19px]" />
      </button>

      <div className="flex-1" />

      <button
        type="button"
        data-testid="tablet-rail-theme-btn"
        title={`切换主题（当前：${getThemeModeLabel(theme)}）`}
        aria-label={`切换主题（当前：${getThemeModeLabel(theme)}）`}
        onClick={toggleTheme}
        className={railBtnClass(false)}
      >
        {theme === "system" ? (
          <Monitor aria-hidden="true" className="size-[18px]" />
        ) : theme === "dark" ? (
          <Moon aria-hidden="true" className="size-[18px]" />
        ) : (
          <Sun aria-hidden="true" className="size-[18px]" />
        )}
      </button>

      <button
        type="button"
        data-testid="tablet-rail-settings-btn"
        title="全局设置"
        aria-label="全局设置"
        onClick={handleOpenSettings}
        className={railBtnClass(false)}
      >
        <Settings aria-hidden="true" className="size-[19px]" />
      </button>
    </aside>
  );
}
