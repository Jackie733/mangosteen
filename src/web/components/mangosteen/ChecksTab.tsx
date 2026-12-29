import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Play,
  Settings,
  ShieldCheck,
  SkipForward,
  Square,
  Wrench,
  XCircle,
} from "lucide-react";
import type { ModelTarget, TaskCheckResult, TaskDetail } from "../../../core/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { api, type SandboxPreviewInfo } from "../../api.ts";
import { isFailedCheckResult } from "../../../core/check_fix_prompt.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { cn } from "../../lib/utils.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Separator } from "../ui/separator.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";

export type CheckLogEntryState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "loaded"; log: string }
  | { status: "error"; message: string };

export const IDLE_CHECK_LOG_ENTRY: CheckLogEntryState = { status: "idle" };

export function shouldFetchCheckLogOnExpand(entry: CheckLogEntryState | undefined): boolean {
  return !entry || entry.status === "idle" || entry.status === "error";
}

export function formatCheckLogErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return "无法读取日志";
}

export function ChecksTab({
  projectId,
  taskId,
  detail,
  preview,
  checksConfigured = true,
  previewCommand,
  harnesses,
  modelVisibility,
  reviewerTarget,
  isClosed,
  isRunning = false,
  busyAction,
  onRunChecks,
  onAskFixChecks,
  onRunReview,
  onChangeReviewer,
  onConfigureChecks,
  onConfigurePreview,
  onStartPreview,
  onStopPreview,
}: {
  projectId: string | null;
  taskId: string;
  detail: TaskDetail;
  preview: SandboxPreviewInfo;
  checksConfigured?: boolean;
  previewCommand: string | undefined;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  reviewerTarget: ModelTarget | null;
  isClosed: boolean;
  isRunning?: boolean;
  busyAction: string | null;
  onRunChecks: (opts?: { forceFresh?: boolean }) => Promise<void> | void;
  onAskFixChecks?: (failedResults: TaskCheckResult[]) => Promise<void> | void;
  onRunReview: () => Promise<void> | void;
  onChangeReviewer: (target: ModelTarget) => void;
  onConfigureChecks?: () => void;
  onConfigurePreview?: () => void;
  onStartPreview: () => Promise<void> | void;
  onStopPreview: () => Promise<void> | void;
}) {
  const [openCheckLogId, setOpenCheckLogId] = useState<string | null>(null);
  const [checkLogEntries, setCheckLogEntries] = useState<Record<string, CheckLogEntryState>>({});
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);
  const requestSeqRef = useRef<Record<string, number>>({});
  const scopeKeyRef = useRef<string>(`${projectId ?? "__local__"}::${taskId}`);
  const state = detail.state;

  useEffect(() => {
    const nextScope = `${projectId ?? "__local__"}::${taskId}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    requestSeqRef.current = {};
    setOpenCheckLogId(null);
    setCheckLogEntries({});
    setCopiedLogId(null);
  }, [projectId, taskId]);

  const fetchCheckLog = async (resultId: string) => {
    const scopeAtStart = `${projectId ?? "__local__"}::${taskId}`;
    const nextSeq = (requestSeqRef.current[resultId] ?? 0) + 1;
    requestSeqRef.current[resultId] = nextSeq;
    setCheckLogEntries((prev) => ({ ...prev, [resultId]: { status: "loading" } }));
    try {
      const res = await api.getCheckLog(taskId, resultId, projectId);
      if (scopeKeyRef.current !== scopeAtStart || requestSeqRef.current[resultId] !== nextSeq) return;
      setCheckLogEntries((prev) => ({ ...prev, [resultId]: { status: "loaded", log: res.log } }));
    } catch (err) {
      if (scopeKeyRef.current !== scopeAtStart || requestSeqRef.current[resultId] !== nextSeq) return;
      setCheckLogEntries((prev) => ({
        ...prev,
        [resultId]: { status: "error", message: formatCheckLogErrorMessage(err) },
      }));
    }
  };

  const handleToggleCheckLog = async (resultId: string, nextOpen: boolean) => {
    if (!nextOpen) {
      setOpenCheckLogId((prev) => (prev === resultId ? null : prev));
      return;
    }
    setOpenCheckLogId(resultId);
    if (shouldFetchCheckLogOnExpand(checkLogEntries[resultId])) {
      await fetchCheckLog(resultId);
    }
  };

  const handleCopyCheckLog = async (resultId: string, text: string) => {
    await copyTextToClipboard(text);
    setCopiedLogId(resultId);
    window.setTimeout(() => {
      setCopiedLogId((prev) => (prev === resultId ? null : prev));
    }, 1500);
  };

  const latestChecks = state.latestChecks;
  const results = latestChecks?.results ?? [];
  const passedCount = results.filter((r) => r.passed && !r.skipped && !r.cancelled && r.outcome !== "cancelled").length;
  const failedResults = results.filter((r) => isFailedCheckResult(r));
  const failedCount = failedResults.length;
  const isPartial = Boolean(latestChecks?.allPassed && latestChecks?.partial && !detail.checksStale);
  const totalApplicable =
    isPartial && typeof latestChecks?.applicableCount === "number" ? latestChecks.applicableCount : results.length;
  const isAlreadyFullGreen = Boolean(latestChecks && latestChecks.allPassed && !latestChecks.partial && !detail.checksStale);
  const runButtonLabel = isPartial ? "补全运行" : isAlreadyFullGreen ? "重新运行" : "运行";

  const currentPartialBlockingReview = useMemo(() => {
    if (isClosed || state.latestReview || !detail.currentCodeTreeHash || !detail.currentBaseBranchHead) return null;
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const report = state.messages[i]?.reviewReport;
      if (
        !report ||
        report.evidence?.coverage !== "partial" ||
        report.reviewedCodeTreeHash !== detail.currentCodeTreeHash ||
        report.reviewedBaseBranchHead !== detail.currentBaseBranchHead
      ) {
        continue;
      }
      const allWaived =
        Array.isArray(report.findings) &&
        report.findings.length > 0 &&
        report.findings.every((f) => f.disposition === "waived");
      if (!allWaived && report.verdict === "block") {
        return report;
      }
    }
    return null;
  }, [isClosed, state.latestReview, state.messages, detail.currentCodeTreeHash, detail.currentBaseBranchHead]);
  const reviewSummaryText = state.latestReview?.summary ?? currentPartialBlockingReview?.summary ?? null;

  return (
    <div className="flex flex-col gap-6 text-xs">
      {/* Section 1: Project Checks */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">检查</h3>
            {results.length > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {failedCount > 0
                  ? `${failedCount} 失败`
                  : isPartial
                    ? `已验证 ${passedCount}/${totalApplicable}`
                    : `${passedCount}/${results.length} 通过`}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {!isClosed && failedCount > 0 && onAskFixChecks && (
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction !== null || isRunning}
                data-testid="checks-tab-ask-fix-btn"
                title={isRunning ? "运行中，结束后可用" : "让主程修复失败项"}
                onClick={() => void onAskFixChecks(failedResults)}
              >
                <Wrench aria-hidden="true" className="size-3" />
                <span>让主程修复</span>
              </Button>
            )}
            {(checksConfigured || results.length > 0) && (
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction !== null || isRunning}
                loading={busyAction === "checks"}
                data-testid="checks-tab-run-btn"
                title={isRunning ? "运行中，结束后可用" : undefined}
                onClick={() => void onRunChecks({ forceFresh: isAlreadyFullGreen })}
              >
                <Play aria-hidden="true" className="size-3" />
                <span>{runButtonLabel}</span>
              </Button>
            )}
          </div>
        </div>

        {results.length > 0 ? (
          <div className="flex flex-col gap-2">
            {!isClosed && detail.checksStale && (
              <Alert variant="warning" className="py-2 text-xs">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription>
                  {detail.checksBaseDrifted
                    ? "主干已推进，当前检查基于旧基线（建议同步主干后重新运行）"
                    : "检查结果已过期"}
                </AlertDescription>
              </Alert>
            )}
            <div className="divide-y divide-border">
              {results.map((r) => {
                const isOpen = openCheckLogId === r.id;
                const isCancelled = r.cancelled || r.outcome === "cancelled";
                const logEntry = checkLogEntries[r.id] ?? IDLE_CHECK_LOG_ENTRY;
                const logContent =
                  logEntry.status === "loaded"
                    ? (logEntry.log || "(无输出)")
                    : (r.outputPreview || "(无输出)");
                const showAskFix = !isClosed && isFailedCheckResult(r) && Boolean(onAskFixChecks);
                const showCopy = logEntry.status !== "loading" && logEntry.status !== "error";
                const hasToolbar = showAskFix || showCopy;
                return (
                  <Collapsible
                    key={r.id}
                    open={isOpen}
                    onOpenChange={(next) => void handleToggleCheckLog(r.id, next)}
                    className="py-1 first:pt-0 last:pb-0"
                  >
                    <CollapsibleTrigger
                      render={
                        <button
                          type="button"
                          data-testid={`check-item-toggle-${r.id}`}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-2 -mx-2 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        />
                      }
                    >
                      <div className="flex min-w-0 items-center gap-2 font-medium">
                        {r.skipped ? (
                          <SkipForward aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : isCancelled ? (
                          <Square aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : r.passed ? (
                          <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                        ) : (
                          <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
                        )}
                        <span className="shrink-0 text-sm text-foreground">{r.name}</span>
                        {r.skipped && (
                          <Badge size="sm" variant="secondary" className="shrink-0 font-normal">
                            已跳过
                          </Badge>
                        )}
                        {isCancelled && !r.skipped && (
                          <Badge size="sm" variant="secondary" className="shrink-0 font-normal">
                            已取消
                          </Badge>
                        )}
                        {r.reusedFromRun && r.passed && !r.skipped && (
                          <Badge size="sm" variant="secondary" className="shrink-0 font-normal">
                            轮内已验证
                          </Badge>
                        )}
                        <span className="truncate font-mono text-xs font-normal text-muted-foreground">
                          {r.command}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                        <span className="tabular-nums">
                          {r.skipped
                            ? (r.skipReason ?? "未命中路径")
                            : isCancelled
                              ? "已取消"
                              : `${(r.durationMs / 1000).toFixed(1)}s`}
                        </span>
                        <ChevronDown
                          aria-hidden="true"
                          className={cn(
                            "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                            isOpen && "rotate-180",
                          )}
                        />
                      </div>
                    </CollapsibleTrigger>

                    <CollapsiblePanel>
                      <div className="my-2 overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)]">
                        {hasToolbar && (
                          <div className="flex items-center justify-end gap-1 px-2 pt-2 pb-1">
                            {showAskFix && onAskFixChecks && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={busyAction !== null || isRunning}
                                data-testid={`checks-item-ask-fix-${r.checkId}`}
                                onClick={() => void onAskFixChecks([r])}
                              >
                                <Wrench aria-hidden="true" className="size-3" />
                                <span>让主程修复</span>
                              </Button>
                            )}
                            {showCopy && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                aria-label={`复制 ${r.name} 日志`}
                                onClick={() => void handleCopyCheckLog(r.id, logContent)}
                              >
                                {copiedLogId === r.id ? (
                                  <>
                                    <Check aria-hidden="true" className="size-3 text-success-foreground" />
                                    <span>已复制</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy aria-hidden="true" className="size-3" />
                                    <span>复制</span>
                                  </>
                                )}
                              </Button>
                            )}
                          </div>
                        )}
                        {logEntry.status === "loading" ? (
                          <div
                            data-testid={`check-log-loading-${r.id}`}
                            className={cn(
                              "flex items-center gap-2 px-3 pb-3 text-xs text-muted-foreground",
                              !hasToolbar && "pt-3",
                            )}
                          >
                            <Spinner className="size-3" />
                            <span>加载中…</span>
                          </div>
                        ) : logEntry.status === "error" ? (
                          <div
                            data-testid={`check-log-error-${r.id}`}
                            className={cn("px-3 pb-3", !hasToolbar && "pt-3")}
                          >
                            <Alert variant="error" className="py-2 text-xs">
                              <AlertTriangle aria-hidden="true" />
                              <AlertTitle>日志读取失败</AlertTitle>
                              <AlertDescription className="break-words text-foreground">
                                {logEntry.message}
                              </AlertDescription>
                              <AlertAction>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  data-testid={`check-log-retry-${r.id}`}
                                  onClick={() => void fetchCheckLog(r.id)}
                                >
                                  重试
                                </Button>
                              </AlertAction>
                            </Alert>
                          </div>
                        ) : (
                          <ScrollArea className="h-auto" viewportProps={{ className: "max-h-60" }} overscrollContain>
                            <pre
                              data-testid={`check-log-content-${r.id}`}
                              className={cn(
                                "px-3 pb-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground",
                                !hasToolbar && "pt-3",
                              )}
                            >
                              {logContent}
                            </pre>
                          </ScrollArea>
                        )}
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                );
              })}
            </div>
          </div>
        ) : (
          <Empty className="gap-3 rounded-xl bg-[var(--surface-sunken)] px-4 py-6">
            <EmptyHeader className="gap-1">
              <EmptyTitle className="text-xs font-medium text-foreground">
                {checksConfigured ? "暂无记录" : "未配置"}
              </EmptyTitle>
            </EmptyHeader>
            {!checksConfigured && onConfigureChecks && (
              <EmptyContent>
                <Button type="button" size="xs" variant="outline" onClick={onConfigureChecks}>
                  <Settings aria-hidden="true" className="size-3" />
                  <span>配置</span>
                </Button>
              </EmptyContent>
            )}
          </Empty>
        )}
      </section>

      <Separator />

      {/* Section 2: Manual Code Review (flat section, preserving testid) */}
      <section className="flex flex-col gap-3" data-testid="manual-review-card">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">代码审查</h3>
            {state.latestReview && !detail.reviewStale && (
              <Badge
                size="sm"
                variant={
                  state.latestReview.verdict === "pass"
                    ? "success"
                    : state.latestReview.verdict === "concern"
                      ? "warning"
                      : "error"
                }
              >
                {state.latestReview.verdict === "pass"
                  ? "通过"
                  : state.latestReview.verdict === "concern"
                    ? "存在关注点"
                    : "建议修复"}
              </Badge>
            )}
            {!isClosed && currentPartialBlockingReview && (
              <>
                <Badge size="sm" variant="warning" data-testid="checks-tab-partial-review-badge">
                  部分覆盖
                </Badge>
                <Badge size="sm" variant="error" data-testid="checks-tab-partial-block-badge">
                  建议修复
                </Badge>
              </>
            )}
            {!isClosed && detail.reviewStale && !currentPartialBlockingReview && (
              <Badge size="sm" variant="secondary">
                {!detail.currentCodeTreeHash || !detail.currentBaseBranchHead ? "待核实" : detail.reviewBaseDrifted ? "基线已过期" : "无适用结论"}
              </Badge>
            )}
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="manual-review-btn"
            disabled={isClosed || !reviewerTarget || busyAction !== null}
            loading={busyAction === "review"}
            onClick={() => void onRunReview()}
          >
            <ShieldCheck aria-hidden="true" className="size-3" />
            <span>审查</span>
          </Button>
        </div>

        {reviewerTarget ? (
          <ModelTargetSettings
            value={reviewerTarget}
            harnesses={harnesses}
            modelVisibility={modelVisibility}
            onChange={onChangeReviewer}
            selectTestId="manual-review-select"
            effortTestId="manual-review-effort"
            ariaLabel="审查模型"
            effortTitle="审查模型思考深度"
            disabled={isClosed || busyAction === "review"}
          />
        ) : (
          <Skeleton className="h-7 w-full rounded-lg" />
        )}

        {reviewSummaryText && (
          <p className="line-clamp-2 border-s-2 border-border ps-3 text-xs leading-relaxed text-muted-foreground">
            {reviewSummaryText}
          </p>
        )}
      </section>

      <Separator />

      {/* Section 3: Sandbox Preview */}
      <section className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex flex-col gap-1">
          <h3 className="text-sm font-semibold text-foreground">沙箱预览</h3>
          {previewCommand || preview.command ? (
            <div
              className="truncate font-mono text-xs text-muted-foreground"
              title={previewCommand || preview.command}
            >
              {previewCommand || `${preview.command}（自动探测）`}
            </div>
          ) : (
            <div className="truncate text-xs text-muted-foreground">
              启动时自动探测预览命令
            </div>
          )}
        </div>
        {preview.state === "running" ? (
          <div className="flex shrink-0 items-center gap-2">
            {preview.url && (
              <Button
                size="xs"
                render={<a href={preview.url} target="_blank" rel="noreferrer" />}
              >
                <span>打开预览</span>
                <ExternalLink aria-hidden="true" className="size-3" />
              </Button>
            )}
            <Button
              size="icon-xs"
              variant="destructive"
              aria-label="停止预览"
              title="停止预览"
              onClick={() => void onStopPreview()}
            >
              <Square aria-hidden="true" className="size-3" />
            </Button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1.5">
            {!previewCommand && onConfigurePreview && (
              <Button type="button" size="xs" variant="ghost" onClick={onConfigurePreview}>
                <Settings aria-hidden="true" className="size-3" />
                <span>配置</span>
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              loading={busyAction === "start-preview"}
              onClick={() => void onStartPreview()}
            >
              <Play aria-hidden="true" className="size-3" />
              <span>启动</span>
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
