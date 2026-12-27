import { useState } from "react";
import {
  ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleX, FolderGit2, MessageCircleQuestion,
  PackageCheck, Radio, Search, X, type LucideIcon,
} from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import type { TaskRouteSelection } from "../lib/taskRoute.ts";
import { useSnapshot, type Inbox, type InboxTask, type Project, type Task, type TaskList } from "./data.ts";
import { Failure, Loading } from "./Feedback.tsx";

type Navigate = (route: TaskRouteSelection) => void;
const states: Record<Task["derivedStatus"], [string, LucideIcon, string]> = {
  needs_attention: ["等待回复", MessageCircleQuestion, "text-warning-foreground bg-[var(--warning-soft)]"],
  checks_failed: ["检查失败", CircleX, "text-destructive bg-[var(--danger-soft)]"],
  review_concern: ["审查有疑问", CircleAlert, "text-warning-foreground bg-[var(--warning-soft)]"],
  ready_to_deliver: ["待交付", PackageCheck, "text-brand bg-brand-soft"],
  running: ["运行中", Radio, "text-success-foreground bg-[var(--success-soft)]"],
  idle: ["空闲", CircleDashed, "text-muted-foreground bg-surface"],
  closed: ["已关闭", CircleCheck, "text-muted-foreground bg-surface"],
};

function TaskRow({ task, project, go, inbox }: { task: Task; project: Project; go: Navigate; inbox?: boolean }) {
  const [label, Icon, tone] = states[task.derivedStatus];
  const date = new Date(task.updatedAt);
  const today = date.toDateString() === new Date().toDateString();
  return (
    <button className="remote-row" onClick={() => go({ projectId: project.id, taskId: task.id })}>
      <span className={"remote-icon " + tone}><Icon aria-hidden /></span>
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-lg font-medium [overflow-wrap:anywhere]">{task.title}</span>
        <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{label}</span>
          {inbox && <span className="truncate">·  {project.name}</span>}
          <time className="ml-auto shrink-0 tabular-nums" title={date.toLocaleString("zh-CN")}>
            {today ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) :
              date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}
          </time>
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
    </button>
  );
}

export function Overview({ projects, go }: { projects: Project[]; go: Navigate }) {
  const { data, error, stale } = useSnapshot<Inbox>("/api/hub/attention");
  function group(title: string, items: InboxTask[], empty: string) {
    return <>
      <h2 className="remote-section">{title}<span>{items.length}</span></h2>
      <div className="remote-group">
        {items.map(task => {
          const project = projects.find(p => p.id === task.projectId);
          return project && <TaskRow key={project.id + "/" + task.id} task={task} project={project} go={go} inbox />;
        })}
        {!items.length && <p className="p-4 text-sm text-muted-foreground">{empty}</p>}
      </div>
    </>;
  }
  return (
    <section className="remote-scroll bg-surface dark:bg-background">
      <div className="flex items-baseline justify-between gap-2">
        <h1 className="text-xl font-semibold">任务概览</h1>
        <span className="text-sm text-muted-foreground">
          {new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" })}
        </span>
      </div>
      {stale && <p role="status" className="text-warning">同步失败，显示上次记录。</p>}
      {error ? <Failure error={error} /> : !data ? <Loading /> : <>
        {group("待处理", data.tasks, "暂时没有需要你处理的任务。")}
        {group("运行中", data.running, "当前没有运行中的任务。")}
        {data.truncated && <p>只显示每组前 100 项。</p>}
      </>}
      <h2 className="remote-section">项目<span>{projects.length}</span></h2>
      <div className="remote-group">
        {projects.map(p => (
          <button key={p.id} onClick={() => go({ projectId: p.id, taskId: null })} className="remote-row">
            <span className="remote-icon bg-brand-soft text-brand"><FolderGit2 aria-hidden /></span>
            <span className="min-w-0 flex-1 truncate text-lg font-medium">{p.name}</span>
            <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
          </button>
        ))}
        {!projects.length && <p className="p-4 text-sm text-muted-foreground">暂无可访问的项目。</p>}
      </div>
    </section>
  );
}

export function ProjectTasks({ project, go }: { project: Project; go: Navigate }) {
  const [closed, setClosed] = useState(false);
  const [filter, setFilter] = useState("");
  const { data, error, stale } = useSnapshot<TaskList>(
    `/api/tasks?project=${encodeURIComponent(project.id)}&scope=${closed ? "closed" : "open"}`,
  );
  const query = filter.trim().toLowerCase();
  const matches = data?.items.filter(task => task.title.toLowerCase().includes(query)) ?? [];
  return (
    <section className="remote-scroll bg-surface dark:bg-background">
      <h1 className="text-xl font-semibold">项目任务</h1>
      <div className="my-3 flex items-center gap-2 rounded-xl bg-background px-3 text-muted-foreground dark:bg-surface focus-within:ring-2 focus-within:ring-ring">
        <Search aria-hidden className="size-4 shrink-0" />
        <input className="h-11 min-w-0 flex-1 bg-transparent text-lg text-foreground outline-none"
          aria-label="筛选任务" placeholder="筛选任务标题" value={filter} onChange={e => setFilter(e.target.value)} />
        {filter && <Button variant="ghost" size="icon-xl" className="-mr-3 size-11" aria-label="清除筛选"
          onClick={() => setFilter("")}><X /></Button>}
      </div>
      <div className="remote-segments mb-4" role="group" aria-label="任务范围">
        {[false, true].map(value => <Button key={String(value)} variant="ghost"
          aria-pressed={closed === value} onClick={() => setClosed(value)}>{value ? "已关闭" : "未关闭"}</Button>)}
      </div>
      {stale && <p role="status" className="text-warning">同步失败，显示上次记录。</p>}
      {error ? <Failure error={error} /> : !data ? <Loading /> : <>
        <div className="remote-group">
          {matches.map(task => <TaskRow key={task.id} task={task} project={project} go={go} />)}
          {!matches.length && <p role="status" className="p-4 text-center text-muted-foreground">
            {query ? "当前列表中没有匹配的任务。" : "这里还没有任务。"}
          </p>}
        </div>
        {data.truncated && <p className="mt-2 text-sm text-muted-foreground">仅显示和筛选前 100 项。</p>}
      </>}
    </section>
  );
}
