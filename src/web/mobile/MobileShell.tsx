import { useEffect, useState } from "react";
import { ChevronLeft, Search } from "lucide-react";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../core/types.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { MangosteenWorkspace } from "../components/mangosteen/MangosteenWorkspace.tsx";
import { Button } from "../components/ui/button.tsx";
import type { ShellTier } from "../hooks/useActiveShell.ts";
import { isDesktopApp, setDesktopBadgeCount } from "../lib/desktopBridge.ts";
import { computeHubAttentionCount, syncAppBadge } from "../lib/pwa.ts";
import { readCurrentTaskRoute } from "../lib/taskRoute.ts";
import { connectMangosteenWs, useHubStateQuery } from "../queries.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { MobileOverview } from "./MobileOverview.tsx";
import { MobilePreferencesSheet } from "./MobilePreferencesSheet.tsx";
import { MobileProjectTasks } from "./MobileProjectTasks.tsx";

type MobileScreen = "home" | "project" | "compose" | "task";

function initialMobileScreen(): MobileScreen {
  const route = readCurrentTaskRoute();
  if (route.taskId) return "task";
  if (route.projectId) return "project";
  return "home";
}

export default function MobileShell({ shellTier = "compact" }: { shellTier?: ShellTier } = {}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const selectTask = useUiStore((s) => s.selectTask);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const setSearchDialogOpen = useUiStore((s) => s.setSearchDialogOpen);
  const wsConnected = useStreamStore((s) => s.wsConnected);

  const { data: hub, isPending, isError, refetch } = useHubStateQuery();
  const [screen, setScreen] = useState<MobileScreen>(initialMobileScreen);
  const [returnTo, setReturnTo] = useState<"home" | "project">("home");

  useEffect(() => connectMangosteenWs(), []);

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
    const onPopState = () => {
      const route = readCurrentTaskRoute();
      useUiStore.getState().selectTask(route.taskId, route.projectId, { history: "none" });
      if (route.taskId) setScreen("task");
      else if (route.projectId) setScreen("project");
      else setScreen("home");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Automatically enter task view when a task is created in Composer or chosen in GlobalSearch.
  useEffect(() => {
    if (selectedTaskId) {
      setScreen("task");
    } else if (screen === "task") {
      setScreen(returnTo);
    }
  }, [selectedTaskId, screen, returnTo]);

  const activeProjectName =
    activeProjectId === GENERAL_WORKSPACE_ID
      ? (hub?.generalWorkspace?.name || GENERAL_WORKSPACE_NAME)
      : (hub?.projects.find((p) => p.id === activeProjectId)?.name ?? "项目");

  const openTask = (projectId: string, taskId: string, from: "home" | "project") => {
    setReturnTo(from);
    selectTask(taskId, projectId, { history: "push" });
    setScreen("task");
  };

  const openProject = (projectId: string) => {
    selectTask(null, projectId, { history: "push" });
    setScreen("project");
  };

  const openCompose = (projectId?: string | null, from: "home" | "project" = "home") => {
    setReturnTo(from);
    const targetProject =
      projectId ??
      activeProjectId ??
      hub?.activeProjectId ??
      hub?.projects[0]?.id ??
      hub?.generalWorkspace?.id ??
      null;
    selectTask(null, targetProject, { history: "replace" });
    setScreen("compose");
  };

  const goHome = () => {
    selectTask(null, null, { history: "push" });
    setScreen("home");
  };

  const goBackFromTaskOrCompose = () => {
    if (returnTo === "project" && activeProjectId) {
      selectTask(null, activeProjectId, { history: "push" });
      setScreen("project");
    } else {
      goHome();
    }
  };

  const showWorkspace = screen === "task" || screen === "compose";

  return (
    <main
      data-testid="mobile-shell"
      data-shell-tier={shellTier}
      className="mobile-workspace"
    >
      {!showWorkspace && (
        <header className="mobile-nav flex shrink-0 items-center gap-1 border-b border-border/80 bg-background px-2 py-1.5">
          {screen === "project" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              className="size-11 shrink-0 text-brand"
              aria-label="返回收件箱"
              onClick={goHome}
            >
              <ChevronLeft className="size-6" />
            </Button>
          ) : (
            <BrandMark className="mx-2 size-7 shrink-0" />
          )}

          <div className="min-w-0 flex-1">
            <div className="truncate text-base font-semibold leading-tight">
              {screen === "project" ? activeProjectName : "Mangosteen"}
            </div>
            <div role="status" className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                aria-hidden
                className={
                  "size-1.5 shrink-0 rounded-full " +
                  (wsConnected ? "bg-success" : "bg-warning")
                }
              />
              <span>{wsConnected ? "已连接" : "重连中"}</span>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon-xl"
            className="size-11 shrink-0"
            aria-label="搜索任务"
            onClick={() => setSearchDialogOpen(true)}
          >
            <Search className="size-5" />
          </Button>
          <MobilePreferencesSheet />
        </header>
      )}

      {showWorkspace ? (
        <MangosteenWorkspace
          mobileMode
          mobileCompose={screen === "compose"}
          onMobileBack={goBackFromTaskOrCompose}
        />
      ) : isError && !hub ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-muted-foreground">无法连接到主控 Hub，请检查网络。</p>
          <Button type="button" variant="outline" onClick={() => void refetch()}>
            重试
          </Button>
        </div>
      ) : isPending && !hub ? (
        <div role="status" className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
          正在连接工作台…
        </div>
      ) : hub && screen === "project" && activeProjectId ? (
        <MobileProjectTasks
          projectId={activeProjectId}
          projectName={activeProjectName}
          onSelectTask={(taskId) => openTask(activeProjectId, taskId, "project")}
          onNewTask={() => openCompose(activeProjectId, "project")}
        />
      ) : hub ? (
        <MobileOverview
          hub={hub}
          onOpenTask={(projectId, taskId) => openTask(projectId, taskId, "home")}
          onOpenProject={openProject}
          onNewTask={(projectId) => {
            if (projectId) setActiveProjectId(projectId, { history: "none" });
            openCompose(projectId, "home");
          }}
        />
      ) : null}
    </main>
  );
}
