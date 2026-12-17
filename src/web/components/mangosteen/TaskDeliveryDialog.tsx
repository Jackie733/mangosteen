import { AlertTriangle, ArrowRight, GitBranch, RefreshCw, Sparkles } from "lucide-react";
import type { ModelTarget } from "../../../core/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import {
  formatDeliveryReviewBadge,
  formatRemoteProviderLabel,
  type TaskDeliveryViewModel,
} from "../../lib/taskDelivery.ts";
import { Alert, AlertAction, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";

export interface TaskDeliveryDialogProps {
  mode: "merge" | "pr" | null;
  view: TaskDeliveryViewModel;
  subject: string;
  body: string;
  prBody: string;
  pushAfterMerge: boolean;
  releaseAfterPr: boolean;
  summarizerTarget: ModelTarget | null;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  suggesting: boolean;
  suggestDone: boolean;
  submitting: boolean;
  submitError: string | null;
  diffFailed: boolean;
  diffFetching: boolean;
  hasDiffData: boolean;
  syncingMain?: boolean;
  onSyncMain?: () => void;
  onSwitchToPr?: () => void;
  onSubjectChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  onPrBodyChange: (value: string) => void;
  onPushAfterMergeChange: (value: boolean) => void;
  onReleaseAfterPrChange: (value: boolean) => void;
  onSummarizerChange: (target: ModelTarget) => void;
  onGenerateText: (force: boolean) => void;
  onRetryDiff: () => void;
  onSubmit: () => void;
  onCancel: () => void;
  resolveFinalFocus: () => boolean | HTMLElement | null;
}

export function TaskDeliveryDialog({
  mode,
  view,
  subject,
  body,
  prBody,
  pushAfterMerge,
  releaseAfterPr,
  summarizerTarget,
  harnesses,
  modelVisibility,
  suggesting,
  suggestDone,
  submitting,
  submitError,
  diffFailed,
  diffFetching,
  hasDiffData,
  syncingMain = false,
  onSyncMain,
  onSwitchToPr,
  onSubjectChange,
  onBodyChange,
  onPrBodyChange,
  onPushAfterMergeChange,
  onReleaseAfterPrChange,
  onSummarizerChange,
  onGenerateText,
  onRetryDiff,
  onSubmit,
  onCancel,
  resolveFinalFocus,
}: TaskDeliveryDialogProps) {
  const isPrUpdate = mode === "pr" && view.isPrUpdate;
  const reviewBadge = formatDeliveryReviewBadge(view.reviewStatus);

  const signalNotices: Array<{ key: string; variant: "error" | "warning" | "secondary"; text: string }> = [];
  if (reviewBadge.dialogNotice) {
    signalNotices.push({
      key: "review",
      variant: reviewBadge.variant === "error" ? "error" : reviewBadge.variant === "warning" ? "warning" : "secondary",
      text: reviewBadge.dialogNotice,
    });
  }
  if (view.checksFailed) {
    signalNotices.push({
      key: "checks-failed",
      variant: "error",
      text: "Checks 存在失败项",
    });
  }
  if (view.checksStale) {
    signalNotices.push({
      key: "checks-stale",
      variant: "warning",
      text: view.checksBaseDrifted ? "Checks 基于旧主干（已过期）" : "Checks 已过期",
    });
  }

  const title = mode === "merge" ? "合入主干" : isPrUpdate ? `更新 PR #${view.pr?.number ?? ""}` : "创建 PR";
  const willPushAfterMerge = mode === "merge" && view.hasOriginRemote && pushAfterMerge;
  const confirmLabel =
    mode === "merge"
      ? willPushAfterMerge
        ? "确认合入并推送"
        : "确认合入主干"
      : isPrUpdate
        ? "确认推送并更新 PR"
        : "确认推送并创建 PR";

  return (
    <Dialog
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open && !submitting && !syncingMain) onCancel();
      }}
    >
      <DialogPopup
        className={mode === "pr" ? "sm:max-w-xl" : undefined}
        data-testid="delivery-dialog"
        finalFocus={() => resolveFinalFocus()}
        showCloseButton={!submitting && !syncingMain}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!submitting && !suggesting && !syncingMain) onSubmit();
          }}
        >
          <DialogPanel className="flex flex-col gap-4">
            {(view.sourceBranch || view.targetBranch || mode === "merge" || (mode === "pr" && view.remoteRepo)) && (
              <div
                data-testid="delivery-context-summary"
                className="flex flex-wrap items-center gap-x-2 gap-y-2 rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground"
              >
                {(view.sourceBranch || view.targetBranch) && (
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                    {view.sourceBranch && (
                      <span className="truncate font-mono text-foreground">{view.sourceBranch}</span>
                    )}
                    {view.sourceBranch && view.targetBranch && (
                      <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    )}
                    {view.targetBranch && (
                      <span className="truncate font-mono text-foreground">{view.targetBranch}</span>
                    )}
                  </span>
                )}
                {mode === "merge" && (
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    Squash 合入 · 自动清理 Worktree
                  </span>
                )}
                {mode === "pr" && view.remoteRepo && (
                  <span className="ms-auto shrink-0 font-mono text-xs text-muted-foreground">
                    {formatRemoteProviderLabel(view.remoteProvider ?? view.pr?.provider)} · {view.remoteRepo}
                  </span>
                )}
              </div>
            )}

            {diffFailed && !hasDiffData && (
              <Alert variant="warning" className="text-xs" data-testid="delivery-dialog-diff-warning">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">
                  Diff 加载失败
                </AlertDescription>
                <AlertAction>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={diffFetching}
                    loading={diffFetching}
                    data-testid="delivery-dialog-retry-diff-btn"
                    onClick={onRetryDiff}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    <span>重试</span>
                  </Button>
                </AlertAction>
              </Alert>
            )}

            {mode === "merge" && view.mainDirty && (
              <Alert variant="warning" className="text-xs" data-testid="delivery-dialog-main-dirty-warning">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">
                  主仓库工作区存在{view.mainDirtyFilesCount > 0 ? ` ${view.mainDirtyFilesCount} 个` : ""}未提交改动，暂无法直接合入本地主干
                  {view.canCreateOrUpdatePr && view.hasOriginRemote
                    ? "；可改为创建/更新 PR（在独立 Worktree 执行，不受主仓库影响），或先提交/暂存主仓库改动。"
                    : "，请先提交或暂存主仓库改动后再合入。"}
                </AlertDescription>
                {view.canCreateOrUpdatePr && view.hasOriginRemote && onSwitchToPr && (
                  <AlertAction>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting}
                      data-testid="delivery-dialog-switch-pr-btn"
                      onClick={onSwitchToPr}
                    >
                      <span>{view.isPrUpdate ? `改为更新 PR #${view.pr?.number ?? ""}` : "改为创建 PR"}</span>
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            )}

            {view.behindCommits > 0 && (
              <Alert variant="warning" className="text-xs" data-testid="delivery-dialog-behind-main-warning">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">
                  主干已新增 {view.behindCommits} 个提交，当前沙箱尚未同步
                  {view.checksBaseDrifted || view.reviewBaseDrifted ? "，现有检查/审查基于旧主干" : ""}。建议先同步主干再合入，确认无影响也可直接合入。
                </AlertDescription>
                {onSyncMain && (
                  <AlertAction>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting || syncingMain}
                      loading={syncingMain}
                      data-testid="delivery-dialog-sync-main-btn"
                      onClick={onSyncMain}
                    >
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>先同步主干</span>
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            )}

            {signalNotices.length > 0 && (
              <div className="flex flex-wrap gap-2" data-testid="delivery-dialog-signals">
                {signalNotices.map((notice) => (
                  <Badge key={notice.key} size="sm" variant={notice.variant}>
                    {notice.text}
                  </Badge>
                ))}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="mgs-delivery-message" className="text-xs text-muted-foreground">标题</Label>
              <Input
                id="mgs-delivery-message"
                data-testid="delivery-subject-input"
                disabled={submitting}
                value={subject}
                onChange={(event) => onSubjectChange(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="mgs-delivery-body" className="text-xs text-muted-foreground">提交正文</Label>
              <Textarea
                id="mgs-delivery-body"
                data-testid="delivery-body-input"
                rows={4}
                disabled={submitting}
                value={body}
                onChange={(event) => onBodyChange(event.target.value)}
              />
            </div>

            {mode === "pr" && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="mgs-delivery-pr-body" className="text-xs text-muted-foreground">PR 正文</Label>
                <Textarea
                  id="mgs-delivery-pr-body"
                  data-testid="delivery-pr-body-input"
                  rows={6}
                  disabled={submitting}
                  value={prBody}
                  onChange={(event) => onPrBodyChange(event.target.value)}
                />
              </div>
            )}

            <div className="flex flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                {summarizerTarget ? (
                  <ModelTargetSettings
                    value={summarizerTarget}
                    harnesses={harnesses}
                    modelVisibility={modelVisibility}
                    onChange={onSummarizerChange}
                    selectTestId="delivery-summarizer-select"
                    effortTestId="delivery-summarizer-effort"
                    ariaLabel="总结模型"
                    effortTitle="思考深度"
                    disabled={suggesting || submitting}
                  />
                ) : (
                  <div>
                    <Skeleton className="h-8 w-full rounded-lg" />
                    <span className="sr-only">加载中…</span>
                  </div>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={!summarizerTarget || submitting || syncingMain}
                loading={suggesting}
                data-testid="delivery-generate-btn"
                onClick={() => onGenerateText(suggestDone)}
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                <span>{suggestDone ? "重新生成" : "生成提交文本"}</span>
              </Button>
            </div>

            {mode === "merge" && view.hasOriginRemote && (
              <Label className="cursor-pointer font-normal text-xs text-muted-foreground">
                <Checkbox
                  data-testid="delivery-push-after-merge-checkbox"
                  disabled={submitting}
                  checked={pushAfterMerge}
                  onCheckedChange={(value) => onPushAfterMergeChange(Boolean(value))}
                />
                <span>合入后自动推送到 origin（非强推）</span>
              </Label>
            )}

            {mode === "pr" && (
              <Label className="cursor-pointer font-normal text-xs text-muted-foreground">
                <Checkbox
                  data-testid="delivery-release-worktree-checkbox"
                  disabled={submitting}
                  checked={releaseAfterPr}
                  onCheckedChange={(value) => onReleaseAfterPrChange(Boolean(value))}
                />
                <span>推送后释放本地 Worktree</span>
              </Label>
            )}

            {submitError && (
              <Alert variant="error" className="text-xs" data-testid="delivery-submit-error">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">{submitError}</AlertDescription>
              </Alert>
            )}
          </DialogPanel>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" disabled={submitting || syncingMain} />}>
              取消
            </DialogClose>
            <Button
              type="submit"
              disabled={submitting || suggesting || syncingMain}
              loading={submitting}
              data-testid="deliver-confirm-btn"
            >
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
