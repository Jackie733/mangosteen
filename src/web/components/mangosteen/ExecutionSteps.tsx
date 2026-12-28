import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FilePenLine,
  Sparkles,
  XCircle,
} from "lucide-react";
import type { RunTraceEvent, TaskMessageStepSummary } from "../../../core/types.ts";
import type { LiveReplyDeltaInput } from "../../lib/toolShape.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useFileLinkHandler } from "./FileLinkContext.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import {
  ExploreGroupRow,
  QuestionStepCard,
  QuietCollapsiblePanel,
  StepRow,
  SubagentGroupRow,
  ThinkingBlock,
  WorkLogStaggerItem,
} from "./worklog/StepDetailPanel.tsx";
import {
  buildExecutionBlocks,
  buildProcessTimeline,
  buildStepSummaryLine,
  COMPACT_NODE_THRESHOLD,
  COMPACT_VISIBLE_NODES,
  computeTraceSeqGapSignature,
  computeWorkLogDiffStats,
  deriveLiveStepLabel,
  deriveLiveTimelineActivity,
  EMPTY_EDITED_FILES,
  extractExecutionSteps,
  extractRenderedProseTexts,
  extractSubstantialProseTexts,
  flattenTimelineSteps,
  formatShortFileLabels,
  getStepCategoryLabel,
  resolveTrailingLiveThinking,
  selectVisibleTimelineEntries,
  summarizeTimelineNodes,
} from "./worklog/timeline.ts";
import type {
  ExecutionStepItem,
  ExecutionTimelineBlock,
  ExploreGroupItem,
  ProcessTimelineNode,
  RenderableTimelineEntry,
  WorkLogDiffStats,
} from "./worklog/types.ts";
import { useRunTraceEvents } from "./worklog/useRunTraceEvents.ts";

export {
  buildExecutionBlocks,
  buildProcessTimeline,
  buildStepSummaryLine,
  computeTraceSeqGapSignature,
  computeWorkLogDiffStats,
  deriveLiveStepLabel,
  deriveLiveTimelineActivity,
  extractExecutionSteps,
  extractRenderedProseTexts,
  extractSubstantialProseTexts,
  flattenTimelineSteps,
  formatShortFileLabels,
  getStepCategoryLabel,
  QuestionStepCard,
  resolveTrailingLiveThinking,
  selectVisibleTimelineEntries,
  summarizeTimelineNodes,
  useRunTraceEvents,
};

export type {
  ExecutionStepItem,
  ExecutionTimelineBlock,
  ExploreGroupItem,
  ProcessTimelineNode,
  RenderableTimelineEntry,
  WorkLogDiffStats,
};

export function ExecutionSteps({
  projectId,
  taskId,
  runId,
  runAction,
  summary,
  live = false,
  liveThinking,
  liveDelta,
  hasLiveContent = false,
  livePhaseFallback,
  liveStepLabelOverride,
  allowLazyFallback = false,
  runToolCallsCount,
  defaultExpanded,
  expanded: controlledExpanded,
  onExpandedChange,
  externalEvents,
  externalLoading,
  overrideNodes,
  overrideFlatSteps,
  testId,
  triggerTestId,
  className,
}: {
  projectId: string | null;
  taskId: string;
  runId?: string;
  runAction?: string;
  summary?: TaskMessageStepSummary;
  live?: boolean;
  liveThinking?: string;
  liveDelta?: LiveReplyDeltaInput;
  hasLiveContent?: boolean;
  livePhaseFallback?: string;
  liveStepLabelOverride?: string | null;
  allowLazyFallback?: boolean;
  runToolCallsCount?: number;
  defaultExpanded?: boolean;
  expanded?: boolean;
  onExpandedChange?: (next: boolean) => void;
  externalEvents?: RunTraceEvent[];
  externalLoading?: boolean;
  overrideNodes?: ProcessTimelineNode[];
  overrideFlatSteps?: ExecutionStepItem[];
  testId?: string;
  triggerTestId?: string;
  className?: string;
}) {
  const fileLinkHandler = useFileLinkHandler();

  const [internalExpanded, setInternalExpanded] = useState(() => defaultExpanded ?? false);
  const [userToggled, setUserToggled] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [showAllEditedFiles, setShowAllEditedFiles] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Set<string>>(() => new Set());
  const [closedErrorIds, setClosedErrorIds] = useState<Set<string>>(() => new Set());

  const isControlled = controlledExpanded !== undefined;
  const expanded = isControlled ? controlledExpanded : internalExpanded;

  // Sync automatic collapse when a newer turn starts unless the user manually toggled this block.
  useEffect(() => {
    if (isControlled || live || userToggled || defaultExpanded === undefined) return;
    setInternalExpanded(defaultExpanded);
  }, [defaultExpanded, isControlled, live, userToggled]);

  const useExternal = externalEvents !== undefined || overrideNodes !== undefined;
  const hookResult = useRunTraceEvents({
    projectId,
    taskId,
    runId: useExternal ? undefined : runId,
    live,
    enabled: !useExternal && (live || expanded),
  });

  const effectiveEvents = externalEvents ?? hookResult.events;
  const loading = useExternal ? Boolean(externalLoading) : hookResult.loading;

  const timelineNodes = useMemo(
    () =>
      overrideNodes !== undefined
        ? overrideNodes
        : buildProcessTimeline(effectiveEvents, live ? liveThinking : undefined, liveDelta),
    [overrideNodes, effectiveEvents, live, liveThinking, liveDelta],
  );
  const flatSteps = useMemo(
    () =>
      overrideFlatSteps !== undefined
        ? overrideFlatSteps
        : overrideNodes !== undefined
          ? flattenTimelineSteps(overrideNodes)
          : extractExecutionSteps(effectiveEvents, live ? liveThinking : undefined),
    [overrideFlatSteps, overrideNodes, effectiveEvents, live, liveThinking],
  );

  const computedSummary = useMemo(
    () => (summary ? summary : !live && overrideNodes !== undefined ? summarizeTimelineNodes(overrideNodes) : undefined),
    [summary, live, overrideNodes],
  );
  const diffStats = useMemo(() => computeWorkLogDiffStats(flatSteps), [flatSteps]);
  const editedFilesList = computedSummary?.editedFiles ?? EMPTY_EDITED_FILES;
  const editedFilesTotal = Math.max(computedSummary?.editedFilesCount ?? 0, editedFilesList.length);
  const editedFileLabels = useMemo(() => formatShortFileLabels(editedFilesList), [editedFilesList]);
  const { entries: visibleEntries, totalHidden: hiddenCount } = useMemo(
    () => selectVisibleTimelineEntries(timelineNodes, showAll),
    [timelineNodes, showAll],
  );

  const summaryLabel = computedSummary ? buildStepSummaryLine(computedSummary) : "";
  const hasLazyEntry = !live && Boolean(runId) && allowLazyFallback;
  if (timelineNodes.length === 0 && !summaryLabel && !hasLazyEntry && !loading) {
    return null;
  }

  const toolStepsCount = flatSteps.filter((s) => s.kind === "tool").length;
  const stepCount =
    flatSteps.length > 0
      ? toolStepsCount > 0
        ? toolStepsCount
        : flatSteps.length
      : computedSummary?.totalTools && computedSummary.totalTools > 0
        ? computedSummary.totalTools
        : runToolCallsCount && runToolCallsCount > 0
          ? runToolCallsCount
          : 0;

  const errorCount = Math.max(
    flatSteps.filter((s) => s.status === "error").length,
    !live && flatSteps.length === 0 ? (computedSummary?.commandsFailed ?? 0) : 0,
  );
  const liveStepLabel = live
    ? (liveStepLabelOverride !== undefined
        ? liveStepLabelOverride
        : deriveLiveStepLabel(timelineNodes, flatSteps, hasLiveContent)) ??
      livePhaseFallback ??
      null
    : null;
  const latestIntentPreview =
    summaryLabel ||
    (!live && flatSteps.length > 0
      ? deriveLiveStepLabel(timelineNodes, flatSteps, false) ?? ""
      : "");
  const completedFallbackText =
    stepCount > 0 ? `${stepCount} 步` : "执行过程";
  const liveActionBadge =
    live && runAction === "heal"
      ? "自动修复"
      : live && runAction === "review"
        ? "审查"
        : live && runAction === "ask"
          ? "会诊"
          : live && runAction === "plan"
            ? "规划"
            : null;

  const visibleEditedFiles = showAllEditedFiles ? editedFilesList : editedFilesList.slice(0, 6);
  const hiddenEditedFilesCount = Math.max(0, editedFilesTotal - visibleEditedFiles.length);
  const hasDiffStats = diffStats.additions > 0 || diffStats.deletions > 0;

  let renderedFirstCompacted = false;

  const isStepOpen = (step: ExecutionStepItem): boolean => {
    if (step.status === "error") {
      return !closedErrorIds.has(step.id);
    }
    return openStepIds.has(step.id);
  };

  const toggleStep = (id: string, isErrorStep = false) => {
    if (isErrorStep) {
      setClosedErrorIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      return;
    }
    setOpenStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleOpenChange = (next: boolean) => {
    if (isControlled) {
      onExpandedChange?.(next);
    } else {
      setUserToggled(true);
      setInternalExpanded(next);
    }
  };

  const resolvedTestId = testId ?? (live ? "live-execution-steps" : "message-execution-steps");
  const resolvedTriggerTestId =
    triggerTestId ?? (live ? "live-execution-steps-trigger" : "message-execution-steps-trigger");

  const triggerNode = (
    <CollapsibleTrigger
      render={
        <button
          type="button"
          data-testid={resolvedTriggerTestId}
          className="group/steps flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        />
      }
    >
      {/* Status icon / subtle pulse */}
      {live ? (
        <span className="relative flex size-3.5 shrink-0 items-center justify-center">
          <Spinner className="size-3 text-[var(--status-info-text)]" />
        </span>
      ) : errorCount > 0 ? (
        <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-danger-text)]" />
      ) : stepCount > 0 || summaryLabel ? (
        <Check aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-success-text)]" />
      ) : (
        <Sparkles aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/70" />
      )}

      {/* Quiet chevron */}
      <ChevronRight
        aria-hidden="true"
        className={cn(
          "size-3 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
          expanded && "rotate-90",
        )}
      />

      {/* Step count + latest tool intent preview */}
      {live ? (
        <>
          {stepCount > 0 && (
            <>
              <span className="shrink-0 font-semibold text-foreground tabular-nums">
                {stepCount} 步
              </span>
              <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
                ·
              </span>
            </>
          )}
          {liveStepLabel ? (
            <span
              data-testid="live-run-phase"
              className="min-w-0 flex-1 truncate text-foreground/85"
            >
              {liveStepLabel}
            </span>
          ) : (
            <span
              data-testid="live-run-phase"
              className="min-w-0 flex-1 truncate font-medium text-muted-foreground group-hover/steps:text-foreground"
            >
              执行过程
            </span>
          )}
        </>
      ) : stepCount > 0 && latestIntentPreview ? (
        <>
          <span className="shrink-0 font-semibold text-foreground tabular-nums">
            {stepCount} 步
          </span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
            ·
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground group-hover/steps:text-foreground/85">
            {latestIntentPreview}
          </span>
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground group-hover/steps:text-foreground">
          {latestIntentPreview || completedFallbackText}
        </span>
      )}

      {/* Right-aligned tabular stats & status badges */}
      <span className="ms-auto flex shrink-0 items-center gap-1.5 tabular-nums">
        {liveActionBadge && (
          <Badge size="sm" variant="info" className="h-4.5 shrink-0 px-1.5 text-[11px]">
            {liveActionBadge}
          </Badge>
        )}
        {hasDiffStats && (
          <span className="font-mono text-[11px] tabular-nums">
            <span className="text-[var(--status-success-text)]">+{diffStats.additions}</span>{" "}
            <span className="text-[var(--status-danger-text)]">-{diffStats.deletions}</span>
          </span>
        )}
        {errorCount > 0 && (
          <Badge size="sm" variant="error" className="h-4.5 shrink-0 px-1.5 text-[11px] tabular-nums">
            {errorCount} 失败
          </Badge>
        )}
      </span>
    </CollapsibleTrigger>
  );

  return (
    <Collapsible
      open={expanded}
      onOpenChange={handleOpenChange}
      data-testid={resolvedTestId}
      className={cn("mb-2 min-w-0", className)}
    >
      {triggerNode}

      <QuietCollapsiblePanel>
        <div className="mt-1 min-w-0 rounded-xl border border-border/75 bg-[var(--surface-sunken)] p-1.5">
          {!live && editedFilesList.length > 0 && (
            <div
              data-testid="execution-steps-edited-files"
              className="mb-1.5 flex flex-wrap items-center gap-1.5 border-b border-border/60 px-1.5 pb-1.5 text-xs"
            >
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <FilePenLine aria-hidden="true" className="size-3 shrink-0" />
                <span className="tabular-nums">已编辑 ({editedFilesTotal})</span>
              </span>
              {visibleEditedFiles.map((filePath, idx) => {
                const shortLabel = editedFileLabels[idx] ?? filePath;
                return fileLinkHandler ? (
                  <button
                    key={filePath}
                    type="button"
                    title={filePath}
                    onClick={() =>
                      fileLinkHandler({
                        rawHref: filePath,
                        path: filePath,
                        isAbsolute: filePath.startsWith("/") || /^[a-zA-Z]:\//.test(filePath),
                      })
                    }
                    className="max-w-44 cursor-pointer truncate rounded-md border border-border/75 bg-[var(--surface-paper)] px-1.5 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-brand/50 hover:text-brand focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {shortLabel}
                  </button>
                ) : (
                  <span
                    key={filePath}
                    title={filePath}
                    className="max-w-44 truncate rounded-md border border-border/75 bg-[var(--surface-paper)] px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {shortLabel}
                  </span>
                );
              })}
              {hiddenEditedFilesCount > 0 && editedFilesList.length > 6 && !showAllEditedFiles && (
                <button
                  type="button"
                  onClick={() => setShowAllEditedFiles(true)}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  +{hiddenEditedFilesCount} 个文件
                </button>
              )}
              {showAllEditedFiles && editedFilesList.length > 6 && (
                <button
                  type="button"
                  onClick={() => setShowAllEditedFiles(false)}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  收起
                </button>
              )}
            </div>
          )}
          {loading ? (
            <div className="flex items-center gap-2 px-1.5 py-1 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>加载中…</span>
            </div>
          ) : timelineNodes.length === 0 ? (
            live ? null : (
              <div className="px-1.5 py-1 text-xs text-muted-foreground">无明细</div>
            )
          ) : (
            <div className="flex min-w-0 flex-col gap-0.5">
              {showAll && timelineNodes.length > COMPACT_NODE_THRESHOLD && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="execution-steps-show-recent"
                  onClick={() => setShowAll(false)}
                  className="w-full justify-start px-1.5 text-xs font-normal text-muted-foreground"
                >
                  <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
                  <span>仅显示最近 {COMPACT_VISIBLE_NODES} 项</span>
                </Button>
              )}
              {visibleEntries.map((entry, entryIdx) => {
                if (entry.kind === "compacted") {
                  const compactedTestId = !renderedFirstCompacted ? "execution-steps-show-all" : undefined;
                  renderedFirstCompacted = true;
                  return (
                    <WorkLogStaggerItem key={entry.id} index={entryIdx}>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid={compactedTestId}
                        onClick={() => setShowAll(true)}
                        className="w-full justify-start px-1.5 text-xs font-normal text-muted-foreground"
                      >
                        <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                        <span>
                          展开更早 {entry.hiddenCount} 项{hiddenCount > entry.hiddenCount ? `（共 ${hiddenCount} 项）` : ""}
                        </span>
                      </Button>
                    </WorkLogStaggerItem>
                  );
                }
                const node = entry.node;
                let renderedNode;
                if (node.kind === "thinking") {
                  renderedNode = (
                    <ThinkingBlock
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                    />
                  );
                } else if (node.kind === "commentary") {
                  renderedNode = (
                    <div
                      data-testid={`execution-commentary-${node.id}`}
                      className={cn(
                        "my-1 min-w-0",
                        !node.substantial && "ms-1.5 border-s-2 border-border/80 ps-2.5 text-muted-foreground",
                      )}
                    >
                      <MarkdownContent
                        content={node.text}
                        className={!node.substantial ? "text-xs! leading-5! gap-1.5! text-muted-foreground!" : undefined}
                      />
                    </div>
                  );
                } else if (node.kind === "notice") {
                  renderedNode = (
                    <div
                      data-testid={`execution-notice-${node.id}`}
                      className={cn(
                        "flex items-center gap-2 rounded-md px-2 py-1 text-xs",
                        node.tone === "warn"
                          ? "bg-[var(--status-warning-soft)] text-[var(--status-warning-text)]"
                          : "bg-[var(--surface-paper)]/70 text-muted-foreground",
                      )}
                    >
                      <Sparkles aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                      <span className="min-w-0 truncate">{node.label}</span>
                    </div>
                  );
                } else if (node.kind === "explore_group") {
                  renderedNode = (
                    <ExploreGroupRow
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                      openStepIds={openStepIds}
                      onToggleStepId={(id) => toggleStep(id)}
                    />
                  );
                } else if (node.kind === "subagent_group") {
                  renderedNode = (
                    <SubagentGroupRow
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                      openStepIds={openStepIds}
                      onToggleStepId={(id) => toggleStep(id)}
                    />
                  );
                } else {
                  renderedNode = (
                    <StepRow
                      step={node.step}
                      open={isStepOpen(node.step)}
                      onToggle={() => toggleStep(node.step.id, node.step.status === "error")}
                      nestedChildren={node.children}
                      openStepIds={openStepIds}
                      onToggleStepId={(id) => toggleStep(id)}
                    />
                  );
                }
                return (
                  <WorkLogStaggerItem key={node.id} index={entryIdx}>
                    {renderedNode}
                  </WorkLogStaggerItem>
                );
              })}
            </div>
          )}
        </div>
      </QuietCollapsiblePanel>
    </Collapsible>
  );
}
