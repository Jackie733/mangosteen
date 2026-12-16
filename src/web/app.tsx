import { Component, useEffect, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { createRoot } from "react-dom/client";
import { api } from "./api.ts";
import { BrandMark } from "./components/BrandMark.tsx";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card, CardFooter, CardHeader, CardPanel, CardTitle } from "./components/ui/card.tsx";
import { Input } from "./components/ui/input.tsx";
import { AnchoredToastProvider, ToastProvider } from "./components/ui/toast.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { GlobalSearchDialog, isGlobalSearchShortcut } from "./components/mangosteen/GlobalSearchDialog.tsx";
import { GlobalSettingsModal } from "./components/mangosteen/GlobalSettingsModal.tsx";
import { DesktopTitlebar } from "./components/mangosteen/DesktopTitlebar.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./components/mangosteen/Modals.tsx";
import { Sidebar } from "./components/mangosteen/Sidebar.tsx";
import { MangosteenWorkspace } from "./components/mangosteen/MangosteenWorkspace.tsx";
import {
  desktopWindowControl,
  isDesktopApp,
  openDesktopLauncher,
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
import { connectMangosteenWs, queryClient, useAuthQuery, useHubStateQuery } from "./queries.ts";
import { useUiStore } from "./stores/uiStore.ts";

class RootErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): { hasError: boolean; message: string } {
    return { hasError: true, message: error?.message || "Unexpected UI render error" };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[mangosteen] UI render error:", error, info.componentStack);
  }

  override render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        className="isolate flex min-h-dvh w-full items-center justify-center bg-surface p-4"
        data-testid="root-error-fallback"
      >
        <Card className="w-full max-w-lg">
          <CardHeader>
            <div className="flex items-center gap-2">
              <BrandMark className="size-6" />
              <CardTitle>界面渲染异常</CardTitle>
            </div>
          </CardHeader>
          <CardPanel>
            <Alert variant="error">
              <AlertTriangle aria-hidden="true" />
              <AlertDescription className="font-mono text-xs text-foreground">
                {this.state.message}
              </AlertDescription>
            </Alert>
          </CardPanel>
          <CardFooter className="justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => this.setState({ hasError: false, message: "" })}
            >
              尝试继续
            </Button>
            <Button
              onClick={() => {
                this.setState({ hasError: false, message: "" });
                if (typeof window !== "undefined") window.location.reload();
              }}
            >
              重新加载
            </Button>
          </CardFooter>
        </Card>
      </div>
    );
  }
}

function LoginGate({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onLoggedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="isolate flex min-h-dvh w-full items-center justify-center bg-surface p-4"
      data-testid="login-view"
    >
      <Card className="w-full max-w-sm gap-4 py-6">
        <form className="contents" onSubmit={(e) => void submit(e)}>
          <CardHeader className="items-center gap-2 text-center">
            <div className="flex items-center justify-center gap-2">
              <BrandMark className="size-6" />
              <CardTitle className="text-xl">Mangosteen</CardTitle>
            </div>
            <p className="text-sm text-muted-foreground">输入访问密码以继续</p>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3">
            <Input
              id="login-password"
              data-testid="login-password-input"
              aria-label="访问密码"
              type="password"
              name="password"
              autoComplete="current-password"
              autoFocus
              aria-invalid={Boolean(error) || undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="访问密码"
            />
            {error && (
              <Alert variant="error" className="text-xs" data-testid="login-error">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">{error}</AlertDescription>
              </Alert>
            )}
            <Button
              type="submit"
              className="w-full"
              data-testid="login-submit-btn"
              disabled={busy || !password.trim()}
              loading={busy}
            >
              {busy ? "验证中..." : "登录"}
            </Button>
            {isDesktopApp() && (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => void openDesktopLauncher()}
              >
                管理主控服务器（Hub）（钥匙串保存密码）
              </Button>
            )}
          </CardPanel>
        </form>
      </Card>
    </div>
  );
}

function MangosteenShell() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setActiveProjectId = useUiStore((s) => s.setActiveProjectId);
  const selectTask = useUiStore((s) => s.selectTask);

  const { data: auth, refetch: refetchAuth } = useAuthQuery();
  const authed = !auth || !auth.required || auth.authenticated;
  const { data: hub } = useHubStateQuery(authed);

  useEffect(() => {
    if (!authed) return;
    return connectMangosteenWs();
  }, [authed]);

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
      if (!authed) return;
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
  }, [authed, hub]);

  useEffect(() => {
    if (!authed) return;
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
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        event.preventDefault();
        ui.setSearchDialogOpen(true);
        return;
      }
      if (!isQuickNewTaskShortcut(event)) return;
      const ui = useUiStore.getState();
      if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen || ui.searchDialogOpen) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const target = resolveQuickNewTaskTarget(hub, ui.activeProjectId);
      if (target.disabled) return;
      event.preventDefault();
      if (hub?.hubMode && target.projectId && target.projectId !== hub.activeProjectId) {
        void api.activateHubProject(target.projectId).catch(() => {});
      }
      ui.selectTask(null, target.projectId);
      focusComposerInput();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authed, hub]);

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

  if (auth?.required && !auth.authenticated) {
    return (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        <DesktopTitlebar />
        <div className="min-h-0 flex-1 overflow-auto">
          <LoginGate onLoggedIn={() => void refetchAuth()} />
        </div>
      </div>
    );
  }

  return (
    <div className="isolate relative flex h-dvh w-full overflow-hidden bg-background text-foreground">
      <Sidebar />
      <MangosteenWorkspace />
      <AddProjectModal />
      <GlobalSearchDialog />
      <GlobalSettingsModal />
      <ProjectSettingsModal />
    </div>
  );
}

function App() {
  return (
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delay={300}>
          <ToastProvider position="bottom-right">
            <AnchoredToastProvider>
              <MangosteenShell />
            </AnchoredToastProvider>
          </ToastProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </RootErrorBoundary>
  );
}

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
