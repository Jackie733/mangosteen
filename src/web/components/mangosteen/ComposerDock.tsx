import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ClipboardType,
  CornerDownRight,
  FileCode2,
  ListPlus,
  Quote,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AttachmentMeta,
  ElicitationField,
  PendingElicitationItem,
  QueuedTurn,
  TaskFileMention,
} from "../../../core/types.ts";
import { api, stagedAttachmentUrl } from "../../api.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ComposerHeader } from "../ui/composer.tsx";
import type { PasteBlockDraft, PlanQuoteDraft } from "../../stores/draftStore.ts";
import { AttachmentPreview } from "./AttachmentPreview.tsx";
import {
  AsyncQuestionsCard,
  dispatchFocusElicitationCard,
  ElicitationCard,
  FOCUS_ELICITATION_EVENT,
  pruneElicitationCardDrafts,
  type ApprovalRiskTone,
  type FocusElicitationDetail,
} from "./ElicitationCard.tsx";

export { ElicitationCard };

/** Minimum duration (ms) to keep the queued-turn status indicator visible to prevent abrupt blink on fast drains. */
export const QUEUED_MIN_VISIBLE_MS = 2500;

export type ComposerDockMorphMode = "none" | "morphed" | "steer_bypass";

function PasteBlockCard({
  block,
  expanded,
  onToggle,
  onRemove,
}: {
  block: PasteBlockDraft;
  expanded: boolean;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const firstLine = block.text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return (
    <Collapsible
      open={expanded}
      onOpenChange={onToggle}
      data-testid="paste-block-card"
      className="rounded-lg bg-muted px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2">
        {block.kind === "code" ? (
          <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ClipboardType aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm"
              title={expanded ? "收起粘贴内容" : "展开查看粘贴内容"}
            />
          }
        >
          <span className="shrink-0 font-medium text-foreground tabular-nums">
            {block.kind === "code" ? "粘贴代码" : "粘贴文本"} · {block.lineCount} 行
          </span>
          {!expanded && firstLine && (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {firstLine}
            </span>
          )}
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title="移除粘贴块"
          aria-label="移除粘贴块"
          onClick={onRemove}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
      {expanded && (
        <pre className="mt-2 max-h-44 overflow-auto rounded-md bg-[var(--surface-paper)] p-2 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
          {block.text}
        </pre>
      )}
    </Collapsible>
  );
}

function PlanQuoteCard({
  quote,
  index,
  expanded,
  onToggle,
  onRemove,
}: {
  quote: PlanQuoteDraft;
  index: number;
  expanded: boolean;
  onToggle: () => void;
  onRemove: () => void;
}) {
  return (
    <Collapsible
      open={expanded}
      onOpenChange={onToggle}
      data-testid="plan-quote-card"
      className="rounded-lg border-s-2 border-s-brand bg-[var(--surface-sunken)] px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2">
        <Quote aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm"
              title={expanded ? "收起引用" : "展开引用"}
            />
          }
        >
          <span className="shrink-0 font-medium text-foreground tabular-nums">
            plan.md · 引用 {index + 1}
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title="移除引用"
          aria-label="移除引用"
          onClick={onRemove}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
      {!expanded ? (
        <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-muted-foreground">
          {quote.text}
        </div>
      ) : (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words text-foreground">
          {quote.text}
        </pre>
      )}
    </Collapsible>
  );
}

export function ComposerDock({
  projectId,
  taskId,
  activeRunAction = null,
  pendingElicitations,
  asyncQuestions = null,
  onSubmitAsyncQuestions,
  onDismissAsyncQuestions,
  queuedTurns,
  attachments,
  mentions,
  skillName,
  planQuotes = [],
  pasteBlocks = [],
  onRemoveAttachment,
  onRemoveMention,
  onClearSkill,
  onRemovePlanQuote,
  onRemovePasteBlock,
  morphMode = "none",
  activeElicitationId: controlledActiveElicitationId,
  onActiveElicitationIdChange,
  onSwitchToSteer,
  onReturnToApproval,
  approvalRisk = "info",
}: {
  projectId: string | null;
  taskId: string | null;
  activeRunAction?: string | null;
  pendingElicitations: PendingElicitationItem[];
  asyncQuestions?: { messageId: string; fields: ElicitationField[] } | null;
  onSubmitAsyncQuestions?: (formattedPrompt: string) => Promise<void>;
  onDismissAsyncQuestions?: () => void;
  queuedTurns: QueuedTurn[];
  attachments: AttachmentMeta[];
  mentions: TaskFileMention[];
  skillName: string | null;
  planQuotes?: PlanQuoteDraft[];
  pasteBlocks?: PasteBlockDraft[];
  onRemoveAttachment: (id: string) => void;
  onRemoveMention: (path: string) => void;
  onClearSkill: () => void;
  onRemovePlanQuote?: (id: string) => void;
  onRemovePasteBlock?: (id: string) => void;
  morphMode?: ComposerDockMorphMode;
  activeElicitationId?: string | null;
  onActiveElicitationIdChange?: (id: string | null) => void;
  onSwitchToSteer?: () => void;
  onReturnToApproval?: () => void;
  approvalRisk?: ApprovalRiskTone;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const allStreamElicitations = useStreamStore((s) => s.pendingElicitations);
  const [expandedQuoteIds, setExpandedQuoteIds] = useState<ReadonlySet<string>>(new Set());
  const [expandedPasteIds, setExpandedPasteIds] = useState<ReadonlySet<string>>(new Set());
  const [internalActiveElicitationId, setInternalActiveElicitationId] = useState<string | null>(null);
  const pendingFocusCardIdRef = useRef<string | null>(null);

  const isControlledElicitation = controlledActiveElicitationId !== undefined;
  const activeElicitationId = isControlledElicitation
    ? controlledActiveElicitationId
    : internalActiveElicitationId;
  const setActiveElicitationId = (next: string | null) => {
    if (isControlledElicitation) {
      onActiveElicitationIdChange?.(next);
    } else {
      setInternalActiveElicitationId(next);
    }
  };

  // Anti-flicker floor (QUEUED_MIN_VISIBLE_MS) for queued-turn status indicator when a queued turn drains rapidly.
  const queuedShownAtRef = useRef<number | null>(null);
  const lastQueuedTextRef = useRef<string>("");
  const manualQueuedRemoveRef = useRef(false);
  const queuedHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [heldQueuedText, setHeldQueuedText] = useState<string | null>(null);

  useEffect(() => {
    queuedShownAtRef.current = null;
    lastQueuedTextRef.current = "";
    manualQueuedRemoveRef.current = false;
    setHeldQueuedText(null);
    if (queuedHoldTimerRef.current) {
      clearTimeout(queuedHoldTimerRef.current);
      queuedHoldTimerRef.current = null;
    }
  }, [taskId]);

  useEffect(() => {
    if (queuedTurns.length > 0) {
      if (queuedShownAtRef.current === null) {
        queuedShownAtRef.current = Date.now();
      }
      lastQueuedTextRef.current = queuedTurns[queuedTurns.length - 1]!.text;
      manualQueuedRemoveRef.current = false;
      if (queuedHoldTimerRef.current) {
        clearTimeout(queuedHoldTimerRef.current);
        queuedHoldTimerRef.current = null;
      }
      setHeldQueuedText(null);
      return;
    }

    if (queuedShownAtRef.current === null) return;
    if (manualQueuedRemoveRef.current) {
      queuedShownAtRef.current = null;
      manualQueuedRemoveRef.current = false;
      setHeldQueuedText(null);
      return;
    }

    const elapsed = Date.now() - queuedShownAtRef.current;
    const remaining = QUEUED_MIN_VISIBLE_MS - elapsed;
    if (remaining <= 0) {
      queuedShownAtRef.current = null;
      setHeldQueuedText(null);
      return;
    }

    setHeldQueuedText(lastQueuedTextRef.current || "排队消息已发出");
    if (queuedHoldTimerRef.current) clearTimeout(queuedHoldTimerRef.current);
    queuedHoldTimerRef.current = setTimeout(() => {
      queuedHoldTimerRef.current = null;
      queuedShownAtRef.current = null;
      setHeldQueuedText(null);
    }, remaining);
  }, [queuedTurns]);

  useEffect(() => {
    return () => {
      if (queuedHoldTimerRef.current) clearTimeout(queuedHoldTimerRef.current);
    };
  }, []);

  const resolvedElicitationIdx = (() => {
    if (pendingElicitations.length === 0) return 0;
    if (activeElicitationId) {
      const idx = pendingElicitations.findIndex((item) => item.elicitationId === activeElicitationId);
      if (idx >= 0) return idx;
    }
    return 0;
  })();

  useEffect(() => {
    if (pendingElicitations.length === 0) {
      if (activeElicitationId !== null) setActiveElicitationId(null);
      return;
    }
    if (!activeElicitationId || !pendingElicitations.some((item) => item.elicitationId === activeElicitationId)) {
      setActiveElicitationId(pendingElicitations[0]!.elicitationId);
    }
  }, [activeElicitationId, pendingElicitations]);

  useEffect(() => {
    const activeIds = new Set<string>([
      ...pendingElicitations.map((item) => item.elicitationId),
      ...allStreamElicitations.map((item) => item.elicitationId),
    ]);
    pruneElicitationCardDrafts(activeIds);
  }, [pendingElicitations, allStreamElicitations]);

  const activeElicitation =
    pendingElicitations.length > 0 ? pendingElicitations[resolvedElicitationIdx]! : null;

  useEffect(() => {
    const onFocusReq = (ev: Event) => {
      const detail = (ev as CustomEvent<FocusElicitationDetail | undefined>).detail;
      if (!detail || pendingElicitations.length === 0) return;
      let matchedIdx = -1;
      if (detail.targetId) {
        matchedIdx = pendingElicitations.findIndex((item) => item.elicitationId === detail.targetId);
      } else if (detail.toolCallId) {
        matchedIdx = pendingElicitations.findIndex((item) => item.toolCallId === detail.toolCallId);
      }
      if (matchedIdx < 0) return;
      const matched = pendingElicitations[matchedIdx]!;
      if (matched.elicitationId !== activeElicitation?.elicitationId) {
        pendingFocusCardIdRef.current = matched.elicitationId;
        setActiveElicitationId(matched.elicitationId);
      }
    };
    window.addEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
    return () => window.removeEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
  }, [pendingElicitations, activeElicitation?.elicitationId]);

  useEffect(() => {
    const targetId = pendingFocusCardIdRef.current;
    if (targetId && activeElicitation?.elicitationId === targetId) {
      pendingFocusCardIdRef.current = null;
      dispatchFocusElicitationCard({ targetId });
    }
  }, [activeElicitation?.elicitationId]);

  const hasContent =
    Boolean(activeElicitation) ||
    Boolean(asyncQuestions && onSubmitAsyncQuestions) ||
    queuedTurns.length > 0 ||
    Boolean(heldQueuedText) ||
    attachments.length > 0 ||
    mentions.length > 0 ||
    Boolean(skillName) ||
    planQuotes.length > 0 ||
    pasteBlocks.length > 0;

  if (!hasContent) return null;

  const handleSteerQueued = async (qId: string) => {
    if (!taskId) return;
    manualQueuedRemoveRef.current = true;
    try {
      await api.promoteQueuedTurnToSteer(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      manualQueuedRemoveRef.current = false;
      showToast(err instanceof Error ? err.message : "立即插话失败", "error");
    }
  };

  const handleRemoveQueued = async (qId: string) => {
    if (!taskId) return;
    manualQueuedRemoveRef.current = true;
    try {
      await api.removeQueuedTurn(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      manualQueuedRemoveRef.current = false;
      showToast(err instanceof Error ? err.message : "取消排队失败", "error");
    }
  };

  const hasQuestionCard = Boolean(activeElicitation || (asyncQuestions && onSubmitAsyncQuestions));
  const showEmbeddedCard = hasQuestionCard && morphMode !== "steer_bypass";
  const showReturnToApprovalBadge = hasQuestionCard && morphMode === "steer_bypass";
  const pendingApprovalCount = pendingElicitations.length > 0 ? pendingElicitations.length : 1;
  const hasSecondaryItems =
    queuedTurns.length > 0 ||
    Boolean(heldQueuedText) ||
    attachments.length > 0 ||
    mentions.length > 0 ||
    Boolean(skillName) ||
    planQuotes.length > 0 ||
    pasteBlocks.length > 0;

  const secondaryItems = hasSecondaryItems ? (
    <>
      {queuedTurns.length > 0 ? (
        <div
          className="divide-y divide-border overflow-hidden rounded-lg bg-[var(--surface-sunken)]"
          data-testid="queued-turns-bar"
          aria-label="待发队列"
        >
          {queuedTurns.map((q) => {
            const isOptimistic = q.id.startsWith("opt-q-");
            return (
              <div
                key={q.id}
                data-testid={isOptimistic ? "queued-turn-optimistic" : undefined}
                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-info-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--status-info-text)]">
                  <ListPlus aria-hidden="true" className="size-3" />
                  <span>已排队</span>
                </span>
                <span className="min-w-0 flex-1 truncate text-foreground">{q.text}</span>
                {!isOptimistic && (
                  <div className="flex shrink-0 items-center gap-1">
                    {(!activeRunAction || activeRunAction === "turn" || activeRunAction === "plan") && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        title="立即插话（Steer）"
                        onClick={() => void handleSteerQueued(q.id)}
                      >
                        <CornerDownRight aria-hidden="true" className="size-3" />
                        <span>插话</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="移除排队消息"
                      title="移除"
                      onClick={() => void handleRemoveQueued(q.id)}
                    >
                      <Trash2 aria-hidden="true" className="size-3" />
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : heldQueuedText ? (
        <div
          data-testid="queued-turns-hold-notice"
          aria-live="polite"
          className="flex items-center gap-2 rounded-lg bg-[var(--surface-sunken)] px-3 py-1.5 text-xs text-muted-foreground"
        >
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-info-soft)] px-1.5 py-0.5 text-xs font-medium text-[var(--status-info-text)]">
            <ListPlus aria-hidden="true" className="size-3" />
            <span>已排队</span>
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{heldQueuedText}</span>
        </div>
      ) : null}

      {planQuotes.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="plan-quotes">
          {planQuotes.map((quote, index) => (
            <PlanQuoteCard
              key={quote.id}
              quote={quote}
              index={index}
              expanded={expandedQuoteIds.has(quote.id)}
              onToggle={() =>
                setExpandedQuoteIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(quote.id)) next.delete(quote.id);
                  else next.add(quote.id);
                  return next;
                })
              }
              onRemove={() => onRemovePlanQuote?.(quote.id)}
            />
          ))}
        </div>
      )}

      {pasteBlocks.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="paste-blocks">
          {pasteBlocks.map((block) => (
            <PasteBlockCard
              key={block.id}
              block={block}
              expanded={expandedPasteIds.has(block.id)}
              onToggle={() =>
                setExpandedPasteIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(block.id)) next.delete(block.id);
                  else next.add(block.id);
                  return next;
                })
              }
              onRemove={() => onRemovePasteBlock?.(block.id)}
            />
          ))}
        </div>
      )}

      {(skillName || mentions.length > 0 || attachments.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {skillName && (
            <Badge variant="info" size="sm" className="gap-1">
              <Sparkles aria-hidden="true" className="size-3" />
              <span>skill:{skillName}</span>
              <button
                type="button"
                aria-label={`移除 skill:${skillName}`}
                onClick={onClearSkill}
                className="cursor-pointer rounded-xs hover:opacity-70 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </Badge>
          )}
          {mentions.map((m) => (
            <Badge key={`${m.path}:${m.startLine ?? ""}`} variant="secondary" size="sm" className="gap-1 font-mono">
              <FileCode2 aria-hidden="true" className="size-3" />
              <span>
                {m.path}
                {m.startLine ? `:${m.startLine}` : ""}
              </span>
              <button
                type="button"
                aria-label={`移除文件引用 ${m.path}`}
                onClick={() => onRemoveMention(m.path)}
                className="cursor-pointer rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </Badge>
          ))}
          {attachments.length > 0 && (
            <AttachmentPreview
              attachments={attachments}
              urlFor={(attId) => stagedAttachmentUrl(attId, projectId)}
              onRemove={onRemoveAttachment}
              compact
            />
          )}
        </div>
      )}
    </>
  ) : null;

  return (
    <ComposerHeader
      data-testid="composer-dock"
      className={cn(
        showEmbeddedCard ? "gap-0 p-0" : "gap-2",
        morphMode === "morphed" && "border-b-0",
      )}
    >
      {showReturnToApprovalBadge && (
        <div
          data-testid="composer-morph-return-banner"
          className={cn(
            "flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs",
            approvalRisk === "danger"
              ? "bg-[var(--status-danger-soft)] text-[var(--status-danger-text)]"
              : "bg-[var(--status-info-soft)] text-[var(--status-info-text)]",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate font-medium tabular-nums">
              {approvalRisk === "danger" ? "高风险待确认" : "待确认"}
              {pendingApprovalCount > 1 ? ` (${pendingApprovalCount} 项)` : ""}
            </span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="composer-morph-return-btn"
            onClick={onReturnToApproval}
            className="h-6 shrink-0 bg-[var(--surface-paper)] px-2 text-xs font-medium text-foreground hover:bg-accent"
          >
            返回审批
          </Button>
        </div>
      )}

      {showEmbeddedCard && activeElicitation ? (
        <ElicitationCard
          key={activeElicitation.elicitationId}
          item={activeElicitation}
          projectId={projectId}
          variant={morphMode === "morphed" ? "morphed" : "embedded"}
          riskTone={approvalRisk}
          onSwitchToSteer={morphMode === "morphed" ? onSwitchToSteer : undefined}
          pager={
            pendingElicitations.length > 1
              ? {
                  index: resolvedElicitationIdx,
                  total: pendingElicitations.length,
                  onPrev: () => {
                    const prevIdx = Math.max(0, resolvedElicitationIdx - 1);
                    setActiveElicitationId(pendingElicitations[prevIdx]!.elicitationId);
                  },
                  onNext: () => {
                    const nextIdx = Math.min(pendingElicitations.length - 1, resolvedElicitationIdx + 1);
                    setActiveElicitationId(pendingElicitations[nextIdx]!.elicitationId);
                  },
                }
              : undefined
          }
        />
      ) : showEmbeddedCard && asyncQuestions && onSubmitAsyncQuestions ? (
        <AsyncQuestionsCard
          key={asyncQuestions.messageId}
          messageId={asyncQuestions.messageId}
          fields={asyncQuestions.fields}
          variant={morphMode === "morphed" ? "morphed" : "embedded"}
          onSwitchToSteer={morphMode === "morphed" ? onSwitchToSteer : undefined}
          onSubmitAnswer={onSubmitAsyncQuestions}
          onDismiss={() => onDismissAsyncQuestions?.()}
        />
      ) : null}

      {showEmbeddedCard && secondaryItems ? (
        <div className="flex flex-col gap-2 border-t border-border/70 px-3 py-2">
          {secondaryItems}
        </div>
      ) : (
        secondaryItems
      )}
    </ComposerHeader>
  );
}
