import { Component, lazy, Suspense, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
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
import { isDesktopApp, openDesktopLauncher } from "./lib/desktopBridge.ts";
import { CopyRoute } from "./remote/CopyRoute.tsx";
import { gatewayAuthRequired, reloadForGatewayAuth } from "./remote/data.ts";
import { qk, queryClient, useAuthQuery } from "./queries.ts";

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

function LoginGate({ onLoggedIn, remote }: { onLoggedIn: () => void; remote: boolean }) {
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
            <p className="text-sm text-muted-foreground">{remote ? "使用远程口令登录移动工作台" : "输入访问密码以继续"}</p>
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
              placeholder={remote ? "远程口令" : "访问密码"}
              className={remote ? "h-11 text-lg" : undefined}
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
            {remote && <CopyRoute />}
            {!remote && isDesktopApp() && (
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
const RemoteWorkspace = lazy(() => import("./remote/RemoteWorkspace.tsx"));

function expireRemoteSession() {
  queryClient.setQueryData(qk.auth, { required: true, authenticated: false, remote: true, mode: "read-only" });
}

function AccessGate() {
  const { data: auth, error, dataUpdatedAt, isPending, isError, refetch } = useAuthQuery();
  const waiting = <div className="grid h-dvh place-items-center"><BrandMark className="size-9" /></div>;
  if (isPending) return waiting;
  if (isError || !auth || typeof auth.required !== "boolean" || typeof auth.authenticated !== "boolean" ||
      (auth.remote !== undefined && (auth.remote !== true || (auth.mode !== "read-only" && auth.mode !== "controlled") || !auth.required))) {
    const gatewayExpired = gatewayAuthRequired(error);
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-4">
        <p>{gatewayExpired ? "网关身份验证已过期，请重新登录。" : "无法确认访问权限，请重新打开页面。"}</p>
        <Button onClick={() => window.location.reload()}>{gatewayExpired ? "重新验证" : "重新加载"}</Button>
      </div>
    );
  }
  if (auth.required && !auth.authenticated) {
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
        {!auth.remote && <DesktopTitlebar />}
        <div className="min-h-0 flex-1 overflow-auto">
          <LoginGate remote={!!auth.remote} onLoggedIn={() => void refetch()} />
        </div>
      </div>
    );
  }
  return (
    <Suspense fallback={waiting}>
      {auth.remote ? <RemoteWorkspace onExpired={expireRemoteSession} expiresAt={dataUpdatedAt + (auth.expiresInMs ?? 0)} /> : <MangosteenShell />}
    </Suspense>
  );
}

function App() {
  return (
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delay={300}>
          <ToastProvider position="bottom-right">
            <AccessGate />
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
