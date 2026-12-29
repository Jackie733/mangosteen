import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardType,
  Copy,
  FileCode2,
  FileText,
  RotateCcw,
  Square,
  Undo2,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  GENERAL_WORKSPACE_ID,
  type AgentRunRecord,
  type AttachmentMeta,
  type ReviewFinding,
  type ReviewFindingDisposition,
  type TaskCheckResult,
  type TaskDetail,
  type TaskMessage,
  type TaskPasteBlock,
} from "../../../core/types.ts";
import { api, stagedAttachmentUrl, taskAttachmentUrl, type LiveRunInfo, type ScratchFileEntry } from "../../api.ts";
import { useChatScroll } from "../../hooks/useChatScroll.ts";
import { isFailedCheckResult } from "../../../core/check_fix_prompt.ts";
import { isFallbackCommentaryReply } from "../../../core/reply_segments.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { splitMessageWithPasteBlocks } from "../../lib/composerPaste.ts";
import {
  findMessageScratchHtmlFiles,
  hasInlinePreviewableHtmlBlock,
} from "../../lib/htmlSandbox.ts";
import { resolvePlanLinkMessageId } from "../../lib/planLink.ts";
import { formatCompactTokens } from "../../lib/runUsage.ts";
import {
  findLastTimelineStepSeq,
  matchRenderedProsePrefix,
  resolveTrailingLiveText,
} from "../../lib/toolShape.ts";
import { buildTurnRailItems } from "../../lib/turnRail.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, useScratchFilePreviewQuery, useScratchFilesQuery } from "../../queries.ts";
import {
  getChatScrollSnapshot,
  makeChatScrollKey,
  resolveRestoredTurnTopAnchor,
  setChatScrollSnapshot,
  type ScrollIntentState,
  type TurnTopAnchorRef,
} from "../../stores/chatScrollStore.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import {
  EMPTY_OPTIMISTIC_MESSAGES,
  filterUnconfirmedOptimisticMessages,
  type OptimisticUserMessage,
} from "../../stores/optimisticStore.ts";
import {
  useStreamStore,
  type LiveDeltaState,
  type PipelinePhaseInfo,
  type RunPhaseInfo,
  type SettledRunSnapshot,
} from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { AttachmentPreview } from "./AttachmentPreview.tsx";
import { ChatTypingIndicator } from "./ChatTypingIndicator.tsx";
import { ConversationTurnRail } from "./ConversationTurnRail.tsx";
import { useDesktopComposerContext } from "./DesktopComposerContext.tsx";
import {
  buildExecutionBlocks,
  buildProcessTimeline,
  deriveLiveStepLabel,
  deriveLiveTimelineActivity,
  ExecutionSteps,
  extractSubstantialProseTexts,
  flattenTimelineSteps,
  QuestionStepCard,
  resolveTrailingLiveThinking,
  useRunTraceEvents,
} from "./ExecutionSteps.tsx";
import { extractEmbeddedAttachmentIds, MarkdownContent } from "./MarkdownContent.tsx";
import { HtmlSandboxPreview } from "./HtmlSandboxPreview.tsx";
import { MarkdownMediaProvider } from "./MarkdownMediaContext.tsx";
import { ConsultationCard, StreamingConsultationCard } from "./ConsultationCard.tsx";
import {
  COMPOSER_LAYOUT_SYNC_EVENT,
  type ComposerLayoutSyncDetail,
} from "./composer/ComposerHintLine.tsx";
import { SelectionIsland } from "./conversation/SelectionIsland.tsx";
import { ReviewCard } from "./ReviewCard.tsx";
import { useWidgetActions } from "./WidgetActionContext.tsx";

export const LEADING_STREAM_BUFFER_MS = 260;

export function isStructuredLeadingText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  if (trimmed.includes("\n\n")) return true;
  if (/^(#{1,6}\s|```|[-*+]\s|\d+\.\s|>\s|\|)/.test(trimmed)) return true;
  if (/\n(#{1,6}\s|```|[-*+]\s|\d+\.\s|>\s|\|)/.test(trimmed)) return true;
  return false;
}

export function shouldHoldLeadingStreamText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 40) return false;
  if (isStructuredLeadingText(trimmed)) return false;
  return true;
}

function useLeadingStreamTextBuffer(text: string, streaming: boolean): string {
  const [released, setReleased] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const shouldBuffer = streaming && !reducedMotion && !released && shouldHoldLeadingStreamText(text);

  useEffect(() => {
    if (!streaming) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setReleased(false);
      return;
    }

    if (!text.trim()) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setReleased(false);
      return;
    }

    if (reducedMotion || !shouldHoldLeadingStreamText(text)) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setReleased(true);
      return;
    }

    if (!released && timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setReleased(true);
      }, LEADING_STREAM_BUFFER_MS);
    }
  }, [text, streaming, reducedMotion, released]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return shouldBuffer ? "" : text;
}

function ScratchHtmlPreviewCard({
  projectId,
  taskId,
  file,
  stateKey,
}: {
  projectId: string | null;
  taskId: string;
  file: ScratchFileEntry;
  stateKey: string | null;
}) {
  const widgetActions = useWidgetActions();
  const lastMtimeRef = useRef<number>(file.mtimeMs);
  const { data, isLoading, isError, refetch } = useScratchFilePreviewQuery(
    projectId,
    taskId,
    file.path,
    true,
  );

  useEffect(() => {
    if (lastMtimeRef.current !== file.mtimeMs) {
      lastMtimeRef.current = file.mtimeMs;
      void refetch();
    }
  }, [file.mtimeMs, refetch]);

  if (isLoading && !data) {
    return (
      <div
        data-testid="scratch-html-loading"
        className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted-foreground"
      >
        <Spinner className="size-3.5 text-brand" />
        <span>正在加载交互原型 {file.name}…</span>
      </div>
    );
  }

  if (isError || !data?.content || data.truncated) {
    return (
      <div
        data-testid="scratch-html-fallback"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted-foreground"
      >
        <span className="font-mono text-foreground">{file.path}</span>
        {widgetActions?.openScratchFile && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => widgetActions.openScratchFile!(file.path)}
          >
            在右侧文件栏查看
          </Button>
        )}
      </div>
    );
  }

  return (
    <HtmlSandboxPreview
      code={data.content}
      filePath={file.path}
      defaultMode="preview"
      stateKey={stateKey}
      onOpenInRightPanel={
        widgetActions?.openScratchFile
          ? () => widgetActions.openScratchFile!(file.path)
          : undefined
      }
    />
  );
}

function CopyMessageButton({
  text,
  testId,
  label = "复制",
  showLabel = false,
}: {
  text: string;
  testId: string;
  label?: string;
  showLabel?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <Button
      type="button"
      size={showLabel ? "xs" : "icon-xs"}
      variant="ghost"
      data-testid={testId}
      title={copied ? "已复制" : label}
      aria-label={copied ? "已复制" : label}
      onClick={() => void handleCopy()}
      className={cn(
        "text-muted-foreground hover:text-foreground",
        showLabel ? "h-6 gap-1 px-2 text-xs" : "size-6",
      )}
    >
      {copied ? (
        <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
      ) : (
        <Copy aria-hidden="true" className="size-3.5" />
      )}
      {showLabel && <span>{copied ? "已复制" : label}</span>}
    </Button>
  );
}

function FoldedPasteChip({ block, text }: { block: TaskPasteBlock; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const firstLine = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-testid="msg-paste-block"
      className="my-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded"
          />
        }
      >
        {block.kind === "code" ? (
          <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ClipboardType aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="shrink-0 font-medium text-foreground">
          {block.kind === "code" ? "粘贴代码" : "粘贴文本"} · {block.lineCount} 行
        </span>
        {!expanded && firstLine && (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {firstLine}
          </span>
        )}
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            expanded && "rotate-180",
          )}
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ScrollArea className="mt-2 h-auto" viewportProps={{ className: "max-h-60" }} overscrollContain>
          <pre className="rounded-md bg-surface p-2 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
            {text}
          </pre>
        </ScrollArea>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function UserMessageContent({ text, pasteBlocks }: { text: string; pasteBlocks?: TaskPasteBlock[] }) {
  const segments = useMemo(
    () => splitMessageWithPasteBlocks(text, pasteBlocks),
    [text, pasteBlocks],
  );
  if (!pasteBlocks || pasteBlocks.length === 0) {
    return <div className="console-msg-reading whitespace-pre-wrap wrap-anywhere">{text}</div>;
  }
  return (
    <div className="flex flex-col gap-1">
      {segments.map((seg, idx) =>
        seg.type === "paste" ? (
          <FoldedPasteChip key={`${seg.block.start}-${seg.block.end}`} block={seg.block} text={seg.text} />
        ) : (
          <div key={`txt-${idx}`} className="console-msg-reading whitespace-pre-wrap wrap-anywhere">
            {seg.text}
          </div>
        ),
      )}
    </div>
  );
}

const EMPTY_SETTLED_RUNS: SettledRunSnapshot[] = [];

function runActionLabel(action: string): string {
  return action === "review"
    ? "审查中"
    : action === "heal"
      ? "自动修复中"
      : action === "plan"
        ? "规划中"
        : "执行中";
}

function formatRunPhaseLabel(phaseInfo: RunPhaseInfo | undefined): string {
  if (!phaseInfo) return "等待响应…";
  switch (phaseInfo.phase) {
    case "spawning":
      return "正在启动引擎…";
    case "initializing":
      return "协议握手中…";
    case "resuming_session":
      return "正在恢复会话上下文…";
    case "awaiting_first_token":
      return phaseInfo.workerMode === "warm_reuse" ? "引擎已热就绪 · 等待响应…" : "等待响应…";
  }
}

function AssistantMessageItem({
  projectId,
  taskId,
  isGeneral,
  taskClosed,
  isBusy,
  msg,
  runRecord,
  showPlanLink,
  liveRun,
  settledDelta,
  streaming,
  defaultExpandedSteps,
  isLastAssistant,
  hasLaterMessages,
  prevUserMsg,
  scratchFiles,
  scrollItemKey,
  onReuseAttachment,
  onRetryAssistant,
}: {
  projectId: string | null;
  taskId: string;
  isGeneral: boolean;
  taskClosed: boolean;
  isBusy: boolean;
  msg?: TaskMessage;
  runRecord?: AgentRunRecord;
  showPlanLink?: boolean;
  liveRun?: LiveRunInfo;
  settledDelta?: LiveDeltaState;
  streaming: boolean;
  defaultExpandedSteps: boolean;
  isLastAssistant: boolean;
  hasLaterMessages: boolean;
  prevUserMsg?: TaskMessage;
  scratchFiles?: readonly ScratchFileEntry[];
  scrollItemKey?: string;
  onReuseAttachment: (meta: AttachmentMeta) => void;
  onRetryAssistant?: (
    assistantMsg: TaskMessage,
    prevUserMsg: TaskMessage,
    run?: AgentRunRecord,
  ) => Promise<void> | void;
}) {
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const runId = msg?.runId ?? liveRun?.id;
  const liveDelta = useStreamStore((s) => (streaming && runId ? s.deltasByRun[runId] : undefined));
  const runPhase = useStreamStore((s) => (streaming && runId ? s.runPhaseByRun[runId] : undefined));
  const observedRunEndedInSession = useStreamStore((s) =>
    runId ? s.runEndedAtById[runId] !== undefined : false,
  );

  const [expandedStepIndices, setExpandedStepIndices] = useState<Record<number, boolean>>((): Record<number, boolean> =>
    defaultExpandedSteps ? { 0: true } : {},
  );
  const [expandedQuestionIds, setExpandedQuestionIds] = useState<Record<string, boolean>>({});
  const [userToggledSteps, setUserToggledSteps] = useState(false);
  const [traceRequested, setTraceRequested] = useState(false);

  // Execution steps default to collapsed; preserve any manual user toggle across live -> completed transitions.
  useEffect(() => {
    if (streaming || userToggledSteps) return;
    setExpandedStepIndices(defaultExpandedSteps ? { 0: true } : {});
  }, [defaultExpandedSteps, streaming, userToggledSteps]);

  const anyStepExpanded = useMemo(
    () => Object.values(expandedStepIndices).some(Boolean),
    [expandedStepIndices],
  );
  const handleStepGroupExpandedChange = (groupIdx: number, next: boolean) => {
    setUserToggledSteps(true);
    setExpandedStepIndices((prev) => ({ ...prev, [groupIdx]: next }));
  };
  const handleQuestionExpandedChange = (callId: string, next: boolean) => {
    setExpandedQuestionIds((prev) => ({ ...prev, [callId]: next }));
    if (next && runId) {
      setTraceRequested(true);
    }
  };

  const effectiveDelta = streaming ? liveDelta : settledDelta;
  const {
    events: traceEvents,
    loading: traceLoading,
    trackedStepCount,
  } = useRunTraceEvents({
    projectId,
    taskId,
    runId,
    live: streaming,
    enabled: Boolean(runId) && (streaming || anyStepExpanded || traceRequested),
  });

  const timelineNodes = useMemo(
    () => buildProcessTimeline(traceEvents, streaming ? liveDelta?.thinking : undefined, effectiveDelta),
    [traceEvents, streaming, liveDelta?.thinking, effectiveDelta],
  );
  const executionBlocks = useMemo(() => buildExecutionBlocks(timelineNodes), [timelineNodes]);
  const substantialProseTexts = useMemo(
    () => extractSubstantialProseTexts(executionBlocks),
    [executionBlocks],
  );
  const persistedStepSummaries = useMemo(
    () => (msg?.blocks ? msg.blocks.filter((b) => b.kind === "steps").map((b) => b.summary) : []),
    [msg?.blocks],
  );
  const hasLiveThinking = useMemo(
    () => Boolean(streaming && resolveTrailingLiveThinking(traceEvents, liveDelta?.thinking)),
    [streaming, traceEvents, liveDelta?.thinking],
  );

  // Compute trailing prose strictly after the last timeline step independent of expand/collapse state
  // so toggling any step group never moves mid-turn prose or flips the live phase indicator.
  const trailingLiveText = useMemo(
    () => (msg ? "" : resolveTrailingLiveText(traceEvents, effectiveDelta, hasLiveThinking)),
    [msg, traceEvents, effectiveDelta, hasLiveThinking],
  );
  const hasTrailingLiveText = Boolean(trailingLiveText);

  const useHydratedBlocks = timelineNodes.length > 0;
  const usePersistedBlocks = !streaming && !useHydratedBlocks && Boolean(msg?.blocks && msg.blocks.length > 0);

  // For cold-loaded persisted `msg.blocks`, separate an optional trailing non-commentary prose block so it renders
  // inside the bottom status frame alongside scratch HTML previews.
  const persistedLeadBlocks = useMemo(() => {
    if (!msg?.blocks || msg.blocks.length === 0) return [];
    const last = msg.blocks[msg.blocks.length - 1];
    return last?.kind === "prose" && !last.commentary ? msg.blocks.slice(0, -1) : msg.blocks;
  }, [msg?.blocks]);
  const persistedLeadProseTexts = useMemo(
    () => persistedLeadBlocks.flatMap((b) => (b.kind === "prose" && !b.commentary ? [b.text] : [])),
    [persistedLeadBlocks],
  );
  const persistedLeadCommentaryTexts = useMemo(
    () => persistedLeadBlocks.flatMap((b) => (b.kind === "prose" && b.commentary ? [b.text] : [])),
    [persistedLeadBlocks],
  );
  const hydratedCommentaryTexts = useMemo(
    () => executionBlocks.flatMap((b) => (b.kind === "prose" && b.commentary && b.text.trim() ? [b.text.trim()] : [])),
    [executionBlocks],
  );
  const effectiveHydratedCommentaryTexts = useMemo(() => {
    if (!msg || !useHydratedBlocks || hydratedCommentaryTexts.length === 0) {
      return hydratedCommentaryTexts;
    }
    if (persistedLeadCommentaryTexts.length === hydratedCommentaryTexts.length) {
      return persistedLeadCommentaryTexts;
    }
    return hydratedCommentaryTexts;
  }, [msg, useHydratedBlocks, hydratedCommentaryTexts, persistedLeadCommentaryTexts]);
  const hasPostStepAssistantMessage = useMemo(() => {
    if (!msg || !useHydratedBlocks) return false;
    const lastStepSeq = findLastTimelineStepSeq(traceEvents, effectiveDelta);
    return traceEvents.some((ev) => ev.type === "assistant.message" && ev.text.trim().length > 0 && ev.seq > lastStepSeq);
  }, [msg, useHydratedBlocks, traceEvents, effectiveDelta]);

  // When trace hydrates a persisted message whose inline prose contained rewritten attachment links
  // (`mgs-attachment://`), prefer the persisted rewritten prose text when block counts align, and
  // verify EVERY inline prose segment against `msg.text` so an unmatched segment never renders twice.
  const effectiveHydratedProseTexts = useMemo(() => {
    if (!msg || !useHydratedBlocks || substantialProseTexts.length === 0) {
      return substantialProseTexts;
    }
    if (persistedLeadProseTexts.length === substantialProseTexts.length) {
      return persistedLeadProseTexts;
    }
    return substantialProseTexts;
  }, [msg, useHydratedBlocks, substantialProseTexts, persistedLeadProseTexts]);

  const hydratedProseMatch = useMemo(() => {
    if (!msg || !useHydratedBlocks || effectiveHydratedProseTexts.length === 0) {
      return { matchedAll: true, remaining: msg?.text ?? "" };
    }
    return matchRenderedProsePrefix(msg.text, effectiveHydratedProseTexts);
  }, [msg, useHydratedBlocks, effectiveHydratedProseTexts]);

  const renderHydratedInlineProse = !msg || hydratedProseMatch.matchedAll;

  const contentText = useMemo(() => {
    if (!msg) return trailingLiveText;
    if (useHydratedBlocks) {
      if (effectiveHydratedProseTexts.length > 0) {
        return hydratedProseMatch.remaining;
      }
      if (
        isFallbackCommentaryReply({
          replyText: msg.text,
          hasSubstantialInlineProse: false,
          hasPostStepAssistantMessage,
          emittedCommentaryTexts: effectiveHydratedCommentaryTexts,
        })
      ) {
        return "";
      }
      return msg.text;
    }
    if (usePersistedBlocks && msg.blocks) {
      const last = msg.blocks[msg.blocks.length - 1];
      return last?.kind === "prose" && !last.commentary ? last.text : "";
    }
    return msg.text;
  }, [
    msg,
    trailingLiveText,
    useHydratedBlocks,
    effectiveHydratedProseTexts,
    hydratedProseMatch,
    hasPostStepAssistantMessage,
    effectiveHydratedCommentaryTexts,
    usePersistedBlocks,
  ]);

  const displayedContentText = useLeadingStreamTextBuffer(contentText, streaming && !msg);

  const turnLiveStepLabel = useMemo(() => {
    if (!streaming || timelineNodes.length === 0) return null;
    return deriveLiveStepLabel(timelineNodes, flattenTimelineSteps(timelineNodes), hasTrailingLiveText);
  }, [streaming, timelineNodes, hasTrailingLiveText]);

  const liveActivityLabel = useMemo(() => {
    if (!streaming) return "";
    if (runPhase && timelineNodes.length === 0 && !hasTrailingLiveText) {
      return formatRunPhaseLabel(runPhase);
    }
    return deriveLiveTimelineActivity(timelineNodes, hasTrailingLiveText) ?? formatRunPhaseLabel(runPhase);
  }, [streaming, runPhase, timelineNodes, hasTrailingLiveText]);

  const isFailed = runRecord?.status === "failed";
  const isCancelled = runRecord?.status === "cancelled";
  const showStatusFrame = Boolean(msg && (isFailed || isCancelled));
  const showPersistentActions = Boolean(msg && (isLastAssistant || isFailed || isCancelled));

  const embeddedIds = useMemo(() => (msg ? extractEmbeddedAttachmentIds(msg.text) : null), [msg]);
  const unreferencedAttachments = useMemo(
    () => (msg && embeddedIds ? (msg.attachments ?? []).filter((a) => !embeddedIds.has(a.id)) : []),
    [msg, embeddedIds],
  );
  const inlineScratchHtmlFiles = useMemo(() => {
    if (!isGeneral || !msg || streaming || !scratchFiles || scratchFiles.length === 0) return [];
    if (hasInlinePreviewableHtmlBlock(msg.text)) return [];
    return findMessageScratchHtmlFiles({
      markdown: msg.text,
      scratchFiles,
      isLatestAssistant: isLastAssistant,
      runStartedAt: runRecord?.startedAt,
      runEndedAt: runRecord?.endedAt ?? undefined,
    });
  }, [isGeneral, msg, streaming, scratchFiles, isLastAssistant, runRecord?.startedAt, runRecord?.endedAt]);
  const markdownScopeKey = runId ? `run-${runId}` : msg?.id ?? null;

  const mediaContextValue = useMemo(
    () => ({
      projectId,
      taskId,
      isGeneral,
      attachments: msg?.attachments,
      ...(taskClosed ? {} : { onReuseAttachment }),
    }),
    [projectId, taskId, isGeneral, msg?.attachments, taskClosed, onReuseAttachment],
  );

  const rootTestId = streaming
    ? "live-run-stream"
    : msg
      ? `msg-assistant-${msg.id}`
      : `msg-assistant-settled-${liveRun?.id ?? "pending"}`;

  const displayHarness = msg?.harness ?? liveRun?.harness;
  const displayModel = msg ? msg.effectiveModel || msg.model : liveRun ? liveRun.effectiveModel || liveRun.model : undefined;
  const hydratedStepsBlockCount = useMemo(
    () => executionBlocks.filter((b) => b.kind === "steps").length,
    [executionBlocks],
  );
  const lastHydratedStepsBlockIdx = useMemo(() => {
    for (let i = executionBlocks.length - 1; i >= 0; i--) {
      if (executionBlocks[i]!.kind === "steps") return i;
    }
    return -1;
  }, [executionBlocks]);
  const hasLiveStepsBar = Boolean(streaming && liveRun && hydratedStepsBlockCount > 0);
  const allowLazyStepsFallback = Boolean(
    msg &&
      runId &&
      !msg.stepsSummary &&
      !(observedRunEndedInSession && timelineNodes.length === 0 && trackedStepCount === 0),
  );

  let hydratedStepOrdinal = 0;
  let hydratedProseOrdinal = 0;
  let persistedStepOrdinal = 0;

  return (
    <div className="group/msg min-w-0" data-testid={rootTestId} data-scroll-item-key={scrollItemKey}>
      <MarkdownMediaProvider value={mediaContextValue}>
        {useHydratedBlocks ? (
          executionBlocks.map((block, blockIdx) => {
            if (block.kind === "prose") {
              if (block.commentary) {
                return (
                  <div
                    key={block.id}
                    data-testid={`msg-prose-block-${block.id}`}
                    data-assistant-prose="true"
                    className={blockIdx === 0 ? "mb-2 min-w-0" : "my-2 min-w-0"}
                  >
                    <MarkdownContent
                      reading
                      content={block.text}
                      streaming={false}
                      scopeKey={markdownScopeKey}
                    />
                  </div>
                );
              }
              const proseIdx = hydratedProseOrdinal++;
              if (!renderHydratedInlineProse) return null;
              const proseText = effectiveHydratedProseTexts[proseIdx] ?? block.text;
              return (
                <div
                  key={block.id}
                  data-testid={`msg-prose-block-${block.id}`}
                  data-assistant-prose="true"
                  className={blockIdx === 0 ? "mb-2 min-w-0" : "my-2 min-w-0"}
                >
                  <MarkdownContent
                    reading
                    content={proseText}
                    streaming={false}
                    scopeKey={markdownScopeKey}
                  />
                </div>
              );
            }
            if (block.kind === "question") {
              return (
                <QuestionStepCard
                  key={`question-${block.step.id}`}
                  callId={block.step.id}
                  title={block.step.title}
                  step={block.step}
                  open={Boolean(expandedQuestionIds[block.step.id])}
                  onOpenChange={(next) => handleQuestionExpandedChange(block.step.id, next)}
                />
              );
            }
            const groupIdx = hydratedStepOrdinal++;
            const isActiveLiveGroup = Boolean(streaming && blockIdx === lastHydratedStepsBlockIdx);
            const groupSummary = isActiveLiveGroup
              ? undefined
              : hydratedStepsBlockCount === 1
                ? msg?.stepsSummary
                : hydratedStepsBlockCount === persistedStepSummaries.length
                  ? persistedStepSummaries[groupIdx]
                  : undefined;
            const groupTestId = isActiveLiveGroup
              ? "live-execution-steps"
              : streaming
                ? `live-execution-steps-segment-${groupIdx}`
                : groupIdx === 0
                  ? "message-execution-steps"
                  : `message-execution-steps-segment-${groupIdx}`;
            const groupTriggerTestId = isActiveLiveGroup
              ? "live-execution-steps-trigger"
              : streaming
                ? `live-execution-steps-segment-trigger-${groupIdx}`
                : groupIdx === 0
                  ? "message-execution-steps-trigger"
                  : `message-execution-steps-segment-trigger-${groupIdx}`;
            return (
              <ExecutionSteps
                key={block.id}
                projectId={projectId}
                taskId={taskId}
                runId={runId}
                runAction={liveRun?.action ?? runRecord?.action}
                summary={groupSummary}
                live={isActiveLiveGroup}
                liveThinking={isActiveLiveGroup ? liveDelta?.thinking : undefined}
                liveDelta={effectiveDelta}
                hasLiveContent={isActiveLiveGroup ? hasTrailingLiveText : false}
                livePhaseFallback={isActiveLiveGroup ? formatRunPhaseLabel(runPhase) : undefined}
                liveStepLabelOverride={isActiveLiveGroup ? turnLiveStepLabel : undefined}
                allowLazyFallback={false}
                runToolCallsCount={hydratedStepsBlockCount === 1 ? runRecord?.toolCallsCount : undefined}
                defaultExpanded={defaultExpandedSteps && groupIdx === 0}
                expanded={Boolean(expandedStepIndices[groupIdx])}
                onExpandedChange={(next) => handleStepGroupExpandedChange(groupIdx, next)}
                externalEvents={traceEvents}
                externalLoading={traceLoading}
                overrideNodes={block.nodes}
                testId={groupTestId}
                triggerTestId={groupTriggerTestId}
              />
            );
          })
        ) : usePersistedBlocks ? (
          persistedLeadBlocks.map((block, blockIdx) => {
            if (block.kind === "prose") {
              return (
                <div
                  key={`persisted-prose-${blockIdx}`}
                  data-testid={`msg-prose-block-persisted-${blockIdx}`}
                  data-assistant-prose="true"
                  className={blockIdx === 0 ? "mb-2 min-w-0" : "my-2 min-w-0"}
                >
                  <MarkdownContent
                    reading
                    content={block.text}
                    streaming={false}
                    scopeKey={markdownScopeKey}
                  />
                </div>
              );
            }
            if (block.kind === "question") {
              return (
                <QuestionStepCard
                  key={`question-${block.callId}`}
                  callId={block.callId}
                  title={block.title}
                  answerSummary={block.answerSummary}
                  durationMs={block.durationMs}
                  open={Boolean(expandedQuestionIds[block.callId])}
                  onOpenChange={(next) => handleQuestionExpandedChange(block.callId, next)}
                  loading={traceLoading}
                  onExpandRequest={runId ? () => setTraceRequested(true) : undefined}
                />
              );
            }
            const groupIdx = persistedStepOrdinal++;
            return (
              <ExecutionSteps
                key={`persisted-steps-${groupIdx}`}
                projectId={projectId}
                taskId={taskId}
                runId={runId}
                runAction={runRecord?.action}
                summary={block.summary}
                live={false}
                allowLazyFallback={false}
                defaultExpanded={defaultExpandedSteps && groupIdx === 0}
                expanded={Boolean(expandedStepIndices[groupIdx])}
                onExpandedChange={(next) => handleStepGroupExpandedChange(groupIdx, next)}
                externalEvents={traceEvents}
                externalLoading={traceLoading}
                testId={groupIdx === 0 ? "message-execution-steps" : `message-execution-steps-segment-${groupIdx}`}
                triggerTestId={
                  groupIdx === 0
                    ? "message-execution-steps-trigger"
                    : `message-execution-steps-segment-trigger-${groupIdx}`
                }
              />
            );
          })
        ) : (
          (runId || msg?.stepsSummary) && (
            <ExecutionSteps
              projectId={projectId}
              taskId={taskId}
              runId={runId}
              runAction={liveRun?.action ?? runRecord?.action}
              summary={msg?.stepsSummary}
              live={streaming}
              liveThinking={streaming ? liveDelta?.thinking : undefined}
              liveDelta={effectiveDelta}
              hasLiveContent={hasTrailingLiveText}
              livePhaseFallback={streaming ? formatRunPhaseLabel(runPhase) : undefined}
              allowLazyFallback={allowLazyStepsFallback}
              runToolCallsCount={runRecord?.toolCallsCount}
              defaultExpanded={defaultExpandedSteps}
              expanded={Boolean(expandedStepIndices[0])}
              onExpandedChange={(next) => handleStepGroupExpandedChange(0, next)}
              externalEvents={traceEvents}
              externalLoading={traceLoading}
            />
          )
        )}

        <div
          data-testid={showStatusFrame ? `msg-status-${runRecord!.status}` : undefined}
          className={cn(
            "min-w-0",
            showStatusFrame && "rounded-xl border p-3",
            isFailed && "border-destructive/30 bg-destructive/10",
            isCancelled && "border-border bg-surface",
          )}
        >
          {showStatusFrame && msg && (
            <div className="mb-2 flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-2 font-medium">
                {isFailed ? (
                  <>
                    <XCircle aria-hidden="true" className="size-3.5 text-destructive" />
                    <span className="text-destructive">运行失败</span>
                  </>
                ) : (
                  <>
                    <Square aria-hidden="true" className="size-3 text-muted-foreground" />
                    <span className="text-muted-foreground">已停止</span>
                  </>
                )}
              </span>
              {prevUserMsg && !taskClosed && onRetryAssistant && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={isBusy}
                  data-testid={`msg-status-retry-${msg.id}`}
                  title={
                    isBusy
                      ? "运行中请先停止"
                      : hasLaterMessages
                        ? "回退并重试此轮（将预览后续消息截断）"
                        : "重试"
                  }
                  onClick={() => void onRetryAssistant(msg, prevUserMsg, runRecord)}
                >
                  <RotateCcw aria-hidden="true" className="size-3" />
                  <span>重试</span>
                </Button>
              )}
            </div>
          )}

          {displayedContentText ? (
            <div data-assistant-prose={streaming ? undefined : "true"} className="min-w-0">
              <MarkdownContent
                reading
                content={displayedContentText}
                streaming={streaming}
                scopeKey={markdownScopeKey}
              />
            </div>
          ) : null}

          {inlineScratchHtmlFiles.length > 0 && (
            <div className="mt-3 flex flex-col gap-3" data-testid="scratch-html-inline-list">
              {inlineScratchHtmlFiles.map((file) => (
                <ScratchHtmlPreviewCard
                  key={file.path}
                  projectId={projectId}
                  taskId={taskId}
                  file={file}
                  stateKey={markdownScopeKey ? `${markdownScopeKey}:scratch:${file.path}` : null}
                />
              ))}
            </div>
          )}
        </div>
      </MarkdownMediaProvider>

      {showPlanLink && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="mt-2"
          data-testid="view-current-plan"
          title="打开当前任务的最新方案"
          onClick={() => showRightPanelTab("plan")}
        >
          <FileText aria-hidden="true" className="size-3.5" />
          查看方案
        </Button>
      )}

      {unreferencedAttachments.length > 0 && (
        <AttachmentPreview
          attachments={unreferencedAttachments}
          urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
          variant="gallery"
          onReuseImage={taskClosed ? undefined : onReuseAttachment}
        />
      )}

      {/* Unified bottom status / action & metadata footer (deduplicated into the top steps bar once live steps exist) */}
      {!hasLiveStepsBar && (
      <div
        data-testid={msg ? `msg-actions-${msg.id}` : undefined}
        className={cn(
          "mt-2 flex min-h-6 flex-wrap items-center gap-1.5 transition-opacity duration-150",
          streaming || !msg
            ? "opacity-90"
            : showPersistentActions
              ? "opacity-80 hover:opacity-100 focus-within:opacity-100"
              : "opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 [@media(hover:none)]:opacity-75",
        )}
      >
        {streaming && liveRun ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-3.5 text-brand" />
            <span className="font-medium text-foreground">{runActionLabel(liveRun.action)}</span>
            {liveActivityLabel && (
              <span data-testid="live-run-phase" className="text-muted-foreground">
                {liveActivityLabel}
              </span>
            )}
          </div>
        ) : msg ? (
          <>
            <div className="flex items-center gap-0.5">
              <CopyMessageButton
                text={msg.text}
                testId={`msg-copy-${msg.id}`}
                label="复制回复 (Markdown)"
              />
              {showPersistentActions && prevUserMsg && !taskClosed && onRetryAssistant && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={isBusy}
                  data-testid={`msg-retry-${msg.id}`}
                  title={
                    isBusy
                      ? "运行中请先停止"
                      : hasLaterMessages
                        ? "回退并重试此轮（将预览后续消息截断）"
                        : "重新生成本轮回复"
                  }
                  aria-label={hasLaterMessages ? "回退并重试此轮" : "重新生成本轮回复"}
                  onClick={() => void onRetryAssistant(msg, prevUserMsg, runRecord)}
                  className="size-6 text-muted-foreground hover:text-foreground"
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" />
                </Button>
              )}
            </div>

            {displayHarness && (
              <>
                <span aria-hidden="true" className="mx-0.5 h-3 w-px bg-border/80" />
                <button
                  type="button"
                  data-testid={`msg-meta-${msg.id}`}
                  onClick={() => showRightPanelTab("runs")}
                  title="在右侧 Runs 面板查看执行详情"
                  className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground/85 transition-colors hover:bg-surface hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="truncate font-mono">
                    {displayHarness}/{displayModel}
                  </span>
                  {msg.modelFallback && (
                    <Badge size="sm" variant="warning">
                      降级
                    </Badge>
                  )}
                  {runRecord && runRecord.durationMs > 0 && (
                    <span className="shrink-0 font-mono tabular-nums">
                      · {(runRecord.durationMs / 1000).toFixed(1)}s
                    </span>
                  )}
                  {runRecord?.usage?.totalTokens ? (
                    <span className="shrink-0 font-mono tabular-nums">
                      · {formatCompactTokens(runRecord.usage.totalTokens)} tok
                    </span>
                  ) : null}
                </button>
              </>
            )}
          </>
        ) : null}
      </div>
      )}
    </div>
  );
}

function BackgroundStatus({ label, startedAt }: { label: string; startedAt?: number }) {
  const [elapsedSec, setElapsedSec] = useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : null,
  );

  useEffect(() => {
    if (!startedAt) {
      setElapsedSec(null);
      return;
    }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div data-testid="pipeline-phase-stream" className="min-w-0 py-3">
      <ChatTypingIndicator
        label={label}
        trailing={
          elapsedSec !== null ? (
            <span className="text-xs text-muted-foreground tabular-nums">{elapsedSec}s</span>
          ) : null
        }
      />
    </div>
  );
}

function pipelinePhaseLabel(phase: PipelinePhaseInfo): string {
  switch (phase.phase) {
    case "wip":
      return "收尾中…";
    case "checks":
      return phase.checkName ? `Checks · ${phase.checkName}` : "Checks…";
  }
}

export type MergedFeedItem =
  | { kind: "persisted"; msg: TaskMessage; msgIndex: number }
  | { kind: "optimistic"; msg: OptimisticUserMessage }
  | { kind: "settled"; snap: SettledRunSnapshot; idx: number }
  | { kind: "active"; run: LiveRunInfo };

/**
 * Merges persisted messages, unconfirmed optimistic user messages, settled run snapshots,
 * and the currently active streaming run into a stable chronological order so newly sent
 * user messages never jump above/below previous or active assistant cards.
 */
export function mergeFeedItems(input: {
  messages: readonly TaskMessage[];
  optimisticMessages: readonly OptimisticUserMessage[];
  visibleSettledRuns: readonly SettledRunSnapshot[];
  visibleActiveRun: LiveRunInfo | null;
}): MergedFeedItem[] {
  const { messages, optimisticMessages, visibleSettledRuns, visibleActiveRun } = input;
  const unconfirmed = filterUnconfirmedOptimisticMessages(optimisticMessages, messages);
  const baseEntries: Array<
    | { kind: "persisted"; msg: TaskMessage; msgIndex: number; anchorAt: number }
    | { kind: "optimistic"; msg: OptimisticUserMessage; anchorAt: number }
  > = [
    ...messages.map((msg, msgIndex) => ({ kind: "persisted" as const, msg, msgIndex, anchorAt: msg.at })),
    ...unconfirmed.map((msg) => ({ kind: "optimistic" as const, msg, anchorAt: msg.sentAt })),
  ];

  const sortedSettled = visibleSettledRuns
    .map((snap, idx) => ({ snap, idx }))
    .sort((a, b) => a.snap.endedAt - b.snap.endedAt || a.idx - b.idx);

  const items: MergedFeedItem[] = [];
  let settledCursor = 0;

  for (const entry of baseEntries) {
    while (settledCursor < sortedSettled.length && sortedSettled[settledCursor]!.snap.endedAt < entry.anchorAt) {
      const nextSettled = sortedSettled[settledCursor++]!;
      items.push({ kind: "settled", snap: nextSettled.snap, idx: nextSettled.idx });
    }
    if (entry.kind === "persisted") {
      items.push({ kind: "persisted", msg: entry.msg, msgIndex: entry.msgIndex });
    } else {
      items.push({ kind: "optimistic", msg: entry.msg });
    }
  }

  while (settledCursor < sortedSettled.length) {
    const nextSettled = sortedSettled[settledCursor++]!;
    items.push({ kind: "settled", snap: nextSettled.snap, idx: nextSettled.idx });
  }

  if (visibleActiveRun) {
    items.push({ kind: "active", run: visibleActiveRun });
  }

  return items;
}

function UserMessageBubbleBody({
  text,
  pasteBlocks,
  slashCommand,
  skillName,
  mode,
  mentions,
  attachments,
  urlFor,
  highlighted = false,
  footer,
}: {
  text?: string;
  pasteBlocks?: TaskMessage["pasteBlocks"];
  slashCommand?: TaskMessage["slashCommand"];
  skillName?: string;
  mode?: TaskMessage["mode"];
  mentions?: TaskMessage["mentions"];
  attachments?: TaskMessage["attachments"];
  urlFor: (id: string) => string;
  highlighted?: boolean;
  footer: ReactNode;
}) {
  const imageAttachments = (attachments ?? []).filter((a) => a.mimeType.startsWith("image/"));
  const fileAttachments = (attachments ?? []).filter((a) => !a.mimeType.startsWith("image/"));
  const hasBadges = Boolean(slashCommand || skillName || mode === "plan");
  const hasMentions = Boolean(mentions && mentions.length > 0);
  const hasBubbleContent = Boolean(hasBadges || text || hasMentions || fileAttachments.length > 0);
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-2">
      {imageAttachments.length > 0 && (
        <div className={cn(!hasBubbleContent && highlighted && "turn-jump-target rounded-xl")}>
          <AttachmentPreview attachments={imageAttachments} urlFor={urlFor} align="end" />
        </div>
      )}
      {hasBubbleContent && (
        <div
          className={cn(
            "rounded-2xl border border-border bg-surface px-4 py-3 text-foreground",
            highlighted && "turn-jump-target",
          )}
        >
          {hasBadges && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {slashCommand && (
                <Badge size="sm" variant="secondary">
                  /{slashCommand}
                </Badge>
              )}
              {skillName && (
                <Badge size="sm" variant="info">
                  skill:{skillName}
                </Badge>
              )}
              {mode === "plan" && !slashCommand && (
                <Badge size="sm" variant="secondary">
                  Plan
                </Badge>
              )}
            </div>
          )}
          {text && <UserMessageContent text={text} pasteBlocks={pasteBlocks} />}
          {(hasMentions || fileAttachments.length > 0) && (
            <div className={cn("flex flex-col gap-2", (text || hasBadges) && "mt-2")}>
              {hasMentions && (
                <div className="flex flex-wrap gap-2">
                  {mentions!.map((m) => (
                    <Badge key={`${m.path}:${m.startLine ?? ""}`} variant="outline" size="sm" className="font-mono">
                      <FileCode2 aria-hidden="true" className="size-3" />
                      <span>
                        {m.path}
                        {m.startLine ? `:${m.startLine}` : ""}
                      </span>
                    </Badge>
                  ))}
                </div>
              )}
              {fileAttachments.length > 0 && <AttachmentPreview attachments={fileAttachments} urlFor={urlFor} />}
            </div>
          )}
        </div>
      )}
      {footer}
    </div>
  );
}

export function MessageFeed({
  projectId,
  taskId,
  messages,
  planMarkdown,
  optimisticMessages = EMPTY_OPTIMISTIC_MESSAGES,
  runs = [],
  activeRun,
  activeOracleRun = null,
  settledRuns = EMPTY_SETTLED_RUNS,
  pipelinePhase = null,
  taskBusy = false,
  taskClosed = false,
  onAskFixFindings,
  onAskFixChecks,
  onAdoptConsultation,
  onFillConsultation,
  onUpdateFindingDisposition,
  onRequestRewind,
  onRetryAssistant,
}: {
  projectId: string | null;
  taskId: string | null;
  messages: TaskMessage[];
  planMarkdown?: string | null;
  optimisticMessages?: OptimisticUserMessage[];
  runs?: AgentRunRecord[];
  activeRun: LiveRunInfo | null;
  activeOracleRun?: LiveRunInfo | null;
  settledRuns?: SettledRunSnapshot[];
  pipelinePhase?: PipelinePhaseInfo | null;
  taskBusy?: boolean;
  taskClosed?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
  onAskFixChecks?: (failedResults: TaskCheckResult[]) => Promise<void> | void;
  onAdoptConsultation?: (promptText: string) => Promise<void> | void;
  onFillConsultation?: (promptText: string) => void;
  onUpdateFindingDisposition?: (input: {
    messageId: string;
    reviewId?: string;
    findingId: string;
    findingIndex: number;
    disposition: ReviewFindingDisposition;
  }) => Promise<void> | void;
  onRequestRewind?: (message: TaskMessage) => void;
  onRetryAssistant?: (
    assistantMsg: TaskMessage,
    prevUserMsg: TaskMessage,
    run?: AgentRunRecord,
  ) => Promise<void> | void;
}) {
  const addAttachments = useDraftStore((s) => s.addAttachments);
  const patchDraft = useDraftStore((s) => s.patchDraft);
  const showToast = useUiStore((s) => s.showToast);
  const isGeneral = projectId === GENERAL_WORKSPACE_ID;
  const isDesktop = useDesktopComposerContext() !== null;

  const formatAnchoredProseQuote = useCallback((quoteText: string, followUp?: string) => {
    const quotedLines = quoteText
      .trim()
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
    return followUp ? `${quotedLines}\n\n${followUp}` : `${quotedLines}\n\n`;
  }, []);

  const handleQuoteAssistantProse = useCallback(
    (text: string): boolean => {
      if (!taskId || taskClosed) return false;
      const snippet = formatAnchoredProseQuote(text);
      const prev = useDraftStore.getState().getDraft(taskId).text;
      const trimmedPrev = prev.trimEnd();
      patchDraft(taskId, { text: trimmedPrev ? `${trimmedPrev}\n\n${snippet}` : snippet });
      showToast("已引用选中片段到输入框", "info");
      return true;
    },
    [formatAnchoredProseQuote, patchDraft, showToast, taskClosed, taskId],
  );

  const handleAskAssistantProse = useCallback(
    (quoteText: string, question: string): boolean => {
      if (!taskId || taskClosed) return false;
      const followUp = question.trim() || "请进一步解释这段内容：";
      const snippet = formatAnchoredProseQuote(quoteText, followUp);
      const prev = useDraftStore.getState().getDraft(taskId).text;
      const trimmedPrev = prev.trimEnd();
      patchDraft(taskId, { text: trimmedPrev ? `${trimmedPrev}\n\n${snippet}` : snippet });
      showToast("已将追问内容放入输入框", "info");
      return true;
    },
    [formatAnchoredProseQuote, patchDraft, showToast, taskClosed, taskId],
  );
  const { data: scratchFilesData } = useScratchFilesQuery(projectId, taskId, isGeneral);

  const runsById = useMemo(() => {
    const map = new Map<string, AgentRunRecord>();
    for (const r of runs) map.set(r.id, r);
    return map;
  }, [runs]);

  // There is one mutable document per task. Never attach it to every historical Plan reply.
  const planLinkId = useMemo(
    () => resolvePlanLinkMessageId({ messages, runs, planMarkdown }),
    [messages, runs, planMarkdown],
  );

  const handleReuseAttachment = useCallback(
    async (meta: AttachmentMeta) => {
      if (!taskId || taskClosed) return;
      try {
        const res = await fetch(taskAttachmentUrl(taskId, meta.id, projectId), { credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const file = new File([blob], meta.name, { type: meta.mimeType || blob.type || "image/png" });
        const uploaded = await api.uploadFiles([file], projectId);
        if (uploaded.attachments.length > 0) {
          addAttachments(taskId, uploaded.attachments);
          document.getElementById("mgs-composer-input")?.focus();
          showToast(`已将 ${meta.name} 添加到输入框，可直接继续修改`, "info");
        }
      } catch (err) {
        showToast(err instanceof Error ? `引用图片失败：${err.message}` : "引用图片失败", "error");
      }
    },
    [addAttachments, projectId, showToast, taskClosed, taskId],
  );

  const onReuseAttachmentSync = useCallback(
    (meta: AttachmentMeta) => {
      void handleReuseAttachment(meta);
    },
    [handleReuseAttachment],
  );

  const persistedRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const m of messages) {
      if (m.runId) set.add(m.runId);
    }
    return set;
  }, [messages]);

  const visibleActiveRun =
    activeRun &&
    activeRun.status === "running" &&
    activeRun.action !== "summarize" &&
    activeRun.action !== "ask" &&
    !persistedRunIds.has(activeRun.id)
      ? activeRun
      : null;

  const visibleActiveOracleRun =
    activeOracleRun &&
    activeOracleRun.status === "running" &&
    activeOracleRun.action === "ask" &&
    !persistedRunIds.has(activeOracleRun.id)
      ? activeOracleRun
      : null;

  const visibleSettledRuns = useMemo(
    () =>
      settledRuns.filter(
        (snap) =>
          snap.run.action !== "summarize" &&
          snap.run.action !== "ask" &&
          !persistedRunIds.has(snap.run.id) &&
          snap.run.id !== visibleActiveRun?.id,
      ),
    [settledRuns, persistedRunIds, visibleActiveRun?.id],
  );

  const hasVisibleLiveOrSettled =
    Boolean(visibleActiveRun) || Boolean(visibleActiveOracleRun) || visibleSettledRuns.length > 0;

  const lastAssistantMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "assistant") return messages[i]!.id;
    }
    return null;
  }, [messages]);

  const unconfirmedOptimistic = useMemo(
    () => filterUnconfirmedOptimisticMessages(optimisticMessages, messages),
    [optimisticMessages, messages],
  );
  const hasOptimistic = unconfirmedOptimistic.length > 0;

  const isLiveRunning = Boolean(activeRun && activeRun.status === "running");
  const isBusy = isLiveRunning || Boolean(pipelinePhase) || taskBusy;
  const hasFeed =
    hasOptimistic ||
    (Boolean(taskId) &&
      (messages.length > 0 || hasVisibleLiveOrSettled || Boolean(activeRun) || Boolean(pipelinePhase)));

  const scrollKey = makeChatScrollKey(projectId, taskId);
  const scrollKeyRef = useRef<string | null>(scrollKey);
  scrollKeyRef.current = scrollKey;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const turnElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const optimisticElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const turnTrackerRef = useRef<{
    scrollKey: string | null;
    taskId: string | null;
    initialized: boolean;
    restored: boolean;
    seenPersistedUserIds: Set<string>;
    seenOptimisticIds: Set<string>;
    activeAnchor: TurnTopAnchorRef | null;
  }>({
    scrollKey: null,
    taskId: null,
    initialized: false,
    restored: false,
    seenPersistedUserIds: new Set(),
    seenOptimisticIds: new Set(),
    activeAnchor: null,
  });

  const scrollModeRef = useRef<"bottom" | "turn-top" | "reading">("bottom");

  const handleScrollStateChange = useCallback((state: ScrollIntentState) => {
    scrollModeRef.current = state.mode;
    const key = scrollKeyRef.current;
    if (!key) return;
    const now = Date.now();
    if (state.mode === "bottom") {
      setChatScrollSnapshot(key, { mode: "bottom", updatedAt: now });
      return;
    }
    if (state.mode === "turn-top") {
      const anchor = turnTrackerRef.current.activeAnchor;
      if (anchor) {
        setChatScrollSnapshot(key, { mode: "turn-top", anchor, updatedAt: now });
      }
      return;
    }
    setChatScrollSnapshot(key, {
      mode: "reading",
      anchorItemKey: state.anchorItemKey,
      offsetFromViewportTop: state.offsetFromViewportTop,
      anchorItemHeight: state.anchorItemHeight,
      scrollTop: state.scrollTop,
      ...(state.needsSpacer && turnTrackerRef.current.activeAnchor
        ? { spacerTurnAnchor: turnTrackerRef.current.activeAnchor }
        : {}),
      updatedAt: now,
    });
  }, []);

  const {
    viewportRef,
    contentRef,
    spacerRef,
    showScrollToBottom,
    onScroll: handleViewportScroll,
    scrollToBottom,
    scrollToElement,
    scrollToTurnTop,
    adoptTurnAnchor,
    clearTurnAnchor,
    restoreBottom,
    restoreTurnTop,
    restoreReadingPosition,
  } = useChatScroll({ active: hasFeed, onStateChange: handleScrollStateChange });
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedTurn, setHighlightedTurn] = useState<{ id: string; seq: number } | null>(null);
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0);

  const handleScrollToBottomClick = useCallback(() => {
    scrollModeRef.current = "bottom";
    setScrollToBottomSignal((n) => n + 1);
    scrollToBottom();
  }, [scrollToBottom]);

  // Keep bottom-anchored conversation pinned across Composer height changes (e.g. desktop Approval Morph).
  useEffect(() => {
    const onComposerLayoutSync = (ev: Event) => {
      const detail = (ev as CustomEvent<ComposerLayoutSyncDetail | undefined>).detail;
      if (!detail || scrollModeRef.current !== "bottom") return;
      const el = viewportRef.current;
      if (!el) return;
      const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
      if (bottom - el.scrollTop > 1) {
        el.scrollTo({ top: bottom, behavior: "instant" });
      }
    };
    window.addEventListener(COMPOSER_LAYOUT_SYNC_EVENT, onComposerLayoutSync);
    return () => window.removeEventListener(COMPOSER_LAYOUT_SYNC_EVENT, onComposerLayoutSync);
  }, [viewportRef]);

  const turnRailItems = useMemo(
    () => buildTurnRailItems(messages, runs, activeRun),
    [messages, runs, activeRun],
  );

  useEffect(() => {
    setHighlightedTurn(null);
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [taskId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const handleSelectTurn = useCallback(
    (turnId: string): boolean => {
      const targetEl = turnElementsRef.current.get(turnId);
      if (!targetEl) return false;
      const moved = scrollToElement(targetEl, { offset: 20 });
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      setHighlightedTurn((prev) => ({ id: turnId, seq: (prev?.seq ?? 0) + 1 }));
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedTurn((prev) => (prev?.id === turnId ? null : prev));
      }, 1150);
      return moved;
    },
    [scrollToElement],
  );

  const feedItems = useMemo(
    () =>
      mergeFeedItems({
        messages,
        optimisticMessages: unconfirmedOptimistic,
        visibleSettledRuns,
        visibleActiveRun,
      }),
    [messages, unconfirmedOptimistic, visibleSettledRuns, visibleActiveRun],
  );

  // Strategy A (turn-to-top) + per-task scroll restoration:
  // - Returning to a visited conversation restores its last semantic state (`turn-top`, `reading`, or `bottom`).
  // - Opening a conversation for the first time lands cleanly on the newest content (`bottom`).
  // - Initiating a new turn in the active conversation smoothly anchors the user prompt to the viewport top.
  useLayoutEffect(() => {
    const tracker = turnTrackerRef.current;
    const persistedUsers = messages.filter((m) => m.role === "user");

    const restoreCurrentTaskViewport = () => {
      if (taskId === null && unconfirmedOptimistic.length > 0) {
        const latestOpt = unconfirmedOptimistic[unconfirmedOptimistic.length - 1]!;
        tracker.activeAnchor = {
          kind: "optimistic",
          tempId: latestOpt.tempId,
          text: latestOpt.text,
          sentAt: latestOpt.sentAt,
          baselineLastMessageId: latestOpt.baselineLastMessageId,
          creatingTask: Boolean(latestOpt.creatingTask),
        };
        const targetEl = optimisticElementsRef.current.get(latestOpt.tempId);
        if (targetEl) {
          scrollModeRef.current = "turn-top";
          restoreTurnTop(targetEl);
          return;
        }
      }

      const saved = getChatScrollSnapshot(scrollKey);
      if (!saved || saved.mode === "bottom") {
        scrollModeRef.current = "bottom";
        restoreBottom();
        return;
      }

      if (saved.mode === "turn-top") {
        const resolved = resolveRestoredTurnTopAnchor(saved.anchor, messages, unconfirmedOptimistic);
        if (resolved) {
          const targetEl =
            resolved.kind === "persisted"
              ? turnElementsRef.current.get(resolved.messageId)
              : optimisticElementsRef.current.get(resolved.tempId);
          if (targetEl) {
            tracker.activeAnchor = resolved;
            scrollModeRef.current = "turn-top";
            restoreTurnTop(targetEl);
            if (saved.anchor.kind === "optimistic" && resolved.kind === "persisted") {
              setChatScrollSnapshot(scrollKey, {
                mode: "turn-top",
                anchor: resolved,
                updatedAt: Date.now(),
              });
            }
            return;
          }
        }
        scrollModeRef.current = "bottom";
        restoreBottom();
        setChatScrollSnapshot(scrollKey, { mode: "bottom", updatedAt: Date.now() });
        return;
      }

      let spacerAnchorEl: HTMLElement | null = null;
      if (saved.spacerTurnAnchor) {
        const resolvedSpacer = resolveRestoredTurnTopAnchor(
          saved.spacerTurnAnchor,
          messages,
          unconfirmedOptimistic,
        );
        if (resolvedSpacer) {
          spacerAnchorEl =
            resolvedSpacer.kind === "persisted"
              ? (turnElementsRef.current.get(resolvedSpacer.messageId) ?? null)
              : (optimisticElementsRef.current.get(resolvedSpacer.tempId) ?? null);
          if (spacerAnchorEl) {
            tracker.activeAnchor = resolvedSpacer;
            if (saved.spacerTurnAnchor.kind === "optimistic" && resolvedSpacer.kind === "persisted") {
              setChatScrollSnapshot(scrollKey, {
                ...saved,
                spacerTurnAnchor: resolvedSpacer,
                updatedAt: Date.now(),
              });
            }
          }
        }
      }

      scrollModeRef.current = "reading";
      restoreReadingPosition(
        {
          anchorItemKey: saved.anchorItemKey,
          offsetFromViewportTop: saved.offsetFromViewportTop,
          anchorItemHeight: saved.anchorItemHeight,
          scrollTop: saved.scrollTop,
        },
        spacerAnchorEl,
      );
    };

    const isCreatedTaskHandoff =
      tracker.initialized &&
      tracker.taskId === null &&
      taskId !== null &&
      tracker.activeAnchor?.kind === "optimistic" &&
      tracker.activeAnchor.creatingTask;

    if (!tracker.initialized || tracker.scrollKey !== scrollKey) {
      const handoffAnchor = isCreatedTaskHandoff ? tracker.activeAnchor : null;
      tracker.scrollKey = scrollKey;
      tracker.taskId = taskId;
      tracker.initialized = true;
      tracker.seenPersistedUserIds = new Set(persistedUsers.map((m) => m.id));
      tracker.seenOptimisticIds = new Set(unconfirmedOptimistic.map((o) => o.tempId));
      tracker.activeAnchor = null;

      if (!hasFeed || !viewportRef.current) {
        tracker.restored = false;
        return;
      }
      tracker.restored = true;

      if (handoffAnchor && handoffAnchor.kind === "optimistic") {
        const matched = persistedUsers.find(
          (m) => m.text.trim() === handoffAnchor.text.trim() && m.at >= handoffAnchor.sentAt - 10_000,
        );
        if (matched) {
          const persistedAnchor: TurnTopAnchorRef = { kind: "persisted", messageId: matched.id };
          tracker.activeAnchor = persistedAnchor;
          const targetEl = turnElementsRef.current.get(matched.id);
          if (targetEl) {
            scrollModeRef.current = "turn-top";
            restoreTurnTop(targetEl);
            setChatScrollSnapshot(scrollKey, {
              mode: "turn-top",
              anchor: persistedAnchor,
              updatedAt: Date.now(),
            });
            return;
          }
        }
      }

      restoreCurrentTaskViewport();
      return;
    }

    if (!tracker.restored) {
      if (!hasFeed || !viewportRef.current) return;
      tracker.seenPersistedUserIds = new Set(persistedUsers.map((m) => m.id));
      tracker.seenOptimisticIds = new Set(unconfirmedOptimistic.map((o) => o.tempId));
      tracker.restored = true;
      restoreCurrentTaskViewport();
      return;
    }

    const newOptimistic = unconfirmedOptimistic.filter((o) => !tracker.seenOptimisticIds.has(o.tempId));
    for (const o of unconfirmedOptimistic) tracker.seenOptimisticIds.add(o.tempId);

    const newPersistedUsers = persistedUsers.filter((m) => !tracker.seenPersistedUserIds.has(m.id));
    for (const m of persistedUsers) tracker.seenPersistedUserIds.add(m.id);

    if (newOptimistic.length > 0) {
      const latestOpt = newOptimistic[newOptimistic.length - 1]!;
      tracker.activeAnchor = {
        kind: "optimistic",
        tempId: latestOpt.tempId,
        text: latestOpt.text,
        sentAt: latestOpt.sentAt,
        baselineLastMessageId: latestOpt.baselineLastMessageId,
        creatingTask: Boolean(latestOpt.creatingTask),
      };
      const targetEl = optimisticElementsRef.current.get(latestOpt.tempId);
      if (targetEl) {
        scrollToTurnTop(targetEl);
      }
      return;
    }

    if (tracker.activeAnchor?.kind === "optimistic") {
      const anchor = tracker.activeAnchor;
      const stillOptimistic = unconfirmedOptimistic.some((o) => o.tempId === anchor.tempId);
      if (!stillOptimistic) {
        const matched = newPersistedUsers.find(
          (m) => m.text.trim() === anchor.text.trim() && m.at >= anchor.sentAt - 10_000,
        );
        if (matched) {
          const persistedAnchor: TurnTopAnchorRef = { kind: "persisted", messageId: matched.id };
          tracker.activeAnchor = persistedAnchor;
          const targetEl = turnElementsRef.current.get(matched.id);
          if (targetEl) {
            const stillPinned = adoptTurnAnchor(targetEl);
            if (stillPinned) {
              setChatScrollSnapshot(scrollKey, {
                mode: "turn-top",
                anchor: persistedAnchor,
                updatedAt: Date.now(),
              });
            }
          }
          const trailingNew = newPersistedUsers[newPersistedUsers.length - 1];
          if (trailingNew && trailingNew.id !== matched.id) {
            tracker.activeAnchor = { kind: "persisted", messageId: trailingNew.id };
            const trailingEl = turnElementsRef.current.get(trailingNew.id);
            if (trailingEl) scrollToTurnTop(trailingEl);
          }
          return;
        }
        tracker.activeAnchor = null;
        clearTurnAnchor();
      }
    }

    if (newPersistedUsers.length > 0) {
      const latestUser = newPersistedUsers[newPersistedUsers.length - 1]!;
      tracker.activeAnchor = { kind: "persisted", messageId: latestUser.id };
      const targetEl = turnElementsRef.current.get(latestUser.id);
      if (targetEl) {
        scrollToTurnTop(targetEl);
      }
      return;
    }

    if (tracker.activeAnchor?.kind === "persisted") {
      const activeId = tracker.activeAnchor.messageId;
      const stillExists = persistedUsers.some((m) => m.id === activeId);
      if (!stillExists) {
        tracker.activeAnchor = null;
        clearTurnAnchor();
      }
    }
  }, [
    scrollKey,
    taskId,
    hasFeed,
    messages,
    unconfirmedOptimistic,
    viewportRef,
    restoreBottom,
    restoreTurnTop,
    restoreReadingPosition,
    scrollToTurnTop,
    adoptTurnAnchor,
    clearTurnAnchor,
  ]);

  if (
    !hasOptimistic &&
    (!taskId || (messages.length === 0 && !hasVisibleLiveOrSettled && !activeRun && !pipelinePhase))
  ) {
    return <div className="min-h-0 flex-1" aria-hidden="true" />;
  }

  return (
    <div ref={shellRef} className="message-feed-shell relative flex min-h-0 flex-1 flex-col">
      <ScrollArea
        className="min-h-0 flex-1"
        data-testid="message-feed"
        overscrollContain
        scrollFade
        viewportProps={{ ref: viewportRef, onScroll: handleViewportScroll }}
      >
        <div
          ref={contentRef}
          className="mx-auto flex w-full max-w-[768px] flex-col gap-6 px-4 py-6 sm:px-6"
        >
        {feedItems.map((item) => {
          if (item.kind === "active" && taskId) {
            return (
              <AssistantMessageItem
                key={`run-${item.run.id}`}
                projectId={projectId}
                taskId={taskId}
                isGeneral={isGeneral}
                taskClosed={taskClosed}
                isBusy={isBusy}
                liveRun={item.run}
                streaming={true}
                defaultExpandedSteps={false}
                isLastAssistant={false}
                hasLaterMessages={false}
                scrollItemKey={`run:${item.run.id}`}
                onReuseAttachment={onReuseAttachmentSync}
                onRetryAssistant={onRetryAssistant}
              />
            );
          }

          if (item.kind === "settled" && taskId) {
            return (
              <AssistantMessageItem
                key={`run-${item.snap.run.id}`}
                projectId={projectId}
                taskId={taskId}
                isGeneral={isGeneral}
                taskClosed={taskClosed}
                isBusy={isBusy}
                liveRun={item.snap.run}
                settledDelta={item.snap.delta}
                streaming={false}
                defaultExpandedSteps={false}
                isLastAssistant={false}
                hasLaterMessages={Boolean(visibleActiveRun) || item.idx < visibleSettledRuns.length - 1}
                scrollItemKey={`run:${item.snap.run.id}`}
                onReuseAttachment={onReuseAttachmentSync}
                onRetryAssistant={onRetryAssistant}
              />
            );
          }

          if (item.kind === "optimistic") {
            const opt = item.msg;
            return (
              <div key={opt.tempId} data-scroll-item-key={`opt:${opt.tempId}`} className="flex flex-col gap-4">
                <div
                  ref={(node) => {
                    if (node) optimisticElementsRef.current.set(opt.tempId, node);
                    else optimisticElementsRef.current.delete(opt.tempId);
                  }}
                  className="group/msg flex justify-end"
                  data-testid={`msg-user-optimistic-${opt.tempId}`}
                  data-optimistic="true"
                >
                  <UserMessageBubbleBody
                    text={opt.text}
                    pasteBlocks={opt.pasteBlocks}
                    slashCommand={opt.slashCommand}
                    skillName={opt.skillName}
                    mode={opt.mode}
                    mentions={opt.mentions}
                    attachments={opt.attachments}
                    urlFor={(id) => stagedAttachmentUrl(id, projectId)}
                    footer={<div className="min-h-6" aria-hidden="true" />}
                  />
                </div>
                {opt.creatingTask && (
                  <div data-testid="optimistic-task-creating" className="min-w-0 py-1">
                    <ChatTypingIndicator label={opt.creatingLabel ?? "正在创建会话…"} />
                  </div>
                )}
              </div>
            );
          }

          if (item.kind !== "persisted" || !taskId) {
            return null;
          }

          const { msg, msgIndex } = item;
          if (msg.role === "user") {
            const isHighlighted = highlightedTurn?.id === msg.id;
            return (
              <div
                key={msg.id}
                ref={(node) => {
                  if (node) turnElementsRef.current.set(msg.id, node);
                  else turnElementsRef.current.delete(msg.id);
                }}
                className="group/msg flex justify-end"
                data-testid={`msg-user-${msg.id}`}
                data-scroll-item-key={`msg:${msg.id}`}
                data-turn-highlighted={isHighlighted ? "true" : undefined}
              >
                <UserMessageBubbleBody
                  text={msg.text}
                  pasteBlocks={msg.pasteBlocks}
                  slashCommand={msg.slashCommand}
                  skillName={msg.skillName}
                  mode={msg.mode}
                  mentions={msg.mentions}
                  attachments={msg.attachments}
                  urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
                  highlighted={isHighlighted}
                  footer={
                    <div
                      data-testid={`msg-actions-${msg.id}`}
                      className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 [@media(hover:none)]:opacity-80"
                    >
                      {msg.text && (
                        <CopyMessageButton
                          text={msg.text}
                          testId={`msg-copy-${msg.id}`}
                          label="复制消息"
                        />
                      )}
                      {isDesktop && /\S/.test(msg.text) && (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          data-testid={`msg-automation-${msg.id}`}
                          title="设为自动化"
                          aria-label="设为自动化"
                          onClick={() => {
                            window.dispatchEvent(new CustomEvent<string>("mgs:automation-from-message", { detail: msg.text }));
                          }}
                          className="size-6 text-muted-foreground hover:text-foreground"
                        >
                          <CalendarClock aria-hidden="true" className="size-3.5" />
                        </Button>
                      )}
                      {!taskClosed && onRequestRewind && (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          disabled={isBusy}
                          data-testid={`msg-rewind-${msg.id}`}
                          title={isBusy ? "运行中请先停止后再回退" : "回退到此消息节点"}
                          aria-label="回退到此消息节点"
                          onClick={() => onRequestRewind(msg)}
                          className="size-6 text-muted-foreground hover:text-foreground"
                        >
                          <Undo2 aria-hidden="true" className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  }
                />
              </div>
            );
          }

          if (msg.delegation) {
            const d = msg.delegation;
            const verdict = msg.reviewReport?.verdict;
            const statusLabel =
              d.status === "succeeded" ? "已完成" : d.status === "cancelled" ? "已取消" : "已失败";
            const statusVariant =
              d.status === "succeeded" ? "success" : d.status === "cancelled" ? "outline" : "error";
            return (
              <section key={msg.id} data-testid="delegation-result" className="min-w-0 space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <strong className="text-foreground">{d.kind === "research" ? "历史委派调研" : "历史委派审查 · 部分覆盖"}</strong>
                  <Badge variant={statusVariant} size="sm" data-testid="delegation-status-badge">
                    {statusLabel}
                  </Badge>
                  <span className="min-w-0 break-all">{msg.harness}/{msg.model}</span>
                  <code title={d.commit}>{d.commit.slice(0, 8)}</code>
                  {verdict && <strong>{verdict === "block" ? "有阻塞项" : verdict === "concern" ? "有关注项" : "范围内通过"}</strong>}
                </div>
                {d.needsVerification && (
                  <p data-testid="delegation-needs-verification" className="break-words text-xs text-warning-foreground">
                    需要人工核实：历史委派记录未能确认完成状态。
                  </p>
                )}
                <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                {d.decision && <p className="break-words"><strong>待决定</strong>　{d.decision}</p>}
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">范围与证据</summary>
                  <p className="my-1 break-words">{d.objective}</p>
                  <pre className="overflow-x-auto">{d.files.join("\n")}</pre>
                  {d.evidence && <p className="mt-1 whitespace-pre-wrap break-words">{d.evidence}</p>}
                </details>
              </section>
            );
          }

          if (msg.role === "reviewer" && msg.reviewReport) {
            return (
              <ReviewCard
                key={msg.id}
                projectId={projectId}
                taskId={taskId}
                msg={msg}
                report={msg.reviewReport}
                taskClosed={taskClosed}
                onAskFixFindings={onAskFixFindings}
                onUpdateFindingDisposition={onUpdateFindingDisposition}
              />
            );
          }

          if (msg.consultation) {
            return (
              <ConsultationCard
                key={msg.id}
                projectId={projectId}
                taskId={taskId}
                msg={msg}
                report={msg.consultation}
                taskClosed={taskClosed}
                onAdoptConsultation={onAdoptConsultation}
                onFillConsultation={onFillConsultation}
              />
            );
          }

          if (msg.role === "system") {
            const snap = msg.checksSnapshot;
            const passedCount = snap ? snap.results.filter((r) => r.passed && !r.skipped).length : 0;
            const skippedCount = snap ? snap.results.filter((r) => r.skipped).length : 0;
            const cancelledCount = snap ? snap.results.filter((r) => r.cancelled || r.outcome === "cancelled").length : 0;
            const failedItems = snap ? snap.results.filter((r) => isFailedCheckResult(r)) : [];
            const failedCount = failedItems.length;
            const checksTitle = snap
              ? failedCount > 0
                ? `Checks：${failedCount} 失败${passedCount > 0 ? ` · ${passedCount} 通过` : ""}${skippedCount > 0 ? ` · ${skippedCount} 跳过` : ""}${cancelledCount > 0 ? ` · ${cancelledCount} 取消` : ""}`
                : cancelledCount > 0
                  ? `Checks：已取消${passedCount > 0 ? ` · ${passedCount} 通过` : ""}${skippedCount > 0 ? ` · ${skippedCount} 跳过` : ""}`
                  : skippedCount > 0
                    ? passedCount > 0
                      ? `Checks：${passedCount} 通过 · ${skippedCount} 跳过`
                      : `Checks：${skippedCount} 跳过`
                    : "Checks：全部通过"
              : null;
            return (
              <Alert
                key={msg.id}
                data-scroll-item-key={`msg:${msg.id}`}
                variant={
                  snap ? (snap.allPassed ? "success" : failedCount > 0 ? "error" : "default") : "default"
                }
                className="text-xs"
              >
                {snap ? (
                  snap.allPassed ? (
                    <CheckCircle2 aria-hidden="true" />
                  ) : failedCount > 0 ? (
                    <XCircle aria-hidden="true" />
                  ) : (
                    <Square aria-hidden="true" />
                  )
                ) : (
                  <AlertTriangle aria-hidden="true" />
                )}
                {checksTitle && <AlertTitle>{checksTitle}</AlertTitle>}
                <AlertDescription className={!snap ? "text-foreground" : undefined}>
                  {snap ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {snap.results.map((r) => (
                        <Badge
                          key={r.id}
                          size="sm"
                          variant={r.skipped || r.cancelled ? "secondary" : r.passed ? "success" : "error"}
                          className="font-mono"
                        >
                          {r.skipped
                            ? `⊘ ${r.name} (已跳过)`
                            : r.cancelled
                              ? `⊘ ${r.name} (已取消)`
                              : r.timedOut
                                ? `✗ ${r.name} (超时)`
                                : `${r.passed ? "✓" : "✗"} ${r.name} (${(r.durationMs / 1000).toFixed(1)}s)`}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span>{msg.text}</span>
                  )}
                </AlertDescription>
                {!taskClosed && failedCount > 0 && onAskFixChecks && (
                  <AlertAction>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="message-checks-ask-fix-btn"
                      onClick={() => void onAskFixChecks(failedItems)}
                    >
                      <Wrench aria-hidden="true" className="size-3" />
                      <span>让主程修复</span>
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            );
          }

          // Assistant reply: unified component keyed by runId so live -> settled -> persisted never remounts DOM
          const runRecord = msg.runId ? runsById.get(msg.runId) : undefined;
          let prevUserMsg: TaskMessage | undefined;
          for (let j = msgIndex - 1; j >= 0; j--) {
            if (messages[j]!.role === "user") {
              prevUserMsg = messages[j]!;
              break;
            }
          }

          return (
            <AssistantMessageItem
              key={msg.runId ? `run-${msg.runId}` : msg.id}
              projectId={projectId}
              taskId={taskId}
              isGeneral={isGeneral}
              taskClosed={taskClosed}
              isBusy={isBusy}
              msg={msg}
              runRecord={runRecord}
              showPlanLink={msg.id === planLinkId}
              streaming={false}
              defaultExpandedSteps={false}
              isLastAssistant={msg.id === lastAssistantMsgId}
              hasLaterMessages={msgIndex < messages.length - 1}
              prevUserMsg={prevUserMsg}
              scratchFiles={scratchFilesData?.files}
              scrollItemKey={msg.runId ? `run:${msg.runId}` : `msg:${msg.id}`}
              onReuseAttachment={onReuseAttachmentSync}
              onRetryAssistant={onRetryAssistant}
            />
          );
        })}

        {visibleActiveOracleRun && taskId && (
          <StreamingConsultationCard
            key={`oracle-${visibleActiveOracleRun.id}`}
            projectId={projectId}
            taskId={taskId}
            liveRun={visibleActiveOracleRun}
          />
        )}

        {!visibleActiveRun && pipelinePhase && (
          <BackgroundStatus label={pipelinePhaseLabel(pipelinePhase)} startedAt={pipelinePhase.startedAt} />
        )}
        </div>
        <div
          ref={spacerRef}
          aria-hidden="true"
          data-testid="feed-turn-spacer"
          className="shrink-0"
          style={{ height: "0px" }}
        />
      </ScrollArea>

      <ConversationTurnRail
        taskId={taskId}
        turns={turnRailItems}
        shellRef={shellRef}
        viewportRef={viewportRef}
        contentRef={contentRef}
        turnElementsRef={turnElementsRef}
        scrollToBottomSignal={scrollToBottomSignal}
        onSelectTurn={handleSelectTurn}
      />

      <SelectionIsland
        containerRef={contentRef}
        identity={`${projectId ?? "__local__"}/${taskId ?? ""}`}
        disabled={!taskId || taskClosed}
        scopeSelector='[data-assistant-prose="true"]'
        testId="message-selection-island"
        quoteButtonTestId="message-quote-add-btn"
        onQuote={handleQuoteAssistantProse}
        onAsk={handleAskAssistantProse}
      />

      {showScrollToBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
          <Button
            type="button"
            size="icon"
            variant="outline"
            title="滚动到底部"
            aria-label="滚动到底部"
            data-testid="scroll-to-bottom-btn"
            onClick={handleScrollToBottomClick}
            className="pointer-events-auto rounded-full bg-background"
          >
            <ArrowDown aria-hidden="true" className="size-4" />
          </Button>
        </div>
      )}
    </div>
  );
}
