import { Component, useEffect, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { createRoot } from "react-dom/client";
import { api } from "./api.ts";
import { BrandMark } from "./components/BrandMark.tsx";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "./components/ui/card.tsx";
import { Input } from "./components/ui/input.tsx";
import { Label } from "./components/ui/label.tsx";
import { AnchoredToastProvider, ToastProvider } from "./components/ui/toast.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { GlobalSettingsModal } from "./components/mangosteen/GlobalSettingsModal.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./components/mangosteen/Modals.tsx";
import { Sidebar } from "./components/mangosteen/Sidebar.tsx";
import { MangosteenWorkspace } from "./components/mangosteen/MangosteenWorkspace.tsx";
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
        className="isolate flex min-h-dvh w-full items-center justify-center bg-background p-6"
        data-testid="root-error-fallback"
      >
        <Card className="w-full max-w-lg">
          <CardHeader>
            <div className="flex items-center gap-2.5">
              <BrandMark className="size-6" />
              <CardTitle>工作台界面发生渲染异常</CardTitle>
            </div>
            <CardDescription>你可以尝试重新加载页面恢复当前工作区。</CardDescription>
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
              重新加载工作台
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
      className="isolate flex min-h-dvh w-full items-center justify-center bg-background bg-[radial-gradient(ellipse_at_top,var(--brand-soft),transparent_60%)] p-5"
      data-testid="login-view"
    >
      <Card className="w-full max-w-md">
        <form className="contents" onSubmit={(e) => void submit(e)}>
          <CardHeader className="gap-2">
            <div className="flex items-center gap-2.5">
              <BrandMark className="size-7" />
              <CardTitle>Mangosteen 登录</CardTitle>
            </div>
            <CardDescription className="text-xs">
              当前 Hub 已开放局域网访问，请输入访问密码继续。
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="login-password" className="text-xs text-muted-foreground">
                访问密码
              </Label>
              <Input
                id="login-password"
                data-testid="login-password-input"
                type="password"
                name="password"
                autoComplete="current-password"
                autoFocus
                aria-invalid={Boolean(error) || undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="请输入局域网访问密码"
              />
            </div>
            {error && (
              <Alert variant="error" className="text-xs" data-testid="login-error">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">{error}</AlertDescription>
              </Alert>
            )}
          </CardPanel>
          <CardFooter>
            <Button
              type="submit"
              className="w-full"
              data-testid="login-submit-btn"
              disabled={busy || !password.trim()}
              loading={busy}
            >
              {busy ? "验证中..." : "登录"}
            </Button>
          </CardFooter>
        </form>
      </Card>
    </div>
  );
}

function MangosteenShell() {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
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
    if (!authed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isQuickNewTaskShortcut(event)) return;
      const ui = useUiStore.getState();
      if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen) return;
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
    return <LoginGate onLoggedIn={() => void refetchAuth()} />;
  }

  return (
    <div className="isolate relative flex h-dvh w-full overflow-hidden bg-background text-foreground">
      <Sidebar />
      <MangosteenWorkspace />
      <AddProjectModal />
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
