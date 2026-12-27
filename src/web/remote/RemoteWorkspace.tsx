import { useEffect, useState } from "react";
import { QueryCache, QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, CircleAlert, FolderGit2, LogOut, Radio, RefreshCw } from "lucide-react";
import { api } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { Button } from "../components/ui/button.tsx";
import { parseRemoteRoute, remoteTaskUrl, type TaskRouteSelection } from "../lib/taskRoute.ts";
import { CopyRoute } from "./CopyRoute.tsx";
import { Failure, Loading } from "./Feedback.tsx";
import { useSnapshot, type Inbox, type InboxTask, type Project, type Task, type TaskList } from "./data.ts";
import { TaskReader } from "./TaskReader.tsx";
import { useRemoteSync } from "./useRemoteSync.ts";

const labels: Record<Task["derivedStatus"], string> = {
  needs_attention: "等待回复", checks_failed: "检查失败", review_concern: "审查有疑问",
  ready_to_deliver: "待交付", running: "运行中", idle: "空闲", closed: "已关闭",
};
const home = { projectId: null, taskId: null };
type Navigate = (route: TaskRouteSelection) => void;

function TaskRow({ task, project, go }: { task: Task; project: Project; go: Navigate }) {
  const running = task.derivedStatus === "running";
  const attention = !running && task.status === "open" && task.derivedStatus !== "idle";
  return (
    <button className="remote-row" onClick={() => go({ projectId: project.id, taskId: task.id })}>
      <div className="min-w-0 flex-1">
        <div className="line-clamp-2 font-medium [overflow-wrap:anywhere]">{task.title}</div>
        <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span className={attention ? "text-warning" : running ? "text-success" : ""}>{labels[task.derivedStatus]}</span>
          <span className="min-w-0 truncate">{project.name}</span>
          <time className="ml-auto shrink-0 tabular-nums">{new Date(task.updatedAt).toLocaleString("zh-CN", {
            month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
          })}</time>
        </div>
      </div>
      <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
    </button>
  );
}

function Overview({ projects, go }: { projects: Project[]; go: Navigate }) {
  const { data, error, stale } = useSnapshot<Inbox>("/api/hub/attention");
  const rows = (items: InboxTask[]) => items.map(task => {
    const project = projects.find(p => p.id === task.projectId);
    return project && <TaskRow key={project.id + "/" + task.id} task={task} project={project} go={go} />;
  });
  return (
    <section className="remote-scroll">
      <h1 className="text-xl font-semibold">任务概览</h1>
      {stale && <p role="status" className="text-warning">同步失败，显示上次记录。</p>}
      {error ? <Failure error={error} /> : !data ? <Loading /> : <>
        <h2 className="remote-section"><CircleAlert />待处理 <span>{data.tasks.length}</span></h2>
        {rows(data.tasks)}
        {!data.tasks.length && <p className="text-sm text-muted-foreground">暂时没有需要你处理的任务。</p>}
        <h2 className="remote-section"><Radio />运行中 <span>{data.running.length}</span></h2>
        {rows(data.running)}
        {!data.running.length && <p className="text-sm text-muted-foreground">当前没有运行中的任务。</p>}
        {data.truncated && <p>只显示每组前 100 项。</p>}
      </>}
      <h2 className="remote-section"><FolderGit2 />项目 <span>{projects.length}</span></h2>
      {projects.map(p => (
        <button key={p.id} onClick={() => go({ projectId: p.id, taskId: null })} className="remote-row">
          <span className="min-w-0 flex-1 truncate">{p.name}</span><ChevronRight className="size-4 text-muted-foreground" />
        </button>
      ))}
    </section>
  );
}

function ProjectTasks({ project, go }: { project: Project; go: Navigate }) {
  const [closed, setClosed] = useState(false);
  const { data, error, stale } = useSnapshot<TaskList>(
    `/api/tasks?project=${encodeURIComponent(project.id)}&scope=${closed ? "closed" : "open"}`,
  );
  return (
    <section className="remote-scroll">
      <h1 className="text-xl font-semibold [overflow-wrap:anywhere]">{project.name}</h1>
      <div className="my-3 flex gap-2">
        {[false, true].map(value => <Button key={String(value)} size="lg" variant={closed === value ? "default" : "ghost"}
          aria-pressed={closed === value} onClick={() => setClosed(value)}>{value ? "已关闭" : "未关闭"}</Button>)}
      </div>
      {stale && <p role="status" className="text-warning">同步失败，显示上次记录。</p>}
      {error ? <Failure error={error} /> : !data ? <Loading /> : <>
        {data.items.map(task => <TaskRow key={task.id} task={task} project={project} go={go} />)}
        {!data.items.length && <p className="text-muted-foreground">这里还没有任务。</p>}
        {data.truncated && <p>只显示前 100 项。</p>}
      </>}
    </section>
  );
}

function Workspace({ onExpired, synced }: { onExpired: () => void; synced: number }) {
  const client = useQueryClient();
  const [route, setRoute] = useState(() => parseRemoteRoute(location.search));
  const [logoutFailed, setLogoutFailed] = useState(false);
  const { status, locked, onDelta } = useRemoteSync(onExpired);
  const { data, error, stale } = useSnapshot<{ projects: Project[] }>("/api/hub/state");
  const project = data?.projects.find(p => p.id === route?.projectId);
  const task = route?.taskId;
  useEffect(() => {
    const pop = () => setRoute(parseRemoteRoute(location.search));
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const go: Navigate = next => {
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
      if (err instanceof ApiError && err.status === 401) onExpired();
      else setLogoutFailed(true);
    }
  }
  return (
    <main data-testid="remote-workspace" className="remote-workspace">
      <header className="flex min-h-14 shrink-0 items-center gap-2 border-b px-3">
        {route?.projectId || !route
          ? <Button aria-label="返回" size="icon-xl" variant="ghost" onClick={() => go(task && project ? { projectId: project.id, taskId: null } : home)}><ArrowLeft /></Button>
          : <BrandMark className="ml-1 size-6" />}
        <span className="min-w-0 truncate font-semibold">{locked ? "Mangosteen" : project?.name ?? "Mangosteen"}</span>
        <span className="shrink-0 rounded bg-brand-soft px-2 py-1 text-xs text-brand">{!locked && project?.controlled ? "受限操作" : !locked && !project && data?.projects.some(p => p.controlled) ? "按项目授权" : "只读"}</span>
        <div className="ml-auto flex items-center">
          {!locked && <CopyRoute compact />}
          <Button size="icon-xl" variant="ghost" aria-label="退出登录" onClick={logout}><LogOut /></Button>
        </div>
      </header>
      {logoutFailed && <p role="alert" className="p-3 text-destructive">退出失败，请恢复网络后重试。</p>}
      {locked && <Loading />}
      <div className="flex min-h-0 flex-1 flex-col" style={{ visibility: locked ? "hidden" : "visible" }} inert={locked}>
        {!route || error ? <Failure error={error} /> : !data ? <Loading /> :
          !route.projectId ? <Overview projects={data.projects} go={go} /> :
          !project ? <Failure /> : task ?
            <TaskReader key={project.id + "/" + task} task={task} project={project.id} onDelta={onDelta} locked={locked}
              onExpired={onExpired} connected={!stale && status === "已连接"} /> :
            <ProjectTasks key={project.id} project={project} go={go} />}
      </div>
      <footer className="flex shrink-0 items-center gap-2 border-t px-4 text-xs text-muted-foreground">
        <span className={!stale && status === "已连接" ? "text-success" : "text-warning"} role="status">{stale ? "同步失败" : status}</span>
        {synced > 0 && <span className="tabular-nums">最后同步 {new Date(synced).toLocaleTimeString("zh-CN", { hour12: false })}</span>}
        <Button variant="ghost" size="icon-xl" className="ml-auto" aria-label="刷新"
          onClick={() => locked ? location.reload() : void client.invalidateQueries()}><RefreshCw /></Button>
      </footer>
    </main>
  );
}

export default function RemoteWorkspace({ onExpired }: { onExpired: () => void }) {
  const [synced, setSynced] = useState(0);
  const [client] = useState(() => new QueryClient({
    queryCache: new QueryCache({
      onSuccess: (_, query) => {
        // A successful project or diff fetch cannot make a stale conversation current.
        const path = String(query.queryKey[0]);
        if (path !== "/api/hub/state" && !path.includes("/diff?")) setSynced(Date.now());
      },
      onError: error => { if (error instanceof ApiError && error.status === 401) onExpired(); },
    }),
    defaultOptions: { queries: {
      retry: false, gcTime: 0, refetchOnReconnect: false, refetchOnWindowFocus: false,
    } },
  }));
  useEffect(() => () => client.clear(), [client]);
  return (
    <QueryClientProvider client={client}>
      <Workspace synced={synced} onExpired={onExpired} />
    </QueryClientProvider>
  );
}
