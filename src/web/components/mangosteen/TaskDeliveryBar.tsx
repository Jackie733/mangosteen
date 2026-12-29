import type { RefObject } from "react";
import { AlertTriangle, Upload } from "lucide-react";
import type { TaskDeliveryViewModel } from "../../lib/taskDelivery.ts";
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
  if (view.checksStatus === "partial") return "补全检查";
  if (view.checksStatus === "stale" || view.checksStatus === "failed") return "重跑检查";
  return "运行检查";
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
          className="bg-[var(--surface-paper)] shadow-elev-1"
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
