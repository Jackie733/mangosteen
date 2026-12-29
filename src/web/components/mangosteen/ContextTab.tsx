import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Copy, Layers, RefreshCw } from "lucide-react";
import type {
  AgentRunRecord,
  HandoffSectionMetric,
  ModelTarget,
  RunHandoffMode,
  TaskInteractionMode,
  TaskState,
} from "../../../core/types.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { computeLatestContextUsage, formatCompactTokens } from "../../lib/runUsage.ts";
import { useRunContextQuery, useTaskContextPreviewQuery } from "../../queries.ts";
import { cn } from "../../lib/utils.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Meter, MeterIndicator, MeterLabel, MeterTrack } from "../ui/meter.tsx";
import { RoutingModelPicker } from "../ui/RoutingModelPicker.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Separator } from "../ui/separator.tsx";
import { Spinner } from "../ui/spinner.tsx";

export type ContextHistoryViewState =
  | { kind: "no_runs" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "empty" }
  | { kind: "ready" };

export function resolveContextHistoryViewState(input: {
  hasRuns: boolean;
  selectedRunId: string;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasContext: boolean;
}): ContextHistoryViewState {
  if (!input.hasRuns || !input.selectedRunId) return { kind: "no_runs" };
  if (input.isPending) return { kind: "loading" };
  if (input.isError && !input.hasContext) {
    const message =
      input.error instanceof Error && input.error.message.trim()
        ? input.error.message
        : "加载历史上下文快照失败";
    return { kind: "error", message };
  }
  if (!input.hasContext) return { kind: "empty" };
  return { kind: "ready" };
}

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
  isRunning = false,
  harnesses,
  modelVisibility,
  draftTarget,
}: {
  projectId: string | null;
  taskId: string;
  state: TaskState;
  isRunning?: boolean;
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
  // Freeze the preview revision while a run is actively streaming so intermediate
  // state.revision bumps do not trigger repeated server-side prompt recomputations.
  const [effectiveRevision, setEffectiveRevision] = useState(state.revision);

  const historyRuns = useMemo(
    () => [...state.runs].filter((r) => r.action !== "summarize").reverse(),
    [state.runs],
  );
  const [selectedRunId, setSelectedRunId] = useState<string>(historyRuns[0]?.id ?? "");
  const [copiedBlock, setCopiedBlock] = useState<"prompt" | "handoff" | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);

  useEffect(() => {
    setSelectedTargetKey(`${defaultTarget.harness}::${defaultTarget.model}`);
    setPreviewMode(state.mode);
  }, [taskId, defaultTarget.harness, defaultTarget.model, state.mode]);

  useEffect(() => {
    setEffectiveRevision(state.revision);
  }, [taskId]);

  useEffect(() => {
    if (!isRunning) {
      setEffectiveRevision(state.revision);
    }
  }, [isRunning, state.revision]);

  useEffect(() => {
    if (!selectedRunId || !historyRuns.some((r) => r.id === selectedRunId)) {
      setSelectedRunId(historyRuns[0]?.id ?? "");
    }
  }, [historyRuns, selectedRunId]);

  const nativeUsage = useMemo(
    () => computeLatestContextUsage(state.runs, state.messages),
    [state.runs, state.messages],
  );

  const previewQuery = useTaskContextPreviewQuery(
    projectId,
    taskId,
    effectiveRevision,
    selectedTargetKey,
    previewMode,
    viewMode === "preview",
  );
  const preview = previewQuery.data?.preview ?? null;
  const previewPending = previewQuery.isPending;
  const previewFetching = previewQuery.isFetching;
  const previewError = previewQuery.isError
    ? previewQuery.error instanceof Error
      ? previewQuery.error.message
      : "加载上下文预览失败"
    : null;

  const runContextQuery = useRunContextQuery(
    projectId,
    taskId,
    selectedRunId || null,
    viewMode === "history" && Boolean(selectedRunId),
  );
  const runContext = runContextQuery.data?.context ?? null;
  const historyViewState = resolveContextHistoryViewState({
    hasRuns: historyRuns.length > 0,
    selectedRunId,
    isPending: runContextQuery.isPending,
    isError: runContextQuery.isError,
    error: runContextQuery.error,
    hasContext: Boolean(runContext),
  });

  const handleRefreshPreview = () => {
    if (effectiveRevision !== state.revision) {
      setEffectiveRevision(state.revision);
    } else {
      void previewQuery.refetch();
    }
  };

  const copyText = (kind: "prompt" | "handoff", text: string) => {
    void copyTextToClipboard(text).then(() => {
      setCopiedBlock(kind);
      window.setTimeout(() => setCopiedBlock((cur) => (cur === kind ? null : cur)), 1500);
    });
  };

  const activeData: {
    handoffMode: RunHandoffMode;
    handoffReason: string;
    workerMode?: string;
    protocolSetupMs?: number;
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
                ? "原生续聊"
                : runContext.handoffMode === "first_run"
                  ? "首次运行"
                  : "Fresh Handoff"),
            workerMode: runContext.workerMode,
            protocolSetupMs: runContext.protocolSetupMs,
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
    <div data-testid="context-inspector-tab" className="flex flex-col gap-4 text-xs">
      {/* Top Mode Switcher + Refresh (coss SegmentedControl + Button) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl size="sm" role="group" aria-label="上下文视图模式">
          <SegmentedControlItem
            aria-pressed={viewMode === "preview"}
            data-testid="context-mode-preview"
            data-checked={viewMode === "preview" ? "" : undefined}
            onClick={() => setViewMode("preview")}
            className="text-xs"
          >
            下一轮预览
          </SegmentedControlItem>
          <SegmentedControlItem
            aria-pressed={viewMode === "history"}
            data-testid="context-mode-history"
            data-checked={viewMode === "history" ? "" : undefined}
            onClick={() => setViewMode("history")}
            className="text-xs tabular-nums"
          >
            历史 Run ({historyRuns.length})
          </SegmentedControlItem>
        </SegmentedControl>

        {viewMode === "preview" && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="刷新上下文预览"
            title="刷新上下文预览"
            disabled={previewFetching}
            onClick={handleRefreshPreview}
          >
            {previewFetching ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCw aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        )}
      </div>

      {/* Target / Run Picker Row (flat, zero wrapper card) */}
      {viewMode === "preview" ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[180px] flex-1">
            <RoutingModelPicker
              testId="context-preview-model-select"
              dataField={undefined}
              harnesses={harnesses}
              modelVisibility={modelVisibility}
              value={selectedTargetKey}
              ariaLabel="上下文预览目标模型"
              size="sm"
              onChange={setSelectedTargetKey}
            />
          </div>
          <SegmentedControl size="sm" role="group" aria-label="预览交互模式" className="shrink-0">
            {(["auto", "plan"] as const).map((m) => (
              <SegmentedControlItem
                key={m}
                aria-pressed={previewMode === m}
                data-checked={previewMode === m ? "" : undefined}
                onClick={() => setPreviewMode(m)}
                className="px-2 text-xs uppercase"
              >
                {m}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
      ) : historyRuns.length === 0 ? (
        <div className="text-xs text-muted-foreground">暂无运行记录</div>
      ) : (
        <SimpleSelect
          data-testid="context-history-run-select"
          aria-label="选择历史 Run"
          size="sm"
          className="w-full font-mono text-xs"
          value={selectedRunId}
          onValueChange={setSelectedRunId}
          options={historyRuns.map((run: AgentRunRecord) => ({
            value: run.id,
            label: `${run.action} · ${run.harness}/${run.effectiveModel || run.model} · ${run.handoffMode ?? "-"} (${run.status})`,
          }))}
        />
      )}

      {/* Honest Native CLI Context Layer (borderless soft surface + coss Meter) */}
      {nativeUsage && (
        <section className="flex flex-col gap-2 rounded-lg border border-border bg-[var(--surface-sunken)] p-3">
          <Meter value={Math.min(100, Math.max(0, nativeUsage.percent))} min={0} max={100}>
            <div className="flex items-center justify-between gap-2">
              <MeterLabel>会话上下文</MeterLabel>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {formatCompactTokens(nativeUsage.peakContextTokens)} / {formatCompactTokens(nativeUsage.contextWindow)} ({nativeUsage.percent}%)
              </span>
            </div>
            <MeterTrack>
              <MeterIndicator
                className={cn(
                  nativeUsage.level === "high"
                    ? "bg-destructive"
                    : nativeUsage.level === "warn"
                      ? "bg-warning"
                      : "bg-success",
                )}
              />
            </MeterTrack>
          </Meter>
        </section>
      )}

      {/* Loading / Error / Empty / Main Breakdown */}
      {(viewMode === "preview" && previewPending) || (viewMode === "history" && historyViewState.kind === "loading") ? (
        <div
          data-testid={viewMode === "history" ? "context-history-loading" : "context-preview-loading"}
          className="flex items-center justify-center gap-2 py-8 text-muted-foreground"
        >
          <Spinner className="size-4" />
          <span>加载中…</span>
        </div>
      ) : previewError && viewMode === "preview" ? (
        <Alert variant="error" data-testid="context-preview-error" className="text-xs">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle>上下文预览加载失败</AlertTitle>
          <AlertDescription className="break-words text-foreground">{previewError}</AlertDescription>
          <AlertAction>
            <AsyncButton
              type="button"
              size="xs"
              variant="outline"
              data-testid="context-preview-retry-btn"
              loading={previewFetching}
              onAction={() => previewQuery.refetch()}
            >
              重试
            </AsyncButton>
          </AlertAction>
        </Alert>
      ) : viewMode === "history" && historyViewState.kind === "error" ? (
        <Alert variant="error" data-testid="context-history-error" className="text-xs">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle>历史上下文快照加载失败</AlertTitle>
          <AlertDescription className="break-words text-foreground">
            {historyViewState.message}
          </AlertDescription>
          <AlertAction>
            <AsyncButton
              type="button"
              size="xs"
              variant="outline"
              data-testid="context-history-retry-btn"
              loading={runContextQuery.isFetching}
              onAction={() => runContextQuery.refetch()}
            >
              重试
            </AsyncButton>
          </AlertAction>
        </Alert>
      ) : !activeData ? (
        <Empty
          data-testid={viewMode === "history" ? "context-history-empty" : "context-preview-empty"}
          className="gap-2 py-8 px-2"
        >
          <EmptyHeader className="gap-1">
            <Layers aria-hidden="true" className="mb-1 size-5 text-muted-foreground/70" />
            <EmptyTitle className="text-xs font-medium">
              {viewMode === "history" && historyViewState.kind === "empty"
                ? "该 Run 无上下文快照"
                : "暂无上下文快照"}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <Separator />

          {/* Handoff Strategy Decision (flat section) */}
          <section data-testid="context-handoff-decision" className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {badge && (
                  <Badge size="sm" variant={badge.variant} data-testid="context-handoff-mode-badge">
                    {badge.label}
                  </Badge>
                )}
                {activeData.workerMode && (
                  <Badge
                    size="sm"
                    variant={activeData.workerMode === "warm_reuse" ? "success" : "secondary"}
                    data-testid="context-worker-mode-badge"
                    className="tabular-nums"
                  >
                    {activeData.workerMode === "warm_reuse"
                      ? "热池复用"
                      : activeData.workerMode === "cold_spawn"
                        ? "冷启动"
                        : "单次进程"}
                    {typeof activeData.protocolSetupMs === "number" ? ` · ${activeData.protocolSetupMs}ms` : ""}
                  </Badge>
                )}
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {activeData.targetLabel}
                </span>
              </div>
              <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                约 {formatCompactTokens(activeData.promptEstTokens)} tok · {formatBytes(activeData.promptBytes)}
              </span>
            </div>
            <p data-testid="context-handoff-reason" className="text-sm leading-relaxed text-foreground">
              {activeData.handoffReason}
            </p>
            {activeData.resumedSessionId && (
              <div className="truncate font-mono text-xs text-muted-foreground">
                Session · {activeData.resumedSessionId}
              </div>
            )}
            {viewMode === "preview" && preview?.externalCodeChanges?.changed && (
              <Alert variant="warning" className="mt-1 py-2 text-xs">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="tabular-nums">
                  外部代码改动 · {preview.externalCodeChanges.files.length} 文件
                </AlertDescription>
              </Alert>
            )}
          </section>

          {activeData.sections.length > 0 && (
            <>
              <Separator />

              {/* Mangosteen Injected Sections (flat divided list) */}
              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground tabular-nums">
                    注入分段 ({activeData.sections.length})
                  </h3>
                  {activeData.truncatedSections.length > 0 && (
                    <Badge size="sm" variant="warning" className="tabular-nums">
                      {activeData.truncatedSections.length} 截断
                    </Badge>
                  )}
                </div>
                <div data-testid="context-sections-list" className="divide-y divide-border">
                  {activeData.sections.map((sec) => (
                    <div key={`${sec.key}-${sec.priority}`} className="flex items-center justify-between gap-2 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm text-foreground">{sec.label}</span>
                        {sec.truncated && (
                          <Badge
                            size="sm"
                            variant="warning"
                            title={`原始 ${formatBytes(sec.rawBytes)}，截断后 ${formatBytes(sec.finalBytes)}`}
                          >
                            已截断
                          </Badge>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                        ~{formatCompactTokens(sec.estTokens)} tok · {formatBytes(sec.finalBytes)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}

          <Separator />

          {/* Collapsible Raw Prompt (coss Collapsible + ScrollArea) */}
          <Collapsible open={promptOpen} onOpenChange={setPromptOpen} className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <CollapsibleTrigger
                render={
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left font-medium text-foreground transition-colors hover:text-foreground/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  />
                }
              >
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                    promptOpen && "rotate-180",
                  )}
                />
                <span className="truncate">Prompt 原文</span>
              </CollapsibleTrigger>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="复制 Prompt 原文"
                onClick={() => copyText("prompt", activeData.promptText)}
              >
                {copiedBlock === "prompt" ? (
                  <Check aria-hidden="true" className="size-3 text-success-foreground" />
                ) : (
                  <Copy aria-hidden="true" className="size-3" />
                )}
                <span>{copiedBlock === "prompt" ? "已复制" : "复制"}</span>
              </Button>
            </div>
            <CollapsiblePanel>
              <ScrollArea className="h-auto" viewportProps={{ className: "max-h-72" }} overscrollContain>
                <pre data-testid="context-prompt-raw" className="run-tree-log text-foreground">
                  {activeData.promptText || "空"}
                </pre>
              </ScrollArea>
            </CollapsiblePanel>
          </Collapsible>

          <Separator />

          {/* Collapsible Living handoff.md */}
          <Collapsible open={handoffOpen} onOpenChange={setHandoffOpen} className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <CollapsibleTrigger
                render={
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left font-medium text-foreground transition-colors hover:text-foreground/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  />
                }
              >
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                    handoffOpen && "rotate-180",
                  )}
                />
                <span className="truncate font-mono">handoff.md</span>
              </CollapsibleTrigger>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="复制 handoff.md"
                onClick={() => copyText("handoff", activeData.handoffMarkdown)}
              >
                {copiedBlock === "handoff" ? (
                  <Check aria-hidden="true" className="size-3 text-success-foreground" />
                ) : (
                  <Copy aria-hidden="true" className="size-3" />
                )}
                <span>{copiedBlock === "handoff" ? "已复制" : "复制"}</span>
              </Button>
            </div>
            <CollapsiblePanel>
              <ScrollArea className="h-auto" viewportProps={{ className: "max-h-72" }} overscrollContain>
                <pre data-testid="context-handoff-raw" className="run-tree-log text-foreground">
                  {activeData.handoffMarkdown || "暂无 handoff.md"}
                </pre>
              </ScrollArea>
            </CollapsiblePanel>
          </Collapsible>
        </>
      )}
    </div>
  );
}
