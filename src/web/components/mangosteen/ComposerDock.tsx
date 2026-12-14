import { useId, useState } from "react";
import {
  ChevronDown,
  ClipboardType,
  CornerDownRight,
  FileCode2,
  HelpCircle,
  Quote,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AttachmentMeta,
  PendingElicitationItem,
  QueuedTurn,
  TaskFileMention,
} from "../../../core/types.ts";
import { api, stagedAttachmentUrl } from "../../api.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, pruneResolvedElicitationFromCache, qk, queryClient } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ComposerHeader } from "../ui/composer.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import type { PasteBlockDraft, PlanQuoteDraft } from "../../stores/draftStore.ts";
import { AttachmentPreview } from "./AttachmentPreview.tsx";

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
      className="rounded-lg bg-muted/55 px-2.5 py-1.5 text-xs"
    >
      <div className="flex items-center gap-1.5">
        {block.kind === "code" ? (
          <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ClipboardType aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm"
              title={expanded ? "收起粘贴内容" : "展开查看粘贴内容"}
            />
          }
        >
          <span className="shrink-0 font-medium text-foreground/90">
            {block.kind === "code" ? "粘贴代码" : "粘贴文本"} · {block.lineCount} 行
          </span>
          {!expanded && firstLine && (
            <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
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
      <CollapsiblePanel>
        <pre className="mt-1.5 max-h-44 overflow-auto rounded-md bg-background/80 p-2 font-mono text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-all">
          {block.text}
        </pre>
      </CollapsiblePanel>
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
      className="rounded-lg border-s-2 border-s-brand/60 bg-muted/55 px-2.5 py-2 text-xs"
    >
      <div className="flex items-center gap-1.5">
        <Quote aria-hidden="true" className="size-3.5 shrink-0 text-brand/80" />
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm"
              title={expanded ? "收起引用" : "展开引用"}
            />
          }
        >
          <span className="shrink-0 font-medium text-foreground/90">
            plan.md · 引用 {index + 1}（选中时的文本）
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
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
      {!expanded && (
        <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-foreground/80">
          {quote.text}
        </div>
      )}
      <CollapsiblePanel>
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words text-foreground/90">
          {quote.text}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function ElicitationCard({
  item,
  projectId,
}: {
  item: PendingElicitationItem;
  projectId: string | null;
}) {
  const idPrefix = useId();
  const showToast = useUiStore((s) => s.showToast);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of item.fields) {
      if (f.defaultValue !== undefined) init[f.key] = String(f.defaultValue);
      else if (f.options?.[0]) init[f.key] = f.options[0].value;
      else init[f.key] = "";
    }
    return init;
  });
  const [busyAction, setBusyAction] = useState<"accept" | "decline" | null>(null);

  const submit = async (action: "accept" | "decline") => {
    setBusyAction(action);
    try {
      await api.resolveElicitation(
        item.runId,
        item.elicitationId,
        action === "accept" ? { action: "accept", content: values } : { action: "decline" },
        projectId,
      );
      useStreamStore.getState().handleElicitationResolved(item.elicitationId);
      pruneResolvedElicitationFromCache(item.elicitationId);
      void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "提交回复失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Alert variant="info" data-testid={`elicitation-card-${item.elicitationId}`} className="min-w-0 overflow-hidden text-xs">
      <HelpCircle aria-hidden="true" />
      <AlertTitle className="break-words">{item.message || "Agent 需要你确认以下信息"}</AlertTitle>
      <AlertDescription className="min-w-0 gap-2.5 text-foreground">
        {item.fields.map((field) => {
          const inputId = `${idPrefix}-${field.key}`;
          return (
            <div key={field.key} className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={field.options?.length ? undefined : inputId} className="break-words text-xs text-foreground/90">
                {field.title}
              </Label>
              {field.options && field.options.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {field.options.map((opt) => (
                    <Button
                      key={opt.value}
                      type="button"
                      size="xs"
                      aria-pressed={values[field.key] === opt.value}
                      variant={values[field.key] === opt.value ? "default" : "outline"}
                      onClick={() => setValues((prev) => ({ ...prev, [field.key]: opt.value }))}
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
              ) : (
                <Input
                  id={inputId}
                  size="sm"
                  value={values[field.key] ?? ""}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
              )}
            </div>
          );
        })}
        <div className="flex gap-1.5">
          <Button
            size="xs"
            disabled={busyAction !== null}
            loading={busyAction === "accept"}
            onClick={() => void submit("accept")}
          >
            确认并继续
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busyAction !== null}
            loading={busyAction === "decline"}
            onClick={() => void submit("decline")}
          >
            跳过
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

export function ComposerDock({
  projectId,
  taskId,
  activeRunAction = null,
  pendingElicitations,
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
}: {
  projectId: string | null;
  taskId: string | null;
  activeRunAction?: string | null;
  pendingElicitations: PendingElicitationItem[];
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
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [expandedQuoteIds, setExpandedQuoteIds] = useState<ReadonlySet<string>>(new Set());
  const [expandedPasteIds, setExpandedPasteIds] = useState<ReadonlySet<string>>(new Set());

  const hasContent =
    pendingElicitations.length > 0 ||
    queuedTurns.length > 0 ||
    attachments.length > 0 ||
    mentions.length > 0 ||
    Boolean(skillName) ||
    planQuotes.length > 0 ||
    pasteBlocks.length > 0;

  if (!hasContent) return null;

  const handleSteerQueued = async (qId: string) => {
    if (!taskId) return;
    try {
      await api.promoteQueuedTurnToSteer(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "立即插话失败", "error");
    }
  };

  const handleRemoveQueued = async (qId: string) => {
    if (!taskId) return;
    try {
      await api.removeQueuedTurn(taskId, qId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "取消排队失败", "error");
    }
  };

  return (
    <ComposerHeader data-testid="composer-dock" className="gap-2">
      {pendingElicitations.map((item) => (
        <ElicitationCard key={item.elicitationId} item={item} projectId={projectId} />
      ))}

      {queuedTurns.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="queued-turns-bar">
          <div className="text-[11px] font-medium text-muted-foreground">
            待发队列（{queuedTurns.length}）· 当前轮次结束后自动执行
          </div>
          <div className="divide-y divide-border/50 overflow-hidden rounded-lg bg-muted/45">
            {queuedTurns.map((q) => (
              <div
                key={q.id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
              >
                <span className="min-w-0 flex-1 truncate text-foreground/90">{q.text}</span>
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
                      <span>立即插话</span>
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
              </div>
            ))}
          </div>
        </div>
      )}

      {planQuotes.length > 0 && (
        <div className="flex flex-col gap-1.5" data-testid="plan-quotes">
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
        <div className="flex flex-col gap-1.5" data-testid="paste-blocks">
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
        <div className="flex flex-wrap items-center gap-1.5">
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
              urlFor={stagedAttachmentUrl}
              onRemove={onRemoveAttachment}
              compact
            />
          )}
        </div>
      )}
    </ComposerHeader>
  );
}
