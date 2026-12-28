import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryCache, QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Ellipsis, Eye, LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import { api } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogHeader, DialogPopup, DialogPrimitive, DialogTitle } from "../components/ui/dialog.tsx";
import { parseRemoteRoute, remoteTaskUrl, type TaskRouteSelection } from "../lib/taskRoute.ts";
import { getThemeModeLabel } from "../lib/theme.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { CopyRoute } from "./CopyRoute.tsx";
import { Failure, Loading } from "./Feedback.tsx";
import { Overview, ProjectTasks } from "./TaskLists.tsx";
import { TaskReader } from "./TaskReader.tsx";
import { gatewayAuthRequired, reloadForGatewayAuth, useSnapshot, type Project } from "./data.ts";
import { useRemoteSync } from "./useRemoteSync.ts";

const home = { projectId: null, taskId: null };

// Mobile Safari can pan the visual viewport without resizing the layout viewport.
// Leave pinch zoom entirely to the browser.
function usePhoneViewport() {
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const viewport = window.visualViewport;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const original = meta?.content;
    if (meta && original) meta.content = original + ", viewport-fit=cover";
    function sync() {
      if (!el || !viewport || viewport.scale !== 1) return;
      el.style.setProperty("--remote-height", viewport.height + "px");
      el.style.setProperty("--remote-top", viewport.offsetTop + "px");
    }
    sync();
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    return () => {
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
      if (meta && original) meta.content = original;
    };
  }, []);
  return root;
}

function Preferences({ logout, lastSync }: { logout: () => void; lastSync: string }) {
  const theme = useUiStore(s => s.theme);
  const setTheme = useUiStore(s => s.setTheme);
  return (
    <Dialog>
      <DialogPrimitive.Trigger render={<Button aria-label="更多选项" variant="ghost" size="icon-xl" className="size-11" />}>
        <Ellipsis />
      </DialogPrimitive.Trigger>
      <DialogPopup className="remote-sheet" closeProps={{ "aria-label": "关闭选项" }}>
        <DialogHeader><DialogTitle>工作台设置</DialogTitle></DialogHeader>
        <div className="grid gap-4 overflow-auto p-4">
          <div className="remote-segments" role="group" aria-label="外观">
            {(["system", "light", "dark"] as const).map(mode => (
              <Button key={mode} variant="ghost" aria-pressed={theme === mode} onClick={() => setTheme(mode)}>
                {getThemeModeLabel(mode)}
              </Button>
            ))}
          </div>
          {lastSync && <p className="text-center text-sm text-muted-foreground">最后同步 {lastSync}</p>}
          <DialogPrimitive.Close render={<Button className="h-11" variant="ghost" aria-label="退出登录" />} onClick={logout}>
            <LogOut />退出登录
          </DialogPrimitive.Close>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

type SessionProps = { onExpired: () => void; expiresAt: number };

function Workspace({ onExpired, expiresAt, synced }: SessionProps & { synced: number }) {
  const root = usePhoneViewport();
  const client = useQueryClient();
  const [route, setRoute] = useState(() => parseRemoteRoute(location.search));
  const [logoutFailed, setLogoutFailed] = useState(false);
  const { status, locked, onDelta } = useRemoteSync(onExpired, expiresAt);
  const { data, error, stale } = useSnapshot<{ projects: Project[] }>("/api/hub/state");
  const project = data?.projects.find(p => p.id === route?.projectId);
  const task = route?.taskId;
  useEffect(() => {
    const pop = () => setRoute(parseRemoteRoute(location.search));
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const go = (next: TaskRouteSelection) => {
    const url = remoteTaskUrl(next);
    try {
      history.pushState(null, "", url);
      setRoute(next);
    } catch {
      location.assign(url);
    }
  };
  async function logout() {
    try {
      const result = await api.logout();
      if (result?.authenticated !== false) throw new Error();
      onExpired();
    } catch (err) {
      if (gatewayAuthRequired(err)) {
        reloadForGatewayAuth();
        return;
      }
      if (err instanceof ApiError && err.status === 401) onExpired();
      else setLogoutFailed(true);
    }
  }
  const lastSync = synced > 0 ? new Date(synced).toLocaleTimeString("zh-CN", { hour12: false }) : "";
  const permission = !locked && project?.controlled ? "受限操作" :
    !locked && !project && data?.projects.some(p => p.controlled) ? "按项目授权" : "只读";
  const PermissionIcon = permission === "只读" ? Eye : ShieldCheck;
  const connected = !stale && status === "已连接";
  return (
    <main ref={root} data-testid="remote-workspace" className="remote-workspace">
      <header className="remote-nav flex shrink-0 items-center border-b px-2 py-2">
        {route?.projectId || !route
          ? <Button aria-label="返回" size="icon-xl" className="size-11 text-brand" variant="ghost"
              onClick={() => go(task && project ? { projectId: project.id, taskId: null } : home)}><ChevronLeft className="size-6" /></Button>
          : <BrandMark className="mx-2 size-8 shrink-0" />}
        <div className="mr-2 min-w-0 flex-1">
          <div className="truncate text-lg font-semibold">{locked ? "Mangosteen" : project?.name ?? "Mangosteen"}</div>
          <div role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
            <span aria-hidden className={"size-1.5 shrink-0 rounded-full " + (connected ? "bg-success" : "bg-warning")} />
            <span className="shrink-0">{stale ? "同步失败" : status}</span>
            {lastSync && <span className="truncate tabular-nums max-[380px]:hidden">
              <span className="sr-only">最后同步</span>{lastSync}
            </span>}
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-brand-soft px-2 py-1 text-xs font-medium text-brand">
          <PermissionIcon aria-hidden className="size-3.5 max-[380px]:hidden" />{permission}
        </span>
        <Button variant="ghost" size="icon-xl" className="size-11" aria-label="刷新"
          onClick={() => locked ? location.reload() : void client.invalidateQueries()}><RefreshCw className="size-4" /></Button>
        {!locked && <CopyRoute compact />}
        <Preferences logout={logout} lastSync={lastSync} />
      </header>
      {logoutFailed && <p role="alert" className="p-3 text-destructive">退出失败，请恢复网络后重试。</p>}
      {locked && <Loading />}
      <div className="flex min-h-0 flex-1 flex-col" style={{ visibility: locked ? "hidden" : "visible" }} inert={locked}>
        {!route || error ? <Failure error={error} /> : !data ? <Loading /> :
          !route.projectId ? <Overview projects={data.projects} go={go} /> :
          !project ? <Failure /> : task ?
            <TaskReader key={project.id + "/" + task} task={task} project={project.id} onDelta={onDelta} locked={locked}
              onExpired={onExpired} connected={connected} /> :
            <ProjectTasks key={project.id} project={project} go={go} />}
      </div>
    </main>
  );
}

export default function RemoteWorkspace({ onExpired, expiresAt }: SessionProps) {
  const [synced, setSynced] = useState(0);
  const [client] = useState(() => new QueryClient({
    queryCache: new QueryCache({
      onSuccess: (_, query) => {
        // A successful project or diff fetch cannot make a stale conversation current.
        const path = String(query.queryKey[0]);
        if (path !== "/api/hub/state" && !path.includes("/diff?")) setSynced(Date.now());
      },
      onError: error => {
        if (gatewayAuthRequired(error)) {
          reloadForGatewayAuth();
          return;
        }
        if (error instanceof ApiError && error.status === 401) onExpired();
      },
    }),
    defaultOptions: { queries: {
      retry: false, gcTime: 0, refetchOnReconnect: false, refetchOnWindowFocus: false,
    } },
  }));
  useEffect(() => () => client.clear(), [client]);
  return (
    <QueryClientProvider client={client}>
      <Workspace synced={synced} onExpired={onExpired} expiresAt={expiresAt} />
    </QueryClientProvider>
  );
}
