import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronLeft, FolderKanban, Inbox, Plus, Search, Settings } from "lucide-react";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../core/types.ts";
import type { HubStateResponse } from "../api.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { MangosteenWorkspace } from "../components/mangosteen/MangosteenWorkspace.tsx";
import { Button } from "../components/ui/button.tsx";
import type { ShellTier } from "../hooks/useActiveShell.ts";
import { isDesktopApp, syncDesktopBadgeCount } from "../lib/desktopBridge.ts";
import { collectInboxTasks } from "../lib/inbox.ts";
import { parseScopedProjectId } from "../lib/nodeScope.ts";
import { computeHubAttentionCount, syncAppBadge } from "../lib/pwa.ts";
import { isValidRemoteTaskId, parseRemoteRoute } from "../lib/taskRoute.ts";
import { cn } from "../lib/utils.ts";
import { connectMangosteenWs, useHubStateQuery } from "../queries.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { MobileOverview, MobileProjectsTab } from "./MobileOverview.tsx";
import { MobileProjectTasks } from "./MobileProjectTasks.tsx";
import { MobileSettingsTab } from "./MobileSettingsTab.tsx";

type MobileTopTab = "inbox" | "projects" | "settings";
type MobileScreen = "home" | "project" | "compose" | "task";

export type MobileRouteAvailability =
  | { status: "available" }
  | { status: "loading" }
  | {
      status: "unavailable";
      reason: "invalid_route" | "project_not_found" | "node_offline";
      title: string;
      description: string;
      projectId: string | null;
    };

export function resolveMobileRouteAvailability(
  hub: HubStateResponse | undefined,
  projectId: string | null,
  invalidRoute: boolean,
  missingProjectTaskId: string | null = null,
): MobileRouteAvailability {
  if (invalidRoute) {
    return {
      status: "unavailable",
      reason: "invalid_route",
      title: "链接不可用",
      description: "当前访问的项目链接格式无效或缺少项目标识，未自动切换到其他本机项目。",
      projectId: null,
    };
  }
  if (missingProjectTaskId && !projectId) {
    if (!hub) {
      return { status: "loading" };
    }
    if (hub.hubMode) {
      return {
        status: "unavailable",
        reason: "invalid_route",
        title: "链接不可用",
        description: "当前访问的项目链接格式无效或缺少项目标识，未自动切换到其他本机项目。",
        projectId: null,
      };
    }
    return { status: "available" };
  }
  if (!projectId) {
    return { status: "available" };
  }
  if (!hub) {
    return { status: "loading" };
  }
  const parsed = parseScopedProjectId(projectId);
  if (!hub.hubMode) {
    if (parsed.isRemote) {
      return {
        status: "unavailable",
        reason: "project_not_found",
        title: "远端项目不可用",
        description: `当前服务器未托管远端项目「${projectId}」，未自动打开本机项目。`,
        projectId,
      };
    }
    return { status: "available" };
  }
  if (projectId === GENERAL_WORKSPACE_ID) {
    if (hub.generalWorkspace) return { status: "available" };
    return {
      status: "unavailable",
      reason: "project_not_found",
      title: "项目不可用",
      description: "通用会话当前不可用。",
      projectId,
    };
  }
  const matched = hub.projects.find((p) => p.id === projectId);
  if (!matched) {
    return {
      status: "unavailable",
      reason: "project_not_found",
      title: "项目不可用",
      description: parsed.isRemote
        ? `远端项目「${projectId}」不存在或所属设备未接入，未自动打开本机同名项目。`
        : `项目「${projectId}」不存在或已移除。`,
      projectId,
    };
  }
  if (matched.nodeOnline === false) {
    return {
      status: "unavailable",
      reason: "node_offline",
      title: "设备离线，项目暂不可用",
      description: `所属设备「${matched.nodeName || matched.nodeId || parsed.nodeId}」当前离线，项目「${matched.name}」暂不可用。设备恢复在线后可重试。`,
      projectId,
    };
  }
  return { status: "available" };
}

/**
 * Recognizes the single-project deep-link form `/?task=<validTaskId>` (no `project` param at all,
 * single valid `task` param). Valid ONLY when `hub.hubMode === false`; rejected as `invalid_route`
 * once `hub.hubMode === true` is known, keeping `parseRemoteRoute` strictly Hub-safe.
 */
function parseSingleProjectTaskCandidate(search: string): string | null {
  const params = new URLSearchParams(search);
  const rawProjects = params.getAll("project");
  const rawTasks = params.getAll("task");
  if (rawProjects.length !== 0 || rawTasks.length !== 1) return null;
  const rawTask = rawTasks[0] ?? "";
  return isValidRemoteTaskId(rawTask) ? rawTask : null;
}

function readInitialMobileRoute(): {
  screen: MobileScreen;
  invalidRoute: boolean;
  missingProjectTaskId: string | null;
} {
  if (typeof window === "undefined") {
    return { screen: "home", invalidRoute: false, missingProjectTaskId: null };
  }
  const search = window.location.search;
  const route = parseRemoteRoute(search);
  if (route) {
    if (route.taskId) return { screen: "task", invalidRoute: false, missingProjectTaskId: null };
    if (route.projectId) return { screen: "project", invalidRoute: false, missingProjectTaskId: null };
    return { screen: "home", invalidRoute: false, missingProjectTaskId: null };
  }
  const singleProjectTaskId = parseSingleProjectTaskCandidate(search);
  if (singleProjectTaskId) {
    return { screen: "task", invalidRoute: false, missingProjectTaskId: singleProjectTaskId };
  }
  return { screen: "home", invalidRoute: true, missingProjectTaskId: null };
}

function isTextInputElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

function useSoftKeyboardActive(): boolean {
  const [focusedInput, setFocusedInput] = useState(false);
  const [compactHeight, setCompactHeight] = useState(() => {
    if (typeof window === "undefined") return false;
    const h = window.visualViewport?.height ?? window.innerHeight;
    return h < 520;
  });

  useEffect(() => {
    const syncFocus = () => {
      setFocusedInput(isTextInputElement(document.activeElement));
    };
    const syncHeight = () => {
      const h = window.visualViewport?.height ?? window.innerHeight;
      setCompactHeight(h < 520);
    };
    const onFocusOut = () => {
      window.setTimeout(syncFocus, 20);
    };

    syncFocus();
    syncHeight();
    document.addEventListener("focusin", syncFocus, true);
    document.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("resize", syncHeight);
    window.visualViewport?.addEventListener("resize", syncHeight);
    return () => {
      document.removeEventListener("focusin", syncFocus, true);
      document.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("resize", syncHeight);
      window.visualViewport?.removeEventListener("resize", syncHeight);
    };
  }, []);

  return focusedInput || compactHeight;
}

export default function MobileShell({ shellTier = "compact" }: { shellTier?: ShellTier } = {}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const selectTask = useUiStore((s) => s.selectTask);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const setSearchDialogOpen = useUiStore((s) => s.setSearchDialogOpen);
  const wsConnected = useStreamStore((s) => s.wsConnected);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);

  const { data: hub, isPending, isError, refetch } = useHubStateQuery();
  const [activeTab, setActiveTab] = useState<MobileTopTab>("inbox");
  const [initialRouteState] = useState(readInitialMobileRoute);
  const [screen, setScreen] = useState<MobileScreen>(initialRouteState.screen);
  const [invalidRoute, setInvalidRoute] = useState<boolean>(initialRouteState.invalidRoute);
  const [missingProjectTaskId, setMissingProjectTaskId] = useState<string | null>(
    initialRouteState.missingProjectTaskId,
  );
  const [returnTo, setReturnTo] = useState<"home" | "project">("home");
  const softKeyboardOpen = useSoftKeyboardActive();
  const hubModeRef = useRef<boolean | undefined>(hub?.hubMode);
  hubModeRef.current = hub?.hubMode;

  const effectiveInvalidRoute =
    invalidRoute || (Boolean(missingProjectTaskId) && hub?.hubMode === true);

  useEffect(() => connectMangosteenWs(), []);

  useEffect(() => {
    if (!effectiveInvalidRoute) return;
    useUiStore.getState().selectTask(null, null, { history: "none" });
  }, [effectiveInvalidRoute]);

  useEffect(() => {
    if (!hub) return;
    const totalAttention = computeHubAttentionCount(hub);
    if (isDesktopApp()) {
      void syncDesktopBadgeCount(totalAttention);
    } else {
      void syncAppBadge(totalAttention);
    }
  }, [hub]);

  useEffect(() => {
    const onPopState = () => {
      const search = window.location.search;
      const route = parseRemoteRoute(search);
      if (route) {
        setInvalidRoute(false);
        setMissingProjectTaskId(null);
        useUiStore.getState().selectTask(route.taskId, route.projectId, { history: "none" });
        if (route.taskId) setScreen("task");
        else if (route.projectId) setScreen("project");
        else setScreen("home");
        return;
      }
      const singleProjectTaskId = parseSingleProjectTaskCandidate(search);
      if (singleProjectTaskId && hubModeRef.current !== true) {
        setInvalidRoute(false);
        setMissingProjectTaskId(singleProjectTaskId);
        useUiStore.getState().selectTask(singleProjectTaskId, null, { history: "none" });
        setScreen("task");
        return;
      }
      setInvalidRoute(true);
      setMissingProjectTaskId(null);
      useUiStore.getState().selectTask(null, null, { history: "none" });
      setScreen("home");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Automatically enter task view when a task is created in Composer or chosen in GlobalSearch.
  useEffect(() => {
    if (effectiveInvalidRoute) return;
    if (selectedTaskId) {
      setScreen("task");
    } else if (screen === "task") {
      setScreen(returnTo);
    }
  }, [effectiveInvalidRoute, selectedTaskId, screen, returnTo]);

  const inboxAttentionCount = useMemo(() => {
    if (!hub) return 0;
    return collectInboxTasks(hub, activeRuns, pendingElicitations).attentionCount;
  }, [hub, activeRuns, pendingElicitations]);

  const activeProjectName =
    activeProjectId === GENERAL_WORKSPACE_ID
      ? (hub?.generalWorkspace?.name || GENERAL_WORKSPACE_NAME)
      : (hub?.projects.find((p) => p.id === activeProjectId)?.name ?? "项目");

  const defaultNewProjectId =
    activeProjectId ??
    hub?.activeProjectId ??
    hub?.projects[0]?.id ??
    hub?.generalWorkspace?.id ??
    null;

  const openTask = (projectId: string, taskId: string, from: "home" | "project") => {
    setInvalidRoute(false);
    setMissingProjectTaskId(null);
    setReturnTo(from);
    selectTask(taskId, projectId, { history: "push" });
    setScreen("task");
  };

  const openProject = (projectId: string) => {
    setInvalidRoute(false);
    setMissingProjectTaskId(null);
    selectTask(null, projectId, { history: "push" });
    setScreen("project");
  };

  const openCompose = (projectId?: string | null, from: "home" | "project" = "home") => {
    setInvalidRoute(false);
    setMissingProjectTaskId(null);
    setReturnTo(from);
    const targetProject = projectId ?? defaultNewProjectId;
    if (targetProject) {
      setActiveProjectId(targetProject, { history: "none" });
    }
    selectTask(null, targetProject, { history: "replace" });
    setScreen("compose");
  };

  const goHome = (tab?: MobileTopTab) => {
    setInvalidRoute(false);
    setMissingProjectTaskId(null);
    if (tab) setActiveTab(tab);
    selectTask(null, null, { history: "push" });
    setScreen("home");
  };

  const goBackFromTaskOrCompose = () => {
    if (returnTo === "project" && activeProjectId) {
      setMissingProjectTaskId(null);
      selectTask(null, activeProjectId, { history: "push" });
      setScreen("project");
    } else {
      goHome();
    }
  };

  const isRouteTargetScreen = screen === "task" || screen === "project";
  const routeAvailability = resolveMobileRouteAvailability(
    hub,
    isRouteTargetScreen ? activeProjectId : null,
    invalidRoute,
    screen === "task" ? missingProjectTaskId : null,
  );

  const showWorkspace =
    !effectiveInvalidRoute &&
    ((screen === "task" && routeAvailability.status === "available") || screen === "compose");
  const showBottomNav = !showWorkspace && !effectiveInvalidRoute && screen === "home" && !softKeyboardOpen;
  const showPortalFab =
    showBottomNav && Boolean(hub) && (activeTab === "inbox" || activeTab === "projects");

  const headerTitle =
    routeAvailability.status === "unavailable"
      ? routeAvailability.title
      : screen === "project"
        ? activeProjectName
        : activeTab === "projects"
          ? "项目"
          : activeTab === "settings"
            ? "设置"
            : "收件箱";

  return (
    <main
      data-testid="mobile-shell"
      data-shell-tier={shellTier}
      className="mobile-workspace"
    >
      {!showWorkspace && (
        <header className="mobile-nav flex h-12 shrink-0 items-center gap-1 border-b border-border/80 bg-[var(--surface-paper)] px-2">
          {routeAvailability.status === "unavailable" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              className="size-11 shrink-0 text-brand"
              aria-label="返回首页"
              onClick={() => goHome("inbox")}
            >
              <ChevronLeft className="size-6" />
            </Button>
          ) : screen === "project" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              className="size-11 shrink-0 text-brand"
              aria-label="返回项目列表"
              onClick={() => goHome("projects")}
            >
              <ChevronLeft className="size-6" />
            </Button>
          ) : (
            <BrandMark className="mx-2 size-6 shrink-0" />
          )}

          <div className="min-w-0 flex-1">
            <h1 className="truncate text-base font-semibold leading-tight">
              {headerTitle}
            </h1>
            {!wsConnected && (
              <div role="status" className="mt-0.5 flex items-center gap-1.5 text-xs text-warning-foreground">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-[var(--status-warning-raw)]"
                />
                <span>重连中</span>
              </div>
            )}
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
        </header>
      )}

      {routeAvailability.status === "unavailable" ? (
        <div
          role="alert"
          data-testid={
            routeAvailability.reason === "invalid_route"
              ? "mobile-route-unavailable"
              : "mobile-project-unavailable"
          }
          data-unavailable-reason={routeAvailability.reason}
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <span className="inline-flex size-11 items-center justify-center rounded-full bg-[var(--status-warning-soft)] text-warning-foreground">
            <AlertTriangle aria-hidden="true" className="size-5" />
          </span>
          <h1 className="text-base font-semibold text-foreground">{routeAvailability.title}</h1>
          <p className="max-w-sm text-sm text-muted-foreground">{routeAvailability.description}</p>
          <div className="mt-1 flex items-center gap-2">
            {routeAvailability.reason !== "invalid_route" && (
              <Button
                type="button"
                variant="outline"
                data-testid="mobile-unavailable-retry-btn"
                onClick={() => void refetch()}
              >
                重试
              </Button>
            )}
            <Button
              type="button"
              data-testid="mobile-unavailable-home-btn"
              onClick={() => goHome("inbox")}
            >
              返回首页
            </Button>
          </div>
        </div>
      ) : showWorkspace ? (
        <MangosteenWorkspace
          mobileMode
          mobileCompose={screen === "compose"}
          onMobileBack={goBackFromTaskOrCompose}
        />
      ) : screen === "home" && activeTab === "settings" ? (
        <MobileSettingsTab />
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
      ) : hub && activeTab === "projects" ? (
        <MobileProjectsTab
          hub={hub}
          onOpenProject={openProject}
        />
      ) : hub ? (
        <MobileOverview
          hub={hub}
          onOpenTask={(projectId, taskId) => openTask(projectId, taskId, "home")}
        />
      ) : null}

      {/* 3-Tab Bottom Navigation Bar (hidden inside task/compose or when soft keyboard is active) */}
      {showBottomNav && (
        <nav
          aria-label="底部导航"
          data-testid="mobile-bottom-nav"
          className="shrink-0 border-t border-border/80 bg-[var(--surface-paper)]"
        >
          <div role="tablist" className="grid grid-cols-3">
            {(
              [
                { id: "inbox", label: "收件箱", icon: Inbox, badge: inboxAttentionCount },
                { id: "projects", label: "项目", icon: FolderKanban, badge: 0 },
                { id: "settings", label: "设置", icon: Settings, badge: 0 },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`mobile-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    "relative flex h-14 flex-col items-center justify-center gap-0.5 text-xs font-medium transition-colors",
                    active ? "font-semibold text-brand" : "text-muted-foreground active:text-foreground",
                  )}
                >
                  <span className="relative inline-flex items-center justify-center">
                    <Icon aria-hidden="true" className="size-5" />
                    {tab.badge > 0 && (
                      <span
                        data-testid="mobile-tab-inbox-badge"
                        className="absolute -top-1.5 -right-3 inline-grid min-w-4.5 place-items-center rounded-full border border-[var(--surface-paper)] bg-brand px-1 text-xs font-bold leading-4 text-brand-foreground tabular-nums"
                      >
                        {tab.badge > 99 ? "99+" : tab.badge}
                      </span>
                    )}
                  </span>
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      {/* Portal FAB (+ 新建) mounted to document.body, immune to parent transforms, hidden on keyboard/task/settings */}
      {showPortalFab &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="pointer-events-none fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))] z-[var(--z-sticky)] mx-auto flex max-w-[44rem] justify-end px-4">
            <button
              type="button"
              data-testid="mobile-fab-new-task"
              aria-label="新建任务"
              onClick={() => openCompose(defaultNewProjectId, "home")}
              className="mobile-primary pointer-events-auto inline-flex h-12 items-center gap-1.5 rounded-full px-4 text-sm font-semibold shadow-elev-3 active:scale-[0.98]"
            >
              <Plus className="size-4" aria-hidden="true" />
              <span>新建</span>
            </button>
          </div>,
          document.body,
        )}
    </main>
  );
}
