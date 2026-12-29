import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { DesktopFramelessBar, useShowFramelessTopBar } from "./components/mangosteen/DesktopTitlebar.tsx";
import { isGlobalSearchShortcut } from "./components/mangosteen/GlobalSearchDialog.tsx";
import { resolveHubSidebarStatus, Sidebar } from "./components/mangosteen/Sidebar.tsx";
import { MangosteenWorkspace } from "./components/mangosteen/MangosteenWorkspace.tsx";
import { TabletIconRail } from "./components/mangosteen/navigation/TabletIconRail.tsx";
import type { ShellTier } from "./hooks/useActiveShell.ts";
import { cn } from "./lib/utils.ts";
import {
  desktopWindowControl,
  isDesktopApp,
  setDesktopBadgeCount,
  setDesktopNotificationsEnabled,
  subscribeDesktopMenuAction,
  subscribeDesktopNavigate,
} from "./lib/desktopBridge.ts";
import { computeHubAttentionCount, syncAppBadge } from "./lib/pwa.ts";
import {
  focusComposerInput,
  isQuickNewTaskShortcut,
  resolveQuickNewTaskTarget,
} from "./lib/quickNewTask.ts";
import { readCurrentTaskRoute } from "./lib/taskRoute.ts";
import { connectMangosteenWs, useHubStateQuery } from "./queries.ts";
import { useUiStore } from "./stores/uiStore.ts";

const PORTRAIT_TABLET_MEDIA_QUERY = "(max-width: 1023px)";

function useIsPortraitTabletViewport(): boolean {
  const [isPortrait, setIsPortrait] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(PORTRAIT_TABLET_MEDIA_QUERY).matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia(PORTRAIT_TABLET_MEDIA_QUERY);
    const sync = () => setIsPortrait(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return isPortrait;
}

export default function MangosteenShell({ shellTier = "expanded" }: { shellTier?: ShellTier } = {}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskSelectionVersion = useUiStore((s) => s.taskSelectionVersion);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const selectTask = useUiStore((s) => s.selectTask);

  const isPortraitTabletViewport = useIsPortraitTabletViewport();
  const showFramelessTopBar = useShowFramelessTopBar();
  const isMediumTier = shellTier === "medium";
  const isPortraitTablet = isMediumTier && isPortraitTabletViewport;
  const isLandscapeTablet = isMediumTier && !isPortraitTabletViewport;
  const tabletLayout: "portrait" | "landscape" | undefined = isPortraitTablet
    ? "portrait"
    : isLandscapeTablet
      ? "landscape"
      : undefined;

  const prevTabletLayoutRef = useRef<"portrait" | "landscape" | undefined>(undefined);
  const prevRightPanelOpenRef = useRef(false);
  const prevSelectionVersionRef = useRef(taskSelectionVersion);

  // Portrait tablet (768–1023px): start with slide-over drawer collapsed so CenterStage gets full width.
  // Rotating portrait -> landscape (1024–1199px): restore collapsible 260px sidebar unless Inspector is open.
  useEffect(() => {
    const prevLayout = prevTabletLayoutRef.current;
    prevTabletLayoutRef.current = tabletLayout;
    const ui = useUiStore.getState();
    if (tabletLayout === "portrait" && prevLayout !== "portrait") {
      if (ui.sidebarOpen) {
        ui.setSidebarOpen(false, { restoreFocus: false });
      }
    } else if (tabletLayout === "landscape" && prevLayout === "portrait" && !ui.rightPanelOpen) {
      ui.setSidebarOpen(true, { restoreFocus: false });
    }
  }, [tabletLayout]);

  // Medium tier (768–1199px): auto-collapse sidebar whenever Right Inspector opens so CenterStage is never crushed.
  useEffect(() => {
    const openedNow = rightPanelOpen && !prevRightPanelOpenRef.current;
    prevRightPanelOpenRef.current = rightPanelOpen;
    if (!isMediumTier || !rightPanelOpen) return;
    if (openedNow || isLandscapeTablet) {
      const ui = useUiStore.getState();
      if (ui.sidebarOpen) {
        ui.setSidebarOpen(false, { restoreFocus: false });
      }
    }
  }, [isMediumTier, isLandscapeTablet, rightPanelOpen]);

  // Portrait tablet drawer: dismiss slide-over sidebar after selecting a task.
  useEffect(() => {
    if (taskSelectionVersion === prevSelectionVersionRef.current) return;
    prevSelectionVersionRef.current = taskSelectionVersion;
    if (isPortraitTablet) {
      const ui = useUiStore.getState();
      if (ui.sidebarOpen) {
        ui.setSidebarOpen(false, { restoreFocus: false });
      }
    }
  }, [taskSelectionVersion, isPortraitTablet]);

  const { data: hub, isLoading: hubLoading, isError: hubError } = useHubStateQuery();
  const hubStatus = resolveHubSidebarStatus({
    hasData: Boolean(hub),
    isLoading: hubLoading,
    isError: hubError,
  });
  useEffect(() => connectMangosteenWs(), []);

  useEffect(() => {
    const onPopState = () => {
      const route = readCurrentTaskRoute();
      useUiStore.getState().selectTask(route.taskId, route.projectId, { history: "none" });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!isDesktopApp()) return;
    return subscribeDesktopNavigate((target) => {
      const ui = useUiStore.getState();
      ui.selectTask(target.task ?? null, target.project ?? ui.activeProjectId);
    });
  }, []);

  useEffect(() => {
    if (!isDesktopApp()) return;
    void setDesktopNotificationsEnabled(desktopNotifications);
  }, [desktopNotifications]);

  useEffect(() => {
    if (!hub) return;
    const totalAttention = computeHubAttentionCount(hub);
    if (isDesktopApp()) {
      void setDesktopBadgeCount(totalAttention);
    } else {
      void syncAppBadge(totalAttention);
    }
  }, [hub]);

  useEffect(() => {
    if (!isDesktopApp()) return;
    return subscribeDesktopMenuAction((action) => {
      const ui = useUiStore.getState();
      if (action === "close-or-hide") {
        if (ui.searchDialogOpen) {
          ui.setSearchDialogOpen(false);
          return;
        }
        if (ui.rightPanelOpen) {
          ui.setRightPanelOpen(false);
          return;
        }
        void desktopWindowControl("close");
        return;
      }
      if (action === "open-settings" || action === "check-update") {
        ui.setGlobalSettingsOpen(true, "general");
        return;
      }
      if (action === "global-search") {
        if (ui.searchDialogOpen) {
          ui.setSearchDialogOpen(false);
          return;
        }
        if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen) return;
        ui.setSearchDialogOpen(true);
        return;
      }
      if (action === "new-task") {
        if (!hub) return;
        if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen || ui.searchDialogOpen) return;
        const target = resolveQuickNewTaskTarget(hub, ui.activeProjectId);
        if (target.disabled) return;
        if (hub?.hubMode && target.projectId && target.projectId !== hub.activeProjectId) {
          void api.activateHubProject(target.projectId).catch(() => {});
        }
        ui.selectTask(null, target.projectId);
        focusComposerInput();
      }
    });
  }, [hub]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isDesktopApp() && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === ",") {
          event.preventDefault();
          useUiStore.getState().setGlobalSettingsOpen(true, "general");
          return;
        }
        if (lower === "w") {
          const ui = useUiStore.getState();
          if (ui.rightPanelOpen) {
            event.preventDefault();
            ui.setRightPanelOpen(false);
            return;
          }
        }
      }
      if (isGlobalSearchShortcut(event)) {
        const ui = useUiStore.getState();
        if (ui.searchDialogOpen) {
          event.preventDefault();
          ui.setSearchDialogOpen(false);
          return;
        }
        if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen) return;
        if (document.querySelector('[role="dialog"]:not([data-drawer]), [role="alertdialog"]')) return;
        event.preventDefault();
        if ((isPortraitTablet || (typeof window !== "undefined" && window.innerWidth < 640)) && ui.sidebarOpen) {
          ui.setSidebarOpen(false, { restoreFocus: false });
        }
        ui.setSearchDialogOpen(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.code === "KeyI") {
        const ui = useUiStore.getState();
        if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen || ui.searchDialogOpen) return;
        event.preventDefault();
        ui.setDesktopInboxOpen(!ui.desktopInboxOpen);
        return;
      }
      if (!isQuickNewTaskShortcut(event)) return;
      if (!hub) return;
      const ui = useUiStore.getState();
      if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen || ui.searchDialogOpen) return;
      if (document.querySelector('[role="dialog"]:not([data-drawer]), [role="alertdialog"]')) return;
      const target = resolveQuickNewTaskTarget(hub, ui.activeProjectId);
      if (target.disabled) return;
      event.preventDefault();
      if ((isPortraitTablet || (typeof window !== "undefined" && window.innerWidth < 640)) && ui.sidebarOpen) {
        ui.setSidebarOpen(false, { restoreFocus: false });
      }
      if (hub?.hubMode && target.projectId && target.projectId !== hub.activeProjectId) {
        void api.activateHubProject(target.projectId).catch(() => {});
      }
      ui.selectTask(null, target.projectId);
      focusComposerInput();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hub, isPortraitTablet]);

  useEffect(() => {
    if (!hub) return;
    if (!hub.hubMode) {
      if (activeProjectId !== null) {
        selectTask(null, null, { history: "replace" });
      }
      return;
    }
    const generalId = hub.generalWorkspace?.id ?? null;
    const isValidTarget = (id: string | null) =>
      Boolean(id && ((generalId && id === generalId) || hub.projects.some((p) => p.id === id)));
    if (isValidTarget(activeProjectId)) return;
    const fallbackProjectId =
      (isValidTarget(hub.activeProjectId) ? hub.activeProjectId : null) ??
      hub.projects[0]?.id ??
      generalId ??
      null;
    if (activeProjectId !== null) {
      selectTask(null, fallbackProjectId, { history: "replace" });
    } else if (fallbackProjectId) {
      setActiveProjectId(fallbackProjectId);
    } else if (selectedTaskId !== null) {
      selectTask(null, null, { history: "replace" });
    }
  }, [activeProjectId, selectedTaskId, hub, selectTask, setActiveProjectId]);

  return (
    <div
      data-hub-status={hubStatus}
      data-shell-tier={shellTier}
      data-tablet-layout={tabletLayout}
      className={cn(
        "isolate relative flex h-dvh w-full overflow-hidden bg-[var(--surface-navigator)] text-foreground",
        isPortraitTablet ? "pl-0" : "md:pl-2",
      )}
    >
      <a
        href="#mgs-main-content"
        data-testid="skip-to-content-link"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("mgs-main-content")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[var(--z-toast)] focus:rounded-md focus:border focus:border-border focus:bg-background focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-foreground focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring"
      >
        跳至主内容
      </a>
      {isPortraitTablet && <TabletIconRail hub={hub} hubStatus={hubStatus} />}
      <Sidebar tabletDrawerMode={isPortraitTablet} />
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-tauri-frameless-top={showFramelessTopBar ? "true" : undefined}
      >
        <DesktopFramelessBar />
        <MangosteenWorkspace shellTier={shellTier} />
      </div>
    </div>
  );
}
