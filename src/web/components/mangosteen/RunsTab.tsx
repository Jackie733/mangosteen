import { useMemo, useState } from "react";
import { Check, ChevronDown, Copy, FileText, ListTree } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  formatCompactTokens,
  formatCostUsd,
  formatDurationBrief,
  summarizeTaskRuns,
} from "../../lib/runUsage.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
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
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);

  const summary = useMemo(() => summarizeTaskRuns(runs), [runs]);

  const ensureRunLog = async (runId: string) => {
    if (runLogs[runId] !== undefined) return;
    try {
      const res = await api.getRunLog(taskId, runId, projectId);
      setRunLogs((prev) => ({ ...prev, [runId]: res.log || "(空日志)" }));
    } catch (err) {
      setRunLogs((prev) => ({ ...prev, [runId]: `读取日志失败: ${String(err)}` }));
    }
  };

  const toggleRun = async (run: AgentRunRecord) => {
    if (openRunId === run.id) {
      setOpenRunId(null);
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
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">执行记录与用量 ({runs.length})</div>
      </div>

      {runs.length > 0 && (
        <div
          className="grid grid-cols-2 gap-1.5 sm:grid-cols-4"
          data-testid="runs-usage-summary"
        >
          <div className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5">
            <div className="text-[10px] text-muted-foreground">累计耗时</div>
            <div className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
              {formatDurationBrief(summary.totalDurationMs)}
            </div>
          </div>
          <div
            className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5"
            title={`输入 ${formatCompactTokens(summary.inputTokens)} · 输出 ${formatCompactTokens(summary.outputTokens)}`}
          >
            <div className="text-[10px] text-muted-foreground">总 Token</div>
            <div className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
              {summary.totalTokens > 0 ? formatCompactTokens(summary.totalTokens) : "—"}
            </div>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5">
            <div className="text-[10px] text-muted-foreground">缓存命中</div>
            <div className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
              {summary.cacheHitRate !== null ? `${Math.round(summary.cacheHitRate * 100)}%` : "—"}
            </div>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5">
            <div className="text-[10px] text-muted-foreground">估算费用</div>
            <div className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
              {summary.hasCostData ? formatCostUsd(summary.totalCostUsd, summary.hasEstimatedCost) : "—"}
            </div>
          </div>
        </div>
      )}

      {runs.length === 0 ? (
        <div className="py-6 text-center text-xs text-muted-foreground">暂无运行记录</div>
      ) : (
        <div className="run-tree" data-testid="run-tree">
          {[...runs].reverse().map((run) => {
            const expanded = openRunId === run.id;
            const mode: RunDetailMode = viewModeByRun[run.id] ?? (run.tracePath ? "steps" : "log");
            return (
              <div key={run.id} className="run-tree-item text-xs" data-testid={`run-tree-row-${run.id}`}>
                <span className="run-tree-dot" data-status={run.status} aria-hidden="true" />
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => void toggleRun(run)}
                  className="flex w-full items-center justify-between gap-2 text-left"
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
                    <span className="truncate font-mono text-[11px]">
                      {run.harness}/{run.effectiveModel || run.model}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                    <span>{(run.durationMs / 1000).toFixed(1)}s</span>
                    {run.usage?.totalTokens ? <span>{formatCompactTokens(run.usage.totalTokens)} tok</span> : null}
                    <ChevronDown
                      className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}
                      aria-hidden="true"
                    />
                  </div>
                </button>

                {expanded && (
                  <div className="mt-2 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 p-0.5">
                        <button
                          type="button"
                          onClick={() => void switchMode(run.id, "steps")}
                          data-testid={`run-mode-steps-${run.id}`}
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] transition-colors ${
                            mode === "steps"
                              ? "bg-background font-medium text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <ListTree className="size-3" />
                          <span>步骤</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void switchMode(run.id, "log")}
                          data-testid={`run-mode-log-${run.id}`}
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] transition-colors ${
                            mode === "log"
                              ? "bg-background font-medium text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <FileText className="size-3" />
                          <span>原始日志</span>
                        </button>
                      </div>

                      {mode === "log" && runLogs[run.id] && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-label="复制原始日志"
                          onClick={() => void handleCopyLog(run.id)}
                          className="h-6 px-1.5 text-[11px]"
                        >
                          {copiedRunId === run.id ? (
                            <>
                              <Check className="size-3 text-emerald-500" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="size-3" />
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
                    ) : (
                      <pre className="run-tree-log max-h-60 overflow-auto">
                        {runLogs[run.id] ?? "加载日志..."}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
