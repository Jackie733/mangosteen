import { useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  formatReviewReportMarkdown,
  isReviewMarkdownSubstantive,
  reviewVerdictLabel,
  stripReviewVerdictPrefix,
} from "../../../core/review_report.ts";
import type {
  ReviewFinding,
  ReviewFindingDisposition,
  ReviewReport,
  TaskMessage,
} from "../../../core/types.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ExecutionSteps } from "./ExecutionSteps.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ReviewFindingsList } from "./ReviewFindingsList.tsx";

function buildSeveritySummary(findings: readonly ReviewFinding[] | undefined): string | null {
  if (!findings || findings.length === 0) return null;
  let high = 0;
  let medium = 0;
  let low = 0;
  let waived = 0;
  for (const f of findings) {
    if (f.disposition === "waived") {
      waived += 1;
      continue;
    }
    if (f.severity === "high") high += 1;
    else if (f.severity === "medium") medium += 1;
    else low += 1;
  }
  const parts: string[] = [];
  if (high > 0) parts.push(`${high} 高`);
  if (medium > 0) parts.push(`${medium} 中`);
  if (low > 0) parts.push(`${low} 低`);
  if (parts.length === 0 && waived > 0) return "已全部忽略";
  return parts.length > 0 ? parts.join(" · ") : null;
}

function CopyReviewReportButton({
  report,
  messageId,
}: {
  report: ReviewReport;
  messageId: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(formatReviewReportMarkdown(report));
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      data-testid={`msg-copy-${messageId}`}
      title={copied ? "已复制" : "复制审查报告"}
      aria-label={copied ? "已复制" : "复制审查报告"}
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

export function ReviewCard({
  projectId,
  taskId,
  msg,
  report,
  taskClosed = false,
  onAskFixFindings,
  onUpdateFindingDisposition,
}: {
  projectId: string | null;
  taskId: string;
  msg: TaskMessage;
  report: ReviewReport;
  taskClosed?: boolean;
  onAskFixFindings: (findings: ReviewFinding[]) => Promise<void> | void;
  onUpdateFindingDisposition?: (input: {
    messageId: string;
    reviewId?: string;
    findingId: string;
    findingIndex: number;
    disposition: ReviewFindingDisposition;
  }) => Promise<void> | void;
}) {
  const [rawReportOpen, setRawReportOpen] = useState(false);

  const findings = report.findings ?? [];
  const hasFindings = findings.length > 0;
  const cleanedSummary = useMemo(
    () => stripReviewVerdictPrefix(report.summary ?? ""),
    [report.summary],
  );
  const severitySummary = useMemo(() => buildSeveritySummary(report.findings), [report.findings]);
  const hasRawMarkdown = useMemo(() => isReviewMarkdownSubstantive(report), [report]);
  const verificationNote = report.verificationNote?.trim() ?? "";

  const partial = report.evidence?.coverage === "partial";
  const showVerdictBadge = !(partial && report.verdict === "pass");
  const toneClass =
    report.verdict === "block"
      ? "before:bg-[var(--status-danger-raw)]"
      : report.verdict === "concern" || partial
        ? "before:bg-[var(--status-warning-raw)]"
        : "before:bg-[var(--status-success-raw)]";

  const iconClass =
    report.verdict === "block"
      ? "text-[var(--status-danger-text)]"
      : report.verdict === "concern" || partial
        ? "text-[var(--status-warning-text)]"
        : "text-[var(--status-success-text)]";

  const rawMarkdown = report.markdown?.trim() ?? "";
  const markdownIncludesSummary = Boolean(cleanedSummary && rawMarkdown && rawMarkdown.includes(cleanedSummary));
  const showNoFindingsSummary = Boolean(cleanedSummary && !markdownIncludesSummary);
  const showNoFindingsExtraMarkdown = Boolean(rawMarkdown && hasRawMarkdown);
  const fallbackBody = rawMarkdown || cleanedSummary || msg.text;
  const showVerificationFooter =
    Boolean(verificationNote) &&
    (hasFindings || !(rawMarkdown.includes(verificationNote) || cleanedSummary.includes(verificationNote)));

  return (
    <section
      data-testid={`msg-reviewer-${msg.id}`}
      data-scroll-item-key={`msg:${msg.id}`}
      className={cn(
        "group/msg relative flex flex-col overflow-hidden rounded-xl border border-border/75 bg-[var(--surface-sunken)] before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:w-[3px]",
        toneClass,
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {!partial && report.verdict === "pass" ? (
            <ShieldCheck aria-hidden="true" className={cn("size-4 shrink-0", iconClass)} />
          ) : (
            <ShieldAlert aria-hidden="true" className={cn("size-4 shrink-0", iconClass)} />
          )}
          <span className="shrink-0 text-sm font-semibold text-foreground">代码审查</span>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {report.reviewerHarness}/{report.reviewerModel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {severitySummary && (
            <span className="text-xs font-medium tabular-nums text-muted-foreground">
              {severitySummary}
            </span>
          )}
          {partial && (
            <Badge
              size="sm"
              variant="warning"
              data-testid={`review-partial-badge-${msg.id}`}
            >
              部分覆盖
            </Badge>
          )}
          {showVerdictBadge && (
            <Badge
              size="sm"
              variant={
                report.verdict === "block"
                  ? "error"
                  : report.verdict === "concern"
                    ? "warning"
                    : "success"
              }
              data-testid={`review-verdict-badge-${msg.id}`}
            >
              {reviewVerdictLabel(report.verdict)}
            </Badge>
          )}
          <CopyReviewReportButton report={report} messageId={msg.id} />
        </div>
      </div>

      {/* Body */}
      {hasFindings ? (
        <>
          <div className="flex flex-col gap-2 px-4 py-3">
            {cleanedSummary && (
              <MarkdownContent
                content={cleanedSummary}
                className="text-sm! leading-6! gap-2!"
              />
            )}

            {(msg.stepsSummary || hasRawMarkdown) && (
              <div className="flex flex-col gap-0.5">
                {msg.stepsSummary && (
                  <div className="[&>[data-slot=collapsible]]:mb-0">
                    <ExecutionSteps
                      projectId={projectId}
                      taskId={taskId}
                      runId={msg.runId}
                      summary={msg.stepsSummary}
                      defaultExpanded={false}
                    />
                  </div>
                )}

                {hasRawMarkdown && (
                  <Collapsible
                    open={rawReportOpen}
                    onOpenChange={setRawReportOpen}
                    data-testid={`review-raw-markdown-${msg.id}`}
                    className="min-w-0"
                  >
                    <CollapsibleTrigger
                      render={
                        <button
                          type="button"
                          data-testid={`review-raw-markdown-trigger-${msg.id}`}
                          className="group/raw inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        />
                      }
                    >
                      {rawReportOpen ? (
                        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-65" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-65" />
                      )}
                      <FileText aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                      <span className="font-medium text-muted-foreground group-hover/raw:text-foreground">
                        原始报告
                      </span>
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <div className="mt-1.5 rounded-lg bg-[var(--surface-paper)] px-3.5 py-3 shadow-[var(--elev-0)]">
                        <MarkdownContent
                          content={report.markdown}
                          className="text-xs! leading-relaxed! gap-2!"
                        />
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                )}
              </div>
            )}
          </div>

          <ReviewFindingsList
            messageId={msg.id}
            reviewId={report.id}
            findings={findings}
            disabled={taskClosed}
            onAskFixFindings={onAskFixFindings}
            onUpdateFindingDisposition={onUpdateFindingDisposition}
          />
        </>
      ) : (
        <div className="flex flex-col gap-2 px-4 py-3.5">
          {msg.stepsSummary && (
            <div className="[&>[data-slot=collapsible]]:mb-0">
              <ExecutionSteps
                projectId={projectId}
                taskId={taskId}
                runId={msg.runId}
                summary={msg.stepsSummary}
                defaultExpanded={false}
              />
            </div>
          )}
          {showNoFindingsSummary && (
            <MarkdownContent
              content={cleanedSummary}
              className="text-sm! leading-6! gap-2!"
            />
          )}
          {showNoFindingsExtraMarkdown ? (
            <MarkdownContent
              content={rawMarkdown}
              className={
                showNoFindingsSummary
                  ? "text-xs! leading-relaxed! text-muted-foreground! gap-2!"
                  : "text-sm! leading-6! gap-2.5!"
              }
            />
          ) : !showNoFindingsSummary && fallbackBody ? (
            <MarkdownContent
              content={fallbackBody}
              className="text-sm! leading-6! gap-2.5!"
            />
          ) : null}
        </div>
      )}

      {showVerificationFooter && (
        <div
          data-testid={`review-verification-note-${msg.id}`}
          className="flex items-start gap-2 border-t border-border/55 bg-[var(--surface-paper)]/45 px-4 py-2.5 text-xs text-muted-foreground"
        >
          <CheckCircle2 aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 opacity-70" />
          <MarkdownContent
            content={verificationNote}
            className="min-w-0 flex-1 text-xs! leading-5! text-muted-foreground! gap-1!"
          />
        </div>
      )}
    </section>
  );
}
