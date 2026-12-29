import { useEffect, useMemo, useState } from "react";
import { Activity, Check, ChevronDown, Copy, CornerDownRight, FileCode2, FileText, ListTree } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  buildRunIndexMap,
  formatRunDuration,
  formatRunErrorSummary,
  formatRunFullTimestamp,
  formatRunStartedAt,
  formatRunTimeTooltip,
  getRunCodeChangedMeta,
  getRunFailureCategoryMeta,
  getRunHandoffModeMeta,
  getRunStatusMeta,
  isValidRunTimestamp,
  resolveParentRunLink,
} from "../../lib/runDisplay.ts";
import {
  formatCompactTokens,
  formatCostUsd,
  formatDurationBrief,
  summarizeTaskRuns,
} from "../../lib/runUsage.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
import { ExecutionSteps } from "./ExecutionSteps.tsx";

type RunDetailMode = "steps" | "log";

export function RunsTab({
  projectId,
  taskId,
  runs,
  nowMs: controlledNowMs,
}: {
  projectId: string | null;
  taskId: string;
  runs: AgentRunRecord[];
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
}) {
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [viewModeByRun, setViewModeByRun] = useState<Record<string, RunDetailMode>>({});
  const [runLogs, setRunLogs] = useState<Record<string, string>>({});
  const [loadingLogId, setLoadingLogId] = useState<string | null>(null);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const [liveNowMs, setLiveNowMs] = useState<number>(() => controlledNowMs ?? Date.now());

  const hasRunningRun = useMemo(() => runs.some((run) => run.status === "running"), [runs]);

  useEffect(() => {
    if (controlledNowMs !== undefined) return;
    if (!hasRunningRun) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [controlledNowMs, hasRunningRun]);

  const effectiveNowMs = controlledNowMs ?? liveNowMs;

  const summary = useMemo(() => summarizeTaskRuns(runs), [runs]);
  const runIndexMap = useMemo(() => buildRunIndexMap(runs), [runs]);
  const orderedRuns = useMemo(() => [...runs].reverse(), [runs]);

  const ensureRunLog = async (runId: string) => {
    if (runLogs[runId] !== undefined) return;
    setLoadingLogId(runId);
    try {
      const res = await api.getRunLog(taskId, runId, projectId);
      setRunLogs((prev) => ({ ...prev, [runId]: res.log || "(空日志)" }));
    } catch (err) {
      setRunLogs((prev) => ({ ...prev, [runId]: `读取日志失败: ${String(err)}` }));
    } finally {
      setLoadingLogId((prev) => (prev === runId ? null : prev));
    }
  };

  const handleToggleRun = async (run: AgentRunRecord, nextOpen: boolean) => {
    if (!nextOpen) {
      setOpenRunId((prev) => (prev === run.id ? null : prev));
      return;
    }
    setOpenRunId(run.id);
    const preferredMode: RunDetailMode = viewModeByRun[run.id] ?? (run.tracePath ? "steps" : "log");
    if (preferredMode === "log") {
      await ensureRunLog(run.id);
    }
  };

  const switchMode = async (runId: string, mode: RunDetailMode) => {
    setViewModeByRun((prev) => ({ ...prev, [runId]: mode }));
    if (mode === "log") {
      await ensureRunLog(runId);
    }
  };

  const handleCopyLog = async (runId: string) => {
    const text = runLogs[runId];
    if (!text) return;
    await copyTextToClipboard(text);
    setCopiedRunId(runId);
    window.setTimeout(() => {
      setCopiedRunId((prev) => (prev === runId ? null : prev));
    }, 1500);
  };

  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      {/* Single stat strip (flat surface + hairline dividers) */}
      {runs.length > 0 && (
        <div
          className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)] @[380px]:grid-cols-4 @[380px]:divide-y-0 @[380px]:divide-x"
          data-testid="runs-usage-summary"
        >
          <div className="px-3 py-2">
            <div className="text-xs text-muted-foreground">耗时</div>
            <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
              {formatDurationBrief(summary.totalDurationMs)}
            </div>
          </div>

          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  tabIndex={0}
                  className="px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <div className="text-xs text-muted-foreground">Token</div>
                  <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                    {summary.totalTokens > 0 ? formatCompactTokens(summary.totalTokens) : "—"}
                  </div>
                </div>
              }
            />
            <TooltipPopup>
              输入 {formatCompactTokens(summary.inputTokens)} · 输出 {formatCompactTokens(summary.outputTokens)}
            </TooltipPopup>
          </Tooltip>

          <div className="px-3 py-2">
            <div className="text-xs text-muted-foreground">缓存</div>
            <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
              {summary.cacheHitRate !== null ? `${Math.round(summary.cacheHitRate * 100)}%` : "—"}
            </div>
          </div>

          <div className="px-3 py-2">
            <div className="text-xs text-muted-foreground">费用</div>
            <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
              {summary.hasCostData ? formatCostUsd(summary.totalCostUsd, summary.hasEstimatedCost) : "—"}
            </div>
          </div>
        </div>
      )}

      {runs.length === 0 ? (
        <Empty className="gap-2 rounded-xl bg-[var(--surface-sunken)] px-4 py-8">
          <EmptyHeader className="gap-1">
            <Activity aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
            <EmptyTitle className="text-xs font-medium">暂无运行记录</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="run-tree min-w-0" data-testid="run-tree">
          {orderedRuns.map((run) => {
            const expanded = openRunId === run.id;
            const mode: RunDetailMode = viewModeByRun[run.id] ?? (run.tracePath ? "steps" : "log");
            const seq = runIndexMap.get(run.id)?.seq;
            const statusMeta = getRunStatusMeta(run.status);
            const modelLabel = `${run.harness}/${run.effectiveModel || run.model}`;
            const startedAtLabel = formatRunStartedAt(run.startedAt, effectiveNowMs);
            const timeTooltip = formatRunTimeTooltip(run);
            const fullStartedAt = formatRunFullTimestamp(run.startedAt);
            const fullEndedAt = formatRunFullTimestamp(run.endedAt);
            const durationLabel = formatRunDuration(run, effectiveNowMs);
            const handoffMeta = getRunHandoffModeMeta(run.handoffMode);
            const parentLink = resolveParentRunLink(run.parentRunId, runIndexMap);
            const failureMeta = getRunFailureCategoryMeta(run.failureCategory);
            const errorSummary = formatRunErrorSummary(run.errorSummary);
            const codeChangedMeta = getRunCodeChangedMeta(run.codeChanged);
            const hasSummaryLine = Boolean(failureMeta || errorSummary);
            const hasExpandedDetail = Boolean(
              fullStartedAt ||
                fullEndedAt ||
                parentLink ||
                handoffMeta ||
                codeChangedMeta ||
                failureMeta ||
                errorSummary ||
                run.exitCode !== null,
            );

            return (
              <Collapsible
                key={run.id}
                open={expanded}
                onOpenChange={(next) => void handleToggleRun(run, next)}
                className="run-tree-item min-w-0 text-xs"
                data-testid={`run-tree-row-${run.id}`}
                data-status={run.status}
              >
                <span className="run-tree-dot" data-status={run.status} aria-hidden="true" />
                <CollapsibleTrigger
                  render={
                    <button
                      type="button"
                      className="flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-lg px-2 py-1 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
                    />
                  }
                >
                  {/* Primary row: status + action + model + duration + chevron */}
                  <div className="flex w-full min-w-0 items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Badge
                        size="sm"
                        variant={statusMeta.variant}
                        data-testid={`run-status-${run.id}`}
                      >
                        {statusMeta.label}
                      </Badge>
                      <span
                        className="inline-flex h-5 shrink-0 items-center rounded border border-border/80 bg-[var(--surface-sunken)] px-1.5 font-mono text-xs text-foreground/85"
                        data-testid={`run-action-${run.id}`}
                      >
                        {run.action}
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                        title={modelLabel}
                      >
                        {modelLabel}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                      <span data-testid={`run-duration-${run.id}`}>{durationLabel}</span>
                      <ChevronDown
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          expanded && "rotate-180",
                        )}
                      />
                    </div>
                  </div>

                  {/* Secondary metadata row: seq + time + tokens + handoff/parent + result signals */}
                  <div
                    className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
                    data-testid={`run-meta-${run.id}`}
                  >
                    {seq !== undefined && (
                      <span className="font-mono tabular-nums text-muted-foreground/80">#{seq}</span>
                    )}
                    {isValidRunTimestamp(run.startedAt) ? (
                      <time
                        dateTime={new Date(run.startedAt).toISOString()}
                        title={timeTooltip}
                        data-testid={`run-time-${run.id}`}
                        className="tabular-nums"
                      >
                        {startedAtLabel}
                      </time>
                    ) : (
                      <span title={timeTooltip} data-testid={`run-time-${run.id}`}>
                        {startedAtLabel}
                      </span>
                    )}
                    {run.usage?.totalTokens ? (
                      <span className="tabular-nums">{formatCompactTokens(run.usage.totalTokens)} tok</span>
                    ) : null}
                    {handoffMeta && (
                      <Badge
                        size="sm"
                        variant={handoffMeta.variant}
                        title={handoffMeta.title}
                        data-testid={`run-handoff-${run.id}`}
                        data-handoff-mode={handoffMeta.mode}
                      >
                        {handoffMeta.label}
                      </Badge>
                    )}
                    {parentLink && (
                      <span
                        className="inline-flex min-w-0 max-w-full items-center gap-0.5 font-mono text-xs text-muted-foreground"
                        title={parentLink.title}
                        data-testid={`run-parent-${run.id}`}
                        data-parent-run-id={parentLink.parentRunId}
                      >
                        <CornerDownRight aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                        <span className="truncate">{parentLink.label}</span>
                      </span>
                    )}
                    {codeChangedMeta && (
                      <Badge
                        size="sm"
                        variant={codeChangedMeta.variant}
                        data-testid={`run-code-changed-${run.id}`}
                        data-code-changed={String(codeChangedMeta.changed)}
                      >
                        {codeChangedMeta.changed && (
                          <FileCode2 aria-hidden="true" className="size-3" />
                        )}
                        <span>{codeChangedMeta.label}</span>
                      </Badge>
                    )}
                    {run.rewound && (
                      <Badge size="sm" variant="secondary">
                        已回退
                      </Badge>
                    )}
                  </div>

                  {/* Compact result / failure summary line (only when persisted failureCategory or errorSummary exists) */}
                  {hasSummaryLine && (
                    <div
                      className="flex w-full min-w-0 items-center gap-1.5 pt-0.5"
                      data-testid={`run-summary-line-${run.id}`}
                    >
                      {failureMeta && (
                        <Badge
                          size="sm"
                          variant={failureMeta.variant}
                          data-testid={`run-failure-category-${run.id}`}
                          data-failure-category={failureMeta.category}
                        >
                          {failureMeta.label}
                        </Badge>
                      )}
                      {errorSummary && (
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate text-xs",
                            run.status === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
                          )}
                          title={errorSummary.raw}
                          data-testid={`run-error-summary-${run.id}`}
                        >
                          {errorSummary.preview}
                        </span>
                      )}
                    </div>
                  )}
                </CollapsibleTrigger>

                <CollapsiblePanel>
                  <div className="mt-2 flex min-w-0 flex-col gap-2">
                    {hasExpandedDetail && (
                      <div
                        className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs"
                        data-testid={`run-expanded-detail-${run.id}`}
                      >
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
                          {fullStartedAt && <span>开始 {fullStartedAt}</span>}
                          {fullEndedAt ? (
                            <span>结束 {fullEndedAt}</span>
                          ) : run.status === "running" && fullStartedAt ? (
                            <span>进行中</span>
                          ) : null}
                          {run.exitCode !== null && run.exitCode !== undefined && (
                            <span className="font-mono">exit {run.exitCode}</span>
                          )}
                          {parentLink && (
                            <span
                              className="min-w-0 break-all font-mono"
                              title={parentLink.title}
                              data-testid={`run-expanded-parent-${run.id}`}
                            >
                              上级 {parentLink.parentSeq !== null ? `#${parentLink.parentSeq} · ` : ""}
                              {parentLink.parentRunId}
                            </span>
                          )}
                        </div>
                        {errorSummary && (
                          <div
                            className={cn(
                              "min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed",
                              run.status === "failed" ? "text-destructive-foreground" : "text-foreground",
                            )}
                            data-testid={`run-expanded-error-${run.id}`}
                          >
                            {errorSummary.raw}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <SegmentedControl size="sm" role="group" aria-label="运行详情视图">
                        <SegmentedControlItem
                          aria-pressed={mode === "steps"}
                          data-testid={`run-mode-steps-${run.id}`}
                          data-checked={mode === "steps" ? "" : undefined}
                          onClick={() => void switchMode(run.id, "steps")}
                          className="text-xs"
                        >
                          <ListTree aria-hidden="true" className="size-3" />
                          <span>步骤</span>
                        </SegmentedControlItem>
                        <SegmentedControlItem
                          aria-pressed={mode === "log"}
                          data-testid={`run-mode-log-${run.id}`}
                          data-checked={mode === "log" ? "" : undefined}
                          onClick={() => void switchMode(run.id, "log")}
                          className="text-xs"
                        >
                          <FileText aria-hidden="true" className="size-3" />
                          <span>日志</span>
                        </SegmentedControlItem>
                      </SegmentedControl>

                      {mode === "log" && runLogs[run.id] && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-label="复制原始日志"
                          onClick={() => void handleCopyLog(run.id)}
                        >
                          {copiedRunId === run.id ? (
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

                    {mode === "steps" ? (
                      <ExecutionSteps
                        projectId={projectId}
                        taskId={taskId}
                        runId={run.id}
                        defaultExpanded
                      />
                    ) : loadingLogId === run.id ? (
                      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                        <Spinner className="size-3" />
                        <span>加载中…</span>
                      </div>
                    ) : (
                      <ScrollArea className="h-auto" viewportProps={{ className: "max-h-60" }} overscrollContain>
                        <pre className="run-tree-log">
                          {runLogs[run.id] ?? "加载中…"}
                        </pre>
                      </ScrollArea>
                    )}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            );
          })}
        </div>
      )}
    </div>
  );
}
