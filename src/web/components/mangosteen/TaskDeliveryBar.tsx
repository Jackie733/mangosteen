import type { ReactNode, RefObject } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Play,
  RefreshCw,
  Upload,
} from "lucide-react";
import {
  formatDeliveryReviewBadge,
  formatTargetBranchLabel,
  type TaskDeliveryViewModel,
} from "../../lib/taskDelivery.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

export type DeliveryBusyAction = "merge" | "pr" | "commit" | "sync-pr" | "push" | "checks" | null;

export interface LocalDeliveryReceiptInfo {
  headline: string;
  shortLabel: string;
  shortHash: string | null;
  remoteName: string;
  pushedOk: boolean;
  pushFailed: boolean;
  pushError: string | null;
  canOfferPush: boolean;
  targetBranch: string | null;
  isBranchCommit: boolean;
}

/**
 * True when a local merge/branch commit completed on disk, but the requested
 * remote push failed (`pushedToRemote === false`). Must remain exposed outside
 * the TaskControlPopover with an immediate retry CTA.
 */
export function isLocalPushFailed(view: TaskDeliveryViewModel): boolean {
  return view.barKind === "delivered_local" && view.delivery?.pushedToRemote === false;
}

export function formatMergeButtonLabel(view: TaskDeliveryViewModel): string {
  if (view.targetBranch && view.targetBranch !== "main" && view.targetBranch !== "master") {
    return `合入 ${view.targetBranch}`;
  }
  if (view.branchMode === "attach" && view.targetBranch) {
    return `合入 ${view.targetBranch}`;
  }
  return "合入主干";
}

export function canShowRunChecksButton(view: TaskDeliveryViewModel, hasHandler: boolean): boolean {
  return Boolean(
    hasHandler &&
      view.canDeliverLocal &&
      view.checksConfigured &&
      view.checksStatus !== "passed",
  );
}

export function formatRunChecksLabel(
  view: TaskDeliveryViewModel,
  isRunningChecks: boolean,
  checksRunningDetail: string | null = null,
): string {
  if (isRunningChecks) {
    return checksRunningDetail ? `检查中：${checksRunningDetail}` : "检查中…";
  }
  if (view.checksStatus === "partial") return "补全 Checks";
  if (view.checksStatus === "stale" || view.checksStatus === "failed") return "重跑 Checks";
  return "运行 Checks";
}

export function deriveLocalDeliveryReceipt(
  view: TaskDeliveryViewModel,
  hasPushHandler = true,
): LocalDeliveryReceiptInfo | null {
  if (view.barKind !== "delivered_local" || !view.delivery) return null;
  const delivery = view.delivery;
  const shortHash = delivery.shortHash || delivery.commitHash?.slice(0, 8) || null;
  const remoteName = delivery.pushRemote || "origin";
  const pushedOk = delivery.pushedToRemote === true;
  const pushFailed = delivery.pushedToRemote === false;
  const pushError = delivery.pushError ?? null;
  const canOfferPush = Boolean(hasPushHandler && !pushedOk && (pushFailed || view.hasOriginRemote));
  const isBranchCommit = delivery.mode === "branch_commit";
  const isDefaultTrunk =
    !delivery.targetBranch || delivery.targetBranch === "main" || delivery.targetBranch === "master";
  const headline = isBranchCommit
    ? pushedOk
      ? `已提交并推送至 ${remoteName}`
      : "已提交到分支"
    : pushedOk
      ? `已合入并推送至 ${remoteName}`
      : isDefaultTrunk
        ? "已合入本地主干"
        : "已合入本地分支";
  const shortLabel = pushFailed
    ? "推送失败"
    : isBranchCommit
      ? pushedOk
        ? "已推送"
        : "已提交"
      : pushedOk
        ? "已推送"
        : "已合入";

  return {
    headline,
    shortLabel,
    shortHash,
    remoteName,
    pushedOk,
    pushFailed,
    pushError,
    canOfferPush,
    targetBranch: delivery.targetBranch ?? null,
    isBranchCommit,
  };
}

export interface DeliveryPushFailedBarProps {
  view: TaskDeliveryViewModel;
  busyAction: DeliveryBusyAction;
  onPushDelivery?: () => void;
  receiptRef: RefObject<HTMLDivElement | null>;
}

/**
 * Exposed Priority-1 conditional strip for CenterStage when a local merge or
 * branch commit succeeded locally but `git push` failed (`pushedToRemote === false`).
 */
export function DeliveryPushFailedBar({
  view,
  busyAction,
  onPushDelivery,
  receiptRef,
}: DeliveryPushFailedBarProps) {
  const receipt = deriveLocalDeliveryReceipt(view, Boolean(onPushDelivery));
  if (!receipt || !receipt.pushFailed) return null;

  const isSubmitting = busyAction !== null;

  return (
    <section
      aria-label="推送失败提醒"
      data-testid="task-delivery-bar"
      data-delivery-kind="delivered_local"
      data-push-failed="true"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-[var(--status-warning-soft)] px-3 py-1.5 text-xs sm:px-4"
    >
      <div
        ref={receiptRef}
        role="status"
        tabIndex={-1}
        data-testid="delivery-bar-receipt"
        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Badge
          size="sm"
          variant="warning"
          data-testid="delivery-receipt-push-failed"
          className="bg-[var(--surface-paper)] shadow-[var(--elev-1)]"
          title={receipt.pushError ?? undefined}
        >
          <AlertTriangle className="size-3" aria-hidden="true" />
          <span>推送失败</span>
        </Badge>
        <span className="font-medium text-foreground">{receipt.headline}</span>
        {receipt.targetBranch && (
          <Badge size="sm" variant="outline" className="bg-[var(--surface-paper)]/70 font-mono" data-testid="delivery-receipt-branch">
            {receipt.targetBranch}
          </Badge>
        )}
        {receipt.shortHash && (
          <Badge size="sm" variant="outline" className="bg-[var(--surface-paper)]/70 font-mono" data-testid="delivery-receipt-hash">
            {receipt.shortHash}
          </Badge>
        )}
        {receipt.pushError && (
          <span
            className="min-w-0 truncate text-[var(--status-warning-text)]"
            title={receipt.pushError}
          >
            {receipt.pushError}
          </span>
        )}
      </div>
      {receipt.canOfferPush && onPushDelivery && (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={isSubmitting}
            loading={busyAction === "push"}
            data-testid="delivery-bar-push-btn"
            onClick={onPushDelivery}
          >
            <Upload className="size-3.5" aria-hidden="true" />
            <span>重试推送</span>
          </Button>
        </div>
      )}
    </section>
  );
}

export interface TaskDeliveryBarProps {
  view: TaskDeliveryViewModel;
  busyAction: DeliveryBusyAction;
  checksRunning?: boolean;
  checksRunningDetail?: string | null;
  diffFetching: boolean;
  onOpenForm: (mode: "merge" | "pr" | "commit", triggerEl: HTMLElement | null) => void;
  onRunChecks?: () => void;
  onSyncPr: (triggerEl: HTMLElement | null) => void;
  onPushDelivery?: () => void;
  onRetryDiff: () => void;
  receiptRef: RefObject<HTMLDivElement | null>;
  prLinkRef: RefObject<HTMLAnchorElement | null>;
}

function DeliveryBarShell({
  barKind,
  tone = "neutral",
  children,
}: {
  barKind: TaskDeliveryViewModel["barKind"];
  tone?: "neutral" | "success";
  children: ReactNode;
}) {
  return (
    <section
      aria-label="任务交付"
      data-testid="task-delivery-bar"
      data-delivery-kind={barKind}
      className={cn(
        "@container shrink-0 border-b border-border px-3 py-2 sm:px-4",
        tone === "success" ? "bg-success/8 dark:bg-success/12" : "bg-surface",
      )}
    >
      {children}
    </section>
  );
}

function SignalDot() {
  return <span aria-hidden="true" className="text-muted-foreground/50">·</span>;
}

export function TaskDeliveryBar({
  view,
  busyAction,
  checksRunning = false,
  checksRunningDetail = null,
  diffFetching,
  onOpenForm,
  onRunChecks,
  onSyncPr,
  onPushDelivery,
  onRetryDiff,
  receiptRef,
  prLinkRef,
}: TaskDeliveryBarProps) {
  if (!view.visible) return null;

  const isRunningChecks = checksRunning || busyAction === "checks";
  const isSubmitting = busyAction !== null || isRunningChecks;
  const reviewBadge = formatDeliveryReviewBadge(view.reviewStatus);
  const pr = view.pr;
  const delivery = view.delivery;
  const targetLabel = formatTargetBranchLabel(view.targetBranch);
  const mergeButtonLabel = formatMergeButtonLabel(view);
  const showRunChecksBtn = canShowRunChecksButton(view, Boolean(onRunChecks));
  const runChecksLabel = formatRunChecksLabel(view, isRunningChecks, checksRunningDetail);

  const renderRunChecksButton = () =>
    showRunChecksBtn ? (
      <Button
        key="run-checks"
        type="button"
        size="xs"
        variant="outline"
        disabled={isSubmitting}
        loading={isRunningChecks}
        data-testid="delivery-bar-run-checks-btn"
        onClick={onRunChecks}
      >
        {!isRunningChecks && <Play aria-hidden="true" className="size-3" />}
        <span>{runChecksLabel}</span>
      </Button>
    ) : null;

  const renderCheckSignals = () => (
    <>
      {view.checksStatus === "passed" && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-checks-passed"
            className="font-medium text-success-foreground"
          >
            Checks 已通过
          </span>
        </>
      )}
      {view.checksStatus === "partial" && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-checks-partial"
            className="text-muted-foreground tabular-nums"
          >
            Checks 已验证 {view.checksVerifiedCount}/{view.checksApplicableCount}
          </span>
        </>
      )}
      {view.checksStatus === "not_run" && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-checks-not-run"
            className="text-muted-foreground"
          >
            Checks 未运行
          </span>
        </>
      )}
      {view.checksFailed && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-checks-failed"
            className="font-medium text-destructive"
          >
            Checks 失败
          </span>
        </>
      )}
      {view.checksStale && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-checks-stale"
            className="font-medium text-warning-foreground"
          >
            {view.checksBaseDrifted ? "Checks 基线已过期" : "Checks 已过期"}
          </span>
        </>
      )}
      {view.behindCommits > 0 && (
        <>
          <SignalDot />
          <span
            data-testid="delivery-bar-behind-main"
            className="font-medium text-warning-foreground"
            title={`${targetLabel} 已新增 ${view.behindCommits} 个提交，当前沙箱尚未同步`}
          >
            落后 {targetLabel} {view.behindCommits} 提交
          </span>
        </>
      )}
    </>
  );

  const renderReviewSignal = () => (
    <>
      <SignalDot />
      <span
        data-testid="delivery-bar-review-signal"
        className={cn(
          reviewBadge.variant === "error"
            ? "font-medium text-destructive"
            : reviewBadge.variant === "warning"
              ? "font-medium text-warning-foreground"
              : "text-muted-foreground",
        )}
      >
        {reviewBadge.label}
      </span>
    </>
  );

  if (view.barKind === "delivered_local" && delivery) {
    const receipt = deriveLocalDeliveryReceipt(view, Boolean(onPushDelivery))!;
    const { shortHash, remoteName, pushFailed, canOfferPush, headline: receiptHeadline } = receipt;
    return (
      <DeliveryBarShell barKind={view.barKind} tone="success">
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div
            ref={receiptRef}
            role="status"
            tabIndex={-1}
            data-testid="delivery-bar-receipt"
            className="flex min-w-0 flex-wrap items-center gap-2 text-xs outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-foreground">{receiptHeadline}</span>
            {delivery.targetBranch && (
              <Badge size="sm" variant="outline" className="font-mono" data-testid="delivery-receipt-branch">
                {delivery.targetBranch}
              </Badge>
            )}
            {shortHash && (
              <Badge size="sm" variant="outline" className="font-mono" data-testid="delivery-receipt-hash">
                {shortHash}
              </Badge>
            )}
            {pushFailed && (
              <Badge
                size="sm"
                variant="warning"
                data-testid="delivery-receipt-push-failed"
                title={delivery.pushError ?? undefined}
              >
                <AlertTriangle className="size-3" aria-hidden="true" />
                <span>推送失败</span>
              </Badge>
            )}
          </div>
          {canOfferPush && (
            <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isSubmitting}
                loading={busyAction === "push"}
                data-testid="delivery-bar-push-btn"
                onClick={onPushDelivery}
              >
                <Upload className="size-3.5" aria-hidden="true" />
                <span>{pushFailed ? "重试推送" : `推送到 ${remoteName}`}</span>
              </Button>
            </div>
          )}
        </div>
      </DeliveryBarShell>
    );
  }

  if (view.barKind === "delivered_pr" && pr) {
    return (
      <DeliveryBarShell barKind={view.barKind} tone="success">
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div
            ref={receiptRef}
            role="status"
            tabIndex={-1}
            data-testid="delivery-bar-receipt"
            className="flex min-w-0 flex-wrap items-center gap-2 text-xs outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number} 已合并</span>
            {pr.baseBranch && (
              <span className="font-mono text-muted-foreground">{pr.baseBranch}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0" data-testid="delivery-bar-actions">
            <Button
              key="view-pr"
              size="xs"
              variant="outline"
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </DeliveryBarShell>
    );
  }

  if (view.barKind === "paused" && pr) {
    return (
      <DeliveryBarShell barKind={view.barKind}>
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number}</span>
            <SignalDot />
            <span className="text-muted-foreground" data-testid="delivery-bar-paused-badge">
              {view.busyReason === "waiting" ? "等待处理" : "执行中"}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0" data-testid="delivery-bar-actions">
            <Button
              key="view-pr"
              size="xs"
              variant="outline"
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </DeliveryBarShell>
    );
  }

  if (view.barKind === "pr_open" && pr) {
    return (
      <DeliveryBarShell barKind={view.barKind}>
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number}</span>
            <span className="text-success-foreground" data-testid="delivery-bar-pr-state">
              开放中
            </span>
            {!view.hasWorktree && (
              <>
                <SignalDot />
                <span className="text-muted-foreground">Worktree 已释放</span>
              </>
            )}
            {view.canDeliverLocal && view.reviewStatus !== "passed" && renderReviewSignal()}
            {view.canDeliverLocal && renderCheckSignals()}
            {view.remoteLoadFailed && (
              <>
                <SignalDot />
                <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
                  远程不可用
                </span>
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0" data-testid="delivery-bar-actions">
            {view.remoteLoadFailed && (
              <Button
                key="retry-diff"
                type="button"
                size="xs"
                variant="ghost"
                disabled={diffFetching}
                loading={diffFetching}
                data-testid="delivery-bar-retry-diff-btn"
                onClick={onRetryDiff}
              >
                <RefreshCw aria-hidden="true" className="size-3.5" />
                <span>重试</span>
              </Button>
            )}
            <Button
              key="sync-pr"
              type="button"
              size="xs"
              variant="outline"
              disabled={isSubmitting}
              loading={busyAction === "sync-pr"}
              data-testid="delivery-bar-sync-pr-btn"
              onClick={(event) => onSyncPr(event.currentTarget)}
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              <span>同步 PR 状态</span>
            </Button>
            {renderRunChecksButton()}
            {view.canCreateOrUpdatePr && (
              <Button
                key="update-pr"
                type="button"
                size="xs"
                variant="outline"
                disabled={isSubmitting}
                loading={busyAction === "pr"}
                data-testid="delivery-bar-pr-btn"
                onClick={(event) => onOpenForm("pr", event.currentTarget)}
              >
                <GitPullRequest aria-hidden="true" className="size-3.5" />
                <span>更新 PR</span>
              </Button>
            )}
            <Button
              key="view-pr"
              size="xs"
              variant="default"
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </DeliveryBarShell>
    );
  }

  if (view.barKind === "pr_closed" && pr) {
    return (
      <DeliveryBarShell barKind={view.barKind}>
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number}</span>
            <span className="text-muted-foreground" data-testid="delivery-bar-pr-state">
              已关闭
            </span>
            {view.canDeliverLocal && view.reviewStatus !== "passed" && renderReviewSignal()}
            {view.canDeliverLocal && renderCheckSignals()}
            {view.remoteLoadFailed && (
              <>
                <SignalDot />
                <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
                  远程不可用
                </span>
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0" data-testid="delivery-bar-actions">
            {view.remoteLoadFailed && (
              <Button
                key="retry-diff"
                type="button"
                size="xs"
                variant="ghost"
                disabled={diffFetching}
                loading={diffFetching}
                data-testid="delivery-bar-retry-diff-btn"
                onClick={onRetryDiff}
              >
                <RefreshCw aria-hidden="true" className="size-3.5" />
                <span>重试</span>
              </Button>
            )}
            <Button
              key="view-pr"
              size="xs"
              variant={view.primaryAction === "view_pr" ? "default" : "outline"}
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
            <Button
              key="sync-pr"
              type="button"
              size="xs"
              variant="outline"
              disabled={isSubmitting}
              loading={busyAction === "sync-pr"}
              data-testid="delivery-bar-sync-pr-btn"
              onClick={(event) => onSyncPr(event.currentTarget)}
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              <span>同步 PR 状态</span>
            </Button>
            {renderRunChecksButton()}
          {view.canCommitBranch && (
              <Button
                key="commit-branch"
                type="button"
                size="xs"
                variant={view.primaryAction === "commit" ? "default" : "outline"}
                disabled={isSubmitting}
                loading={busyAction === "commit"}
                data-testid="delivery-bar-commit-btn"
                onClick={(event) => onOpenForm("commit", event.currentTarget)}
              >
                <GitCommitHorizontal aria-hidden="true" className="size-3.5" />
                <span>整理提交 / 推送</span>
              </Button>
            )}
            {view.canMergeToTarget && (
              <Button
                key="merge"
                type="button"
                size="xs"
                variant={view.primaryAction === "merge" ? "default" : "outline"}
                disabled={isSubmitting}
                loading={busyAction === "merge"}
                data-testid="delivery-bar-merge-btn"
                onClick={(event) => onOpenForm("merge", event.currentTarget)}
              >
                <GitMerge aria-hidden="true" className="size-3.5" />
                <span>{mergeButtonLabel}</span>
              </Button>
            )}
            {view.canCreateOrUpdatePr && (
              <Button
                key="create-pr"
                type="button"
                size="xs"
                variant="default"
                disabled={isSubmitting}
                loading={busyAction === "pr"}
                data-testid="delivery-bar-pr-btn"
                onClick={(event) => onOpenForm("pr", event.currentTarget)}
              >
                <GitPullRequest aria-hidden="true" className="size-3.5" />
                <span>创建 PR</span>
              </Button>
            )}
          </div>
        </div>
      </DeliveryBarShell>
    );
  }

  // barKind === "ready"
  return (
    <DeliveryBarShell barKind={view.barKind}>
      <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="delivery-bar-status">
          {view.reviewStatus === "passed" ? (
            <>
              <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
              <span className="font-medium text-foreground">审核通过 · 待交付</span>
            </>
          ) : (
            <>
              <span className="font-medium text-foreground">待交付</span>
              {renderReviewSignal()}
            </>
          )}
          {renderCheckSignals()}
          {view.remoteLoadFailed && (
            <>
              <SignalDot />
              <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
                远程状态暂不可用
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 @[540px]:shrink-0" data-testid="delivery-bar-actions">
          {view.remoteLoadFailed && (
            <Button
              key="retry-diff"
              type="button"
              size="xs"
              variant="ghost"
              disabled={diffFetching}
              loading={diffFetching}
              data-testid="delivery-bar-retry-diff-btn"
              onClick={onRetryDiff}
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              <span>重试远程检测</span>
            </Button>
          )}
          {renderRunChecksButton()}
          {view.canCommitBranch && (
            <Button
              key="commit-branch"
              type="button"
              size="xs"
              variant={view.primaryAction === "commit" ? "default" : "outline"}
              disabled={isSubmitting}
              loading={busyAction === "commit"}
              data-testid="delivery-bar-commit-btn"
              onClick={(event) => onOpenForm("commit", event.currentTarget)}
            >
              <GitCommitHorizontal aria-hidden="true" className="size-3.5" />
              <span>整理提交 / 推送</span>
            </Button>
          )}
          {view.canMergeToTarget && (
            <Button
              key="merge"
              type="button"
              size="xs"
              variant={view.primaryAction === "merge" ? "default" : "outline"}
              disabled={isSubmitting}
              loading={busyAction === "merge"}
              data-testid="delivery-bar-merge-btn"
              onClick={(event) => onOpenForm("merge", event.currentTarget)}
            >
              <GitMerge aria-hidden="true" className="size-3.5" />
              <span>{mergeButtonLabel}</span>
            </Button>
          )}
          {view.canCreateOrUpdatePr && (
            <Button
              key="create-pr"
              type="button"
              size="xs"
              variant={view.primaryAction === "pr" ? "default" : "outline"}
              disabled={isSubmitting}
              loading={busyAction === "pr"}
              data-testid="delivery-bar-pr-btn"
              onClick={(event) => onOpenForm("pr", event.currentTarget)}
            >
              <GitPullRequest aria-hidden="true" className="size-3.5" />
              <span>创建 PR</span>
            </Button>
          )}
        </div>
      </div>
    </DeliveryBarShell>
  );
}
