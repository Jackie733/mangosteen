import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  ClipboardType,
  FileCode2,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  GENERAL_WORKSPACE_ID,
  type AttachmentMeta,
  type ReviewFinding,
  type TaskMessage,
  type TaskPasteBlock,
} from "../../../core/types.ts";
import { api, taskAttachmentUrl, type LiveRunInfo } from "../../api.ts";
import { useChatScroll } from "../../hooks/useChatScroll.ts";
import { splitMessageWithPasteBlocks } from "../../lib/composerPaste.ts";
import { resolveLiveReplyText } from "../../lib/toolShape.ts";
import { cn } from "../../lib/utils.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useStreamStore, type PipelinePhaseInfo } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { AttachmentPreview } from "./AttachmentPreview.tsx";
import { ChatTypingIndicator } from "./ChatTypingIndicator.tsx";
import { ExecutionSteps } from "./ExecutionSteps.tsx";
import { extractEmbeddedAttachmentIds, MarkdownContent } from "./MarkdownContent.tsx";
import { MarkdownMediaProvider } from "./MarkdownMediaContext.tsx";
import { ReviewFindingsList } from "./ReviewFindingsList.tsx";

function FoldedPasteChip({ block, text }: { block: TaskPasteBlock; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const firstLine = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-testid="msg-paste-block"
      className="my-1.5 rounded-lg bg-background/70 px-2.5 py-1.5 text-xs"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm"
          />
        }
      >
        {block.kind === "code" ? (
          <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ClipboardType aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="shrink-0 font-medium text-foreground/90">
          {block.kind === "code" ? "粘贴代码" : "粘贴文本"} · {block.lineCount} 行
        </span>
        {!expanded && firstLine && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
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
        <ScrollArea className="mt-1.5 h-auto" viewportProps={{ className: "max-h-60" }} overscrollContain>
          <pre className="rounded-md bg-muted/50 p-2 font-mono text-[11.5px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-all">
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
    return <div className="whitespace-pre-wrap break-words">{text}</div>;
  }
  return (
    <div className="flex flex-col gap-1">
      {segments.map((seg, idx) =>
        seg.type === "paste" ? (
          <FoldedPasteChip key={`${seg.block.start}-${seg.block.end}`} block={seg.block} text={seg.text} />
        ) : (
          <div key={`txt-${idx}`} className="whitespace-pre-wrap break-words">
            {seg.text}
          </div>
        ),
      )}
    </div>
  );
}

const EMPTY_TRACE_EVENTS: never[] = [];

function LiveRunStream({
  projectId,
  taskId,
  run,
}: {
  projectId: string | null;
  taskId: string;
  run: LiveRunInfo;
}) {
  const delta = useStreamStore((s) => s.deltasByRun[run.id]);
  const traceEvents = useStreamStore((s) => s.tracesByRun[run.id] ?? EMPTY_TRACE_EVENTS);
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [run.startedAt]);

  const actionLabel =
    run.action === "review"
      ? "异构审查中"
      : run.action === "heal"
        ? "自动修复中"
        : run.action === "plan"
          ? "规划分析中"
          : "执行中";

  const liveReplyText = useMemo(
    () => resolveLiveReplyText(traceEvents, delta),
    [traceEvents, delta],
  );

  return (
    <div data-testid="live-run-stream" className="min-w-0 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5 text-brand" />
        <span className="font-medium text-foreground">{actionLabel}</span>
        <span className="font-mono text-[11px]">
          {run.harness}/{run.effectiveModel || run.model}
        </span>
        <span className="tabular-nums">{elapsedSec}s</span>
      </div>

      <ExecutionSteps
        projectId={projectId}
        taskId={taskId}
        runId={run.id}
        live
        liveThinking={delta?.thinking}
        defaultExpanded
      />

      {liveReplyText && <MarkdownContent content={liveReplyText} />}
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
      return "正在收尾…";
    case "checks":
      return phase.checkName ? `正在运行 Checks · ${phase.checkName}` : "正在运行 Checks…";
    case "heal_prepare":
      return "正在准备自动修复…";
  }
}

export function MessageFeed({
  projectId,
  taskId,
  messages,
  activeRun,
  pipelinePhase = null,
  backgroundBusy = false,
  taskClosed = false,
  onAskFixFindings,
}: {
  projectId: string | null;
  taskId: string | null;
  messages: TaskMessage[];
  activeRun: LiveRunInfo | null;
  pipelinePhase?: PipelinePhaseInfo | null;
  backgroundBusy?: boolean;
  taskClosed?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
}) {
  const addAttachments = useDraftStore((s) => s.addAttachments);
  const showToast = useUiStore((s) => s.showToast);
  const isGeneral = projectId === GENERAL_WORKSPACE_ID;

  const handleReuseAttachment = useCallback(
    async (meta: AttachmentMeta) => {
      if (!taskId || taskClosed) return;
      try {
        const res = await fetch(taskAttachmentUrl(taskId, meta.id, projectId), { credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const file = new File([blob], meta.name, { type: meta.mimeType || blob.type || "image/png" });
        const uploaded = await api.uploadFiles([file]);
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

  const lastStepsMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if ((m.role === "assistant" || m.role === "reviewer") && m.stepsSummary) {
        return m.id;
      }
    }
    return null;
  }, [messages]);
  const isLiveRunning = Boolean(activeRun && activeRun.status === "running");
  const hasFeed =
    Boolean(taskId) && (messages.length > 0 || Boolean(activeRun) || Boolean(pipelinePhase) || backgroundBusy);

  const {
    viewportRef,
    contentRef,
    showScrollToBottom,
    onScroll: handleViewportScroll,
    scrollToBottom: handleScrollToBottomClick,
  } = useChatScroll({ resetKey: taskId, active: hasFeed });

  if (!taskId || (messages.length === 0 && !activeRun && !pipelinePhase && !backgroundBusy)) {
    return <div className="min-h-0 flex-1" aria-hidden="true" />;
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <ScrollArea
        className="min-h-0 flex-1"
        data-testid="message-feed"
        scrollFade
        viewportProps={{ ref: viewportRef, onScroll: handleViewportScroll }}
      >
        <div
          ref={contentRef}
          className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-8"
        >
        {messages.map((msg) => {
          if (msg.role === "user") {
            const imageAttachments = (msg.attachments ?? []).filter((a) => a.mimeType.startsWith("image/"));
            const fileAttachments = (msg.attachments ?? []).filter((a) => !a.mimeType.startsWith("image/"));
            const hasBadges = Boolean(msg.slashCommand || msg.skillName || msg.mode === "plan");
            const hasMentions = Boolean(msg.mentions && msg.mentions.length > 0);
            const hasBubbleContent = Boolean(hasBadges || msg.text || hasMentions || fileAttachments.length > 0);
            return (
              <div key={msg.id} className="flex justify-end" data-testid={`msg-user-${msg.id}`}>
                <div className="flex max-w-[85%] flex-col items-end gap-1.5">
                  {imageAttachments.length > 0 && (
                    <AttachmentPreview
                      attachments={imageAttachments}
                      urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
                      align="end"
                    />
                  )}
                  {hasBubbleContent && (
                    <div className="rounded-2xl border border-border/50 bg-muted/75 px-4 py-2.5 text-[14px] leading-[1.68] text-foreground">
                      {hasBadges && (
                        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                          {msg.slashCommand && (
                            <Badge size="sm" variant="secondary">
                              /{msg.slashCommand}
                            </Badge>
                          )}
                          {msg.skillName && (
                            <Badge size="sm" variant="info">
                              skill:{msg.skillName}
                            </Badge>
                          )}
                          {msg.mode === "plan" && !msg.slashCommand && (
                            <Badge size="sm" variant="secondary">
                              Plan
                            </Badge>
                          )}
                        </div>
                      )}
                      {msg.text && <UserMessageContent text={msg.text} pasteBlocks={msg.pasteBlocks} />}
                      {(hasMentions || fileAttachments.length > 0) && (
                        <div className={cn("flex flex-col gap-1.5", (msg.text || hasBadges) && "mt-2")}>
                          {hasMentions && (
                            <div className="flex flex-wrap gap-1.5">
                              {msg.mentions!.map((m) => (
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
                          {fileAttachments.length > 0 && (
                            <AttachmentPreview
                              attachments={fileAttachments}
                              urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          }

          if (msg.role === "reviewer" && msg.reviewReport) {
            const rev = msg.reviewReport;
            const toneClass =
              rev.verdict === "block"
                ? "border-s-destructive bg-destructive/4"
                : rev.verdict === "concern"
                  ? "border-s-warning bg-warning/4"
                  : "border-s-success bg-success/4";
            return (
              <section
                key={msg.id}
                data-testid={`msg-reviewer-${msg.id}`}
                className={cn(
                  "flex flex-col gap-3 rounded-xl border border-border/55 border-s-2 px-4 py-3.5",
                  toneClass,
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <ShieldAlert aria-hidden="true" className="size-4 text-foreground/80" />
                    <span className="font-semibold text-foreground">异构代码审查</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {rev.reviewerHarness}/{rev.reviewerModel}
                    </span>
                  </div>
                  <Badge
                    size="sm"
                    variant={rev.verdict === "block" ? "error" : rev.verdict === "concern" ? "warning" : "success"}
                  >
                    {rev.verdict === "block"
                      ? "阻塞建议（由你决定是否修复）"
                      : rev.verdict === "concern"
                        ? "关注建议"
                        : "审查通过"}
                  </Badge>
                </div>

                <div className="min-w-0">
                  {msg.stepsSummary && (
                    <ExecutionSteps
                      projectId={projectId}
                      taskId={taskId}
                      runId={msg.runId}
                      summary={msg.stepsSummary}
                      defaultExpanded={!isLiveRunning && msg.id === lastStepsMsgId}
                    />
                  )}

                  <MarkdownContent content={msg.text} />

                  {rev.findings && rev.findings.length > 0 && (
                    <ReviewFindingsList
                      messageId={msg.id}
                      findings={rev.findings}
                      disabled={taskClosed}
                      onAskFixFindings={onAskFixFindings}
                    />
                  )}
                </div>
              </section>
            );
          }

          if (msg.role === "system") {
            const snap = msg.checksSnapshot;
            const passedCount = snap ? snap.results.filter((r) => r.passed && !r.skipped).length : 0;
            const skippedCount = snap ? snap.results.filter((r) => r.skipped).length : 0;
            const failedCount = snap ? snap.results.filter((r) => !r.passed).length : 0;
            const checksTitle = snap
              ? failedCount > 0
                ? `项目 Checks：${failedCount} 项失败${passedCount > 0 ? ` · ${passedCount} 项通过` : ""}${skippedCount > 0 ? ` · ${skippedCount} 项跳过` : ""}`
                : skippedCount > 0
                  ? passedCount > 0
                    ? `项目 Checks：${passedCount} 项通过 · ${skippedCount} 项跳过`
                    : `项目 Checks：${skippedCount} 项跳过`
                  : "项目 Checks：全部通过"
              : "系统提示";
            return (
              <Alert
                key={msg.id}
                variant={
                  snap ? (snap.allPassed ? "success" : "error") : "default"
                }
                className="text-xs"
              >
                {snap ? (
                  snap.allPassed ? (
                    <CheckCircle2 aria-hidden="true" />
                  ) : (
                    <XCircle aria-hidden="true" />
                  )
                ) : (
                  <AlertTriangle aria-hidden="true" />
                )}
                <AlertTitle>{checksTitle}</AlertTitle>
                <AlertDescription>
                  {snap ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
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
              </Alert>
            );
          }

          // Assistant reply: borderless document flow + compact folded steps summary line + inline/gallery generated media
          const embeddedIds = extractEmbeddedAttachmentIds(msg.text);
          const unreferencedAttachments = (msg.attachments ?? []).filter((a) => !embeddedIds.has(a.id));
          return (
            <div key={msg.id} className="min-w-0" data-testid={`msg-assistant-${msg.id}`}>
              {msg.harness && (
                <div className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono">
                    {msg.harness}/{msg.effectiveModel || msg.model}
                  </span>
                  {msg.modelFallback && (
                    <Badge size="sm" variant="warning">
                      降级
                    </Badge>
                  )}
                </div>
              )}
              {msg.stepsSummary && (
                <ExecutionSteps
                  projectId={projectId}
                  taskId={taskId}
                  runId={msg.runId}
                  summary={msg.stepsSummary}
                  defaultExpanded={!isLiveRunning && msg.id === lastStepsMsgId}
                />
              )}
              <MarkdownMediaProvider
                value={{
                  projectId,
                  taskId,
                  isGeneral,
                  attachments: msg.attachments,
                  ...(taskClosed ? {} : { onReuseAttachment: (meta) => void handleReuseAttachment(meta) }),
                }}
              >
                <MarkdownContent content={msg.text} />
              </MarkdownMediaProvider>
              {unreferencedAttachments.length > 0 && (
                <AttachmentPreview
                  attachments={unreferencedAttachments}
                  urlFor={(id) => taskAttachmentUrl(taskId, id, projectId)}
                  variant="gallery"
                  onReuseImage={taskClosed ? undefined : (meta) => void handleReuseAttachment(meta)}
                />
              )}
            </div>
          );
        })}

        {isLiveRunning && activeRun ? (
          <LiveRunStream projectId={projectId} taskId={taskId} run={activeRun} />
        ) : pipelinePhase ? (
          <BackgroundStatus label={pipelinePhaseLabel(pipelinePhase)} startedAt={pipelinePhase.startedAt} />
        ) : backgroundBusy ? (
          <BackgroundStatus label="后台处理中…" />
        ) : null}
        </div>
      </ScrollArea>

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
            className="pointer-events-auto rounded-full shadow-md backdrop-blur before:rounded-full"
          >
            <ArrowDown aria-hidden="true" className="size-4" />
          </Button>
        </div>
      )}
    </div>
  );
}
