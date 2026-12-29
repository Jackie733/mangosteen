import { useMemo, useState } from "react";
import { AlertTriangle, ArrowRightLeft, ExternalLink, FileDiff, Info, Play, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { GENERAL_WORKSPACE_ID, type AgentRunRecord, type ModelTarget, type RunFailureCategory, type TaskDetail } from "../../../core/types.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import { api, type HubStateResponse } from "../../api.ts";
import { formatModelLabel } from "../../lib/models.ts";
import { resolveDiffScopeStats } from "../../lib/diffLabels.ts";
import { resolveNodeHarnesses, resolveNodeModelVisibility } from "../../lib/nodeScope.ts";
import { invalidateProjectTasks } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertAction, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

const FAILURE_CATEGORY_LABEL: Record<RunFailureCategory, string> = {
  rate_limit: "限流 429",
  quota_exhausted: "额度已耗尽",
  hub_interrupted: "Hub 中断",
  timeout: "运行超时",
  context_overflow: "上下文超限",
  infra_error: "启动异常",
  execution_error: "执行失败",
};

function latestFailedRun(runs: readonly AgentRunRecord[]): AgentRunRecord | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if (r.action === "summarize" || (r.rewound && r.action !== "review")) continue;
    return r.status === "failed" ? r : null;
  }
  return null;
}

export function shouldShowTaskRecoveryBanner(detail: TaskDetail | null, isBusy: boolean): boolean {
  if (!detail) return false;
  const state = detail.state;
  if (state.status === "closed" || isBusy) return false;
  return Boolean(state.attentionReason || state.queuedTurns.length > 0);
}

export function TaskRecoveryBanner({
  projectId,
  detail,
  hub,
  isBusy,
  onViewDiff,
}: {
  projectId: string | null;
  detail: TaskDetail;
  hub?: HubStateResponse;
  isBusy: boolean;
  onViewDiff: () => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const patchDraft = useDraftStore((s) => s.patchDraft);
  const [working, setWorking] = useState<string | null>(null);

  const state = detail.state;
  const isClosed = state.status === "closed";
  const failedRun = useMemo(() => latestFailedRun(state.runs), [state.runs]);
  const hasAttentionFailure = Boolean(!isClosed && !isBusy && state.attentionReason && failedRun);
  const hasGeneralAttention = Boolean(!isClosed && !isBusy && state.attentionReason && !failedRun);
  const hasAnyAttention = hasAttentionFailure || hasGeneralAttention;
  const idleQueuedCount = !isClosed && !isBusy ? state.queuedTurns.length : 0;

  const harnesses = useMemo(() => resolveNodeHarnesses(hub, projectId), [hub, projectId]);
  const modelVisibility = useMemo(() => resolveNodeModelVisibility(hub, projectId), [hub, projectId]);
  const currentTarget = useMemo<ModelTarget>(() => {
    if (failedRun) {
      return {
        harness: failedRun.harness as ModelTarget["harness"],
        model: failedRun.model,
      };
    }
    return resolveConversationTarget(harnesses, state.runs, modelVisibility);
  }, [failedRun, harnesses, state.runs, modelVisibility]);

  const failoverTarget = detail.recoveryTarget;

  if (!hasAnyAttention && idleQueuedCount === 0) {
    return null;
  }

  const category: RunFailureCategory =
    failedRun?.failureCategory ?? (failedRun?.rateLimited ? "rate_limit" : "execution_error");
  const isRateOrQuota = category === "rate_limit" || category === "quota_exhausted";
  const isInterrupted = category === "hub_interrupted";
  const isReview = failedRun?.action === "review";
  const unavailableReview = isReview && (!failedRun.reviewInput || failedRun.rewound);
  const isContextOverflow = !isReview && category === "context_overflow";
  const isGeneral = projectId === GENERAL_WORKSPACE_ID;
  const diffScopeStats = resolveDiffScopeStats({ stats: detail.diffStats });
  const hasDiff = !isGeneral && diffScopeStats.hasChanges;
  const draftKey = state.id;
  const pr = state.delivery?.pr ?? null;

  const alertVariant: "info" | "warning" | "error" = !hasAnyAttention
    ? "info"
    : hasGeneralAttention
      ? "warning"
      : isRateOrQuota || isInterrupted
        ? "warning"
        : "error";

  const dispatchContinuation = async (target: ModelTarget, text: string, actionKey: string, updateComposerModel: boolean) => {
    setWorking(actionKey);
    try {
      if (failedRun?.action === "review") {
        await api.retryReview(state.id, {
          runId: failedRun.id,
          revision: state.revision,
          idempotencyKey: failedRun.id,
          ...(updateComposerModel ? { target } : {}),
        }, projectId);
      } else {
        await api.dispatchTurn(state.id, {
          text,
          mode: failedRun?.action === "plan" ? "plan" : failedRun?.action === "turn" ? "auto" : state.mode,
          runnerOverride: target,
          dispatch: "send",
        }, projectId);
        if (updateComposerModel) patchDraft(draftKey, { runnerOverride: target });
      }
      invalidateProjectTasks(projectId, state.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "继续执行失败", "error");
    } finally {
      setWorking(null);
    }
  };

  const handleCompact = async () => {
    setWorking("compact");
    try {
      await api.dispatchTurn(state.id, { text: "/compact", dispatch: "send" }, projectId);
      invalidateProjectTasks(projectId, state.id);
      showToast("已执行 /compact 压缩上下文，现在可以重试", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "压缩上下文失败", "error");
    } finally {
      setWorking(null);
    }
  };

  const handleDrainQueue = async () => {
    setWorking("drain");
    try {
      await api.drainTaskQueue(state.id, projectId);
      invalidateProjectTasks(projectId, state.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "恢复排队消息失败", "error");
    } finally {
      setWorking(null);
    }
  };

  const handleClearQueue = async () => {
    setWorking("clear-queue");
    try {
      await api.clearTaskQueue(state.id, projectId);
      invalidateProjectTasks(projectId, state.id);
      showToast("已清空待发队列", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "清空队列失败", "error");
    } finally {
      setWorking(null);
    }
  };

  const handleDismiss = async () => {
    setWorking("dismiss");
    try {
      await api.dismissTaskAttention(state.id, projectId);
      invalidateProjectTasks(projectId, state.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "忽略失败", "error");
    } finally {
      setWorking(null);
    }
  };

  const failoverLabel = failoverTarget ? formatModelLabel(harnesses, failoverTarget.harness, failoverTarget.model) : null;

  const stripToneClass =
    alertVariant === "error"
      ? "bg-[var(--status-danger-soft)]"
      : alertVariant === "warning"
        ? "bg-[var(--status-warning-soft)]"
        : "bg-[var(--status-info-soft)]";

  return (
    <div
      className={`shrink-0 border-b border-border/70 px-3 py-1.5 sm:px-4 ${stripToneClass}`}
    >
      <Alert
        variant={alertVariant}
        data-testid="task-recovery-banner"
        data-failure-category={hasAttentionFailure ? category : hasGeneralAttention ? "attention" : "queued_idle"}
        className="border-0 bg-transparent p-0 text-xs shadow-none"
      >
        {alertVariant === "info" ? (
          <Info aria-hidden="true" />
        ) : (
          <AlertTriangle aria-hidden="true" />
        )}
        <AlertDescription className="flex flex-wrap items-center gap-2 text-foreground">
          {hasAttentionFailure ? (
            <>
              <Badge size="sm" variant={isRateOrQuota || isInterrupted ? "warning" : "error"}>
                {isReview && "审查 · "}{FAILURE_CATEGORY_LABEL[category]}
              </Badge>
              {state.attentionReason && state.attentionReason !== FAILURE_CATEGORY_LABEL[category] && (
                <span className="font-medium text-foreground">
                  {state.attentionReason}
                </span>
              )}
              {failoverTarget === null && !unavailableReview && (
                <span>暂无可用备用模型，可手动切换模型重试</span>
              )}
              {isReview && !unavailableReview && <span>重试将读取原快照，新改动请用 /review 审查</span>}
              {unavailableReview && <span>原审查快照不可用，请用 /review 审查当前改动</span>}
              {isInterrupted && hasDiff && (
                <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                  {diffScopeStats.shortFileCountLabel} · {diffScopeStats.additionsLabel} {diffScopeStats.deletionsLabel}
                </Badge>
              )}
            </>
          ) : hasGeneralAttention ? (
            <>
              <Badge size="sm" variant="warning">
                {pr ? `PR #${pr.number}` : "需要处理"}
              </Badge>
              <span className="font-medium text-foreground">
                {state.attentionReason}
              </span>
            </>
          ) : (
            <span className="font-medium text-foreground tabular-nums">
              {idleQueuedCount} 条排队消息
            </span>
          )}
        </AlertDescription>

        <AlertAction className="flex-wrap items-center gap-2">
          {hasAttentionFailure && isContextOverflow && (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={working !== null}
              loading={working === "compact"}
              data-testid="recovery-compact-btn"
              onClick={() => void handleCompact()}
            >
              <Sparkles aria-hidden="true" className="size-3.5" />
              <span>执行 /compact</span>
            </Button>
          )}

          {hasAttentionFailure && !unavailableReview && failoverTarget && failoverLabel && (
            <Button
              type="button"
              size="xs"
              variant={isRateOrQuota ? "default" : "outline"}
              disabled={working !== null}
              loading={working === "failover"}
              data-testid="recovery-switch-model-btn"
              onClick={() =>
                void dispatchContinuation(
                  failoverTarget,
                  `上一轮运行因「${FAILURE_CATEGORY_LABEL[category]}」中断，请基于当前工作区与 Handoff 继续完成任务。`,
                  "failover",
                  true,
                )
              }
            >
              <ArrowRightLeft aria-hidden="true" className="size-3.5" />
              <span>{isReview ? "换模型审查" : "换模型继续"} ({failoverLabel})</span>
            </Button>
          )}

          {hasAttentionFailure && !unavailableReview && !isContextOverflow && (
            <Button
              type="button"
              size="xs"
              variant={isInterrupted && !failoverTarget ? "default" : "outline"}
              disabled={working !== null}
              loading={working === "continue"}
              data-testid="recovery-continue-btn"
              onClick={() =>
                void dispatchContinuation(
                  currentTarget,
                  isInterrupted
                    ? "上次运行因 Hub 重启中断，请检查当前工作区改动与检查点并继续完成任务。"
                    : "上一轮运行失败，请检查当前状态并继续完成刚才的任务。",
                  "continue",
                  false,
                )
              }
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              <span>{isReview ? "重试审查" : isInterrupted ? "基于当前改动继续" : "重试当前模型"}</span>
            </Button>
          )}

          {hasAttentionFailure && isInterrupted && hasDiff && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={working !== null}
              data-testid="recovery-view-diff-btn"
              onClick={onViewDiff}
            >
              <FileDiff aria-hidden="true" className="size-3.5" />
              <span>查看 Diff</span>
            </Button>
          )}

          {idleQueuedCount > 0 && (
            <>
              <Button
                type="button"
                size="xs"
                variant={hasAttentionFailure ? "outline" : "default"}
                disabled={working !== null}
                loading={working === "drain"}
                data-testid="recovery-drain-queue-btn"
                onClick={() => void handleDrainQueue()}
              >
                <Play aria-hidden="true" className="size-3.5" />
                <span className="tabular-nums">继续执行队列 ({idleQueuedCount})</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={working !== null}
                loading={working === "clear-queue"}
                data-testid="recovery-clear-queue-btn"
                onClick={() => void handleClearQueue()}
              >
                <Trash2 aria-hidden="true" className="size-3.5" />
                <span>清空队列</span>
              </Button>
            </>
          )}

          {hasGeneralAttention && pr?.url && (
            <Button
              size="xs"
              variant="outline"
              data-testid="recovery-pr-link-btn"
              render={<a href={pr.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              <span>查看 PR #{pr.number}</span>
            </Button>
          )}

          {hasAnyAttention && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={working !== null}
              loading={working === "dismiss"}
              data-testid="recovery-dismiss-btn"
              aria-label="忽略提示"
              title="忽略提示"
              onClick={() => void handleDismiss()}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </AlertAction>
      </Alert>
    </div>
  );
}
