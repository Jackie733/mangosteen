import { useRef, useState, type ReactElement, type RefObject } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileDiff,
  FolderInput,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  GitPullRequest,
  History,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import type { TaskDetail } from "../../../../core/types.ts";
import { api, type HubStateResponse } from "../../../api.ts";
import { resolveDiffScopeStats } from "../../../lib/diffLabels.ts";
import {
  formatDeliveryReviewBadge,
  formatTargetBranchLabel,
} from "../../../lib/taskDelivery.ts";
import { cn } from "../../../lib/utils.ts";
import {
  invalidateProjectTasks,
  useTaskDiffQuery,
  useWorktreeOverlapsQuery,
} from "../../../queries.ts";
import { useUiStore } from "../../../stores/uiStore.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog.tsx";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { useDesktopComposerContext } from "../DesktopComposerContext.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover.tsx";
import type { WorkspaceDeliveryController } from "../MangosteenWorkspace.tsx";
import {
  canShowRunChecksButton,
  deriveLocalDeliveryReceipt,
  formatMergeButtonLabel,
  formatRunChecksLabel,
} from "../TaskDeliveryBar.tsx";

export interface TaskControlPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  triggerRef: RefObject<HTMLButtonElement | null>;
  projectId: string | null;
  taskId: string;
  detail: TaskDetail;
  hub?: HubStateResponse;
  isGeneral: boolean;
  isBusy: boolean;
  delivery: WorkspaceDeliveryController;
  onOpenRightPanelTab: (tab: "diff" | "checks" | "files" | "plan" | "context") => void;
  onSelectTask: (taskId: string, projectId?: string | null) => void;
}

const BRANCH_MODE_BADGE: Record<"spawn" | "attach" | "main_dir", string> = {
  spawn: "独立工作区",
  attach: "续写分支",
  main_dir: "主目录直跑",
};

export function TaskControlPopover({
  open,
  onOpenChange,
  trigger,
  triggerRef,
  projectId,
  taskId,
  detail,
  hub,
  isGeneral,
  isBusy,
  delivery,
  onOpenRightPanelTab,
  onSelectTask,
}: TaskControlPopoverProps) {
  const showToast = useUiStore((s) => s.showToast);
  const desktopCtx = useDesktopComposerContext();
  const suppressReturnFocusRef = useRef(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [overlapsExpanded, setOverlapsExpanded] = useState(false);
  const [checkpointsExpanded, setCheckpointsExpanded] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<{
    hash: string;
    shortHash: string;
    taskId: string;
    projectId: string | null;
  } | null>(null);
  const [forceCleanupConfirm, setForceCleanupConfirm] = useState<{
    taskId: string;
    projectId: string | null;
  } | null>(null);

  const state = detail.state;
  const isClosed = state.status === "closed";
  const view = delivery.view;
  const wt = state.worktree;
  const branchMode = view.branchMode;
  const hasWorktree = view.hasWorktree;

  const { data: diffData } = useTaskDiffQuery(projectId, taskId, open && !isGeneral);
  const { data: overlapData } = useWorktreeOverlapsQuery(
    projectId,
    open && !isGeneral && !isClosed && Boolean(wt.enabled),
  );
  const taskOverlaps = overlapData?.overlaps?.[taskId] ?? [];
  const overlapFileCount = Array.from(new Set(taskOverlaps.flatMap((o) => o.files))).length;
  const checkpoints = !isClosed ? (diffData?.wipCheckpoints ?? []) : [];

  const diffScopeStats = resolveDiffScopeStats({
    stats: diffData?.diffStats ?? view.diffStats ?? detail.diffStats,
  });
  const targetLabel = formatTargetBranchLabel(view.targetBranch ?? wt.baseBranch);
  const behindCommits = Math.max(view.behindCommits, diffData?.behindCommits ?? 0);
  const canOperateWorktree = !isClosed && hasWorktree && !isBusy;

  const isRunningChecks = delivery.checksRunning || delivery.busyAction === "checks";
  const isDeliverySubmitting = delivery.busyAction !== null || isRunningChecks || actionBusy !== null;
  const showRunChecksBtn = canShowRunChecksButton(view, Boolean(delivery.runChecks));
  const runChecksLabel = formatRunChecksLabel(view, isRunningChecks, delivery.checksRunningDetail);
  const reviewBadge = formatDeliveryReviewBadge(view.reviewStatus);
  const mergeButtonLabel = formatMergeButtonLabel(view);
  const localReceipt = deriveLocalDeliveryReceipt(view, Boolean(delivery.pushDelivery));
  const pr = view.pr;

  const branchRouteLabel =
    branchMode === "attach"
      ? `${wt.branch || view.sourceBranch || "当前分支"}（续写）`
      : branchMode === "main_dir"
        ? `主目录${wt.branch ? ` · ${wt.branch}` : ""}`
        : wt.branch
          ? wt.baseBranch
            ? `${wt.branch} → ${wt.baseBranch}`
            : wt.branch
          : "未创建 Worktree";

  const hasProvenance = Boolean(
    state.handedOffFrom ||
      (state.handedOffTo?.length ?? 0) > 0 ||
      (state.promotedTo?.length ?? 0) > 0,
  );

  const runPopoverAction = async (key: string, fn: () => Promise<void>) => {
    if (actionBusy !== null) return;
    setActionBusy(key);
    try {
      await fn();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    } finally {
      setActionBusy(null);
    }
  };

  const handleSyncMain = () =>
    void runPopoverAction("sync-main", async () => {
      const res = await api.syncWorktree(taskId, projectId);
      invalidateProjectTasks(projectId, taskId);
      showToast(res.message, res.conflict ? "warning" : "success");
    });

  const handleRequestReview = () =>
    void runPopoverAction("re-review", async () => {
      const res = await api.dispatchTurn(
        taskId,
        { text: "/review", mode: "auto", dispatch: "send" },
        projectId,
      );
      invalidateProjectTasks(projectId, taskId);
      onOpenChange(false);
      showToast(
        res.result.kind === "queued" ? "代码审查已加入待发队列" : "已发起异构代码审查",
        "info",
      );
    });

  const handleCleanupWorktree = () =>
    void runPopoverAction("cleanup-wt", async () => {
      const res = await api.cleanupWorktree(taskId, false, projectId);
      if (!res.cleaned && res.hadUnsavedWork) {
        suppressReturnFocusRef.current = true;
        onOpenChange(false);
        setForceCleanupConfirm({ taskId, projectId });
        return;
      }
      invalidateProjectTasks(projectId, taskId);
      onOpenChange(false);
      showToast("已清理 Worktree", "success");
    });

  const openDeliveryDialogFromPopover = (mode: "merge" | "pr" | "commit") => {
    suppressReturnFocusRef.current = true;
    const returnEl = triggerRef.current;
    onOpenChange(false);
    delivery.openForm(mode, returnEl);
  };

  const handleSyncPrFromPopover = (syncTriggerEl: HTMLElement | null) => {
    delivery.syncPr(syncTriggerEl);
  };

  const latestReviewFindings = state.latestReview?.findings?.filter(
    (f) => f.disposition !== "waived",
  ).length ?? 0;

  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger render={trigger} />
        <PopoverPopup
          align="end"
          side="bottom"
          sideOffset={8}
          finalFocus={() => {
            if (suppressReturnFocusRef.current) {
              suppressReturnFocusRef.current = false;
              return false;
            }
            return true;
          }}
          positionerClassName="z-[var(--z-popover)]"
          className="w-[380px] max-w-[calc(100vw-24px)] rounded-xl border-0 bg-[var(--surface-floating)] shadow-[var(--elev-3)]"
          viewportClassName="p-0"
          data-testid="task-control-popover"
          aria-label="任务交付与工程控制"
        >
          <div className="flex flex-col divide-y divide-border/70 text-xs">
            {/* Section 1: Worktree & Branch Mode + Diff Summary + Behind-Main & Overlap Alerts */}
            {!isGeneral && (
              <section className="flex flex-col gap-2 px-3.5 py-3" data-testid="popover-worktree-section">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold tracking-wide text-[var(--text-tertiary)] uppercase">
                    工作区与分支
                  </span>
                  <Badge size="sm" variant="secondary" className="text-xs">
                    {BRANCH_MODE_BADGE[branchMode]}
                  </Badge>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 font-mono text-foreground">
                    <GitBranch aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-tertiary)]" />
                    <span className="truncate" title={branchRouteLabel}>
                      {branchRouteLabel}
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="popover-diff-link"
                    onClick={() => {
                      onOpenRightPanelTab("diff");
                      onOpenChange(false);
                    }}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-xs tabular-nums transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    title="在右侧打开 Diff 面板"
                  >
                    {diffScopeStats.hasChanges ? (
                      <>
                        <span className="text-[var(--status-success-text)]">{diffScopeStats.additionsLabel}</span>
                        <span className="text-[var(--status-danger-text)]">{diffScopeStats.deletionsLabel}</span>
                        <span className="text-[var(--text-tertiary)]">· {diffScopeStats.shortFileCountLabel}</span>
                      </>
                    ) : (
                      <span className="text-[var(--text-tertiary)]">无变更</span>
                    )}
                    <FileDiff aria-hidden="true" className="size-3 text-[var(--text-tertiary)]" />
                  </button>
                </div>

                {behindCommits > 0 && canOperateWorktree && (
                  <div
                    data-testid="delivery-bar-behind-main"
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--status-warning-soft)] px-2.5 py-1.5 text-[var(--status-warning-text)]"
                  >
                    <span className="min-w-0 truncate font-medium tabular-nums">
                      落后 {targetLabel} {behindCommits} 个提交
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isDeliverySubmitting}
                      loading={actionBusy === "sync-main"}
                      data-testid="popover-sync-main-btn"
                      className="shrink-0 bg-[var(--surface-paper)]"
                      onClick={handleSyncMain}
                    >
                      <RefreshCw aria-hidden="true" className="size-3" />
                      <span>同步 {targetLabel}</span>
                    </Button>
                  </div>
                )}

                {taskOverlaps.length > 0 && (
                  <div
                    data-testid="popover-overlap-warning"
                    className="flex flex-col gap-1.5 rounded-lg bg-[var(--status-warning-soft)] px-2.5 py-1.5 text-[var(--status-warning-text)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <Layers aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate tabular-nums">
                          并行冲突：与「{taskOverlaps[0]!.taskTitle}」
                          {taskOverlaps.length > 1 ? `等 ${taskOverlaps.length} 个任务` : ""}
                          共享 {overlapFileCount} 个文件
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setOverlapsExpanded((v) => !v)}
                        className="shrink-0 rounded px-1.5 py-0.5 text-xs font-medium hover:bg-[var(--surface-paper)]/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {overlapsExpanded ? "收起" : "查看"}
                      </button>
                    </div>
                    {overlapsExpanded && (
                      <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5 text-xs text-foreground">
                        {taskOverlaps.map((ov) => (
                          <div key={ov.taskId} className="flex flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() => {
                                onSelectTask(ov.taskId, projectId);
                                onOpenChange(false);
                              }}
                              className="inline-flex items-center gap-1 text-left font-medium text-foreground hover:underline"
                            >
                              <span className="truncate">{ov.taskTitle}</span>
                              <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                            </button>
                            <span className="truncate font-mono text-[var(--text-secondary)]">
                              {ov.files.slice(0, 3).join(", ")}
                              {ov.files.length > 3 ? ` +${ov.files.length - 3}` : ""}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Section 2: Transparent Verification & Signals (Checks + Heterogeneous Review) */}
            {!isGeneral && (
              <section className="flex flex-col gap-2 px-3.5 py-3" data-testid="popover-signals-section">
                <span className="text-xs font-semibold tracking-wide text-[var(--text-tertiary)] uppercase">
                  检查与审查
                </span>

                {/* Checks Row */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {view.checksStatus === "passed" ? (
                      <>
                        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-success-text)]" />
                        <span data-testid="delivery-bar-checks-passed" className="font-medium text-[var(--status-success-text)]">
                          Checks 已通过
                        </span>
                      </>
                    ) : view.checksStatus === "partial" ? (
                      <>
                        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-tertiary)]" />
                        <span data-testid="delivery-bar-checks-partial" className="text-foreground tabular-nums">
                          Checks 已验证 {view.checksVerifiedCount}/{view.checksApplicableCount}
                        </span>
                      </>
                    ) : view.checksStatus === "failed" ? (
                      <>
                        <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-danger-text)]" />
                        <span data-testid="delivery-bar-checks-failed" className="font-medium text-[var(--status-danger-text)]">
                          Checks 失败
                        </span>
                        {view.checksStale && (
                          <span
                            data-testid="delivery-bar-checks-stale"
                            className="font-medium text-[var(--status-warning-text)]"
                          >
                            · {view.checksBaseDrifted ? "Checks 基线已过期" : "Checks 已过期"}
                          </span>
                        )}
                      </>
                    ) : view.checksStatus === "stale" ? (
                      <>
                        <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-warning-text)]" />
                        <span data-testid="delivery-bar-checks-stale" className="font-medium text-[var(--status-warning-text)]">
                          {view.checksBaseDrifted ? "Checks 基线已过期" : "Checks 已过期"}
                        </span>
                      </>
                    ) : view.checksStatus === "not_run" ? (
                      <span data-testid="delivery-bar-checks-not-run" className="text-[var(--text-secondary)]">
                        Checks 未运行
                      </span>
                    ) : (
                      <span className="text-[var(--text-tertiary)]">未配置项目 Checks</span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {showRunChecksBtn && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isDeliverySubmitting}
                        loading={isRunningChecks}
                        data-testid="delivery-bar-run-checks-btn"
                        onClick={delivery.runChecks}
                      >
                        {!isRunningChecks && <Play aria-hidden="true" className="size-3" />}
                        <span>{runChecksLabel}</span>
                      </Button>
                    )}
                    {(state.latestChecks || view.checksConfigured) && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid="popover-checks-detail-btn"
                        onClick={() => {
                          onOpenRightPanelTab("checks");
                          onOpenChange(false);
                        }}
                      >
                        详情
                      </Button>
                    )}
                  </div>
                </div>

                {/* Heterogeneous Review Row */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-tertiary)]" />
                    <span className="text-[var(--text-secondary)]">代码审查</span>
                    <Badge
                      size="sm"
                      variant={reviewBadge.variant}
                      data-testid="delivery-bar-review-signal"
                    >
                      {reviewBadge.label}
                      {latestReviewFindings > 0 && view.reviewStatus !== "passed" && view.reviewStatus !== "stale"
                        ? ` · ${latestReviewFindings}`
                        : ""}
                    </Badge>
                  </div>
                  {!isClosed && view.hasChanges && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={isBusy || isDeliverySubmitting}
                      loading={actionBusy === "re-review"}
                      data-testid="popover-rereview-btn"
                      onClick={handleRequestReview}
                    >
                      {state.latestReview ? "复审" : "发起审查"}
                    </Button>
                  )}
                </div>
              </section>
            )}

            {/* Section 3: Delivery Actions & Persisted Receipts */}
            {!isGeneral && (
              <section className="flex flex-col gap-2.5 px-3.5 py-3" data-testid="popover-delivery-section">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold tracking-wide text-[var(--text-tertiary)] uppercase">
                    交付操作
                  </span>
                  {view.remoteLoadFailed && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={delivery.diffFetching}
                      loading={delivery.diffFetching}
                      data-testid="delivery-bar-retry-diff-btn"
                      onClick={delivery.retryDiff}
                    >
                      <RefreshCw aria-hidden="true" className="size-3" />
                      <span>重试远程检测</span>
                    </Button>
                  )}
                </div>

                {/* Delivered local receipt */}
                {view.barKind === "delivered_local" && localReceipt ? (
                  <div
                    data-testid="popover-delivery-receipt"
                    className="flex flex-col gap-2 rounded-lg bg-[var(--surface-sunken)] p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <CheckCircle2
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0",
                          localReceipt.pushFailed
                            ? "text-[var(--status-warning-text)]"
                            : "text-[var(--status-success-text)]",
                        )}
                      />
                      <span className="font-medium text-foreground">{localReceipt.headline}</span>
                      {localReceipt.targetBranch && (
                        <Badge size="sm" variant="outline" className="font-mono" data-testid="popover-receipt-branch">
                          {localReceipt.targetBranch}
                        </Badge>
                      )}
                      {localReceipt.shortHash && (
                        <Badge size="sm" variant="outline" className="font-mono" data-testid="popover-receipt-hash">
                          {localReceipt.shortHash}
                        </Badge>
                      )}
                    </div>
                    {localReceipt.pushFailed && localReceipt.pushError && (
                      <p className="text-xs text-[var(--status-warning-text)]">
                        推送失败：{localReceipt.pushError}
                      </p>
                    )}
                    {localReceipt.canOfferPush && (
                      <Button
                        type="button"
                        size="xs"
                        variant={localReceipt.pushFailed ? "default" : "outline"}
                        disabled={isDeliverySubmitting}
                        loading={delivery.busyAction === "push"}
                        data-testid="popover-push-btn"
                        onClick={delivery.pushDelivery}
                      >
                        <Upload aria-hidden="true" className="size-3.5" />
                        <span>{localReceipt.pushFailed ? "重试推送" : `推送到 ${localReceipt.remoteName}`}</span>
                      </Button>
                    )}
                  </div>
                ) : view.barKind === "delivered_pr" && pr ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--status-success-soft)] px-2.5 py-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-success-text)]" />
                      <span className="font-medium text-foreground">PR #{pr.number} 已合并</span>
                      {pr.baseBranch && <span className="font-mono text-[var(--text-secondary)]">{pr.baseBranch}</span>}
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      data-testid="delivery-bar-pr-link"
                      render={<a href={pr.url} target="_blank" rel="noreferrer" />}
                    >
                      <ExternalLink aria-hidden="true" className="size-3.5" />
                      <span>查看 PR</span>
                    </Button>
                  </div>
                ) : pr && (view.barKind === "pr_open" || view.barKind === "pr_closed" || view.barKind === "paused") ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-sunken)] px-2.5 py-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <GitPullRequest
                          aria-hidden="true"
                          className={cn(
                            "size-3.5 shrink-0",
                            view.barKind === "pr_open"
                              ? "text-[var(--status-success-text)]"
                              : "text-[var(--text-tertiary)]",
                          )}
                        />
                        <span className="font-medium text-foreground">PR #{pr.number}</span>
                        <span className="text-[var(--text-secondary)]" data-testid="delivery-bar-pr-state">
                          {view.barKind === "pr_open"
                            ? "开放中"
                            : view.barKind === "pr_closed"
                              ? "已关闭"
                              : view.busyReason === "waiting"
                                ? "等待处理"
                                : "执行中"}
                        </span>
                        {!view.hasWorktree && (
                          <span className="text-[var(--text-tertiary)]">· Worktree 已释放</span>
                        )}
                      </div>
                      <Button
                        size="xs"
                        variant={view.barKind === "pr_open" ? "default" : "outline"}
                        data-testid="delivery-bar-pr-link"
                        render={<a href={pr.url} target="_blank" rel="noreferrer" />}
                      >
                        <ExternalLink aria-hidden="true" className="size-3.5" />
                        <span>查看</span>
                      </Button>
                    </div>
                    {view.barKind !== "paused" && (
                      <div className="flex flex-wrap items-center gap-1.5" data-testid="delivery-bar-actions">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={isDeliverySubmitting}
                          loading={delivery.busyAction === "sync-pr"}
                          data-testid="delivery-bar-sync-pr-btn"
                          onClick={(e) => handleSyncPrFromPopover(e.currentTarget)}
                        >
                          <RefreshCw aria-hidden="true" className="size-3" />
                          <span>同步 PR 状态</span>
                        </Button>
                        {view.canCreateOrUpdatePr && (
                          <Button
                            type="button"
                            size="xs"
                            variant={view.barKind === "pr_closed" ? "default" : "outline"}
                            disabled={isDeliverySubmitting}
                            loading={delivery.busyAction === "pr"}
                            data-testid="delivery-bar-pr-btn"
                            onClick={() => openDeliveryDialogFromPopover("pr")}
                          >
                            <GitPullRequest aria-hidden="true" className="size-3" />
                            <span>{view.isPrUpdate ? "更新 PR" : "创建 PR"}</span>
                          </Button>
                        )}
                        {view.barKind === "pr_closed" && view.canCommitBranch && (
                          <Button
                            type="button"
                            size="xs"
                            variant={view.primaryAction === "commit" ? "default" : "outline"}
                            disabled={isDeliverySubmitting}
                            loading={delivery.busyAction === "commit"}
                            data-testid="delivery-bar-commit-btn"
                            onClick={() => openDeliveryDialogFromPopover("commit")}
                          >
                            <GitCommitHorizontal aria-hidden="true" className="size-3" />
                            <span>整理提交 / 推送</span>
                          </Button>
                        )}
                        {view.barKind === "pr_closed" && view.canMergeToTarget && (
                          <Button
                            type="button"
                            size="xs"
                            variant={view.primaryAction === "merge" ? "default" : "outline"}
                            disabled={isDeliverySubmitting}
                            loading={delivery.busyAction === "merge"}
                            data-testid="delivery-bar-merge-btn"
                            onClick={() => openDeliveryDialogFromPopover("merge")}
                          >
                            <GitMerge aria-hidden="true" className="size-3" />
                            <span>{mergeButtonLabel}</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                ) : view.canDeliverLocal && !isBusy ? (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="delivery-bar-actions">
                    {view.canCommitBranch && (
                      <Button
                        type="button"
                        size="sm"
                        variant={view.primaryAction === "commit" ? "default" : "outline"}
                        disabled={isDeliverySubmitting}
                        loading={delivery.busyAction === "commit"}
                        data-testid="delivery-bar-commit-btn"
                        className="flex-1"
                        onClick={() => openDeliveryDialogFromPopover("commit")}
                      >
                        <GitCommitHorizontal aria-hidden="true" className="size-3.5" />
                        <span>整理提交 / 推送</span>
                      </Button>
                    )}
                    {view.canMergeToTarget && (
                      <Button
                        type="button"
                        size="sm"
                        variant={view.primaryAction === "merge" ? "default" : "outline"}
                        disabled={isDeliverySubmitting}
                        loading={delivery.busyAction === "merge"}
                        data-testid="delivery-bar-merge-btn"
                        className="flex-1"
                        onClick={() => openDeliveryDialogFromPopover("merge")}
                      >
                        <GitMerge aria-hidden="true" className="size-3.5" />
                        <span>{mergeButtonLabel}</span>
                      </Button>
                    )}
                    {view.canCreateOrUpdatePr && (
                      <Button
                        type="button"
                        size="sm"
                        variant={view.primaryAction === "pr" ? "default" : "outline"}
                        disabled={isDeliverySubmitting}
                        loading={delivery.busyAction === "pr"}
                        data-testid="delivery-bar-pr-btn"
                        className="flex-1"
                        onClick={() => openDeliveryDialogFromPopover("pr")}
                      >
                        <GitPullRequest aria-hidden="true" className="size-3.5" />
                        <span>{view.isPrUpdate ? "更新 PR" : "创建 PR"}</span>
                      </Button>
                    )}
                  </div>
                ) : (
                  <p className="text-[var(--text-tertiary)]">
                    {isClosed
                      ? "任务已关闭"
                      : isBusy
                        ? view.busyReason === "waiting"
                          ? "等待处理后可交付"
                          : "运行完成后可交付"
                        : "暂无可交付改动"}
                  </p>
                )}

                {/* Worktree Operations: WIP Checkpoints & Sync/Clean Worktree */}
                {canOperateWorktree && (
                  <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
                    <div className="flex items-center justify-between gap-2">
                      {checkpoints.length > 0 ? (
                        <button
                          type="button"
                          data-testid="popover-checkpoints-toggle"
                          onClick={() => setCheckpointsExpanded((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {checkpointsExpanded ? (
                            <ChevronDown aria-hidden="true" className="size-3" />
                          ) : (
                            <ChevronRight aria-hidden="true" className="size-3" />
                          )}
                          <History aria-hidden="true" className="size-3.5" />
                          <span className="tabular-nums">WIP 检查点 ({checkpoints.length})</span>
                        </button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isDeliverySubmitting}
                          loading={actionBusy === "sync-main"}
                          data-testid="popover-sync-base-btn"
                          onClick={handleSyncMain}
                        >
                          <RefreshCw aria-hidden="true" className="size-3" />
                          <span>同步最新 {targetLabel}</span>
                        </Button>
                      )}

                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isDeliverySubmitting}
                        loading={actionBusy === "cleanup-wt"}
                        data-testid="popover-cleanup-worktree-btn"
                        className="text-destructive-foreground hover:bg-[var(--status-danger-soft)] hover:text-destructive-foreground"
                        onClick={handleCleanupWorktree}
                      >
                        <Trash2 aria-hidden="true" className="size-3" />
                        <span>清理 Worktree</span>
                      </Button>
                    </div>

                    {checkpointsExpanded && checkpoints.length > 0 && (
                      <div
                        data-testid="popover-checkpoints-list"
                        className="flex max-h-36 flex-col gap-0.5 overflow-y-auto rounded-lg bg-[var(--surface-sunken)] p-1"
                      >
                        {checkpoints.map((cp) => (
                          <button
                            key={cp.hash}
                            type="button"
                            disabled={isDeliverySubmitting}
                            title={`回滚到 ${cp.shortHash}: ${cp.subject}`}
                            data-testid={`popover-checkpoint-${cp.shortHash}`}
                            onClick={() => {
                              suppressReturnFocusRef.current = true;
                              onOpenChange(false);
                              setRollbackTarget({
                                hash: cp.hash,
                                shortHash: cp.shortHash,
                                taskId,
                                projectId,
                              });
                            }}
                            className="flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            <RotateCcw aria-hidden="true" className="size-3 shrink-0 text-[var(--text-tertiary)]" />
                            <span className="shrink-0 font-mono text-xs text-[var(--text-secondary)]">
                              {cp.shortHash}
                            </span>
                            <span className="min-w-0 truncate text-foreground">{cp.subject}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Section 4: Task Provenance & Promoted Links */}
            {hasProvenance && (
              <section className="flex flex-col gap-2 px-3.5 py-3" data-testid="popover-provenance-section">
                <span className="text-xs font-semibold tracking-wide text-[var(--text-tertiary)] uppercase">
                  任务溯源与关联
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {state.handedOffFrom && (
                    <button
                      type="button"
                      data-testid="provenance-handed-off-from"
                      title={`跳转到源任务「${state.handedOffFrom.taskTitle}」`}
                      onClick={() => {
                        onSelectTask(state.handedOffFrom!.taskId, projectId);
                        onOpenChange(false);
                      }}
                      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-[var(--surface-paper)] px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <GitFork aria-hidden="true" className="size-3 shrink-0" />
                      <span className="max-w-60 truncate">交接自 {state.handedOffFrom.taskTitle}</span>
                      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                    </button>
                  )}

                  {state.handedOffTo?.map((target) => (
                    <button
                      key={target.taskId}
                      type="button"
                      data-testid={`provenance-handed-off-to-${target.taskId}`}
                      title={`跳转到交接后的任务「${target.taskTitle}」`}
                      onClick={() => {
                        onSelectTask(target.taskId, projectId);
                        onOpenChange(false);
                      }}
                      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-[var(--surface-paper)] px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <GitFork aria-hidden="true" className="size-3 shrink-0" />
                      <span className="max-w-60 truncate">已交接至 {target.taskTitle}</span>
                      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                    </button>
                  ))}

                  {state.promotedTo?.map((record) => {
                    const hasTargetProfile = Boolean(record.profileId);
                    const isExternalBrowserCrossDevice = hasTargetProfile && !desktopCtx;
                    const isCrossDeviceRecord = Boolean(
                      record.profileId &&
                        desktopCtx?.onOpenCrossDeviceTask &&
                        record.profileId !== desktopCtx.activeProfileId,
                    );
                    const desktopTargetProj =
                      isCrossDeviceRecord && desktopCtx
                        ? desktopCtx.projects.find(
                            (p) => p.profileId === record.profileId && p.projectId === record.projectId,
                          ) ?? null
                        : null;
                    const desktopTargetDev =
                      isCrossDeviceRecord && desktopCtx
                        ? desktopCtx.devices.find((d) => d.profileId === record.profileId) ?? null
                        : null;
                    const targetProj =
                      !isCrossDeviceRecord && !isExternalBrowserCrossDevice
                        ? hub?.projects?.find((p) => p.id === record.projectId) ?? null
                        : null;
                    const targetOffline = isCrossDeviceRecord
                      ? desktopTargetProj
                        ? !desktopTargetProj.online
                        : Boolean(desktopTargetDev && !desktopTargetDev.online)
                      : targetProj?.nodeOnline === false;
                    const targetMissing = isCrossDeviceRecord
                      ? !desktopTargetProj && !desktopTargetDev
                      : !isExternalBrowserCrossDevice && Boolean(hub?.hubMode && !targetProj);
                    const disabled = isExternalBrowserCrossDevice || targetMissing || targetOffline;
                    const tooltip = isExternalBrowserCrossDevice
                      ? `该任务位于其他设备（${record.projectName}），请在 Mangosteen 桌面端打开`
                      : targetMissing
                        ? `项目「${record.projectName}」已从工作台移除`
                        : targetOffline
                          ? `项目「${record.projectName}」所在设备当前离线`
                          : `跳转到「${record.projectName}」的任务「${record.taskTitle}」`;
                    return (
                      <Button
                        key={`${record.profileId ?? ""}:${record.projectId}:${record.taskId}`}
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={disabled}
                        title={tooltip}
                        data-testid={`promoted-target-${record.taskId}`}
                        className="max-w-full"
                        onClick={() => {
                          if (isExternalBrowserCrossDevice) return;
                          if (isCrossDeviceRecord && record.profileId && desktopCtx?.onOpenCrossDeviceTask) {
                            desktopCtx.onOpenCrossDeviceTask({
                              profileId: record.profileId,
                              projectId: record.projectId,
                              taskId: record.taskId,
                            });
                          } else {
                            onSelectTask(record.taskId, record.projectId);
                          }
                          onOpenChange(false);
                        }}
                      >
                        <FolderInput aria-hidden="true" className="size-3 shrink-0 text-[var(--text-tertiary)]" />
                        <span className="max-w-60 truncate">
                          {record.projectName} · {record.taskTitle}
                        </span>
                        <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 text-[var(--text-tertiary)]" />
                      </Button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </PopoverPopup>
      </Popover>

      {/* coss AlertDialog: WIP Checkpoint Rollback */}
      <AlertDialog open={Boolean(rollbackTarget)} onOpenChange={(next) => !next && setRollbackTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>回滚到 {rollbackTarget?.shortHash}？</AlertDialogTitle>
            <AlertDialogDescription>
              该检查点之后的代码改动将被丢弃，对话历史保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!rollbackTarget) return;
                const target = rollbackTarget;
                setRollbackTarget(null);
                void runPopoverAction(`rb-${target.hash}`, async () => {
                  await api.rollbackWorktree(target.taskId, target.hash, target.projectId);
                  invalidateProjectTasks(target.projectId, target.taskId);
                  showToast(`已回滚到 ${target.shortHash}`, "success");
                });
              }}
            >
              确认回滚
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Force Worktree Cleanup */}
      <AlertDialog
        open={Boolean(forceCleanupConfirm)}
        onOpenChange={(next) => !next && setForceCleanupConfirm(null)}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>强制清理 Worktree？</AlertDialogTitle>
            <AlertDialogDescription>
              未合入主干的代码改动将被永久删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!forceCleanupConfirm) return;
                const target = forceCleanupConfirm;
                setForceCleanupConfirm(null);
                void runPopoverAction("cleanup-wt-force", async () => {
                  await api.cleanupWorktree(target.taskId, true, target.projectId);
                  invalidateProjectTasks(target.projectId, target.taskId);
                  showToast("已清理 Worktree", "success");
                });
              }}
            >
              确认强制清理
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
