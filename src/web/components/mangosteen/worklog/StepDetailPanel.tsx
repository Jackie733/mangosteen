import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bot,
  Check,
  ChevronRight,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  Layers,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { isUserInteractionTool } from "../../../../core/reply_segments.ts";
import { GENERAL_WORKSPACE_ID } from "../../../../core/types.ts";
import { copyTextToClipboard } from "../../../lib/clipboard.ts";
import { DIFF_MINUS_SIGN, formatDiffStatsDelta, TOOL_PATCH_COMPARISON } from "../../../lib/diffLabels.ts";
import { inferToolShape } from "../../../lib/toolShape.ts";
import { cn } from "../../../lib/utils.ts";
import { useUiStore } from "../../../stores/uiStore.ts";
import { Badge } from "../../ui/badge.tsx";
import { Button } from "../../ui/button.tsx";
import { Collapsible, CollapsiblePrimitive, CollapsibleTrigger } from "../../ui/collapsible.tsx";
import { Spinner } from "../../ui/spinner.tsx";
import { dispatchFocusElicitationCard } from "../ElicitationCard.tsx";
import { useFileLinkHandler } from "../FileLinkContext.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import {
  buildExploreGroupLabel,
  buildNestedChildNodes,
  buildSubagentGroupLabel,
  collapseLastLine,
  collapseOneLine,
  formatDurationMs,
  getStepCategoryLabel,
} from "./timeline.ts";
import type { ExecutionStepItem, ProcessTimelineNode } from "./types.ts";

const WORKLOG_STAGGER_LIMIT = 6;
const WORKLOG_STAGGER_STEP_MS = 25;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Staggered opacity-only fade-in for the first 6 WorkLog rows (25ms step, no height animation,
 * immediately visible under `prefers-reduced-motion`).
 */
export function WorkLogStaggerItem({
  index,
  children,
}: {
  index: number;
  children: ReactNode;
}) {
  const shouldStagger = index < WORKLOG_STAGGER_LIMIT && !prefersReducedMotion();
  const [visible, setVisible] = useState(() => !shouldStagger);

  useEffect(() => {
    if (!shouldStagger) {
      setVisible(true);
      return;
    }
    let frame = 0;
    frame = window.requestAnimationFrame(() => {
      setVisible(true);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [shouldStagger]);

  return (
    <div
      className={cn(
        "min-w-0",
        shouldStagger && "transition-opacity duration-150 ease-out motion-reduce:transition-none",
        visible ? "opacity-100" : "opacity-0",
      )}
      style={shouldStagger ? { transitionDelay: `${index * WORKLOG_STAGGER_STEP_MS}ms` } : undefined}
    >
      {children}
    </div>
  );
}

/** Zero-height-animation panel for WorkLog details so expanding never causes scroll jank. */
export function QuietCollapsiblePanel({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-panel"
      className={cn("min-w-0", className)}
    >
      {children}
    </CollapsiblePrimitive.Panel>
  );
}

export function StepIcon({ step }: { step: ExecutionStepItem }) {
  if (step.status === "running") {
    return <Spinner className="size-3 shrink-0 text-[var(--status-info-text)]" />;
  }
  if (step.status === "error") {
    return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-danger-text)]" />;
  }
  if (step.kind === "thinking") {
    return <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
  }
  if (isUserInteractionTool(step.toolName)) {
    return <HelpCircle aria-hidden="true" className="size-3.5 shrink-0 text-brand" />;
  }
  switch (step.category) {
    case "read":
      return <FileText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
    case "search":
      return <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
    case "write":
      return <FilePenLine aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-success-text)]" />;
    case "bash":
    case "mgs_cli":
      return <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
    case "web":
      return <Globe aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
    case "subagent":
      return <Bot aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    case "media":
      return <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    default:
      return <Wrench aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />;
  }
}

export function ThinkingBlock({
  node,
  open,
  onToggle,
}: {
  node: Extract<ProcessTimelineNode, { kind: "thinking" }>;
  open: boolean;
  onToggle: () => void;
}) {
  const isLive = node.status === "running";
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [liveSec, setLiveSec] = useState(0);
  const startedRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!isLive) return;
    startedRef.current = Date.now();
    const timer = window.setInterval(() => {
      setLiveSec(Math.max(1, Math.floor((Date.now() - startedRef.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLive]);

  useEffect(() => {
    if (!isLive || !open || !viewportRef.current) return;
    const el = viewportRef.current;
    el.scrollTop = el.scrollHeight;
  }, [isLive, open, node.text]);

  const durationText = isLive
    ? liveSec > 0
      ? `${liveSec}s`
      : ""
    : formatDurationMs(node.durationMs);
  const preview = isLive ? collapseLastLine(node.text, 96) : collapseOneLine(node.text, 96);

  return (
    <Collapsible
      open={open}
      onOpenChange={onToggle}
      data-testid={`execution-step-${node.id}`}
      className="min-w-0"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-testid={`execution-step-toggle-${node.id}`}
            className="flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {isLive ? (
          <Spinner className="size-3 shrink-0 text-[var(--status-info-text)]" />
        ) : (
          <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
        )}
        <span className={cn("shrink-0 font-medium", isLive ? "text-foreground" : "text-muted-foreground")}>
          思考
        </span>
        {!open && preview && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground/80">
            · {preview}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1.5">
          {durationText && (
            <span className="font-mono text-xs text-muted-foreground/85 tabular-nums">
              {durationText}
            </span>
          )}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <QuietCollapsiblePanel>
        <div
          ref={viewportRef}
          data-testid={`execution-step-detail-${node.id}`}
          className={cn(
            "ms-3 me-1 mt-1 mb-1.5 max-h-72 overflow-y-auto border-s-2 ps-3 pe-1 py-0.5 text-xs leading-relaxed text-muted-foreground",
            isLive ? "border-brand/50" : "border-border",
          )}
        >
          <MarkdownContent
            content={node.text}
            className="gap-1.5 text-xs leading-relaxed text-muted-foreground"
          />
        </div>
      </QuietCollapsiblePanel>
    </Collapsible>
  );
}

function CopyIconButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={copied ? "已复制" : label}
      title={copied ? "已复制" : label}
      className="size-5 shrink-0 text-muted-foreground hover:text-foreground"
      onClick={async (e) => {
        e.stopPropagation();
        const ok = await copyTextToClipboard(text);
        if (ok) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? (
        <Check aria-hidden="true" className="size-3 text-[var(--status-success-text)]" />
      ) : (
        <Copy aria-hidden="true" className="size-3" />
      )}
    </Button>
  );
}

export function StepRow({
  step,
  open,
  onToggle,
  nestedChildren,
  openStepIds,
  onToggleStepId,
}: {
  step: ExecutionStepItem;
  open: boolean;
  onToggle: () => void;
  nestedChildren?: ExecutionStepItem[];
  openStepIds?: ReadonlySet<string>;
  onToggleStepId?: (id: string) => void;
}) {
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const isGeneralWorkspace = useUiStore((s) => s.activeProjectId === GENERAL_WORKSPACE_ID);
  const onOpenFileLink = useFileLinkHandler();
  const filePanelTab = isGeneralWorkspace ? "files" : "diff";
  const filePanelTitle = isGeneralWorkspace ? "在右侧文件面板查看" : "在右侧 Diff 面板定位此文件";
  const [showFullOutput, setShowFullOutput] = useState(false);
  const shape = useMemo(() => inferToolShape(step), [step]);

  const openFileInPanel = (targetPath?: string) => {
    if (targetPath && onOpenFileLink) {
      onOpenFileLink({
        rawHref: targetPath,
        path: targetPath,
        isAbsolute: targetPath.startsWith("/"),
      });
      return;
    }
    showRightPanelTab(filePanelTab);
  };

  const hasChildren = Boolean(nestedChildren && nestedChildren.length > 0);
  const isSubagentStep = step.category === "subagent" || shape.kind === "subagent";
  const subagentNestedNodes = useMemo(
    () => (isSubagentStep && hasChildren ? buildNestedChildNodes(nestedChildren!) : []),
    [isSubagentStep, hasChildren, nestedChildren],
  );
  const activeSubagentChild = useMemo(
    () =>
      isSubagentStep && nestedChildren
        ? [...nestedChildren].reverse().find((c) => c.status === "running") ?? null
        : null,
    [isSubagentStep, nestedChildren],
  );
  const hasDetail = Boolean(
    step.detail?.trim() ||
      step.output?.trim() ||
      (isSubagentStep && hasChildren) ||
      shape.kind === "patch" ||
      shape.kind === "plan" ||
      (shape.kind === "question" && (shape.questions.length > 0 || Boolean(shape.answerSummary))) ||
      (shape.kind === "write" && (shape.filePath || shape.preview)) ||
      (shape.kind === "subagent" &&
        (Boolean(shape.prompt) ||
          Boolean(shape.resultPreview) ||
          Boolean(shape.agentStatuses?.length) ||
          hasChildren)),
  );
  const categoryLabel = getStepCategoryLabel(step);
  const durationLabel = formatDurationMs(step.durationMs);
  const isHighSignal =
    step.status === "error" ||
    step.category === "write" ||
    step.category === "bash" ||
    step.category === "mgs_cli" ||
    step.category === "subagent" ||
    isUserInteractionTool(step.toolName);
  const displayTitle =
    shape.kind === "question"
      ? step.status === "running"
        ? shape.questions.length > 0
          ? `等待你的回答（${shape.questions.length} 个问题）`
          : "等待你的回答"
        : shape.questions.length === 1
          ? shape.questions[0]!.question
          : shape.questions.length > 1
            ? `已确认 ${shape.questions.length} 个问题`
            : step.title
      : shape.kind === "subagent"
        ? activeSubagentChild
          ? `${getStepCategoryLabel(activeSubagentChild)} ${collapseOneLine(activeSubagentChild.title, 72)}`
          : shape.prompt
            ? collapseOneLine(shape.prompt, 120)
            : step.title
        : step.title;
  const subagentLabel = shape.kind === "subagent" ? shape.agentLabel : undefined;
  const subagentChildCount = isSubagentStep ? (nestedChildren?.length ?? 0) : 0;

  const questionFocusBtn =
    shape.kind === "question" && step.status === "running" ? (
      <button
        type="button"
        data-testid={`execution-step-focus-question-${step.id}`}
        onClick={() => dispatchFocusElicitationCard({ toolCallId: step.id })}
        className="shrink-0 cursor-pointer rounded bg-brand-soft px-1.5 py-0.5 text-xs font-medium text-brand hover:bg-brand-soft/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        去回答
      </button>
    ) : null;

  const rowContent = (
    <>
      <StepIcon step={step} />
      <span
        className={cn(
          "shrink-0 text-xs",
          isSubagentStep
            ? "font-medium text-brand"
            : isHighSignal
              ? "font-medium text-foreground/90"
              : "font-medium text-muted-foreground",
        )}
      >
        {categoryLabel}
      </span>
      {subagentLabel && (
        <Badge
          size="sm"
          variant="secondary"
          data-testid={`subagent-label-${step.id}`}
          className="h-4.5 max-w-28 shrink-0 truncate px-1.5 font-mono text-xs"
          title={subagentLabel}
        >
          {subagentLabel}
        </Badge>
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-xs",
          shape.kind !== "question" && shape.kind !== "subagent" && "font-mono",
          step.status === "error"
            ? "text-[var(--status-danger-text)]"
            : isHighSignal
              ? "text-foreground/90"
              : "text-muted-foreground",
        )}
        title={shape.kind === "subagent" && shape.prompt ? shape.prompt : displayTitle}
      >
        {displayTitle}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        {isSubagentStep && subagentChildCount > 0 && (
          <span
            data-testid={`subagent-step-count-${step.id}`}
            className="shrink-0 font-mono text-muted-foreground/85 tabular-nums"
          >
            {subagentChildCount} 步
          </span>
        )}
        {shape.kind === "patch" && (shape.additions > 0 || shape.deletions > 0) && (
          <span className="font-mono tabular-nums">
            {shape.additions > 0 && (
              <span className="text-[var(--status-success-text)]">+{shape.additions}</span>
            )}
            {shape.additions > 0 && shape.deletions > 0 ? " " : null}
            {shape.deletions > 0 && (
              <span className="text-[var(--status-danger-text)]">
                {DIFF_MINUS_SIGN}
                {shape.deletions}
              </span>
            )}
          </span>
        )}
        {shape.kind === "command" && shape.exitCode !== null && step.status !== "running" && (
          <Badge
            size="sm"
            variant={shape.exitCode === 0 ? "success" : "error"}
            className="h-4.5 px-1.5 font-mono text-xs tabular-nums"
          >
            exit {shape.exitCode}
          </Badge>
        )}
        {step.status === "running" && !questionFocusBtn && (
          <span className="text-[var(--status-info-text)]">进行中</span>
        )}
        {step.status === "error" && shape.kind !== "command" && (
          <span className="text-[var(--status-danger-text)]">失败</span>
        )}
        {step.status === "done" && !durationLabel && step.kind === "tool" && shape.kind !== "command" && (
          <Check aria-hidden="true" className="size-3 text-[var(--status-success-text)]" />
        )}
        {durationLabel && <span className="font-mono text-muted-foreground/80 tabular-nums">{durationLabel}</span>}
        {hasDetail && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/65 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        )}
      </span>
    </>
  );

  return (
    <div className="min-w-0">
      {!hasDetail ? (
        <div data-testid={`execution-step-${step.id}`} className="min-w-0">
          <div
            className={cn(
              "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs",
              step.status === "error" && "bg-[var(--status-danger-soft)]",
            )}
          >
            {rowContent}
            {questionFocusBtn}
          </div>
        </div>
      ) : (
        <Collapsible
          open={open}
          onOpenChange={onToggle}
          data-testid={`execution-step-${step.id}`}
          className="min-w-0"
        >
          <div className="flex min-w-0 items-center gap-1">
            <CollapsibleTrigger
              render={
                <button
                  type="button"
                  data-testid={`execution-step-toggle-${step.id}`}
                  className={cn(
                    "flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    isSubagentStep && "h-7",
                    step.status === "error" && "bg-[var(--status-danger-soft)] hover:bg-[var(--status-danger-soft)]/90",
                  )}
                />
              }
            >
              {rowContent}
            </CollapsibleTrigger>
            {questionFocusBtn}
          </div>

          <QuietCollapsiblePanel>
            <div
              data-testid={`execution-step-detail-${step.id}`}
              className="ms-3 me-1 mt-1 mb-1.5 min-w-0 overflow-hidden rounded-lg border border-border/75 bg-[var(--surface-paper)]"
            >
              {shape.kind === "command" ? (
                <div className="divide-y divide-border/75">
                  <div className="flex items-center justify-between gap-2 px-3 py-2 font-mono text-xs">
                    <span className="min-w-0 flex-1 truncate text-foreground" title={shape.command}>
                      $ {shape.command}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <CopyIconButton text={shape.command} label="复制命令" />
                      {shape.exitCode !== null && (
                        <span
                          className={cn(
                            "shrink-0 text-xs tabular-nums",
                            shape.exitCode === 0
                              ? "text-[var(--status-success-text)]"
                              : "text-[var(--status-danger-text)]",
                          )}
                        >
                          exit {shape.exitCode}
                        </span>
                      )}
                    </div>
                  </div>
                  {step.output?.trim() && (
                    <div className="p-3">
                      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {shape.truncated && !showFullOutput
                            ? `最近 5 / ${shape.totalOutputLines} 行`
                            : `${shape.totalOutputLines} 行`}
                        </span>
                        <div className="flex items-center gap-2">
                          {shape.truncated && !showFullOutput && (
                            <Button
                              type="button"
                              size="xs"
                              variant="link"
                              onClick={() => setShowFullOutput(true)}
                              className="h-auto p-0 text-xs text-brand"
                            >
                              展开全部
                            </Button>
                          )}
                          <CopyIconButton text={step.output.trim()} label="复制输出" />
                        </div>
                      </div>
                      <pre className="max-h-56 overflow-auto font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
                        {showFullOutput || !shape.truncated ? step.output.trim() : shape.tailLines.join("\n")}
                      </pre>
                    </div>
                  )}
                </div>
              ) : shape.kind === "patch" ? (() => {
                const patchDelta = formatDiffStatsDelta(shape.additions, shape.deletions);
                return (
                <div className="divide-y divide-border/75">
                  <div
                    data-testid="tool-patch-diff-header"
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {shape.filePath ? (
                        <button
                          type="button"
                          onClick={() => openFileInPanel(shape.filePath)}
                          className="console-link min-w-0 truncate font-mono"
                          title={`${shape.filePath} · ${filePanelTitle}`}
                        >
                          {shape.filePath}
                        </button>
                      ) : (
                        <span className="font-mono text-muted-foreground">补丁改动</span>
                      )}
                      <span
                        data-testid="tool-patch-diff-direction"
                        title={TOOL_PATCH_COMPARISON.ariaLabel}
                        className="shrink-0 rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 font-sans text-xs text-muted-foreground"
                      >
                        {TOOL_PATCH_COMPARISON.compactLabel}
                      </span>
                    </div>
                    <span
                      className="shrink-0 font-mono text-xs tabular-nums"
                      aria-label={patchDelta.ariaLabel}
                    >
                      <span className="text-[var(--status-success-text)]">{patchDelta.additionsLabel}</span>{" "}
                      <span className="text-[var(--status-danger-text)]">{patchDelta.deletionsLabel}</span>
                    </span>
                  </div>
                  {shape.diffLines.length > 0 && (
                    <div className="max-h-60 overflow-auto font-mono text-xs leading-relaxed">
                      {shape.diffLines.map((line, i) => (
                        <div
                          key={i}
                          className={cn(
                            "px-3 whitespace-pre-wrap [overflow-wrap:anywhere]",
                            line.kind === "add"
                              ? "bg-[var(--status-success-soft)] text-[var(--status-success-text)]"
                              : line.kind === "del"
                                ? "bg-[var(--status-danger-soft)] text-[var(--status-danger-text)]"
                                : line.kind === "hunk"
                                  ? "bg-[var(--surface-sunken)] text-muted-foreground"
                                  : "text-foreground",
                          )}
                        >
                          {line.text || " "}
                        </div>
                      ))}
                      {shape.truncated && (
                        <div className="border-t border-border px-3 py-1 text-xs text-muted-foreground">
                          <button
                            type="button"
                            onClick={() => openFileInPanel(shape.filePath)}
                            className="console-link font-sans text-xs"
                          >
                            查看完整 Diff
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                );
              })() : shape.kind === "write" ? (
                <div className="divide-y divide-border/75">
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    {shape.filePath ? (
                      <button
                        type="button"
                        onClick={() => openFileInPanel(shape.filePath)}
                        className="console-link min-w-0 truncate font-mono"
                        title={filePanelTitle}
                      >
                        {shape.filePath}
                      </button>
                    ) : (
                      <span className="font-mono text-muted-foreground">写入文件</span>
                    )}
                    {shape.lineCount !== undefined && (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                        {shape.lineCount} 行
                      </span>
                    )}
                  </div>
                  {(shape.preview || step.output?.trim()) && (
                    <pre className="max-h-48 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
                      {shape.preview || step.output?.trim()}
                    </pre>
                  )}
                </div>
              ) : shape.kind === "question" ? (
                <div className="divide-y divide-border/75 text-xs">
                  {shape.questions.length > 0 && (
                    <div className="flex flex-col gap-2 p-3">
                      {shape.questions.map((q, idx) => (
                        <div key={idx} className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                            {q.header && (
                              <Badge size="sm" variant="secondary">
                                {q.header}
                              </Badge>
                            )}
                            <span>
                              {shape.questions.length > 1 ? `${idx + 1}. ` : ""}
                              {q.question}
                            </span>
                            {q.multiSelect && (
                              <span className="text-xs font-normal text-muted-foreground">（多选）</span>
                            )}
                          </div>
                          {q.options && q.options.length > 0 && (
                            <ul className="ms-4 flex flex-col gap-0.5 text-muted-foreground">
                              {q.options.map((opt, oi) => (
                                <li key={oi} className="list-disc">
                                  <span>{opt.label}</span>
                                  {opt.recommended && (
                                    <Badge size="sm" variant="brand" className="ms-1.5">
                                      推荐
                                    </Badge>
                                  )}
                                  {opt.description && (
                                    <span className="text-muted-foreground/80"> — {opt.description}</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {shape.answerSummary && (
                    <div className="bg-[var(--surface-sunken)] p-3">
                      <div className="mb-1 text-xs font-medium text-muted-foreground">回答摘要</div>
                      <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                        {shape.answerSummary}
                      </div>
                    </div>
                  )}
                </div>
              ) : shape.kind === "subagent" ? (
                <div className="divide-y divide-border/75 text-xs" data-testid={`subagent-panel-${step.id}`}>
                  {shape.prompt && (
                    <div className="px-3 py-2">
                      <div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                        <span>任务指令</span>
                        {shape.agentLabel && (
                          <span className="font-mono text-xs text-foreground/80">{shape.agentLabel}</span>
                        )}
                      </div>
                      <p
                        className="line-clamp-2 break-words leading-relaxed text-foreground"
                        title={shape.prompt}
                      >
                        {shape.prompt}
                      </p>
                    </div>
                  )}
                  {shape.agentStatuses && shape.agentStatuses.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
                      {shape.agentStatuses.map((entry) => (
                        <Badge
                          key={`${entry.id}:${entry.status}`}
                          size="sm"
                          variant={
                            /fail|error/i.test(entry.status)
                              ? "error"
                              : /complete|done|succeed/i.test(entry.status)
                                ? "success"
                                : "secondary"
                          }
                          className="max-w-full truncate font-mono text-xs"
                        >
                          {entry.id.slice(0, 12)}: {entry.status}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {subagentNestedNodes.length > 0 && (
                    <div
                      data-testid={`subagent-children-${step.id}`}
                      className="ms-2.5 my-1.5 flex flex-col gap-0.5 border-s-[1.5px] border-border-strong/60 ps-4 pe-2"
                    >
                      {subagentNestedNodes.map((childNode) =>
                        childNode.kind === "explore_group" ? (
                          <ExploreGroupRow
                            key={childNode.id}
                            node={childNode}
                            open={openStepIds?.has(childNode.id) ?? false}
                            onToggle={() => onToggleStepId?.(childNode.id)}
                            openStepIds={openStepIds ?? new Set()}
                            onToggleStepId={(id) => onToggleStepId?.(id)}
                          />
                        ) : childNode.kind === "tool" ? (
                          <StepRow
                            key={childNode.step.id}
                            step={childNode.step}
                            open={openStepIds?.has(childNode.step.id) ?? false}
                            onToggle={() => onToggleStepId?.(childNode.step.id)}
                          />
                        ) : null,
                      )}
                    </div>
                  )}
                  {shape.resultPreview && (
                    <div className="bg-[var(--surface-sunken)] px-3 py-2">
                      <div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                        <span>返回摘要</span>
                        <CopyIconButton text={shape.resultPreview} label="复制子代理结果" />
                      </div>
                      <pre className="max-h-44 overflow-auto font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
                        {shape.resultPreview}
                      </pre>
                    </div>
                  )}
                </div>
              ) : shape.kind === "plan" ? (
                <div className="flex flex-col gap-1 p-3 text-xs">
                  {shape.items.map((item, idx) => (
                    <div key={idx} className="flex items-start gap-2">
                      <span className="mt-0.5 shrink-0 font-mono text-xs text-muted-foreground">
                        {item.status === "done"
                          ? "✓"
                          : item.status === "in_progress"
                            ? "▸"
                            : item.status === "cancelled"
                              ? "–"
                              : "○"}
                      </span>
                      <span
                        className={
                          item.status === "done"
                            ? "text-muted-foreground line-through"
                            : item.status === "in_progress"
                              ? "font-medium text-foreground"
                              : "text-foreground"
                        }
                      >
                        {item.label}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-border/75">
                  {step.detail?.trim() && (
                    <div className="p-3">
                      <div className="mb-1 flex items-center justify-between text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <span>输入</span>
                          {step.inputTruncated && (
                            <Badge variant="outline" size="sm" className="normal-case font-normal">
                              已截断
                            </Badge>
                          )}
                        </span>
                        {step.filesTouched?.[0] && (
                          <button
                            type="button"
                            onClick={() => openFileInPanel(step.filesTouched![0])}
                            className="console-link font-mono normal-case"
                          >
                            查看文件
                          </button>
                        )}
                      </div>
                      <pre className="max-h-44 overflow-auto font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
                        {step.detail.trim()}
                      </pre>
                    </div>
                  )}
                  {step.output?.trim() && (
                    <div className="p-3">
                      <div className="mb-1 flex items-center justify-between text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <span>输出</span>
                          {step.outputTruncated && (
                            <Badge variant="outline" size="sm" className="normal-case font-normal">
                              已截断
                            </Badge>
                          )}
                        </span>
                        <CopyIconButton text={step.output.trim()} label="复制输出" />
                      </div>
                      <pre className="max-h-56 overflow-auto font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
                        {step.output.trim()}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          </QuietCollapsiblePanel>
        </Collapsible>
      )}

      {hasChildren && !isSubagentStep && (
        <div className="ms-2.5 mt-0.5 flex flex-col gap-0.5 border-s-[1.5px] border-border-strong/60 ps-4">
          {nestedChildren!.map((child) => (
            <StepRow
              key={child.id}
              step={child}
              open={openStepIds?.has(child.id) ?? false}
              onToggle={() => onToggleStepId?.(child.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function SubagentGroupRow({
  node,
  open,
  onToggle,
  openStepIds,
  onToggleStepId,
}: {
  node: Extract<ProcessTimelineNode, { kind: "subagent_group" }>;
  open: boolean;
  onToggle: () => void;
  openStepIds: ReadonlySet<string>;
  onToggleStepId: (id: string) => void;
}) {
  const summaryLabel = buildSubagentGroupLabel(node);
  const durationLabel = formatDurationMs(node.durationMs);

  return (
    <Collapsible
      open={open}
      onOpenChange={onToggle}
      data-testid={`execution-subagent-group-${node.id}`}
      className="min-w-0"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-testid={`execution-subagent-group-toggle-${node.id}`}
            className={cn(
              "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              node.status === "error" && "bg-[var(--status-danger-soft)]",
            )}
          />
        }
      >
        {node.status === "running" ? (
          <Spinner className="size-3 shrink-0 text-[var(--status-info-text)]" />
        ) : node.status === "error" ? (
          <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-[var(--status-danger-text)]" />
        ) : (
          <Bot aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90" title={summaryLabel}>
          {summaryLabel}
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground/85 tabular-nums">
          {durationLabel && <span className="font-mono">{durationLabel}</span>}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <QuietCollapsiblePanel>
        <div
          data-testid={`execution-subagent-group-panel-${node.id}`}
          className="ms-2.5 mt-1 mb-1 flex flex-col gap-0.5 border-s-[1.5px] border-border-strong/60 ps-4"
        >
          {node.entries.map((entry) => (
            <StepRow
              key={entry.step.id}
              step={entry.step}
              open={openStepIds.has(entry.step.id)}
              onToggle={() => onToggleStepId(entry.step.id)}
              nestedChildren={entry.children}
              openStepIds={openStepIds}
              onToggleStepId={onToggleStepId}
            />
          ))}
        </div>
      </QuietCollapsiblePanel>
    </Collapsible>
  );
}

export function ExploreGroupRow({
  node,
  open,
  onToggle,
  openStepIds,
  onToggleStepId,
}: {
  node: Extract<ProcessTimelineNode, { kind: "explore_group" }>;
  open: boolean;
  onToggle: () => void;
  openStepIds: ReadonlySet<string>;
  onToggleStepId: (id: string) => void;
}) {
  const summaryLabel = buildExploreGroupLabel(node);
  const runningStep = node.steps.find((s) => s.status === "running");
  const durationLabel = formatDurationMs(node.durationMs);

  return (
    <Collapsible
      open={open}
      onOpenChange={onToggle}
      data-testid={`execution-explore-group-${node.id}`}
      className="min-w-0"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {node.status === "running" ? (
          <Spinner className="size-3 shrink-0 text-[var(--status-info-text)]" />
        ) : (
          <Layers aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
        )}
        <span className="shrink-0 font-medium text-muted-foreground">{summaryLabel}</span>
        {runningStep && (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground/80">
            {runningStep.title}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground/85 tabular-nums">
          {durationLabel && <span className="font-mono">{durationLabel}</span>}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <QuietCollapsiblePanel>
        <div className="ms-2.5 mt-1 mb-1 flex flex-col gap-0.5 border-s-[1.5px] border-border-strong/50 ps-4">
          {node.items.map((item) =>
            item.kind === "thinking" ? (
              <ThinkingBlock
                key={item.id}
                node={{
                  kind: "thinking",
                  id: item.id,
                  text: item.text,
                  status: "done",
                  durationMs: item.durationMs,
                  startedAt: item.startedAt,
                }}
                open={openStepIds.has(item.id)}
                onToggle={() => onToggleStepId(item.id)}
              />
            ) : (
              <StepRow
                key={item.step.id}
                step={item.step}
                open={openStepIds.has(item.step.id)}
                onToggle={() => onToggleStepId(item.step.id)}
              />
            ),
          )}
        </div>
      </QuietCollapsiblePanel>
    </Collapsible>
  );
}

export function QuestionStepCard({
  callId,
  title,
  step,
  answerSummary,
  durationMs,
  open: controlledOpen,
  onOpenChange,
  loading = false,
  onExpandRequest,
}: {
  callId: string;
  title: string;
  step?: ExecutionStepItem;
  answerSummary?: string;
  durationMs?: number;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  loading?: boolean;
  onExpandRequest?: () => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const shape = useMemo(() => (step ? inferToolShape(step) : null), [step]);
  const effectiveAnswer = (
    (shape?.kind === "question" ? shape.answerSummary : undefined) ??
    answerSummary ??
    step?.output
  )?.trim();
  const effectiveDuration = formatDurationMs(step?.durationMs ?? durationMs);
  const hasExpandableDetail = Boolean(
    (shape?.kind === "question" && (shape.questions.length > 0 || shape.answerSummary)) ||
      effectiveAnswer ||
      onExpandRequest ||
      loading,
  );
  const compactAnswer = effectiveAnswer ? collapseOneLine(effectiveAnswer, 140) : "";

  const handleToggle = () => {
    if (!hasExpandableDetail) return;
    const next = !open;
    if (controlledOpen !== undefined) {
      onOpenChange?.(next);
    } else {
      setInternalOpen(next);
    }
    if (next && !step) {
      onExpandRequest?.();
    }
  };

  return (
    <div
      data-testid={`execution-question-${callId}`}
      className="my-2 min-w-0 rounded-xl border border-border/75 bg-[var(--surface-sunken)] text-xs"
    >
      <button
        type="button"
        data-testid={`execution-question-toggle-${callId}`}
        aria-expanded={hasExpandableDetail ? open : undefined}
        onClick={handleToggle}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          hasExpandableDetail ? "cursor-pointer hover:bg-accent" : "cursor-default",
        )}
      >
        <HelpCircle aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
        <span className="shrink-0 font-medium text-muted-foreground">提问</span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
        <span className="ms-auto flex shrink-0 items-center gap-2 text-muted-foreground/85 tabular-nums">
          {effectiveDuration && <span className="font-mono">{effectiveDuration}</span>}
          {hasExpandableDetail && (
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
          )}
        </span>
      </button>

      {!open && compactAnswer && (
        <div
          data-testid={`execution-question-answer-preview-${callId}`}
          className="border-t border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground"
        >
          <span className="text-muted-foreground/80">已回答：</span>
          <span className="text-foreground/90">{compactAnswer}</span>
        </div>
      )}

      {open && (
        <div
          data-testid={`execution-question-detail-${callId}`}
          className="divide-y divide-border/70 border-t border-border/70"
        >
          {loading && !step && (
            <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>加载提问详情…</span>
            </div>
          )}
          {shape?.kind === "question" && shape.questions.length > 0 && (
            <div className="flex flex-col gap-2 px-3 py-2.5">
              {shape.questions.map((q, idx) => (
                <div key={idx} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    {q.header && (
                      <Badge size="sm" variant="secondary">
                        {q.header}
                      </Badge>
                    )}
                    <span>
                      {shape.questions.length > 1 ? `${idx + 1}. ` : ""}
                      {q.question}
                    </span>
                    {q.multiSelect && (
                      <span className="text-xs font-normal text-muted-foreground">（多选）</span>
                    )}
                  </div>
                  {q.options && q.options.length > 0 && (
                    <ul className="ms-4 flex flex-col gap-0.5 text-muted-foreground">
                      {q.options.map((opt, oi) => (
                        <li key={oi} className="list-disc">
                          <span>{opt.label}</span>
                          {opt.recommended && (
                            <Badge size="sm" variant="brand" className="ms-1.5">
                              推荐
                            </Badge>
                          )}
                          {opt.description && (
                            <span className="text-muted-foreground/80"> — {opt.description}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
          {effectiveAnswer && (
            <div className="bg-[var(--surface-paper)]/60 px-3 py-2.5">
              <div className="mb-1 text-xs font-medium text-muted-foreground">回答摘要</div>
              <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                {effectiveAnswer}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
