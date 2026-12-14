import type { RefObject } from "react";
import {
  CheckCircle2,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  RefreshCw,
} from "lucide-react";
import {
  formatDeliveryReviewBadge,
  type TaskDeliveryViewModel,
} from "../../lib/taskDelivery.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

export type DeliveryBusyAction = "merge" | "pr" | "sync-pr" | null;

export interface TaskDeliveryBarProps {
  view: TaskDeliveryViewModel;
  busyAction: DeliveryBusyAction;
  diffFetching: boolean;
  onOpenForm: (mode: "merge" | "pr", triggerEl: HTMLElement | null) => void;
  onSyncPr: (triggerEl: HTMLElement | null) => void;
  onRetryDiff: () => void;
  receiptRef: RefObject<HTMLDivElement | null>;
  prLinkRef: RefObject<HTMLAnchorElement | null>;
}

export function TaskDeliveryBar({
  view,
  busyAction,
  diffFetching,
  onOpenForm,
  onSyncPr,
  onRetryDiff,
  receiptRef,
  prLinkRef,
}: TaskDeliveryBarProps) {
  if (!view.visible) return null;

  const isSubmitting = busyAction !== null;
  const reviewBadge = formatDeliveryReviewBadge(view.reviewStatus);
  const pr = view.pr;
  const delivery = view.delivery;

  const renderCheckSignals = () => (
    <>
      {view.checksFailed && (
        <Badge size="sm" variant="error" data-testid="delivery-bar-checks-failed">
          Checks 失败
        </Badge>
      )}
      {view.checksStale && (
        <Badge size="sm" variant="warning" data-testid="delivery-bar-checks-stale">
          Checks 已过期
        </Badge>
      )}
    </>
  );

  if (view.barKind === "delivered_local" && delivery) {
    const shortHash = delivery.shortHash || delivery.commitHash?.slice(0, 8) || null;
    return (
      <section
        aria-label="任务交付"
        data-testid="task-delivery-bar"
        data-delivery-kind={view.barKind}
        className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
      >
        <div
          ref={receiptRef}
          tabIndex={-1}
          data-testid="delivery-bar-receipt"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span className="font-medium text-foreground">已合入本地主干</span>
          {delivery.targetBranch && (
            <Badge size="sm" variant="secondary" className="font-mono" data-testid="delivery-receipt-branch">
              {delivery.targetBranch}
            </Badge>
          )}
          {shortHash && (
            <Badge size="sm" variant="outline" className="font-mono" data-testid="delivery-receipt-hash">
              {shortHash}
            </Badge>
          )}
        </div>
      </section>
    );
  }

  if (view.barKind === "delivered_pr" && pr) {
    return (
      <section
        aria-label="任务交付"
        data-testid="task-delivery-bar"
        data-delivery-kind={view.barKind}
        className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
      >
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div
            ref={receiptRef}
            tabIndex={-1}
            data-testid="delivery-bar-receipt"
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number} 已合并</span>
            {pr.baseBranch && (
              <Badge size="sm" variant="secondary" className="font-mono">
                {pr.baseBranch}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 @[540px]:shrink-0 @[540px]:justify-end" data-testid="delivery-bar-actions">
            <Button
              key="view-pr"
              size="xs"
              variant="outline"
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  if (view.barKind === "paused" && pr) {
    return (
      <section
        aria-label="任务交付"
        data-testid="task-delivery-bar"
        data-delivery-kind={view.barKind}
        className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
      >
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">
              {pr.state === "closed" ? `PR #${pr.number} 已关闭` : `已关联 PR #${pr.number}`}
            </span>
            <Badge size="sm" variant="secondary" data-testid="delivery-bar-paused-badge">
              {view.busyReason === "waiting" ? "等待处理 · 暂停发起交付" : "执行中 · 暂停发起交付"}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 @[540px]:shrink-0 @[540px]:justify-end" data-testid="delivery-bar-actions">
            <Button
              key="view-pr"
              size="xs"
              variant="outline"
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  if (view.barKind === "pr_open" && pr) {
    return (
      <section
        aria-label="任务交付"
        data-testid="task-delivery-bar"
        data-delivery-kind={view.barKind}
        className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
      >
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-medium text-foreground">已关联 PR #{pr.number}</span>
            <Badge size="sm" variant="info" data-testid="delivery-bar-pr-state">
              开放中
            </Badge>
            {!view.hasWorktree && (
              <span className="text-muted-foreground">本地 Worktree 已释放</span>
            )}
            {view.canDeliverLocal && view.reviewStatus !== "passed" && (
              <Badge size="sm" variant={reviewBadge.variant} data-testid="delivery-bar-review-signal">
                {reviewBadge.label}
              </Badge>
            )}
            {view.canDeliverLocal && renderCheckSignals()}
            {view.remoteLoadFailed && (
              <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
                远程状态暂不可用
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 @[540px]:shrink-0 @[540px]:justify-end" data-testid="delivery-bar-actions">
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
                <RefreshCw className="size-3.5" />
                <span>重试远程检测</span>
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
              <RefreshCw className="size-3.5" />
              <span>同步 PR 状态</span>
            </Button>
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
                <GitPullRequest className="size-3.5" />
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
              <ExternalLink className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  if (view.barKind === "pr_closed" && pr) {
    return (
      <section
        aria-label="任务交付"
        data-testid="task-delivery-bar"
        data-delivery-kind={view.barKind}
        className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
      >
        <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="delivery-bar-status">
            <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium text-foreground">PR #{pr.number} 已关闭</span>
            <Badge size="sm" variant="secondary" data-testid="delivery-bar-pr-state">
              已关闭
            </Badge>
            {view.canDeliverLocal && view.reviewStatus !== "passed" && (
              <Badge size="sm" variant={reviewBadge.variant} data-testid="delivery-bar-review-signal">
                {reviewBadge.label}
              </Badge>
            )}
            {view.canDeliverLocal && renderCheckSignals()}
            {view.remoteLoadFailed && (
              <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
                远程状态暂不可用
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 @[540px]:shrink-0 @[540px]:justify-end" data-testid="delivery-bar-actions">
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
                <RefreshCw className="size-3.5" />
                <span>重试远程检测</span>
              </Button>
            )}
            <Button
              key="view-pr"
              size="xs"
              variant={view.primaryAction === "view_pr" ? "default" : "outline"}
              data-testid="delivery-bar-pr-link"
              render={<a ref={prLinkRef} href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink className="size-3.5" />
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
              <RefreshCw className="size-3.5" />
              <span>同步 PR 状态</span>
            </Button>
            {view.canDeliverLocal && (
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
                <GitMerge className="size-3.5" />
                <span>合入主干</span>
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
                <GitPullRequest className="size-3.5" />
                <span>创建 PR</span>
              </Button>
            )}
          </div>
        </div>
      </section>
    );
  }

  // barKind === "ready"
  return (
    <section
      aria-label="任务交付"
      data-testid="task-delivery-bar"
      data-delivery-kind={view.barKind}
      className="@container shrink-0 border-b border-border/70 bg-muted/35 px-3 py-2 sm:px-4"
    >
      <div className="flex flex-col gap-2 @[540px]:flex-row @[540px]:items-center @[540px]:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-testid="delivery-bar-status">
          {view.reviewStatus === "passed" ? (
            <>
              <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <span className="font-medium text-foreground">审核通过 · 待交付</span>
            </>
          ) : (
            <>
              <span className="font-medium text-foreground">待交付</span>
              <Badge size="sm" variant={reviewBadge.variant} data-testid="delivery-bar-review-signal">
                {reviewBadge.label}
              </Badge>
            </>
          )}
          {renderCheckSignals()}
          {view.remoteLoadFailed && (
            <span className="text-muted-foreground" data-testid="delivery-bar-remote-error">
              远程状态暂不可用
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 @[540px]:shrink-0 @[540px]:justify-end" data-testid="delivery-bar-actions">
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
              <RefreshCw className="size-3.5" />
              <span>重试远程检测</span>
            </Button>
          )}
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
            <GitMerge className="size-3.5" />
            <span>合入主干</span>
          </Button>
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
              <GitPullRequest className="size-3.5" />
              <span>创建 PR</span>
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
