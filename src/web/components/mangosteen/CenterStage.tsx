import { Component, createRef, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CheckCircle2,
  FileDiff,
  FileText,
  GitBranch,
  PanelLeft,
  PanelRight,
  SquarePen,
  XCircle,
} from "lucide-react";
import type { ReviewFinding } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { adoptPlanFallbackRun, evaluatePlanAutoOpen, type PendingPlanRun } from "../../lib/planAutoOpen.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { formatReviewFixPrompt } from "../../lib/reviewFixPrompt.ts";
import { invalidateProjectTasks, useHubStateQuery, useTaskDetailQuery } from "../../queries.ts";
import { usePlanAutoOpenStore } from "../../stores/planAutoOpenStore.ts";
import { pipelinePhaseKey, useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Composer } from "./Composer.tsx";
import { TaskDetailErrorState, TaskDetailLoadingState } from "./LoadingStates.tsx";
import { MessageFeed } from "./MessageFeed.tsx";
import { QueryRefreshNotice } from "./QueryRefreshNotice.tsx";
import { TaskDeliveryBar } from "./TaskDeliveryBar.tsx";
import { TaskRecoveryBanner } from "./TaskRecoveryBanner.tsx";
import type { WorkspaceDeliveryController } from "./MangosteenWorkspace.tsx";

// Read the old visual position before React mutates the layout, including any in-flight transform.
class ComposerAnchor extends Component<{ centered: boolean; children: ReactNode }> {
  private anchorRef = createRef<HTMLDivElement>();
  private flipFrame: number | null = null;

  getSnapshotBeforeUpdate(prevProps: Readonly<{ centered: boolean; children: ReactNode }>): number | null {
    return prevProps.centered !== this.props.centered
      ? this.anchorRef.current?.getBoundingClientRect().top ?? null
      : null;
  }

  componentDidUpdate(_prevProps: unknown, _prevState: unknown, visualTop: number | null) {
    const el = this.anchorRef.current;
    if (!el || visualTop === null) return;
    if (this.flipFrame !== null) {
      cancelAnimationFrame(this.flipFrame);
      this.flipFrame = null;
    }
    el.style.transition = "none";
    el.style.transform = "";
    const dy = visualTop - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 4 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.style.transform = `translateY(${dy}px)`;
    void el.offsetHeight;
    this.flipFrame = window.requestAnimationFrame(() => {
      this.flipFrame = null;
      el.style.transition = "transform 320ms cubic-bezier(0.645, 0.045, 0.355, 1)";
      el.style.transform = "";
    });
  }

  componentWillUnmount() {
    if (this.flipFrame !== null) cancelAnimationFrame(this.flipFrame);
  }

  render() {
    return (
      <div ref={this.anchorRef} data-testid="composer-anchor" className="shrink-0 will-change-transform">
        {this.props.children}
      </div>
    );
  }
}

export function CenterStage({ delivery }: { delivery: WorkspaceDeliveryController }) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const sidebarToggleFocus = useUiStore((s) => s.sidebarToggleFocus);
  const consumeSidebarToggleFocus = useUiStore((s) => s.consumeSidebarToggleFocus);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const openRightPanelTab = useUiStore((s) => s.openRightPanelTab);
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery();
  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const quickNewTaskTooltip = formatQuickNewTaskTooltip(quickTarget, getQuickNewTaskShortcutHint());

  const handleQuickNewTask = () => {
    if (quickTarget.disabled) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    selectTask(null, quickTarget.projectId);
    focusComposerInput();
  };

  const {
    data: taskData,
    dataUpdatedAt,
    isLoading: taskLoading,
    isError: taskError,
    error: taskFetchError,
    refetch: refetchTask,
  } = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskData?.detail ?? null;

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const clearEndedRuns = useStreamStore((s) => s.clearEndedRuns);

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const pipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];

  const streamRun = Object.values(activeRuns).find(
    (r) =>
      r.taskId === selectedTaskId &&
      r.status === "running" &&
      (!r.projectId || !activeProjectId || r.projectId === activeProjectId),
  );
  const detailActiveRun = taskData?.activeRun;
  const detailRun =
    detailActiveRun?.status === "running" && !endedRuns.some((e) => e.runId === detailActiveRun.id)
      ? detailActiveRun
      : null;
  const liveRun = streamRun ?? detailRun;
  const backgroundBusy = !liveRun && Boolean(pipelinePhase || detail?.isRunning);

  // Drop ended-run guards once a detail fetched after the run ended confirms it is gone.
  useEffect(() => {
    if (!phaseKey || !taskData || endedRuns.length === 0) return;
    const confirmed = endedRuns
      .filter((e) => dataUpdatedAt >= e.at && taskData.activeRun?.id !== e.runId)
      .map((e) => e.runId);
    if (confirmed.length > 0) clearEndedRuns(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, dataUpdatedAt, taskData?.activeRun?.id]);

  const taskElicitations = selectedTaskId ? pendingElicitations.filter((e) => e.taskId === selectedTaskId) : [];

  // Auto-open the right panel once a Plan run finishes generating plan.md.
  // The pending run's baseline is the document last seen while the task was
  // idle; the panel opens only after the run is confirmed succeeded in a
  // detail fetch from after its end, so mid-run writes never pop it open early.
  const pendingPlanRunRef = useRef<PendingPlanRun | null>(null);
  const planBaselineRef = useRef<{ taskKey: string; markdown: string | null } | null>(null);
  const autoOpenedPlanRef = useRef<{ taskKey: string; markdown: string } | null>(null);
  const registeredPlanRun = usePlanAutoOpenStore((s) =>
    phaseKey ? (s.runsByTask[phaseKey] ?? null) : null,
  );
  const consumedPlanRunIds = usePlanAutoOpenStore((s) =>
    phaseKey ? (s.consumedRunIdsByTask[phaseKey] ?? null) : null,
  );
  const takePlanRun = usePlanAutoOpenStore((s) => s.takePlanRun);
  const markPlanRunConsumed = usePlanAutoOpenStore((s) => s.markPlanRunConsumed);
  useEffect(() => {
    // Navigating to another task (or the blank canvas) abandons the
    // observation. Consume the run under its original task key so a dispatch
    // response that only lands after navigating back cannot seed it again.
    // The ref holds the already-adopted fallback runId, keeping the consumed
    // entry aligned with the handshake fallback chain.
    const abandoned = pendingPlanRunRef.current;
    if (abandoned && abandoned.taskKey !== phaseKey) {
      markPlanRunConsumed(abandoned.taskKey, abandoned.runId);
      pendingPlanRunRef.current = null;
    }
    if (!phaseKey) return;
    // Take the dispatch/create registration even before detail arrives: a run
    // that finished ahead of the first detail response stays observable. A
    // handshake fallback starts with a new runId, so resolve the pending and
    // registered runs through the detail's `parentRunId` chain first, keeping
    // the baseline from the original observation.
    const registration = takePlanRun(phaseKey);
    const taskRuns = detail?.state.runs ?? [];
    const pending = adoptPlanFallbackRun(pendingPlanRunRef.current, taskRuns);
    const registered = adoptPlanFallbackRun(registration, taskRuns);
    const pendingRecord =
      pending?.taskKey === phaseKey && detail
        ? taskRuns.find((r) => r.id === pending.runId)
        : undefined;
    const recordFinished = Boolean(
      pendingRecord &&
      pendingRecord.status !== "running" &&
      pendingRecord.endedAt !== null &&
      dataUpdatedAt >= pendingRecord.endedAt,
    );
    const runningPlanRunId = liveRun?.action === "plan" ? liveRun.id : null;
    const baseline = planBaselineRef.current;
    const autoOpened = autoOpenedPlanRef.current;
    const runFinished =
      recordFinished || (pending ? endedRuns.some((e) => e.runId === pending.runId) : false);
    const result = evaluatePlanAutoOpen({
      pending,
      taskKey: phaseKey,
      runningPlanRunId,
      registeredPlanRun: registered,
      planMarkdown: detail?.planMarkdown ?? null,
      preRunPlanMarkdown: baseline?.taskKey === phaseKey ? baseline.markdown : undefined,
      alreadyOpenedPlanMarkdown: autoOpened?.taskKey === phaseKey ? autoOpened.markdown : null,
      runFinished,
      runStatus: recordFinished ? pendingRecord!.status : null,
      consumedRunIds: new Set(consumedPlanRunIds ?? []),
    });
    pendingPlanRunRef.current = result.pending;
    // Once a run is dropped from the observation (decided or superseded), a
    // late dispatch response must not register it again.
    if (pending && pending.taskKey === phaseKey && result.pending?.runId !== pending.runId) {
      markPlanRunConsumed(phaseKey, pending.runId);
    }
    if (result.open && detail?.planMarkdown) {
      autoOpenedPlanRef.current = { taskKey: phaseKey, markdown: detail.planMarkdown };
      showRightPanelTab("plan");
    }
    // Idle sightings refresh the next run's baseline; frozen while a Plan run
    // is pending (its own mid-run writes must not become the baseline).
    if (!result.pending && !runningPlanRunId && detail) {
      planBaselineRef.current = { taskKey: phaseKey, markdown: detail.planMarkdown };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    phaseKey,
    detail,
    liveRun?.id,
    liveRun?.action,
    endedRuns,
    dataUpdatedAt,
    registeredPlanRun,
    consumedPlanRunIds,
    takePlanRun,
    markPlanRunConsumed,
    showRightPanelTab,
  ]);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const expandButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (sidebarToggleFocus !== "expand") return;
    expandButtonRef.current?.focus();
    consumeSidebarToggleFocus();
  }, [sidebarToggleFocus, consumeSidebarToggleFocus]);

  const commitTitle = async () => {
    setEditingTitle(false);
    const clean = titleDraft.trim();
    if (!selectedTaskId || !clean || clean === detail?.state.title) return;
    try {
      await api.updateTask(selectedTaskId, { title: clean }, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新标题失败", "error");
    }
  };

  const handleAskFixFindings = async (findings: ReviewFinding[]) => {
    if (!selectedTaskId || findings.length === 0) return;
    const text = formatReviewFixPrompt(findings);
    if (!text) return;
    try {
      const res = await api.dispatchTurn(
        selectedTaskId,
        { text, mode: "auto", dispatch: "send" },
        activeProjectId,
      );
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      if (res.result.kind === "queued") {
        showToast("修复指令已加入待发队列，本轮结束后自动执行", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  // 新建会话（尚未选中任务，或已有任务但还没有任何消息）时，标题 + composer 在舞台中央成组居中；
  // 任务一旦有内容，composer 回到底部。任务详情加载中（detail 为空）不算新建，避免切任务时闪到中央。
  const taskMessages = detail?.state.messages ?? [];
  const isNewCanvas = !selectedTaskId
    ? true
    : Boolean(detail && taskMessages.length === 0 && !liveRun && !pipelinePhase && !backgroundBusy);

  const diffStats = detail?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const hasDiff = diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0;
  const latestChecks = detail?.state.latestChecks ?? null;
  const hasPlan = Boolean(detail?.planMarkdown);

  return (
    <main data-testid="mgs-center-stage" className="flex min-w-0 flex-1 flex-col bg-background">
      {/* Ultra-minimal coss Top Header Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          {!sidebarOpen && (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                ref={expandButtonRef}
                size="icon-xs"
                variant="ghost"
                title="展开侧边栏"
                aria-label="展开侧边栏"
                aria-controls="mgs-sidebar"
                aria-expanded={sidebarOpen}
                data-testid="sidebar-expand-btn"
                onClick={() => setSidebarOpen(true)}
              >
                <PanelLeft className="size-4" />
              </Button>
              <Button
                size="icon-xs"
                variant={selectedTaskId === null && !quickTarget.disabled ? "secondary" : "ghost"}
                disabled={quickTarget.disabled}
                title={quickNewTaskTooltip}
                aria-label={quickTarget.projectName ? `新建任务（${quickTarget.projectName}）` : "新建任务"}
                data-testid="header-new-task-btn"
                onClick={handleQuickNewTask}
              >
                <SquarePen className="size-4" />
              </Button>
            </div>
          )}
          {detail ? (
            editingTitle ? (
              <Input
                size="sm"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="w-64 text-sm font-semibold"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(detail.state.title);
                  setEditingTitle(true);
                }}
                className="truncate text-sm font-semibold text-foreground underline-offset-4 hover:underline"
                title="点击重命名"
              >
                {detail.state.title}
              </button>
            )
          ) : selectedTaskId && taskLoading ? (
            <Skeleton className="h-4 w-36 rounded-md" data-testid="task-title-skeleton" />
          ) : selectedTaskId && taskError ? (
            <span className="text-sm font-medium text-destructive-foreground">任务加载失败</span>
          ) : (
            <span className="text-sm font-medium text-muted-foreground">新任务</span>
          )}

          {detail?.state.worktree.branch && (
            <Badge variant="secondary" size="sm" className="hidden font-mono sm:inline-flex">
              <GitBranch className="size-3" />
              <span>{detail.state.worktree.branch}</span>
            </Badge>
          )}
        </div>

        {/* Right Header Pills: collapsed projection of RightPanel signals */}
        <div className="flex shrink-0 items-center gap-1.5">
          {detail && (
            <>
              {!rightPanelOpen && (
                <>
                  {hasDiff && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="header-diff-pill"
                      onClick={() => openRightPanelTab("diff")}
                    >
                      <FileDiff className="size-3.5" />
                      <span className="font-mono text-[11px] tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">+{diffStats.additions}</span>
                        {diffStats.deletions > 0 && (
                          <span className="ml-1 text-red-500 dark:text-red-400">-{diffStats.deletions}</span>
                        )}
                      </span>
                    </Button>
                  )}

                  {latestChecks && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="header-checks-pill"
                      onClick={() => openRightPanelTab("checks")}
                    >
                      {latestChecks.allPassed ? (
                        <CheckCircle2 className="size-3.5 text-emerald-500" />
                      ) : (
                        <XCircle className="size-3.5 text-red-500" />
                      )}
                      <span className={detail.checksStale ? "text-amber-600 dark:text-amber-400" : ""}>
                        Checks{detail.checksStale ? " · 已过期" : ""}
                      </span>
                    </Button>
                  )}

                  {hasPlan && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="header-plan-pill"
                      onClick={() => openRightPanelTab("plan")}
                    >
                      <FileText className="size-3.5" />
                      <span>Plan</span>
                    </Button>
                  )}
                </>
              )}

              <Button
                size="icon-xs"
                variant={rightPanelOpen ? "secondary" : "ghost"}
                id="mgs-right-panel-toggle"
                data-testid="toggle-right-panel-btn"
                title={rightPanelOpen ? "收起右侧工程面板" : "展开右侧工程面板"}
                aria-controls="mgs-right-panel"
                aria-expanded={rightPanelOpen}
                onClick={() => setRightPanelOpen(!rightPanelOpen)}
              >
                <PanelRight className="size-4" />
              </Button>
            </>
          )}
        </div>
      </header>

      {detail && (
        <TaskDeliveryBar
          view={delivery.view}
          busyAction={delivery.busyAction}
          diffFetching={delivery.diffFetching}
          onOpenForm={delivery.openForm}
          onSyncPr={delivery.syncPr}
          onRetryDiff={delivery.retryDiff}
          receiptRef={delivery.receiptRef}
          prLinkRef={delivery.prLinkRef}
        />
      )}

      <QueryRefreshNotice projectId={activeProjectId} taskId={selectedTaskId} />

      {detail && (
        <TaskRecoveryBanner
          projectId={activeProjectId}
          detail={detail}
          hub={hub}
          isBusy={Boolean(liveRun || pipelinePhase || backgroundBusy)}
          onViewDiff={() => openRightPanelTab("diff")}
        />
      )}

      {/* 舞台：有内容时 feed 占满、composer 贴底；新建时 composer 垂直居中、标题紧贴其上方。
          composer 始终在同一 DOM 位置（不卸载），位置变化由 ComposerAnchor 的 FLIP 过渡衔接。 */}
      <div className="flex min-h-0 flex-1 flex-col">
        {selectedTaskId && !detail && taskLoading ? (
          <TaskDetailLoadingState />
        ) : selectedTaskId && !detail && taskError ? (
          <TaskDetailErrorState
            message={taskFetchError instanceof Error ? taskFetchError.message : undefined}
            onRetry={() => refetchTask()}
            onReset={() => selectTask(null, activeProjectId, { history: "replace" })}
          />
        ) : isNewCanvas ? (
          <div className="flex flex-1 basis-0 flex-col justify-end">
            <div data-testid="new-task-canvas" className="new-task-heading mb-5 px-4 text-center">
              <h2 className="text-xl font-semibold text-foreground">开始一个新任务</h2>
              <p className="mt-1.5 text-sm text-muted-foreground">描述需求即可开始</p>
            </div>
          </div>
        ) : (
          <MessageFeed
            projectId={activeProjectId}
            taskId={selectedTaskId}
            messages={taskMessages}
            activeRun={liveRun}
            pipelinePhase={liveRun ? null : pipelinePhase}
            backgroundBusy={backgroundBusy}
            taskClosed={detail?.state.status === "closed"}
            onAskFixFindings={handleAskFixFindings}
          />
        )}

        {/* Unified 3-Layer Minimal coss Composer */}
        <ComposerAnchor centered={isNewCanvas}>
          <Composer
            projectId={activeProjectId}
            taskId={selectedTaskId}
            worktreePath={detail?.state.worktree.path ?? null}
            planMarkdown={detail ? detail.planMarkdown : undefined}
            taskRuns={detail?.state.runs ?? []}
            taskMessages={detail?.state.messages ?? []}
            taskClosed={detail?.state.status === "closed"}
            activeRun={liveRun}
            taskBusy={Boolean(pipelinePhase || detail?.isRunning)}
            queuedTurns={detail?.state.queuedTurns ?? []}
            pendingElicitations={taskElicitations}
          />
        </ComposerAnchor>

        {isNewCanvas && <div aria-hidden="true" className="flex-1 basis-0" />}
      </div>
    </main>
  );
}
