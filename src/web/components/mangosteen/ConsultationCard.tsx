import { useId, useMemo, useState } from "react";
import {
  Check,
  Copy,
  FileCode2,
  PencilLine,
  Send,
  Sparkles,
  Square,
} from "lucide-react";
import { formatConsultationAdoptPrompt } from "../../../core/consultation_adopt_prompt.ts";
import type {
  ConsultationRecommendation,
  TaskConsultationReport,
  TaskMessage,
} from "../../../core/types.ts";
import { api, type LiveRunInfo } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { classifyMarkdownHref } from "../../lib/markdownLinks.ts";
import { resolveLiveReplyText } from "../../lib/toolShape.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Label } from "../ui/label.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ExecutionSteps, useRunTraceEvents } from "./ExecutionSteps.tsx";
import { useFileLinkHandler } from "./FileLinkContext.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

function CopyConsultationButton({
  report,
  messageId,
}: {
  report: TaskConsultationReport;
  messageId: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const text = report.markdown.trim() || report.summary;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      data-testid={`consultation-copy-${messageId}`}
      title={copied ? "已复制" : "复制会诊结论"}
      aria-label={copied ? "已复制" : "复制会诊结论"}
      onClick={() => void handleCopy()}
      className="size-6 text-muted-foreground hover:text-foreground"
    >
      {copied ? (
        <Check aria-hidden="true" className="size-3.5 text-success-foreground" />
      ) : (
        <Copy aria-hidden="true" className="size-3.5" />
      )}
    </Button>
  );
}

function RecommendationItem({
  rec,
  checked,
  disabled,
  checkboxId,
  onToggle,
}: {
  rec: ConsultationRecommendation;
  checked: boolean;
  disabled: boolean;
  checkboxId: string;
  onToggle: (next: boolean) => void;
}) {
  const openFileLink = useFileLinkHandler();
  return (
    <div
      data-testid={`consultation-rec-${rec.id}`}
      className="flex items-start gap-2.5 px-4 py-2.5 text-xs transition-colors hover:bg-background/40"
    >
      {!disabled && (
        <Checkbox
          id={checkboxId}
          checked={checked}
          onCheckedChange={(val) => onToggle(val === true)}
          className="mt-0.5 shrink-0"
        />
      )}
      <div className="min-w-0 flex-1">
        {disabled ? (
          <div className="text-sm font-medium text-foreground leading-5">
            <span className="me-1.5 font-mono text-xs text-muted-foreground">{rec.id}</span>
            <span>{rec.title}</span>
          </div>
        ) : (
          <Label htmlFor={checkboxId} className="block cursor-pointer text-sm leading-5">
            <span className="me-1.5 font-mono text-xs text-muted-foreground">{rec.id}</span>
            <span className="font-medium text-foreground">{rec.title}</span>
          </Label>
        )}
        {rec.detail?.trim() && (
          <p className="mt-1 text-xs leading-relaxed text-foreground/80">{rec.detail.trim()}</p>
        )}
        {rec.files && rec.files.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {rec.files.map((rawFile, idx) => {
              const classified = openFileLink ? classifyMarkdownHref(rawFile) : null;
              if (classified?.kind === "file" && openFileLink) {
                return (
                  <button
                    key={`${rawFile}-${idx}`}
                    type="button"
                    data-file-link={classified.path}
                    title={`查看 ${rawFile}`}
                    className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground transition-colors hover:border-border hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openFileLink(classified);
                    }}
                  >
                    <FileCode2 aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                    <span className="truncate">{rawFile}</span>
                  </button>
                );
              }
              return (
                <span
                  key={`${rawFile}-${idx}`}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground"
                >
                  <FileCode2 aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                  <span className="truncate">{rawFile}</span>
                </span>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function StreamingConsultationCard({
  projectId,
  taskId,
  liveRun,
}: {
  projectId: string | null;
  taskId: string;
  liveRun: LiveRunInfo;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [stopping, setStopping] = useState(false);
  const liveDelta = useStreamStore((s) => s.deltasByRun[liveRun.id]);
  const { events: traceEvents, loading: traceLoading } = useRunTraceEvents({
    projectId,
    taskId,
    runId: liveRun.id,
    live: true,
    enabled: true,
  });

  const liveMarkdown = useMemo(
    () => resolveLiveReplyText(traceEvents, liveDelta),
    [traceEvents, liveDelta],
  );

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await api.stopTask(taskId, liveRun.id, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "停止会诊失败", "error");
    } finally {
      setStopping(false);
    }
  };

  return (
    <section
      data-testid="live-consultation-card"
      data-scroll-item-key={`oracle:${liveRun.id}`}
      className="relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-border/75 bg-[var(--surface-sunken)] before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-brand"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Spinner className="size-3.5 shrink-0 text-brand" />
          <Badge size="sm" variant="brand" className="shrink-0 font-mono text-[11px]">
            /ask
          </Badge>
          <span className="shrink-0 text-sm font-semibold text-foreground">跨模型会诊</span>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {liveRun.harness}/{liveRun.effectiveModel || liveRun.model}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge size="sm" variant="info">
            只读调研中
          </Badge>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={stopping}
            data-testid={`consultation-stop-${liveRun.id}`}
            onClick={() => void handleStop()}
            className="h-6 gap-1 px-2 text-xs"
          >
            <Square aria-hidden="true" className="size-3" />
            <span>停止</span>
          </Button>
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-2.5 px-4 py-3.5">
        {liveRun.consultationQuestion && (
          <div
            data-testid="live-consultation-question"
            className="rounded-lg bg-[var(--surface-paper)]/75 px-3 py-2 text-xs leading-relaxed text-muted-foreground shadow-[var(--elev-0)]"
          >
            <span className="font-medium text-foreground/85">问题：</span>
            <span className="break-words">{liveRun.consultationQuestion}</span>
          </div>
        )}

        <div className="[&>[data-slot=collapsible]]:mb-0">
          <ExecutionSteps
            projectId={projectId}
            taskId={taskId}
            runId={liveRun.id}
            runAction="ask"
            live={true}
            liveThinking={liveDelta?.thinking}
            liveDelta={liveDelta}
            hasLiveContent={Boolean(liveMarkdown)}
            livePhaseFallback="正在只读探索工作区…"
            externalEvents={traceEvents}
            externalLoading={traceLoading}
            testId="live-consultation-steps"
            triggerTestId="live-consultation-steps-trigger"
          />
        </div>

        {liveMarkdown && (
          <MarkdownContent
            reading
            content={liveMarkdown}
            streaming={true}
            scopeKey={`oracle-${liveRun.id}`}
          />
        )}
      </div>
    </section>
  );
}

export function ConsultationCard({
  projectId,
  taskId,
  msg,
  report,
  taskClosed = false,
  onAdoptConsultation,
  onFillConsultation,
}: {
  projectId: string | null;
  taskId: string;
  msg: TaskMessage;
  report: TaskConsultationReport;
  taskClosed?: boolean;
  onAdoptConsultation?: (promptText: string) => Promise<void> | void;
  onFillConsultation?: (promptText: string) => void;
}) {
  const idPrefix = useId();
  const recommendations = report.recommendations ?? [];
  const hasRecommendations = recommendations.length > 0;
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(recommendations.map((_, i) => i)),
  );
  const [adopting, setAdopting] = useState(false);

  const selectedRecommendations = useMemo(
    () => recommendations.filter((_, idx) => selectedIndices.has(idx)),
    [recommendations, selectedIndices],
  );

  const toggleIndex = (idx: number, next: boolean) => {
    setSelectedIndices((prev) => {
      const copy = new Set(prev);
      if (next) copy.add(idx);
      else copy.delete(idx);
      return copy;
    });
  };

  const buildPrompt = () =>
    formatConsultationAdoptPrompt(report, hasRecommendations ? selectedRecommendations : undefined);

  const handleAdopt = async () => {
    if (!onAdoptConsultation || adopting || taskClosed) return;
    if (hasRecommendations && selectedRecommendations.length === 0) return;
    const prompt = buildPrompt();
    if (!prompt.trim()) return;
    setAdopting(true);
    try {
      await onAdoptConsultation(prompt);
    } finally {
      setAdopting(false);
    }
  };

  const handleFill = () => {
    if (!onFillConsultation || taskClosed) return;
    if (hasRecommendations && selectedRecommendations.length === 0) return;
    const prompt = buildPrompt();
    if (!prompt.trim()) return;
    onFillConsultation(prompt);
  };

  const rawMarkdown = report.markdown?.trim() ?? "";
  const showSummaryCallout = Boolean(
    report.summary?.trim() && rawMarkdown && !rawMarkdown.includes(report.summary.trim()),
  );

  return (
    <section
      data-testid={`msg-consultation-${msg.id}`}
      data-scroll-item-key={`msg:${msg.id}`}
      className={cn(
        "group/msg relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-border/75 bg-[var(--surface-sunken)] before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-brand",
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles aria-hidden="true" className="size-4 shrink-0 text-brand" />
          <Badge size="sm" variant="brand" className="shrink-0 font-mono text-[11px]">
            /ask
          </Badge>
          <span className="shrink-0 text-sm font-semibold text-foreground">跨模型会诊</span>
          <span
            data-testid={`consultation-model-${msg.id}`}
            className="truncate font-mono text-xs text-muted-foreground"
          >
            {report.oracleHarness}/{report.oracleModel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge size="sm" variant="secondary">
            只读参考
          </Badge>
          <CopyConsultationButton report={report} messageId={msg.id} />
        </div>
      </div>

      {/* Body */}
      <div className="flex min-w-0 flex-col gap-2.5 px-4 py-3">
        <div
          data-testid={`consultation-question-${msg.id}`}
          className="rounded-lg bg-[var(--surface-paper)]/75 px-3 py-2 text-xs leading-relaxed text-muted-foreground shadow-[var(--elev-0)]"
        >
          <span className="font-medium text-foreground/85">问题：</span>
          <span className="break-words">{report.question}</span>
        </div>

        {(msg.stepsSummary || msg.runId) && (
          <div className="[&>[data-slot=collapsible]]:mb-0">
            <ExecutionSteps
              projectId={projectId}
              taskId={taskId}
              runId={msg.runId}
              summary={msg.stepsSummary}
              allowLazyFallback={Boolean(msg.runId)}
              defaultExpanded={false}
            />
          </div>
        )}

        {showSummaryCallout && (
          <p className="text-sm font-medium leading-6 text-foreground">{report.summary}</p>
        )}

        {rawMarkdown ? (
          <MarkdownContent
            reading
            content={rawMarkdown}
            scopeKey={`consultation-${msg.id}`}
          />
        ) : (
          <p className="text-sm leading-6 text-foreground">{report.summary}</p>
        )}
      </div>

      {/* Optional structured recommendations checklist */}
      {hasRecommendations && (
        <div
          data-testid={`consultation-recs-${msg.id}`}
          className="divide-y divide-border/55 border-t border-border/60 bg-[var(--surface-paper)]/55"
        >
          {recommendations.map((rec, idx) => (
            <RecommendationItem
              key={`${rec.id}-${idx}`}
              rec={rec}
              checked={selectedIndices.has(idx)}
              disabled={taskClosed}
              checkboxId={`${idPrefix}-rec-${idx}`}
              onToggle={(next) => toggleIndex(idx, next)}
            />
          ))}
        </div>
      )}

      {/* Action Bar */}
      {!taskClosed && (onAdoptConsultation || onFillConsultation) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-[var(--surface-sunken)] px-4 py-2.5">
          <span className="text-xs text-muted-foreground">
            未采纳前不会注入主程上下文
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {onFillConsultation && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={adopting || (hasRecommendations && selectedRecommendations.length === 0)}
                data-testid={`consultation-fill-btn-${msg.id}`}
                onClick={handleFill}
              >
                <PencilLine aria-hidden="true" className="size-3" />
                <span>填入输入框</span>
              </Button>
            )}
            {onAdoptConsultation && (
              <Button
                type="button"
                size="xs"
                variant="default"
                loading={adopting}
                disabled={adopting || (hasRecommendations && selectedRecommendations.length === 0)}
                data-testid={`consultation-adopt-btn-${msg.id}`}
                className="border-brand bg-brand text-brand-foreground hover:bg-brand/90"
                onClick={() => void handleAdopt()}
              >
                <Send aria-hidden="true" className="size-3" />
                <span>
                  {hasRecommendations
                    ? `采纳选中项并交给主程执行 (${selectedRecommendations.length})`
                    : "采纳并交给主程执行"}
                </span>
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
