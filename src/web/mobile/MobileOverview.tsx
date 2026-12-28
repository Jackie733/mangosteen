import { useMemo } from "react";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  FolderGit2,
  Laptop,
  MessageCircleQuestion,
  MessageSquare,
  PackageCheck,
  Plus,
  Radio,
  type LucideIcon,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus } from "../../core/types.ts";
import type { HubProjectSummary, HubStateResponse } from "../api.ts";
import { collectInboxTasks, type InboxTaskItem } from "../lib/inbox.ts";
import { LOCAL_NODE_ID } from "../lib/nodeScope.ts";
import { makeTaskUnreadKey } from "../lib/taskStatusIndicator.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";

export const TASK_STATUS_META: Record<TaskDerivedStatus, [string, LucideIcon, string]> = {
  needs_attention: ["等待回复", MessageCircleQuestion, "text-warning-foreground bg-[var(--warning-soft)]"],
  checks_failed: ["检查失败", CircleX, "text-destructive bg-[var(--danger-soft)]"],
  review_concern: ["审查有疑问", CircleAlert, "text-warning-foreground bg-[var(--warning-soft)]"],
  ready_to_deliver: ["待交付", PackageCheck, "text-brand bg-brand-soft"],
  running: ["运行中", Radio, "text-success-foreground bg-[var(--success-soft)]"],
  idle: ["空闲", CircleDashed, "text-muted-foreground bg-surface"],
  closed: ["已关闭", CircleCheck, "text-muted-foreground bg-surface"],
};

export function formatMobileTime(at: number): string {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return today
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function InboxRow({
  item,
  unread,
  onSelect,
}: {
  item: InboxTaskItem;
  unread: boolean;
  onSelect: () => void;
}) {
  const [label, Icon, tone] = TASK_STATUS_META[item.derivedStatus];
  return (
    <button type="button" className="mobile-row" onClick={onSelect}>
      <span className={"mobile-icon " + tone}>
        <Icon aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-start gap-1.5">
          <span className="line-clamp-2 flex-1 text-base font-medium leading-snug [overflow-wrap:anywhere]">
            {item.task.title}
          </span>
          {unread && (
            <span
              aria-label="未读"
              className="mt-1.5 size-2 shrink-0 rounded-full bg-brand"
            />
          )}
        </span>
        <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">{label}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{item.projectName}</span>
          {item.nodeName && item.nodeId && item.nodeId !== LOCAL_NODE_ID && (
            <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[11px]">
              {item.nodeName}
            </span>
          )}
          <time
            className="ml-auto shrink-0 tabular-nums"
            title={new Date(item.task.updatedAt).toLocaleString("zh-CN")}
          >
            {formatMobileTime(item.task.updatedAt)}
          </time>
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

function ProjectRow({
  project,
  onSelect,
}: {
  project: HubProjectSummary;
  onSelect: () => void;
}) {
  return (
    <button type="button" className="mobile-row" onClick={onSelect}>
      <span className="mobile-icon bg-brand-soft text-brand">
        <FolderGit2 aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-base font-medium">{project.name}</span>
        <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span>{project.openCount} 个活跃</span>
          {project.attentionCount > 0 && (
            <span className="font-medium text-warning-foreground">
              {project.attentionCount} 待处理
            </span>
          )}
          {project.runningCount > 0 && (
            <span className="font-medium text-success-foreground">
              {project.runningCount} 运行中
            </span>
          )}
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

export function MobileOverview({
  hub,
  onOpenTask,
  onOpenProject,
  onNewTask,
}: {
  hub: HubStateResponse;
  onOpenTask: (projectId: string, taskId: string) => void;
  onOpenProject: (projectId: string) => void;
  onNewTask: (projectId?: string | null) => void;
}) {
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const taskUnread = useUiStore((s) => s.taskUnread);

  const inbox = useMemo(
    () => collectInboxTasks(hub, activeRuns, pendingElicitations),
    [hub, activeRuns, pendingElicitations],
  );

  const sortedProjects = useMemo(() => {
    return [...hub.projects].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
  }, [hub.projects]);

  const nodeGroups = useMemo(() => {
    const remoteNodes = (hub.nodes ?? []).filter((n) => n.id !== LOCAL_NODE_ID);
    const hasRemoteProjects = sortedProjects.some((p) => p.nodeId && p.nodeId !== LOCAL_NODE_ID);
    if (remoteNodes.length === 0 && !hasRemoteProjects) return null;

    const groups: Array<{
      id: string;
      name: string;
      online: boolean;
      projects: HubProjectSummary[];
    }> = [];

    const localProjects = sortedProjects.filter((p) => !p.nodeId || p.nodeId === LOCAL_NODE_ID);
    groups.push({ id: LOCAL_NODE_ID, name: "本机", online: true, projects: localProjects });

    for (const node of remoteNodes) {
      groups.push({
        id: node.id,
        name: node.name || node.id,
        online: node.online,
        projects: sortedProjects.filter((p) => p.nodeId === node.id),
      });
    }
    return groups.filter((g) => g.projects.length > 0 || g.id === LOCAL_NODE_ID);
  }, [hub.nodes, sortedProjects]);

  const general = hub.generalWorkspace;
  const defaultNewProjectId = hub.activeProjectId ?? sortedProjects[0]?.id ?? general?.id ?? null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <section className="mobile-scroll pb-24" data-testid="mobile-overview">
        <div className="flex items-baseline justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight">收件箱</h1>
          <span className="text-xs text-muted-foreground">
            {new Date().toLocaleDateString("zh-CN", {
              month: "long",
              day: "numeric",
              weekday: "short",
            })}
          </span>
        </div>

        <h2 className="mobile-section">
          待处理<span>{inbox.attention.length}</span>
        </h2>
        <div className="mobile-group" data-testid="mobile-inbox-attention">
          {inbox.attention.map((item) => (
            <InboxRow
              key={`${item.projectId}/${item.task.id}`}
              item={item}
              unread={Boolean(taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)])}
              onSelect={() => onOpenTask(item.projectId, item.task.id)}
            />
          ))}
          {inbox.attention.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">暂时没有需要你处理的任务。</p>
          )}
        </div>

        <h2 className="mobile-section">
          运行中<span>{inbox.running.length}</span>
        </h2>
        <div className="mobile-group" data-testid="mobile-inbox-running">
          {inbox.running.map((item) => (
            <InboxRow
              key={`${item.projectId}/${item.task.id}`}
              item={item}
              unread={Boolean(taskUnread.unread[makeTaskUnreadKey(item.projectId, item.task.id)])}
              onSelect={() => onOpenTask(item.projectId, item.task.id)}
            />
          ))}
          {inbox.running.length === 0 && (
            <p className="p-4 text-sm text-muted-foreground">当前没有运行中的任务。</p>
          )}
        </div>

        {general && (
          <>
            <h2 className="mobile-section">通用会话</h2>
            <div className="mobile-group">
              <button
                type="button"
                className="mobile-row"
                data-testid="mobile-general-row"
                onClick={() => onOpenProject(general.id ?? GENERAL_WORKSPACE_ID)}
              >
                <span className="mobile-icon bg-surface text-foreground">
                  <MessageSquare aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-medium">
                    {general.name || "通用会话"}
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    <span>{general.openCount} 个活跃</span>
                    {general.attentionCount > 0 && (
                      <span className="font-medium text-warning-foreground">
                        {general.attentionCount} 待处理
                      </span>
                    )}
                    {general.runningCount > 0 && (
                      <span className="font-medium text-success-foreground">
                        {general.runningCount} 运行中
                      </span>
                    )}
                  </span>
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/70" />
              </button>
            </div>
          </>
        )}

        {nodeGroups ? (
          nodeGroups.map((group) => (
            <div key={group.id}>
              <h2 className="mobile-section">
                <Laptop className="size-4 text-muted-foreground" aria-hidden />
                {group.name}
                <span>{group.projects.length}</span>
                {group.id !== LOCAL_NODE_ID && (
                  <span
                    className={
                      "ml-auto rounded-full px-2 py-0.5 text-[11px] font-medium " +
                      (group.online
                        ? "bg-[var(--success-soft)] text-success-foreground"
                        : "bg-surface text-muted-foreground")
                    }
                  >
                    {group.online ? "在线" : "离线"}
                  </span>
                )}
              </h2>
              <div className="mobile-group">
                {group.projects.map((p) => (
                  <ProjectRow key={p.id} project={p} onSelect={() => onOpenProject(p.id)} />
                ))}
                {group.projects.length === 0 && (
                  <p className="p-4 text-sm text-muted-foreground">暂无项目</p>
                )}
              </div>
            </div>
          ))
        ) : (
          <>
            <h2 className="mobile-section">
              项目<span>{sortedProjects.length}</span>
            </h2>
            <div className="mobile-group" data-testid="mobile-projects">
              {sortedProjects.map((p) => (
                <ProjectRow key={p.id} project={p} onSelect={() => onOpenProject(p.id)} />
              ))}
              {sortedProjects.length === 0 && (
                <p className="p-4 text-sm text-muted-foreground">暂无已注册的项目。</p>
              )}
            </div>
          </>
        )}
      </section>

      <div className="pointer-events-none fixed inset-x-0 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-20 mx-auto flex max-w-[44rem] justify-end px-4">
        <button
          type="button"
          data-testid="mobile-fab-new-task"
          aria-label="新建任务"
          onClick={() => onNewTask(defaultNewProjectId)}
          className="mobile-primary pointer-events-auto inline-flex h-12 items-center gap-2 rounded-full px-5 text-sm font-medium shadow-lg active:scale-[0.98]"
        >
          <Plus className="size-4" aria-hidden />
          新建任务
        </button>
      </div>
    </div>
  );
}
