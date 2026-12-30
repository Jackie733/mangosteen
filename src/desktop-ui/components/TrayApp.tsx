import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Laptop, RefreshCw, Server, Settings2, Zap } from "lucide-react";
import { BrandMark } from "../../web/components/BrandMark.tsx";
import { Alert, AlertAction, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Badge } from "../../web/components/ui/badge.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { cn } from "../../web/lib/utils.ts";
import { useDesktopTheme } from "../hooks/useDesktopTheme.ts";
import { desktopIpc, hasTauriIpc, listenTauri } from "../ipc.ts";
import {
  compareWorkspaceInboxItems,
  connectionStatusMeta,
  extractQuickElicitationChoices,
  formatAnswerOutcome,
  formatRelativeTime,
  makeElicitationKey,
  makeTaskIdentityKey,
  taskStatusMeta,
  type StatusTone,
} from "../logic.ts";
import type {
  TraySnapshot,
  WorkspaceElicitationItem,
  WorkspaceInboxTaskItem,
} from "../types.ts";
import { StatusBadge } from "./StatusPill.tsx";

interface TrayBanner {
  text: string;
  tone: StatusTone;
  actionLabel?: string;
  onAction?: () => void;
}

export function TrayApp() {
  useDesktopTheme();

  const [snapshot, setSnapshot] = useState<TraySnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [banner, setBanner] = useState<TrayBanner | null>(null);
  const [inFlightElicits, setInFlightElicits] = useState<Set<string>>(() => new Set());

  const refreshInFlightRef = useRef(false);
  const refreshPendingRef = useRef(false);
  const bannerStickyUntilRef = useRef(0);

  const showBanner = useCallback((next: TrayBanner | null, stickyMs = 0) => {
    setBanner(next);
    bannerStickyUntilRef.current = next && stickyMs > 0 ? Date.now() + stickyMs : 0;
  }, []);

  const refresh = useCallback(async (options?: { keepStatus?: boolean }) => {
    if (!hasTauriIpc()) return;
    if (refreshInFlightRef.current) {
      refreshPendingRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    if (!options?.keepStatus && Date.now() >= bannerStickyUntilRef.current) {
      setBanner(null);
    }
    try {
      const snap = await desktopIpc.traySnapshot();
      setSnapshot(snap);
    } catch (err) {
      setBanner({ text: String(err), tone: "err" });
    } finally {
      refreshInFlightRef.current = false;
      if (refreshPendingRef.current) {
        refreshPendingRef.current = false;
        void refresh({ keepStatus: true });
      }
    }
  }, []);

  const manualRefresh = useCallback(async () => {
    if (!hasTauriIpc()) return;
    setRefreshing(true);
    try {
      await desktopIpc.refreshWorkspace(null).catch(() => {});
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const openOverview = useCallback(async () => {
    if (!hasTauriIpc()) return;
    await desktopIpc.hideTrayPopover().catch(() => {});
    try {
      await desktopIpc.openOverview();
    } catch {
      await desktopIpc.openWorkspace({ route: "/" }).catch(() => {});
    }
  }, []);

  const focusTask = useCallback(
    async (target: {
      profileId?: string | null;
      runtimeId?: string | null;
      projectId?: string | null;
      taskId?: string | null;
      id?: string | null;
    }) => {
      if (!hasTauriIpc()) return;
      try {
        await desktopIpc.focusTask({
          profileId: target.profileId ?? null,
          runtimeId: target.runtimeId ?? null,
          projectId: target.projectId ?? null,
          taskId: target.taskId ?? target.id ?? null,
        });
      } catch (err) {
        showBanner({ text: String(err), tone: "err" }, 5000);
      }
    },
    [showBanner],
  );

  const answerElicitation = useCallback(
    async (
      item: WorkspaceElicitationItem,
      action: "accept" | "decline",
      content: Record<string, unknown> | null,
    ) => {
      if (!hasTauriIpc()) return;
      const key = makeElicitationKey(item);
      if (inFlightElicits.has(key)) return;
      setInFlightElicits((prev) => new Set(prev).add(key));
      try {
        const res = await desktopIpc.answerElicitation({
          profileId: item.profileId,
          runtimeId: item.runtimeId ?? null,
          generation: item.generation ?? null,
          projectId: item.projectId ?? null,
          taskId: item.taskId ?? null,
          runId: item.runId,
          elicitationId: item.elicitationId,
          action,
          content,
        });
        const outcome = formatAnswerOutcome(res, null);
        if (outcome.kind === "timeout") {
          showBanner(
            {
              text: outcome.bannerText,
              tone: "warn",
              actionLabel: "立即刷新",
              onAction: () => void manualRefresh(),
            },
            12000,
          );
        } else {
          showBanner({ text: outcome.bannerText, tone: outcome.tone }, 4500);
          await refresh({ keepStatus: true });
        }
      } catch (err) {
        const outcome = formatAnswerOutcome(null, err);
        if (outcome.kind === "timeout") {
          showBanner(
            {
              text: outcome.bannerText,
              tone: "warn",
              actionLabel: "立即刷新",
              onAction: () => void manualRefresh(),
            },
            12000,
          );
        } else {
          showBanner({ text: outcome.bannerText, tone: outcome.tone }, 5000);
          if (outcome.kind === "conflict") await refresh({ keepStatus: true });
        }
      } finally {
        setInFlightElicits((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [inFlightElicits, manualRefresh, refresh, showBanner],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void desktopIpc.hideTrayPopover().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const unsubs = [
      listenTauri("desktop:tray-opened", () => {
        void refresh();
      }),
      listenTauri("desktop:workspace-changed", () => {
        void refresh({ keepStatus: true });
      }),
    ];

    void refresh();

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      for (const unsub of unsubs) unsub();
    };
  }, [refresh]);

  const sources = snapshot?.sources ?? [];
  const total = Number(snapshot?.totalSourceCount ?? sources.length);
  const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
  const online = Number(snapshot?.onlineSourceCount ?? onlineSources.length);
  const unreachableSources = sources.filter((s) => s.status !== "online" || s.stale);

  // Strictly online-only & deduplicated items; badge count is owned exclusively by Rust watchers.
  const onlineIds = new Set(onlineSources.map((s) => s.profileId));
  const elicitations: WorkspaceElicitationItem[] = [];
  const seenElicits = new Set<string>();
  for (const el of snapshot?.elicitations ?? []) {
    if (sources.length > 0 && el.profileId && !onlineIds.has(el.profileId)) continue;
    const key = makeElicitationKey(el);
    if (seenElicits.has(key)) continue;
    seenElicits.add(key);
    elicitations.push(el);
  }

  const tasks: WorkspaceInboxTaskItem[] = [];
  const seenTasks = new Set<string>();
  (snapshot?.tasks ?? []).forEach((t, idx) => {
    if (sources.length > 0 && t.profileId && !onlineIds.has(t.profileId)) return;
    const normalized: WorkspaceInboxTaskItem = {
      ...t,
      taskId: t.taskId || t.id || "",
      _sourceOrder: idx,
    };
    const key = makeTaskIdentityKey(normalized);
    if (seenTasks.has(key)) return;
    seenTasks.add(key);
    tasks.push(normalized);
  });
  tasks.sort(compareWorkspaceInboxItems);

  const headerDotTone: StatusTone =
    total === 0 ? "muted" : online === total ? "ok" : online > 0 ? "warn" : "err";
  const emptyKind: "no_devices" | "unreachable" | "clear" | null =
    total === 0 && !snapshot?.connected
      ? "no_devices"
      : !snapshot?.connected || (total > 0 && online === 0)
        ? "unreachable"
        : tasks.length === 0 && elicitations.length === 0
          ? "clear"
          : null;

  return (
    <div
      data-testid="tray-shell"
      className="flex h-dvh w-screen flex-col overflow-hidden border border-border bg-[var(--surface-floating)] text-foreground"
    >
      {/* Header */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <BrandMark className="size-4 shrink-0" />
          <span className="truncate text-xs font-semibold tracking-tight text-foreground">
            {total > 1 ? "工作空间" : snapshot?.hubName || "工作空间"}
          </span>
          {total > 0 && (
            <StatusBadge tone={headerDotTone} data-testid="tray-online-badge">
              {online}/{total} 在线
            </StatusBadge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="icon-xs"
            variant="ghost"
            title="刷新"
            aria-label="刷新"
            disabled={refreshing}
            data-testid="tray-refresh-btn"
            onClick={() => void manualRefresh()}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
          <Button
            size="xs"
            variant="outline"
            data-testid="tray-quickbar-btn"
            onClick={() => void desktopIpc.openQuickbar().catch(() => {})}
          >
            <Zap aria-hidden="true" className="size-3 text-brand" />
            <span>快速派发</span>
          </Button>
        </div>
      </header>

      {/* Transient feedback banner */}
      {banner && (
        <div className="shrink-0 px-2.5 pt-2">
          <Alert
            variant={
              banner.tone === "err"
                ? "error"
                : banner.tone === "warn"
                  ? "warning"
                  : banner.tone === "ok"
                    ? "success"
                    : "info"
            }
            data-testid="tray-status-banner"
          >
            <AlertTitle className="text-xs">{banner.text}</AlertTitle>
            {banner.actionLabel && banner.onAction && (
              <AlertAction>
                <Button size="xs" variant="outline" onClick={banner.onAction}>
                  {banner.actionLabel}
                </Button>
              </AlertAction>
            )}
          </Alert>
        </div>
      )}

      {/* Partial unreachable warning strip */}
      {online > 0 && unreachableSources.length > 0 && (
        <div
          data-testid="tray-unreachable-strip"
          className="mx-2.5 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-border bg-[var(--status-warning-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-warning-text)]"
        >
          <span className="min-w-0 truncate">
            不可达：
            {unreachableSources
              .map((s) => `${s.name}（${connectionStatusMeta(s.status).label}）`)
              .join("、")}
          </span>
          <Button size="xs" variant="ghost" onClick={() => void openOverview()}>
            查看
          </Button>
        </div>
      )}

      {/* Scrollable Body */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-3 p-2.5">
          {emptyKind === "no_devices" && (
            <div
              data-testid="tray-empty-no-devices"
              className="flex flex-col items-center gap-2 rounded-xl border border-border bg-[var(--surface-paper)] px-4 py-8 text-center"
            >
              <Server aria-hidden="true" className="size-5 text-muted-foreground" />
              <div className="text-xs font-semibold text-foreground">尚未加入设备</div>
              <p className="text-[11px] text-muted-foreground">
                前往工作空间连接本机 WSL、SSH 设备或已有服务。
              </p>
              <Button size="xs" variant="default" onClick={() => void openOverview()}>
                打开工作空间
              </Button>
            </div>
          )}

          {emptyKind === "unreachable" && (
            <div
              data-testid="tray-empty-unreachable"
              className="flex flex-col items-center gap-2 rounded-xl border border-destructive/30 bg-[var(--status-danger-soft)] px-4 py-7 text-center"
            >
              <AlertTriangle aria-hidden="true" className="size-5 text-[var(--status-danger-text)]" />
              <div className="text-xs font-semibold text-foreground">设备不可达</div>
              <p className="text-[11px] text-muted-foreground">
                {snapshot?.error ||
                  unreachableSources
                    .map((s) => `${s.name}（${connectionStatusMeta(s.status).label}）`)
                    .join("；") ||
                  "已加入设备当前均离线，请打开工作空间查看。"}
              </p>
              <div className="flex items-center gap-1.5 pt-1">
                <Button size="xs" variant="outline" onClick={() => void manualRefresh()}>
                  重试连接
                </Button>
                <Button size="xs" variant="default" onClick={() => void openOverview()}>
                  查看设备
                </Button>
              </div>
            </div>
          )}

          {emptyKind === "clear" && (
            <div
              data-testid="tray-empty-clear"
              className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-[var(--surface-paper)] px-4 py-8 text-center"
            >
              <CheckCircle2 aria-hidden="true" className="size-5 text-[var(--status-success-text)]" />
              <div className="text-xs font-semibold text-foreground">无待处理项</div>
              <p className="text-[11px] text-muted-foreground">
                所有在线设备当前暂无待处理或运行中任务。
              </p>
            </div>
          )}

          {/* Pending Elicitations */}
          {emptyKind === null && elicitations.length > 0 && (
            <section aria-label="待确认提问" className="space-y-1.5">
              <div className="px-1 text-[11px] font-medium text-muted-foreground">
                待确认（{elicitations.length}）
              </div>
              <div className="space-y-1.5">
                {elicitations.map((item) => {
                  const key = makeElicitationKey(item);
                  const isBusy = inFlightElicits.has(key);
                  const quick = extractQuickElicitationChoices(item);
                  return (
                    <div
                      key={key}
                      data-testid={`tray-elicit-${item.elicitationId}`}
                      className="space-y-2 rounded-lg border border-[var(--status-warning-raw)]/40 bg-[var(--surface-paper)] p-2.5"
                    >
                      <div className="truncate text-xs font-medium text-foreground">
                        {item.taskTitle || item.taskId || "待确认提问"}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {item.projectId !== "__general__" && (
                          <Badge size="sm" variant="brand">
                            <Laptop aria-hidden="true" className="size-2.5" />
                            <span>{item.profileName || item.profileId}</span>
                          </Badge>
                        )}
                        <Badge size="sm" variant="secondary">
                          {item.projectId === "__general__"
                            ? "通用对话"
                            : item.projectName || item.projectId || "项目"}
                        </Badge>
                      </div>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {item.message || "AI 正在等待你的输入"}
                      </p>
                      <div className="flex flex-wrap items-center gap-1">
                        {quick.simple && quick.kind === "confirm" && (
                          <>
                            <Button
                              size="xs"
                              variant="default"
                              disabled={isBusy}
                              data-testid={`tray-elicit-accept-${item.elicitationId}`}
                              onClick={() => void answerElicitation(item, "accept", {})}
                            >
                              批准
                            </Button>
                            <Button
                              size="xs"
                              variant="destructive-outline"
                              disabled={isBusy}
                              onClick={() => void answerElicitation(item, "decline", null)}
                            >
                              拒绝
                            </Button>
                          </>
                        )}
                        {quick.simple && quick.kind === "boolean" && (
                          <>
                            <Button
                              size="xs"
                              variant="default"
                              disabled={isBusy}
                              onClick={() =>
                                void answerElicitation(item, "accept", { [quick.key]: true })
                              }
                            >
                              是
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() =>
                                void answerElicitation(item, "accept", { [quick.key]: false })
                              }
                            >
                              否
                            </Button>
                          </>
                        )}
                        {quick.simple &&
                          quick.kind === "enum" &&
                          quick.options.map((opt, idx) => (
                            <Button
                              key={opt}
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() =>
                                void answerElicitation(item, "accept", { [quick.key]: opt })
                              }
                            >
                              {quick.labels[idx] ?? opt}
                            </Button>
                          ))}
                        <Button size="xs" variant="ghost" onClick={() => void focusTask(item)}>
                          查看
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Active Tasks */}
          {emptyKind === null && tasks.length > 0 && (
            <section aria-label="活跃任务" className="space-y-1.5">
              <div className="px-1 text-[11px] font-medium text-muted-foreground">
                待处理与运行中（{tasks.length}）
              </div>
              <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                {tasks.slice(0, 16).map((t) => {
                  const meta = taskStatusMeta(
                    t.derivedStatus || (t.isRunning ? "running" : "needs_attention"),
                  );
                  return (
                    <button
                      key={makeTaskIdentityKey(t)}
                      type="button"
                      data-testid={`tray-task-${t.profileId}-${t.taskId}`}
                      onClick={() => void focusTask(t)}
                      className="flex w-full cursor-pointer flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="min-w-0 truncate text-xs font-medium text-foreground">
                          {t.title || t.taskId || "未命名任务"}
                        </span>
                        <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                      </div>
                      <div className="flex w-full items-center gap-1.5">
                        {!(t.isGeneral || t.projectId === "__general__") && (
                          <Badge size="sm" variant="brand">
                            <Laptop aria-hidden="true" className="size-2.5" />
                            <span>{t.profileName || t.profileId}</span>
                          </Badge>
                        )}
                        <Badge size="sm" variant="secondary">
                          {t.isGeneral || t.projectId === "__general__"
                            ? "通用对话"
                            : t.projectName || t.projectId || "任务"}
                        </Badge>
                        {t.updatedAt > 0 && (
                          <span className="ml-auto text-[10px] tabular-nums text-muted-foreground">
                            {formatRelativeTime(t.updatedAt)}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </ScrollArea>

      {/* Footer */}
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-[var(--surface-sunken)]/50 px-2.5 py-2">
        <Button
          size="xs"
          variant="ghost"
          data-testid="tray-launcher-btn"
          onClick={() => void desktopIpc.openLauncher().catch(() => {})}
        >
          <Settings2 aria-hidden="true" className="size-3.5" />
          <span>设备与连接</span>
        </Button>
        <Button
          size="xs"
          variant="default"
          data-testid="tray-open-main-btn"
          onClick={() => void openOverview()}
        >
          打开工作空间
        </Button>
      </footer>
    </div>
  );
}
