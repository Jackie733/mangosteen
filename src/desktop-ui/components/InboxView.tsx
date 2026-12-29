import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  GitBranch,
  Inbox,
  Laptop,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Server,
  SquarePen,
  X,
} from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../web/components/ui/empty.tsx";
import { Input } from "../../web/components/ui/input.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../web/components/ui/segmented-control.tsx";
import {
  connectionStatusMeta,
  extractQuickElicitationChoices,
  formatDateTime,
  formatRelativeTime,
  makeElicitationKey,
  makeTaskIdentityKey,
  taskStatusMeta,
  type MergedOnlineWorkspaceInbox,
  type StatusTone,
} from "../logic.ts";
import type {
  DeeplinkNotice,
  HubProfileView,
  WorkspaceElicitationItem,
  WorkspaceInboxTaskItem,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { StatusBadge, StatusDot } from "./StatusPill.tsx";

export type InboxFilterMode = "all" | "attention" | "running";

export interface WorkspaceBannerState {
  text: string;
  tone: StatusTone;
  actionLabel?: string;
  onAction?: () => void;
}

export interface InboxViewProps {
  sources: WorkspaceSourceSnapshot[];
  unjoinedProfiles: HubProfileView[];
  mergedInbox: MergedOnlineWorkspaceInbox;
  filter: InboxFilterMode;
  onFilterChange: (next: InboxFilterMode) => void;
  deeplinkNotice: DeeplinkNotice | null;
  banner: WorkspaceBannerState | null;
  inFlightElicits: ReadonlySet<string>;
  onDismissDeeplink: () => void;
  onDismissBanner: () => void;
  onOpenTask: (target: {
    profileId: string;
    runtimeId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  }) => void;
  onAnswerElicitation: (
    item: WorkspaceElicitationItem,
    action: "accept" | "decline",
    content: Record<string, unknown> | null,
  ) => void;
  onRefreshAll: () => void;
  onOpenSettingsConnections: () => void;
  onOpenAddDevice: () => void;
  onNewTask: () => void;
}

function InboxTaskRow({
  item,
  elicitations,
  inFlightElicits,
  onOpen,
  onAnswerElicitation,
}: {
  item: WorkspaceInboxTaskItem;
  elicitations: WorkspaceElicitationItem[];
  inFlightElicits: ReadonlySet<string>;
  onOpen: () => void;
  onAnswerElicitation: (
    el: WorkspaceElicitationItem,
    action: "accept" | "decline",
    content: Record<string, unknown> | null,
  ) => void;
}) {
  const meta = taskStatusMeta(item.derivedStatus);
  const stats = item.task?.diffStats;
  const hasStats = Boolean(stats && ((stats.additions ?? 0) > 0 || (stats.deletions ?? 0) > 0));
  const activeElicitation = elicitations[0] ?? null;
  const elicitKey = activeElicitation ? makeElicitationKey(activeElicitation) : "";
  const isBusy = Boolean(elicitKey && inFlightElicits.has(elicitKey));
  const quick = activeElicitation ? extractQuickElicitationChoices(activeElicitation) : null;
  const showStatusBadge = Boolean(activeElicitation) || meta.tone !== "muted";

  return (
    <div
      data-testid={`inbox-row-${item.profileId}-${item.taskId}`}
      className="group transition-colors"
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
      >
        <StatusDot tone={activeElicitation ? "warn" : meta.tone} className="size-2" />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
            {showStatusBadge && (
              <StatusBadge tone={activeElicitation ? "warn" : meta.tone}>
                {activeElicitation
                  ? `等待确认${elicitations.length > 1 ? ` · ${elicitations.length}` : ""}`
                  : meta.label}
              </StatusBadge>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 text-[11px] font-medium text-foreground/80">
              <Laptop aria-hidden="true" className="size-2.5 text-muted-foreground" />
              <span>{item.profileName}</span>
            </span>
            <span className="inline-flex items-center gap-1 truncate">
              {item.isGeneral && <MessageSquare aria-hidden="true" className="size-3 shrink-0" />}
              <span>{item.isGeneral ? "通用对话" : item.projectName}</span>
            </span>
            {item.task?.branch && !item.isGeneral && (
              <span className="hidden items-center gap-1 font-mono text-[11px] sm:inline-flex">
                <GitBranch aria-hidden="true" className="size-3 shrink-0" />
                <span className="max-w-[180px] truncate">{item.task.branch}</span>
              </span>
            )}
            {item.attentionReason && (
              <span className="truncate text-[var(--text-tertiary)]">· {item.attentionReason}</span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {hasStats && stats && (
            <span className="hidden items-center gap-1.5 font-mono text-xs tabular-nums md:inline-flex">
              {(stats.additions ?? 0) > 0 && (
                <span className="text-[var(--status-success-text)]">+{stats.additions}</span>
              )}
              {(stats.deletions ?? 0) > 0 && (
                <span className="text-[var(--status-danger-text)]">−{stats.deletions}</span>
              )}
            </span>
          )}
          <time
            className="text-xs tabular-nums text-[var(--text-tertiary)]"
            title={formatDateTime(item.updatedAt)}
          >
            {formatRelativeTime(item.updatedAt)}
          </time>
          <ChevronRight
            aria-hidden="true"
            className="size-4 text-muted-foreground/45 transition-transform group-hover:translate-x-0.5 group-hover:text-muted-foreground"
          />
        </div>
      </button>

      {activeElicitation && (
        <div
          data-testid={`inbox-elicitation-${activeElicitation.elicitationId}`}
          className="flex flex-col gap-2.5 border-t border-border/60 bg-[var(--surface-sunken)]/70 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground/90">
            {activeElicitation.message || "AI 正在等待你的确认"}
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {quick?.simple && quick.kind === "confirm" && (
              <>
                <Button
                  size="xs"
                  variant="default"
                  disabled={isBusy}
                  data-testid={`elicit-accept-${activeElicitation.elicitationId}`}
                  onClick={() => onAnswerElicitation(activeElicitation, "accept", {})}
                >
                  批准
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={isBusy}
                  data-testid={`elicit-decline-${activeElicitation.elicitationId}`}
                  onClick={() => onAnswerElicitation(activeElicitation, "decline", null)}
                >
                  拒绝
                </Button>
              </>
            )}
            {quick?.simple && quick.kind === "boolean" && (
              <>
                <Button
                  size="xs"
                  variant="default"
                  disabled={isBusy}
                  onClick={() =>
                    onAnswerElicitation(activeElicitation, "accept", { [quick.key]: true })
                  }
                >
                  是
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() =>
                    onAnswerElicitation(activeElicitation, "accept", { [quick.key]: false })
                  }
                >
                  否
                </Button>
              </>
            )}
            {quick?.simple &&
              quick.kind === "enum" &&
              quick.options.map((opt, idx) => (
                <Button
                  key={opt}
                  size="xs"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() =>
                    onAnswerElicitation(activeElicitation, "accept", { [quick.key]: opt })
                  }
                >
                  {quick.labels[idx] ?? opt}
                </Button>
              ))}
            <Button size="xs" variant="ghost" onClick={onOpen}>
              {quick?.simple ? "详情" : "打开答复"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function InboxView({
  sources,
  unjoinedProfiles,
  mergedInbox,
  filter,
  onFilterChange,
  deeplinkNotice,
  banner,
  inFlightElicits,
  onDismissDeeplink,
  onDismissBanner,
  onOpenTask,
  onAnswerElicitation,
  onRefreshAll,
  onOpenSettingsConnections,
  onOpenAddDevice,
  onNewTask,
}: InboxViewProps) {
  const [search, setSearch] = useState("");

  const onlineSources = useMemo(
    () => sources.filter((s) => s.status === "online" && !s.stale),
    [sources],
  );
  const connectingSources = useMemo(
    () => sources.filter((s) => s.status === "connecting"),
    [sources],
  );
  const unreachableSources = useMemo(
    () => sources.filter((s) => (s.status !== "online" || s.stale) && s.status !== "connecting"),
    [sources],
  );

  const query = search.trim().toLowerCase();
  const matchesQuery = (item: WorkspaceInboxTaskItem): boolean => {
    if (!query) return true;
    return (
      item.title.toLowerCase().includes(query) ||
      item.projectName.toLowerCase().includes(query) ||
      item.projectId.toLowerCase().includes(query) ||
      item.profileName.toLowerCase().includes(query) ||
      item.taskId.toLowerCase().includes(query)
    );
  };

  const visibleAttention =
    filter === "running" ? [] : mergedInbox.attention.filter(matchesQuery);
  const visibleRunning =
    filter === "attention" ? [] : mergedInbox.running.filter(matchesQuery);
  const visibleOther =
    filter === "all" ? mergedInbox.other.filter(matchesQuery) : [];

  const visibleCount = visibleAttention.length + visibleRunning.length + visibleOther.length;

  // MAX-1 quiet conditional bar below the 48px Quiet Header
  const conditionalBar = (() => {
    if (deeplinkNotice) {
      return (
        <Alert
          variant={deeplinkNotice.kind === "identity_mismatch" ? "error" : "warning"}
          data-testid="inbox-deeplink-bar"
          className="rounded-none border-x-0 border-t-0"
        >
          <AlertTriangle aria-hidden="true" />
          <AlertTitle className="text-xs">{deeplinkNotice.message}</AlertTitle>
          {deeplinkNotice.candidates.length > 0 && (
            <AlertDescription className="flex-row flex-wrap gap-1.5">
              {deeplinkNotice.candidates.map((c) => (
                <Button
                  key={`${c.profileId}:${c.projectId}:${c.taskId ?? ""}`}
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onDismissDeeplink();
                    onOpenTask({
                      profileId: c.profileId,
                      runtimeId: c.runtimeId,
                      projectId: c.projectId,
                      taskId: c.taskId ?? null,
                    });
                  }}
                >
                  在 {c.profileName} 打开 {c.projectId === "__general__" ? "通用对话" : c.projectId}
                </Button>
              ))}
            </AlertDescription>
          )}
          <AlertAction>
            {deeplinkNotice.kind === "identity_mismatch" && (
              <Button size="xs" variant="destructive-outline" onClick={onOpenSettingsConnections}>
                去重新绑定
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="关闭提示"
              onClick={onDismissDeeplink}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      );
    }

    if (banner) {
      const variant =
        banner.tone === "err"
          ? "error"
          : banner.tone === "warn"
            ? "warning"
            : banner.tone === "ok"
              ? "success"
              : "info";
      return (
        <Alert
          variant={variant}
          data-testid="inbox-feedback-bar"
          className="rounded-none border-x-0 border-t-0"
        >
          <AlertTitle className="text-xs">{banner.text}</AlertTitle>
          <AlertAction>
            {banner.actionLabel && banner.onAction && (
              <Button size="xs" variant="outline" onClick={banner.onAction}>
                {banner.actionLabel}
              </Button>
            )}
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={onDismissBanner}>
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      );
    }

    if (onlineSources.length > 0 && unreachableSources.length > 0) {
      const summary = unreachableSources
        .map((s) => `${s.name}（${connectionStatusMeta(s.status).label}）`)
        .join("、");
      return (
        <div
          data-testid="inbox-unreachable-bar"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-[var(--status-warning-soft)] px-4 py-1.5 text-xs text-[var(--status-warning-text)]"
        >
          <span className="min-w-0 truncate">
            {unreachableSources.length} 台设备不可达：{summary}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={onRefreshAll}>
              重试
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-testid="inbox-unreachable-settings-btn"
              onClick={onOpenSettingsConnections}
            >
              设备与连接
            </Button>
          </div>
        </div>
      );
    }

    return null;
  })();

  return (
    <div
      data-testid="inbox-view"
      aria-label="全部任务"
      className="flex h-full min-h-0 flex-col bg-[var(--surface-paper)]"
    >
      {/* 48px Quiet Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1
            data-testid="all-tasks-heading"
            className="text-sm font-semibold tracking-tight text-foreground"
          >
            全部任务
          </h1>
          {sources.length > 0 && (
            <span
              data-testid="all-tasks-summary"
              className="hidden text-xs tabular-nums text-muted-foreground sm:inline"
            >
              共 {mergedInbox.totalCount} 项 · {mergedInbox.attentionCount} 待处理 ·{" "}
              {mergedInbox.runningCount} 运行中
            </span>
          )}
        </div>

        {sources.length > 0 && (
          <div className="flex shrink-0 items-center gap-2">
            <SegmentedControl size="sm" aria-label="全部任务筛选">
              <SegmentedControlItem
                data-testid="inbox-filter-all"
                data-checked={filter === "all" ? "" : undefined}
                onClick={() => onFilterChange("all")}
              >
                全部
              </SegmentedControlItem>
              <SegmentedControlItem
                data-testid="inbox-filter-attention"
                data-checked={filter === "attention" ? "" : undefined}
                onClick={() => onFilterChange("attention")}
              >
                待处理
              </SegmentedControlItem>
              <SegmentedControlItem
                data-testid="inbox-filter-running"
                data-checked={filter === "running" ? "" : undefined}
                onClick={() => onFilterChange("running")}
              >
                运行中
              </SegmentedControlItem>
            </SegmentedControl>

            <div className="relative hidden w-44 md:block">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                size="sm"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索任务或项目…"
                aria-label="搜索任务或项目"
                data-testid="inbox-search-input"
                className="[&_input]:pl-7"
              />
            </div>
          </div>
        )}
      </header>

      {/* MAX-1 Conditional Bar */}
      {conditionalBar}

      {/* Scrollable Body */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-4xl px-6 py-5">
          {sources.length === 0 ? (
            <Empty className="py-16" data-testid="inbox-empty-no-devices">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Server aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>尚未添加设备</EmptyTitle>
                <EmptyDescription>
                  将本机 WSL2、远程 SSH 主机或已有 Mangosteen 服务加入工作空间，即可统一查看所有任务与审批。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-row justify-center gap-2">
                <Button size="sm" variant="default" onClick={onOpenAddDevice}>
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加设备</span>
                </Button>
                {unjoinedProfiles.length > 0 && (
                  <Button size="sm" variant="outline" onClick={onOpenSettingsConnections}>
                    查看 {unjoinedProfiles.length} 个已有配置
                  </Button>
                )}
              </EmptyContent>
            </Empty>
          ) : onlineSources.length === 0 ? (
            <Empty className="py-16" data-testid="inbox-empty-unreachable">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <AlertTriangle aria-hidden="true" className="text-[var(--status-warning-text)]" />
                </EmptyMedia>
                <EmptyTitle>
                  {connectingSources.length === sources.length ? "正在连接工作空间设备…" : "设备不可达"}
                </EmptyTitle>
                <EmptyDescription>
                  {connectingSources.length === sources.length
                    ? "各设备正在并发恢复直连，任意设备上线后立即展示其任务。"
                    : sources
                        .map(
                          (s) =>
                            `${s.name}（${connectionStatusMeta(s.status).label}${s.error ? `: ${s.error}` : ""}）`,
                        )
                        .join("；")}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-row justify-center gap-2">
                <Button size="sm" variant="default" onClick={onRefreshAll}>
                  <RefreshCw aria-hidden="true" className="size-3.5" />
                  <span>重试连接</span>
                </Button>
                <Button size="sm" variant="outline" onClick={onOpenSettingsConnections}>
                  设备与连接
                </Button>
              </EmptyContent>
            </Empty>
          ) : visibleCount === 0 ? (
            <Empty className="py-16" data-testid="inbox-empty-clear">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  {filter === "all" && !query ? (
                    <CheckCircle2 aria-hidden="true" className="text-[var(--status-success-text)]" />
                  ) : (
                    <Inbox aria-hidden="true" />
                  )}
                </EmptyMedia>
                <EmptyTitle>
                  {filter === "all" && !query ? "暂无进行中的任务" : "当前筛选下没有匹配任务"}
                </EmptyTitle>
                <EmptyDescription>
                  {filter === "all" && !query
                    ? "所有在线设备当前均无打开的任务或会话，随时新建一个任务开始协作。"
                    : "尝试清除筛选或搜索条件，或直接新建任务。"}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-row justify-center gap-2">
                {(filter !== "all" || query) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onFilterChange("all");
                      setSearch("");
                    }}
                  >
                    清除筛选
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={onNewTask}>
                  <SquarePen aria-hidden="true" className="size-3.5 text-brand" />
                  <span>新建任务</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <div className="space-y-6">
              {visibleAttention.length > 0 && (
                <section aria-label="待处理任务" data-testid="all-tasks-section-attention">
                  <div className="mb-2 flex items-center justify-between px-1">
                    <h2 className="text-xs font-medium text-muted-foreground">
                      待处理（{visibleAttention.length}）
                    </h2>
                  </div>
                  <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                    {visibleAttention.map((item) => {
                      const taskKey = makeTaskIdentityKey(item);
                      const taskElicits = mergedInbox.elicitationsByTask.get(taskKey) ?? [];
                      return (
                        <InboxTaskRow
                          key={taskKey}
                          item={item}
                          elicitations={taskElicits}
                          inFlightElicits={inFlightElicits}
                          onOpen={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: item.projectId,
                              taskId: item.taskId,
                            })
                          }
                          onAnswerElicitation={onAnswerElicitation}
                        />
                      );
                    })}
                  </div>
                </section>
              )}

              {visibleRunning.length > 0 && (
                <section aria-label="运行中任务" data-testid="all-tasks-section-running">
                  <div className="mb-2 flex items-center justify-between px-1">
                    <h2 className="text-xs font-medium text-muted-foreground">
                      运行中（{visibleRunning.length}）
                    </h2>
                  </div>
                  <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                    {visibleRunning.map((item) => {
                      const taskKey = makeTaskIdentityKey(item);
                      const taskElicits = mergedInbox.elicitationsByTask.get(taskKey) ?? [];
                      return (
                        <InboxTaskRow
                          key={taskKey}
                          item={item}
                          elicitations={taskElicits}
                          inFlightElicits={inFlightElicits}
                          onOpen={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: item.projectId,
                              taskId: item.taskId,
                            })
                          }
                          onAnswerElicitation={onAnswerElicitation}
                        />
                      );
                    })}
                  </div>
                </section>
              )}

              {visibleOther.length > 0 && (
                <section aria-label="其他任务与对话" data-testid="all-tasks-section-other">
                  <div className="mb-2 flex items-center justify-between px-1">
                    <h2 className="text-xs font-medium text-muted-foreground">
                      其他会话（{visibleOther.length}）
                    </h2>
                  </div>
                  <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                    {visibleOther.map((item) => {
                      const taskKey = makeTaskIdentityKey(item);
                      const taskElicits = mergedInbox.elicitationsByTask.get(taskKey) ?? [];
                      return (
                        <InboxTaskRow
                          key={taskKey}
                          item={item}
                          elicitations={taskElicits}
                          inFlightElicits={inFlightElicits}
                          onOpen={() =>
                            onOpenTask({
                              profileId: item.profileId,
                              runtimeId: item.runtimeId,
                              projectId: item.projectId,
                              taskId: item.taskId,
                            })
                          }
                          onAnswerElicitation={onAnswerElicitation}
                        />
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
