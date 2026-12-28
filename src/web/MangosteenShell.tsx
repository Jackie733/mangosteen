import { useEffect } from "react";
import { api } from "./api.ts";
import { GlobalSearchDialog, isGlobalSearchShortcut } from "./components/mangosteen/GlobalSearchDialog.tsx";
import { GlobalSettingsModal } from "./components/mangosteen/GlobalSettingsModal.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./components/mangosteen/Modals.tsx";
import { resolveHubSidebarStatus, Sidebar } from "./components/mangosteen/Sidebar.tsx";
import { MangosteenWorkspace } from "./components/mangosteen/MangosteenWorkspace.tsx";
import {
  desktopWindowControl,
  isDesktopApp,
  setDesktopBadgeCount,
  setDesktopNotificationsEnabled,
  subscribeDesktopMenuAction,
  subscribeDesktopNavigate,
} from "./lib/desktopBridge.ts";
import {
  focusComposerInput,
  isQuickNewTaskShortcut,
  resolveQuickNewTaskTarget,
} from "./lib/quickNewTask.ts";
import { readCurrentTaskRoute } from "./lib/taskRoute.ts";
import { connectMangosteenWs, useHubStateQuery } from "./queries.ts";
import { useUiStore } from "./stores/uiStore.ts";

export default function MangosteenShell() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const selectTask = useUiStore((s) => s.selectTask);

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
    if (!isDesktopApp() || !hub) return;
    const projectAttention = hub.projects.reduce((sum, p) => sum + (p.attentionCount ?? 0), 0);
    const generalAttention = hub.generalWorkspace?.attentionCount ?? 0;
    void setDesktopBadgeCount(projectAttention + generalAttention);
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
        if (typeof window !== "undefined" && window.innerWidth < 640 && ui.sidebarOpen) {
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
      if (typeof window !== "undefined" && window.innerWidth < 640 && ui.sidebarOpen) {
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
  }, [hub]);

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
      className="isolate relative flex h-dvh w-full overflow-hidden bg-[var(--token-chrome)] text-foreground md:pl-2"
    >
      <a
        href="#mgs-main-content"
        data-testid="skip-to-content-link"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("mgs-main-content")?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:rounded-md focus:border focus:border-border focus:bg-background focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-foreground focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring"
      >
        跳至主内容
      </a>
      <Sidebar />
      <MangosteenWorkspace />
      <AddProjectModal />
      <GlobalSearchDialog />
      <GlobalSettingsModal />
      <ProjectSettingsModal />
    </div>
  );
}
