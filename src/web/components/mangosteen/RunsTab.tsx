import { useMemo, useState } from "react";
import { Activity, Check, ChevronDown, Copy, FileText, ListTree } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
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
}: {
  projectId: string | null;
  taskId: string;
  runs: AgentRunRecord[];
}) {
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [viewModeByRun, setViewModeByRun] = useState<Record<string, RunDetailMode>>({});
  const [runLogs, setRunLogs] = useState<Record<string, string>>({});
  const [loadingLogId, setLoadingLogId] = useState<string | null>(null);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);

  const summary = useMemo(() => summarizeTaskRuns(runs), [runs]);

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
    <div className="@container flex flex-col gap-4">
      {/* Single stat strip (flat surface + hairline dividers) */}
      {runs.length > 0 && (
        <div
          className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface @[380px]:grid-cols-4 @[380px]:divide-y-0 @[380px]:divide-x"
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
                <div className="px-3 py-2">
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
        <Empty className="gap-2 rounded-xl bg-muted px-4 py-8">
          <EmptyHeader className="gap-1">
            <Activity aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
            <EmptyTitle className="text-xs font-medium">暂无运行记录</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="run-tree" data-testid="run-tree">
          {[...runs].reverse().map((run) => {
            const expanded = openRunId === run.id;
            const mode: RunDetailMode = viewModeByRun[run.id] ?? (run.tracePath ? "steps" : "log");
            return (
              <Collapsible
                key={run.id}
                open={expanded}
                onOpenChange={(next) => void handleToggleRun(run, next)}
                className="run-tree-item text-xs"
                data-testid={`run-tree-row-${run.id}`}
              >
                <span className="run-tree-dot" data-status={run.status} aria-hidden="true" />
                <CollapsibleTrigger
                  render={
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 -mx-2 text-left transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    />
                  }
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge
                      size="sm"
                      variant={
                        run.status === "succeeded" ? "success" : run.status === "failed" ? "error" : "secondary"
                      }
                    >
                      {run.action}
                    </Badge>
                    <span className="truncate font-mono text-xs text-foreground">
                      {run.harness}/{run.effectiveModel || run.model}
                    </span>
                    {run.rewound && (
                      <Badge size="sm" variant="secondary">
                        已回退
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    <span>{(run.durationMs / 1000).toFixed(1)}s</span>
                    {run.usage?.totalTokens ? <span>{formatCompactTokens(run.usage.totalTokens)} tok</span> : null}
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 transition-transform duration-150",
                        expanded && "rotate-180",
                      )}
                    />
                  </div>
                </CollapsibleTrigger>

                <CollapsiblePanel>
                  <div className="mt-2 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <SegmentedControl size="sm">
                        <SegmentedControlItem
                          data-testid={`run-mode-steps-${run.id}`}
                          data-checked={mode === "steps" ? "" : undefined}
                          onClick={() => void switchMode(run.id, "steps")}
                          className="text-xs"
                        >
                          <ListTree aria-hidden="true" className="size-3" />
                          <span>步骤</span>
                        </SegmentedControlItem>
                        <SegmentedControlItem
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
