import { useState } from "react";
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
  XCircle,
} from "lucide-react";
import type { ModelTarget, TaskDetail } from "../../../core/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { api, type SandboxPreviewInfo } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { cn } from "../../lib/utils.ts";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Separator } from "../ui/separator.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";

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
  busyAction,
  onRunChecks,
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
  busyAction: string | null;
  onRunChecks: () => Promise<void> | void;
  onRunReview: () => Promise<void> | void;
  onChangeReviewer: (target: ModelTarget) => void;
  onConfigureChecks?: () => void;
  onConfigurePreview?: () => void;
  onStartPreview: () => Promise<void> | void;
  onStopPreview: () => Promise<void> | void;
}) {
  const [openCheckLogId, setOpenCheckLogId] = useState<string | null>(null);
  const [checkLogs, setCheckLogs] = useState<Record<string, string>>({});
  const [loadingLogId, setLoadingLogId] = useState<string | null>(null);
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);
  const state = detail.state;

  const handleToggleCheckLog = async (resultId: string, nextOpen: boolean) => {
    if (!nextOpen) {
      setOpenCheckLogId((prev) => (prev === resultId ? null : prev));
      return;
    }
    setOpenCheckLogId(resultId);
    if (checkLogs[resultId] === undefined) {
      setLoadingLogId(resultId);
      try {
        const res = await api.getCheckLog(taskId, resultId, projectId);
        setCheckLogs((prev) => ({ ...prev, [resultId]: res.log }));
      } catch {
        setCheckLogs((prev) => ({ ...prev, [resultId]: "(无法读取日志)" }));
      } finally {
        setLoadingLogId((prev) => (prev === resultId ? null : prev));
      }
    }
  };

  const handleCopyCheckLog = async (resultId: string, text: string) => {
    await copyTextToClipboard(text);
    setCopiedLogId(resultId);
    window.setTimeout(() => {
      setCopiedLogId((prev) => (prev === resultId ? null : prev));
    }, 1500);
  };

  const results = state.latestChecks?.results ?? [];
  const passedCount = results.filter((r) => r.passed && !r.skipped).length;
  const failedCount = results.filter((r) => !r.passed && !r.skipped && !r.cancelled && r.outcome !== "cancelled").length;

  return (
    <div className="flex flex-col gap-5 text-xs">
      {/* Section 1: Project Checks (flat hairline-divided list) */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">项目检查</h3>
            {results.length > 0 && (
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {failedCount > 0 ? `${failedCount} 项失败` : `${passedCount}/${results.length} 通过`}
              </span>
            )}
          </div>
          {(checksConfigured || results.length > 0) && (
            <Button
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              loading={busyAction === "checks"}
              onClick={() => void onRunChecks()}
            >
              <Play aria-hidden="true" className="size-3" />
              <span>运行 Checks</span>
            </Button>
          )}
        </div>

        {results.length > 0 ? (
          <div className="flex flex-col gap-2">
            {!isClosed && detail.checksStale && (
              <Alert variant="warning" className="py-2 text-xs">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription>检查结果已过期</AlertDescription>
              </Alert>
            )}
            <div className="divide-y divide-border/50">
              {results.map((r) => {
                const isOpen = openCheckLogId === r.id;
                const isCancelled = r.cancelled || r.outcome === "cancelled";
                const logContent = checkLogs[r.id] ?? r.outputPreview ?? "(无输出)";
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
                          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 -mx-2 text-left transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
                        <span className="shrink-0 text-foreground">{r.name}</span>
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
                        <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                          {r.command}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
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
                            "size-3.5 transition-transform duration-150",
                            isOpen && "rotate-180",
                          )}
                        />
                      </div>
                    </CollapsibleTrigger>

                    <CollapsiblePanel>
                      <div className="mt-1.5 mb-1.5 overflow-hidden rounded-e-lg border-s-2 border-border bg-muted/40">
                        <div className="flex items-center justify-end px-2.5 pt-1.5 pb-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label={`复制 ${r.name} 日志`}
                            onClick={() => void handleCopyCheckLog(r.id, logContent)}
                            className="h-5 px-1.5 text-[11px]"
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
                        </div>
                        {loadingLogId === r.id ? (
                          <div className="flex items-center gap-2 px-2.5 pb-2.5 text-[11px] text-muted-foreground">
                            <Spinner className="size-3" />
                            <span>加载完整日志…</span>
                          </div>
                        ) : (
                          <ScrollArea className="h-auto" viewportProps={{ className: "max-h-60" }} overscrollContain>
                            <pre className="px-2.5 pb-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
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
          <Empty className="gap-2.5 rounded-xl bg-muted/30 px-4 py-6">
            <EmptyHeader className="gap-1">
              <EmptyTitle className="text-xs font-medium text-foreground">
                {checksConfigured ? "暂无检查记录" : "尚未配置 Checks"}
              </EmptyTitle>
            </EmptyHeader>
            {!checksConfigured && onConfigureChecks && (
              <EmptyContent>
                <Button type="button" size="xs" variant="outline" onClick={onConfigureChecks}>
                  <Settings aria-hidden="true" className="size-3" />
                  <span>配置 Checks</span>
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
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <h3 className="text-xs font-semibold text-foreground">代码审查</h3>
            {state.latestReview && (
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
            {!isClosed && state.latestReview && detail.reviewStale && (
              <Badge size="sm" variant="secondary">已过期</Badge>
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
            <span>执行审查</span>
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

        {state.latestReview?.summary && (
          <p className="line-clamp-2 border-s-2 border-border ps-2.5 text-[11px] leading-relaxed text-muted-foreground">
            {state.latestReview.summary}
          </p>
        )}
      </section>

      <Separator />

      {/* Section 3: Sandbox Preview (flat row) */}
      <section className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex flex-col gap-0.5">
          <h3 className="text-xs font-semibold text-foreground">沙箱预览</h3>
          {previewCommand && (
            <div className="truncate font-mono text-[11px] text-muted-foreground" title={previewCommand}>
              {previewCommand}
            </div>
          )}
        </div>
        {preview.state === "running" ? (
          <div className="flex shrink-0 items-center gap-1.5">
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
        ) : !previewCommand && onConfigurePreview ? (
          <Button type="button" size="xs" variant="outline" onClick={onConfigurePreview}>
            <Settings aria-hidden="true" className="size-3" />
            <span>配置预览</span>
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={!previewCommand || busyAction !== null}
            loading={busyAction === "start-preview"}
            onClick={() => void onStartPreview()}
          >
            <Play aria-hidden="true" className="size-3" />
            <span>启动预览</span>
          </Button>
        )}
      </section>
    </div>
  );
}
