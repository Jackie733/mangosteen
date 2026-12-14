import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, Layers, RefreshCw } from "lucide-react";
import type {
  AgentRunRecord,
  HandoffSectionMetric,
  ModelTarget,
  RunContextSnapshot,
  RunHandoffMode,
  TaskInteractionMode,
  TaskState,
} from "../../../core/types.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { api, type TaskContextPreview } from "../../api.ts";
import { collectModelOptions } from "../../lib/models.ts";
import { computeLatestContextUsage, formatCompactTokens } from "../../lib/runUsage.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Spinner } from "../ui/spinner.tsx";

function handoffModeBadge(mode: RunHandoffMode): { label: string; variant: "success" | "info" | "warning" } {
  if (mode === "native_resume") return { label: "原生续聊", variant: "success" };
  if (mode === "first_run") return { label: "首次运行", variant: "info" };
  return { label: "Fresh Handoff", variant: "warning" };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ContextTab({
  projectId,
  taskId,
  state,
  harnesses,
  modelVisibility,
  draftTarget,
}: {
  projectId: string | null;
  taskId: string;
  state: TaskState;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig;
  draftTarget?: ModelTarget | null;
}) {
  const [viewMode, setViewMode] = useState<"preview" | "history">("preview");
  const [previewMode, setPreviewMode] = useState<TaskInteractionMode>(state.mode);
  const defaultTarget = useMemo(
    () => draftTarget ?? resolveConversationTarget(harnesses, state.runs, modelVisibility),
    [draftTarget, harnesses, state.runs, modelVisibility],
  );
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>(
    `${defaultTarget.harness}::${defaultTarget.model}`,
  );
  const [preview, setPreview] = useState<TaskContextPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const historyRuns = useMemo(
    () => [...state.runs].filter((r) => r.action !== "summarize").reverse(),
    [state.runs],
  );
  const [selectedRunId, setSelectedRunId] = useState<string>(historyRuns[0]?.id ?? "");
  const [runContext, setRunContext] = useState<RunContextSnapshot | null>(null);
  const [runContextLoading, setRunContextLoading] = useState(false);
  const [copiedBlock, setCopiedBlock] = useState<"prompt" | "handoff" | null>(null);

  useEffect(() => {
    setSelectedTargetKey(`${defaultTarget.harness}::${defaultTarget.model}`);
    setPreviewMode(state.mode);
  }, [taskId, defaultTarget.harness, defaultTarget.model, state.mode]);

  useEffect(() => {
    if (!selectedRunId || !historyRuns.some((r) => r.id === selectedRunId)) {
      setSelectedRunId(historyRuns[0]?.id ?? "");
    }
  }, [historyRuns, selectedRunId]);

  const modelOptions = useMemo(
    () => collectModelOptions(harnesses, modelVisibility, selectedTargetKey),
    [harnesses, modelVisibility, selectedTargetKey],
  );

  const nativeUsage = useMemo(
    () => computeLatestContextUsage(state.runs, state.messages),
    [state.runs, state.messages],
  );

  useEffect(() => {
    if (viewMode !== "preview") return;
    let cancelled = false;
    const [harness, ...modelParts] = selectedTargetKey.split("::");
    const model = modelParts.join("::");
    setPreviewLoading(true);
    setPreviewError(null);
    void api
      .getTaskContextPreview(
        taskId,
        {
          ...(harness && model ? { harness, model } : {}),
          mode: previewMode,
        },
        projectId,
      )
      .then((res) => {
        if (!cancelled) setPreview(res.preview);
      })
      .catch((err) => {
        if (!cancelled) setPreviewError(err instanceof Error ? err.message : "加载上下文预览失败");
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewMode, taskId, projectId, selectedTargetKey, previewMode, state.revision, refreshNonce]);

  useEffect(() => {
    if (viewMode !== "history" || !selectedRunId) {
      setRunContext(null);
      return;
    }
    let cancelled = false;
    setRunContextLoading(true);
    void api
      .getRunContext(taskId, selectedRunId, projectId)
      .then((res) => {
        if (!cancelled) setRunContext(res.context);
      })
      .catch(() => {
        if (!cancelled) setRunContext(null);
      })
      .finally(() => {
        if (!cancelled) setRunContextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [viewMode, taskId, projectId, selectedRunId]);

  const copyText = (kind: "prompt" | "handoff", text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedBlock(kind);
      setTimeout(() => setCopiedBlock((cur) => (cur === kind ? null : cur)), 1500);
    });
  };

  const activeData: {
    handoffMode: RunHandoffMode;
    handoffReason: string;
    resumedSessionId?: string;
    promptBytes: number;
    promptEstTokens: number;
    sections: HandoffSectionMetric[];
    truncatedSections: string[];
    promptText: string;
    handoffMarkdown: string;
    targetLabel: string;
  } | null =
    viewMode === "preview"
      ? preview
        ? {
            handoffMode: preview.handoffMode,
            handoffReason: preview.handoffReason,
            resumedSessionId: preview.resumedSessionId,
            promptBytes: preview.promptBytes,
            promptEstTokens: preview.promptEstTokens,
            sections: preview.sections,
            truncatedSections: preview.truncatedSections,
            promptText: preview.promptText,
            handoffMarkdown: preview.handoffMarkdown,
            targetLabel: `${preview.selectedTarget.harness}/${preview.selectedTarget.model}`,
          }
        : null
      : runContext
        ? {
            handoffMode: runContext.handoffMode,
            handoffReason:
              runContext.handoffReason ??
              (runContext.handoffMode === "native_resume"
                ? "原生续聊（按四水印增量注入）"
                : runContext.handoffMode === "first_run"
                  ? "首次运行"
                  : "Fresh Handoff 交接"),
            resumedSessionId: runContext.resumedSessionId,
            promptBytes: runContext.promptBytes,
            promptEstTokens: runContext.promptEstTokens,
            sections: runContext.sections ?? [],
            truncatedSections: runContext.truncatedSections ?? [],
            promptText: runContext.promptText ?? "",
            handoffMarkdown: runContext.handoffMarkdown ?? "",
            targetLabel: `${runContext.selectedTarget.harness}/${runContext.selectedTarget.model}`,
          }
        : null;

  const badge = activeData ? handoffModeBadge(activeData.handoffMode) : null;

  return (
    <div data-testid="context-inspector-tab" className="space-y-3 p-3.5 text-xs">
      {/* Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
          <button
            type="button"
            data-testid="context-mode-preview"
            onClick={() => setViewMode("preview")}
            className={`cursor-pointer rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
              viewMode === "preview" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            下一轮预览
          </button>
          <button
            type="button"
            data-testid="context-mode-history"
            onClick={() => setViewMode("history")}
            className={`cursor-pointer rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
              viewMode === "history" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            历史 Run ({historyRuns.length})
          </button>
        </div>

        {viewMode === "preview" && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            title="刷新上下文预览"
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            <RefreshCw className={`size-3.5 ${previewLoading ? "animate-spin" : ""}`} />
          </Button>
        )}
      </div>

      {/* Preview Target / Mode Controls or History Run Picker */}
      {viewMode === "preview" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-muted/20 p-2.5">
          <label className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="shrink-0 text-[11px] text-muted-foreground">目标模型</span>
            <select
              data-testid="context-preview-model-select"
              value={selectedTargetKey}
              onChange={(e) => setSelectedTargetKey(e.target.value)}
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground"
            >
              {modelOptions.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.harnessId} / {opt.modelId}
                </option>
              ))}
              {!modelOptions.some((o) => o.key === selectedTargetKey) && (
                <option value={selectedTargetKey}>{selectedTargetKey.replace("::", " / ")}</option>
              )}
            </select>
          </label>
          <div className="inline-flex rounded-md border border-border bg-background p-0.5">
            {(["auto", "plan"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setPreviewMode(m)}
                className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium uppercase ${
                  previewMode === m ? "bg-accent text-foreground" : "text-muted-foreground"
                }`}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-border/70 bg-muted/20 p-2.5">
          {historyRuns.length === 0 ? (
            <div className="text-[11.5px] text-muted-foreground">暂无历史运行记录。</div>
          ) : (
            <label className="flex items-center gap-2">
              <span className="shrink-0 text-[11px] text-muted-foreground">选择 Run</span>
              <select
                data-testid="context-history-run-select"
                value={selectedRunId}
                onChange={(e) => setSelectedRunId(e.target.value)}
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground"
              >
                {historyRuns.map((run: AgentRunRecord) => (
                  <option key={run.id} value={run.id}>
                    {run.action} · {run.harness}/{run.effectiveModel || run.model} · {run.handoffMode ?? "-"} ({run.status})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {/* Honest Native CLI Context Layer */}
      <div className="rounded-xl border border-border/70 bg-card/60 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">CLI 原生会话上下文（外部引擎内部）</span>
          {nativeUsage ? (
            <span className="font-mono text-[11px] text-muted-foreground">
              {formatCompactTokens(nativeUsage.peakContextTokens)} / {formatCompactTokens(nativeUsage.contextWindow)} ({nativeUsage.percent}%)
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground">暂无模型上报</span>
          )}
        </div>
        {nativeUsage && (
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={`h-full rounded-full ${
                nativeUsage.level === "high"
                  ? "bg-destructive"
                  : nativeUsage.level === "warn"
                    ? "bg-amber-500"
                    : "bg-emerald-500"
              }`}
              style={{ width: `${Math.min(100, Math.max(2, nativeUsage.percent))}%` }}
            />
          </div>
        )}
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
          走「原生续聊」时，绝大部分历史对话保存在外部 CLI 内部会话中，Mangosteen 仅控制下方的本轮增量注入。
        </p>
      </div>

      {/* Loading / Error / Main Breakdown */}
      {(viewMode === "preview" && previewLoading) || (viewMode === "history" && runContextLoading) ? (
        <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
          <Spinner className="size-4" />
          <span>加载上下文信息...</span>
        </div>
      ) : previewError && viewMode === "preview" ? (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-destructive">
          {previewError}
        </div>
      ) : !activeData ? (
        <div className="flex flex-col items-center justify-center gap-1.5 py-8 text-center text-muted-foreground">
          <Layers className="size-5 opacity-60" />
          <span>该 Run 未记录上下文快照。</span>
        </div>
      ) : (
        <>
          {/* Handoff Strategy Decision */}
          <div data-testid="context-handoff-decision" className="rounded-xl border border-border/70 bg-card/60 p-3 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {badge && (
                  <Badge size="sm" variant={badge.variant} data-testid="context-handoff-mode-badge">
                    {badge.label}
                  </Badge>
                )}
                <span className="font-mono text-[11px] text-muted-foreground">{activeData.targetLabel}</span>
              </div>
              <span className="font-mono text-[11px] text-muted-foreground">
                约 {formatCompactTokens(activeData.promptEstTokens)} tok · {formatBytes(activeData.promptBytes)}
              </span>
            </div>
            <p data-testid="context-handoff-reason" className="text-[11.5px] text-foreground">
              {activeData.handoffReason}
            </p>
            {activeData.resumedSessionId && (
              <div className="font-mono text-[10.5px] text-muted-foreground">
                续接会话 ID：{activeData.resumedSessionId}
              </div>
            )}
            {viewMode === "preview" && preview?.externalCodeChanges?.changed && (
              <div className="flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                <AlertTriangle className="size-3.5 shrink-0" />
                <span>
                  检测到外部代码改动（{preview.externalCodeChanges.files.length} 个文件），本轮将自动附带提醒。
                </span>
              </div>
            )}
          </div>

          {/* Mangosteen Injected Sections */}
          <div className="rounded-xl border border-border/70 bg-card/60 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-medium text-foreground">Mangosteen 本轮注入分段 ({activeData.sections.length})</span>
              {activeData.truncatedSections.length > 0 && (
                <Badge size="sm" variant="warning">
                  {activeData.truncatedSections.length} 项已截断/摘要
                </Badge>
              )}
            </div>
            {activeData.sections.length === 0 ? (
              <div className="text-[11px] text-muted-foreground">无分段明细（旧版本记录）。</div>
            ) : (
              <div data-testid="context-sections-list" className="divide-y divide-border/50">
                {activeData.sections.map((sec) => (
                  <div key={`${sec.key}-${sec.priority}`} className="flex items-center justify-between gap-2 py-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-foreground">{sec.label}</span>
                      {sec.truncated && (
                        <Badge size="sm" variant="warning" title={`原始 ${formatBytes(sec.rawBytes)}，截断后 ${formatBytes(sec.finalBytes)}`}>
                          已截断
                        </Badge>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      ~{formatCompactTokens(sec.estTokens)} tok · {formatBytes(sec.finalBytes)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Collapsible Raw Prompt */}
          <details className="rounded-xl border border-border/70 bg-card/60 p-3">
            <summary className="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground select-none">
              <span>查看实际注入 Prompt 原文</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={(e) => {
                  e.preventDefault();
                  copyText("prompt", activeData.promptText);
                }}
              >
                {copiedBlock === "prompt" ? <Check className="size-3" /> : <Copy className="size-3" />}
                <span>{copiedBlock === "prompt" ? "已复制" : "复制"}</span>
              </Button>
            </summary>
            <pre
              data-testid="context-prompt-raw"
              className="mt-2 max-h-72 overflow-auto rounded-lg bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
            >
              {activeData.promptText || "(empty)"}
            </pre>
          </details>

          {/* Collapsible Living handoff.md */}
          <details className="rounded-xl border border-border/70 bg-card/60 p-3">
            <summary className="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground select-none">
              <span>查看常活交接档案 (handoff.md)</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={(e) => {
                  e.preventDefault();
                  copyText("handoff", activeData.handoffMarkdown);
                }}
              >
                {copiedBlock === "handoff" ? <Check className="size-3" /> : <Copy className="size-3" />}
                <span>{copiedBlock === "handoff" ? "已复制" : "复制"}</span>
              </Button>
            </summary>
            <pre
              data-testid="context-handoff-raw"
              className="mt-2 max-h-72 overflow-auto rounded-lg bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
            >
              {activeData.handoffMarkdown || "（尚无 handoff.md，完成首轮运行后自动生成）"}
            </pre>
          </details>
        </>
      )}
    </div>
  );
}
