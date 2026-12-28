import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { createRoot } from "react-dom/client";
import { api } from "./api.ts";
import { BrandMark } from "./components/BrandMark.tsx";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card, CardFooter, CardHeader, CardPanel, CardTitle } from "./components/ui/card.tsx";
import { Input } from "./components/ui/input.tsx";
import { ToastProvider } from "./components/ui/toast.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { DesktopTitlebar } from "./components/mangosteen/DesktopTitlebar.tsx";
import { useActiveShell, type ActiveShell, type ShellTier } from "./hooks/useActiveShell.ts";
import { isDesktopApp, openDesktopLauncher } from "./lib/desktopBridge.ts";
import { gatewayAuthRequired, reloadForGatewayAuth } from "./lib/gatewayAuth.ts";
import { registerMangosteenServiceWorker } from "./lib/pwa.ts";
import { focusComposerInput } from "./lib/quickNewTask.ts";
import {
  newTaskDraftKey,
  parseShareTargetSearch,
  scrubShareTargetParams,
} from "./lib/shareTarget.ts";
import { CopyTaskLink } from "./mobile/CopyTaskLink.tsx";
import { usePhoneViewport } from "./mobile/usePhoneViewport.ts";
import { queryClient, useAuthQuery } from "./queries.ts";
import { useDraftStore } from "./stores/draftStore.ts";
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
        className="isolate flex min-h-[var(--mobile-height,100dvh)] w-full items-center justify-center bg-surface pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]"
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
      if (gatewayAuthRequired(err)) {
        reloadForGatewayAuth();
        return;
      }
      setError(err instanceof Error ? err.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="isolate flex min-h-full w-full items-center justify-center bg-surface pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]"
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
              className="h-11 text-base"
            />
            {error && (
              <Alert variant="error" className="text-xs" data-testid="login-error">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">{error}</AlertDescription>
              </Alert>
            )}
            <Button
              type="submit"
              className="h-11 w-full"
              data-testid="login-submit-btn"
              disabled={busy || !password.trim()}
              loading={busy}
            >
              {busy ? "验证中..." : "登录"}
            </Button>
            <CopyTaskLink />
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

const MangosteenShell = lazy(() => import("./MangosteenShell.tsx"));
const MobileShell = lazy(() => import("./mobile/MobileShell.tsx"));
const WorkspaceDialogsHost = lazy(() => import("./components/mangosteen/WorkspaceDialogsHost.tsx"));
const ShortcutCheatSheet = lazy(() =>
  import("./components/mangosteen/ShortcutCheatSheet.tsx").then((m) => ({
    default: m.ShortcutCheatSheet,
  })),
);

function AccessGate({ activeShell, shellTier }: { activeShell: ActiveShell; shellTier: ShellTier }) {
  const { data: auth, error, isPending, isError, refetch } = useAuthQuery();
  const waiting = (
    <div className="grid h-[var(--mobile-height,100dvh)] place-items-center pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <BrandMark className="size-9" />
    </div>
  );
  if (isPending) return waiting;
  if (isError || !auth || typeof auth.required !== "boolean" || typeof auth.authenticated !== "boolean") {
    const gatewayExpired = gatewayAuthRequired(error);
    return (
      <div className="flex h-[var(--mobile-height,100dvh)] flex-col items-center justify-center gap-4 pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
        <p>{gatewayExpired ? "网关身份验证已过期，请重新登录。" : "无法确认访问权限，请重新打开页面。"}</p>
        <Button onClick={() => window.location.reload()}>{gatewayExpired ? "重新验证" : "重新加载"}</Button>
      </div>
    );
  }
  if (auth.required && !auth.authenticated) {
    return (
      <div className="flex h-[var(--mobile-height,100dvh)] flex-col overflow-hidden bg-background text-foreground">
        <DesktopTitlebar />
        <div className="min-h-0 flex-1 overflow-auto">
          <LoginGate onLoggedIn={() => void refetch()} />
        </div>
      </div>
    );
  }
  return (
    <Suspense fallback={waiting}>
      {activeShell === "mobile" ? (
        <MobileShell shellTier={shellTier} />
      ) : (
        <MangosteenShell shellTier={shellTier} />
      )}
      <WorkspaceDialogsHost />
      <ShortcutCheatSheet />
    </Suspense>
  );
}

function App() {
  const { activeShell, shellTier } = useActiveShell();
  const startupIntentConsumedRef = useRef(false);
  usePhoneViewport({ lockDocument: activeShell === "mobile" });

  useLayoutEffect(() => {
    document.documentElement.dataset.shellTier = shellTier;
  }, [shellTier]);

  useEffect(() => {
    if (startupIntentConsumedRef.current || typeof window === "undefined") return;
    startupIntentConsumedRef.current = true;

    const intent = parseShareTargetSearch(window.location.search);
    if (!intent) return;

    scrubShareTargetParams();

    const ui = useUiStore.getState();
    if (intent.kind === "inbox") {
      ui.setDesktopInboxOpen(true);
      return;
    }

    ui.setDesktopInboxOpen(false);
    ui.selectTask(null, ui.activeProjectId, { history: "none" });

    let unsubscribeHydration: (() => void) | null = null;
    if (intent.kind === "share") {
      const initialProjectId = ui.activeProjectId;
      const initialKey = newTaskDraftKey(initialProjectId);
      const draftStore = useDraftStore.getState();
      const prevText = draftStore.getDraft(initialKey).text;
      const mergedText = prevText.trim()
        ? `${prevText.trimEnd()}\n\n${intent.snippet}`
        : intent.snippet;
      draftStore.patchDraft(initialKey, { text: mergedText });

      // In Hub mode without ?project=..., activeProjectId starts as null and hydrates once hub
      // state loads. Mirror the shared snippet onto the hydrated default project's new-task draft.
      if (initialProjectId === null) {
        unsubscribeHydration = useUiStore.subscribe((state) => {
          if (state.selectedTaskId !== null) {
            unsubscribeHydration?.();
            unsubscribeHydration = null;
            return;
          }
          if (state.activeProjectId !== null) {
            const hydratedKey = newTaskDraftKey(state.activeProjectId);
            const ds = useDraftStore.getState();
            if (!ds.getDraft(hydratedKey).text.trim()) {
              ds.patchDraft(hydratedKey, { text: intent.snippet });
            }
            if (ds.getDraft(initialKey).text === intent.snippet) {
              ds.patchDraft(initialKey, { text: "" });
            }
            unsubscribeHydration?.();
            unsubscribeHydration = null;
          }
        });
      }
    }

    const focusTimer = window.setTimeout(() => {
      if (!document.querySelector('[data-slot="dialog-popup"], [data-slot="alert-dialog-popup"]')) {
        focusComposerInput();
      }
    }, 80);

    return () => {
      window.clearTimeout(focusTimer);
      unsubscribeHydration?.();
    };
  }, []);

  useEffect(() => {
    if (!isDesktopApp()) {
      void registerMangosteenServiceWorker();
    }
    if (
      typeof navigator === "undefined" ||
      !("serviceWorker" in navigator) ||
      typeof navigator.serviceWorker?.addEventListener !== "function"
    ) {
      return;
    }
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        projectId?: string | null;
        taskId?: string | null;
      } | null;
      if (data?.type !== "mgs.notification.click") return;
      if (typeof data.taskId !== "string" || !data.taskId) return;
      const ui = useUiStore.getState();
      ui.selectTask(
        data.taskId,
        typeof data.projectId === "string" ? data.projectId : ui.activeProjectId,
      );
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    };
  }, []);

  return (
    <div data-shell-tier={shellTier} className="contents">
      <RootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider delay={300}>
            <ToastProvider position={activeShell === "mobile" ? "top-center" : "bottom-right"}>
              <AccessGate activeShell={activeShell} shellTier={shellTier} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </RootErrorBoundary>
    </div>
  );
}

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
