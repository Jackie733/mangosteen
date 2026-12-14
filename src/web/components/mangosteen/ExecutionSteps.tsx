import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FilePenLine,
  FileText,
  Globe,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  RunToolCategory,
  RunTraceEvent,
  TaskMessageStepSummary,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { inferToolShape } from "../../lib/toolShape.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Spinner } from "../ui/spinner.tsx";

export interface ExecutionStepItem {
  id: string;
  kind: "thinking" | "tool";
  category?: RunToolCategory;
  toolName?: string;
  title: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  detail?: string;
  output?: string;
  exitCode?: number | null;
  filesTouched?: string[];
  startedAt?: number;
}

const COMPACT_VISIBLE_STEPS = 5;
const COMPACT_STEP_THRESHOLD = 6;

export function buildStepSummaryLine(summary: TaskMessageStepSummary): string {
  const parts: string[] = [];
  if (summary.thinkingMs && summary.thinkingMs > 0) {
    parts.push(`思考 ${Math.max(1, Math.round(summary.thinkingMs / 1000))}s`);
  }
  if (summary.readFiles > 0) {
    parts.push(`读取 ${summary.readFiles} 个文件`);
  }
  if (summary.editedFiles.length > 0) {
    parts.push(
      summary.editedFiles.length <= 2
        ? `编辑 ${summary.editedFiles.join("、")}`
        : `编辑 ${summary.editedFiles.length} 个文件`,
    );
  }
  if (summary.commandsRun > 0) {
    parts.push(
      summary.commandsFailed > 0
        ? `运行 ${summary.commandsRun} 条命令 (${summary.commandsFailed} 失败)`
        : `运行 ${summary.commandsRun} 条命令 ✓`,
    );
  }
  if (parts.length === 0 && summary.totalTools > 0) {
    parts.push(`执行 ${summary.totalTools} 个步骤`);
  }
  return parts.join(" · ");
}

export function getStepCategoryLabel(step: ExecutionStepItem): string {
  if (step.kind === "thinking") return "思考";
  switch (step.category) {
    case "read":
      return "读取";
    case "search":
      return "搜索";
    case "write":
      return "编辑";
    case "bash":
      return "命令";
    case "mgs_cli":
      return "工作台";
    case "web":
      return "联网";
    case "mcp":
      return "MCP";
    case "subagent":
      return "子代理";
    default:
      return "工具";
  }
}

function collapseOneLine(text: string, maxLen = 140): string {
  const firstNonEmpty =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const compact = firstNonEmpty.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function cleanToolTitle(
  category: RunToolCategory,
  summary: string | undefined,
  filesTouched: string[] | undefined,
  toolName: string,
): string {
  const raw = (summary && summary.trim()) || (filesTouched && filesTouched.length > 0 ? filesTouched.join(", ") : "") || toolName;
  const compact = collapseOneLine(raw, 160);
  const label = getStepCategoryLabel({ id: "", kind: "tool", category, title: "", status: "done" });
  if (compact.startsWith(`${label} `) && compact.length > label.length + 1) {
    return compact.slice(label.length + 1).trim();
  }
  return compact || toolName;
}

function formatDurationMs(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function extractExecutionSteps(
  events: readonly RunTraceEvent[],
  liveThinking?: string,
): ExecutionStepItem[] {
  const list: ExecutionStepItem[] = [];
  const byCallId = new Map<string, number>();
  let lastFlushedThinking = "";
  let flushedThinkingCount = 0;

  for (const ev of events) {
    if (ev.type === "thinking") {
      const trimmed = ev.text.trim();
      if (!trimmed) continue;
      flushedThinkingCount += 1;
      lastFlushedThinking = trimmed;
      list.push({
        id: `thinking-${ev.seq}`,
        kind: "thinking",
        title: collapseOneLine(trimmed, 120) || "思考过程",
        status: "done",
        detail: trimmed,
      });
    } else if (ev.type === "tool.start") {
      const idx = byCallId.get(ev.callId);
      const item: ExecutionStepItem = {
        id: ev.callId,
        kind: "tool",
        category: ev.category,
        toolName: ev.toolName,
        title: cleanToolTitle(ev.category, ev.summary, ev.filesTouched, ev.toolName),
        status: "running",
        detail: ev.inputText,
        filesTouched: ev.filesTouched,
        startedAt: ev.ts,
      };
      if (idx !== undefined) {
        list[idx] = { ...list[idx]!, ...item };
      } else {
        byCallId.set(ev.callId, list.length);
        list.push(item);
      }
    } else if (ev.type === "tool.end") {
      const idx = byCallId.get(ev.callId);
      if (idx !== undefined && list[idx]) {
        const prev = list[idx]!;
        const computedDuration =
          ev.durationMs ?? (prev.startedAt !== undefined ? Math.max(0, ev.ts - prev.startedAt) : undefined);
        const files = ev.filesTouched && ev.filesTouched.length > 0 ? ev.filesTouched : prev.filesTouched;
        list[idx] = {
          ...prev,
          category: ev.category || prev.category,
          title:
            ev.summary && ev.summary.trim()
              ? cleanToolTitle(ev.category || prev.category || "other", ev.summary, files, ev.toolName || prev.toolName || "tool")
              : prev.title,
          status: ev.isError ? "error" : "done",
          durationMs: computedDuration,
          output: ev.output,
          exitCode: ev.exitCode,
          filesTouched: files,
        };
      } else {
        byCallId.set(ev.callId, list.length);
        list.push({
          id: ev.callId,
          kind: "tool",
          category: ev.category,
          toolName: ev.toolName,
          title: cleanToolTitle(ev.category, ev.summary, ev.filesTouched, ev.toolName),
          status: ev.isError ? "error" : "done",
          durationMs: ev.durationMs,
          output: ev.output,
          exitCode: ev.exitCode,
          filesTouched: ev.filesTouched,
        });
      }
    }
  }

  const trimmedLiveThinking = liveThinking?.trim() ?? "";
  if (trimmedLiveThinking) {
    let trailing = "";
    if (flushedThinkingCount === 0) {
      trailing = trimmedLiveThinking;
    } else if (lastFlushedThinking) {
      const anchor = lastFlushedThinking.slice(-Math.min(80, lastFlushedThinking.length));
      const anchorIdx = trimmedLiveThinking.lastIndexOf(anchor);
      if (anchorIdx >= 0) {
        trailing = trimmedLiveThinking.slice(anchorIdx + anchor.length).trim();
      }
    }
    if (trailing) {
      list.push({
        id: "live-thinking",
        kind: "thinking",
        title: collapseOneLine(trailing, 120) || "思考中...",
        status: "running",
        detail: trailing,
      });
    }
  }

  return list;
}

function StepIcon({ step }: { step: ExecutionStepItem }) {
  if (step.status === "running") {
    return <Spinner className="size-3 shrink-0 text-info" />;
  }
  if (step.status === "error") {
    return <XCircle className="size-3.5 shrink-0 text-destructive" />;
  }
  if (step.kind === "thinking") {
    return <Sparkles className="size-3.5 shrink-0 text-violet-500/80 dark:text-violet-400/80" />;
  }
  switch (step.category) {
    case "read":
      return <FileText className="size-3.5 shrink-0 text-muted-foreground" />;
    case "search":
      return <Search className="size-3.5 shrink-0 text-muted-foreground" />;
    case "write":
      return <FilePenLine className="size-3.5 shrink-0 text-emerald-600/85 dark:text-emerald-400/85" />;
    case "bash":
    case "mgs_cli":
      return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
    case "web":
      return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
    default:
      return <Wrench className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

function StepRow({
  step,
  open,
  onToggle,
}: {
  step: ExecutionStepItem;
  open: boolean;
  onToggle: () => void;
}) {
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const [showFullOutput, setShowFullOutput] = useState(false);
  const shape = useMemo(() => inferToolShape(step), [step]);
  const hasDetail = Boolean(
    step.detail?.trim() ||
      step.output?.trim() ||
      shape.kind === "patch" ||
      shape.kind === "plan" ||
      (shape.kind === "write" && (shape.filePath || shape.preview)),
  );
  const categoryLabel = getStepCategoryLabel(step);
  const durationLabel = formatDurationMs(step.durationMs);

  const rowContent = (
    <>
      <StepIcon step={step} />
      <span className="shrink-0 rounded bg-muted/90 px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-muted-foreground">
        {categoryLabel}
      </span>
      <span
        className={`min-w-0 flex-1 truncate ${
          step.kind === "thinking" ? "text-[12px] text-muted-foreground" : "font-mono text-[11.5px] text-foreground/85"
        } ${step.status === "error" ? "text-destructive" : ""}`}
        title={step.title}
      >
        {step.title}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground/80">
        {shape.kind === "patch" && (shape.additions > 0 || shape.deletions > 0) && (
          <span className="font-mono text-[10.5px] tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">+{shape.additions}</span>{" "}
            <span className="text-destructive">-{shape.deletions}</span>
          </span>
        )}
        {shape.kind === "command" && shape.exitCode !== null && step.status !== "running" && (
          <span
            className={`rounded px-1 py-0.5 font-mono text-[10px] leading-none tabular-nums ${
              shape.exitCode === 0
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive"
            }`}
          >
            exit {shape.exitCode}
          </span>
        )}
        {step.status === "running" && <span className="text-info">进行中</span>}
        {step.status === "error" && shape.kind !== "command" && <span className="text-destructive">失败</span>}
        {step.status === "done" && !durationLabel && step.kind === "tool" && shape.kind !== "command" && (
          <Check className="size-3 text-emerald-600/80 dark:text-emerald-400/80" />
        )}
        {durationLabel && <span className="font-mono tabular-nums">{durationLabel}</span>}
        {hasDetail &&
          (open ? (
            <ChevronDown className="size-3 text-muted-foreground/80" />
          ) : (
            <ChevronRight className="size-3 text-muted-foreground/80" />
          ))}
      </span>
    </>
  );

  return (
    <div data-testid={`execution-step-${step.id}`} className="min-w-0">
      {hasDetail ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          data-testid={`execution-step-toggle-${step.id}`}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-background/80"
        >
          {rowContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs">
          {rowContent}
        </div>
      )}

      {open && hasDetail && (
        <div
          data-testid={`execution-step-detail-${step.id}`}
          className="mx-2 mt-1 mb-1.5 min-w-0 overflow-hidden rounded-lg border border-border/60 bg-background/85"
        >
          {step.kind === "thinking" ? (
            <div className="max-h-56 overflow-auto p-2.5 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
              {step.detail}
            </div>
          ) : shape.kind === "command" ? (
            <div className="divide-y divide-border/50">
              <div className="flex items-center justify-between gap-2 bg-muted/35 px-2.5 py-1.5 font-mono text-[11px]">
                <span className="min-w-0 flex-1 truncate text-foreground/90" title={shape.command}>
                  $ {shape.command}
                </span>
                {shape.exitCode !== null && (
                  <span
                    className={`shrink-0 text-[10.5px] tabular-nums ${
                      shape.exitCode === 0 ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                    }`}
                  >
                    exit {shape.exitCode}
                  </span>
                )}
              </div>
              {step.output?.trim() && (
                <div className="p-2.5">
                  {shape.truncated && !showFullOutput && (
                    <div className="mb-1 flex items-center justify-between text-[10.5px] text-muted-foreground">
                      <span>尾部 5 行（共 {shape.totalOutputLines} 行）</span>
                      <button
                        type="button"
                        onClick={() => setShowFullOutput(true)}
                        className="cursor-pointer text-info hover:underline"
                      >
                        展开全部输出
                      </button>
                    </div>
                  )}
                  <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                    {showFullOutput || !shape.truncated ? step.output.trim() : shape.tailLines.join("\n")}
                  </pre>
                </div>
              )}
            </div>
          ) : shape.kind === "patch" ? (
            <div className="divide-y divide-border/50">
              <div className="flex items-center justify-between gap-2 bg-muted/35 px-2.5 py-1.5 text-[11px]">
                {shape.filePath ? (
                  <button
                    type="button"
                    onClick={() => showRightPanelTab("diff")}
                    className="min-w-0 truncate cursor-pointer font-mono text-foreground/90 hover:text-info hover:underline"
                    title="在右侧 Diff 面板查看"
                  >
                    {shape.filePath}
                  </button>
                ) : (
                  <span className="font-mono text-muted-foreground">补丁改动</span>
                )}
                <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                  <span className="text-emerald-600 dark:text-emerald-400">+{shape.additions}</span>{" "}
                  <span className="text-destructive">-{shape.deletions}</span>
                </span>
              </div>
              {shape.diffLines.length > 0 && (
                <div className="max-h-60 overflow-auto font-mono text-[11px] leading-relaxed">
                  {shape.diffLines.map((line, i) => (
                    <div
                      key={i}
                      className={`px-2.5 whitespace-pre-wrap break-all ${
                        line.kind === "add"
                          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                          : line.kind === "del"
                            ? "bg-destructive/10 text-destructive"
                            : line.kind === "hunk"
                              ? "bg-muted/50 text-muted-foreground"
                              : "text-foreground/75"
                      }`}
                    >
                      {line.text || " "}
                    </div>
                  ))}
                  {shape.truncated && (
                    <div className="px-2.5 py-1 text-[10.5px] text-muted-foreground">
                      …已截断，点击上方文件名查看完整 Diff
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : shape.kind === "write" ? (
            <div className="divide-y divide-border/50">
              <div className="flex items-center justify-between gap-2 bg-muted/35 px-2.5 py-1.5 text-[11px]">
                {shape.filePath ? (
                  <button
                    type="button"
                    onClick={() => showRightPanelTab("diff")}
                    className="min-w-0 truncate cursor-pointer font-mono text-foreground/90 hover:text-info hover:underline"
                    title="在右侧 Diff 面板查看"
                  >
                    {shape.filePath}
                  </button>
                ) : (
                  <span className="font-mono text-muted-foreground">写入文件</span>
                )}
                {shape.lineCount !== undefined && (
                  <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                    {shape.lineCount} 行
                  </span>
                )}
              </div>
              {(shape.preview || step.output?.trim()) && (
                <pre className="max-h-48 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                  {shape.preview || step.output?.trim()}
                </pre>
              )}
            </div>
          ) : shape.kind === "plan" ? (
            <div className="flex flex-col gap-1 p-2.5 text-xs">
              {shape.items.map((item, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0 font-mono text-[11px] text-muted-foreground">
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
                          : "text-foreground/85"
                    }
                  >
                    {item.label}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="divide-y divide-border/50">
              {step.detail?.trim() && (
                <div className="p-2.5">
                  <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground/75">
                    输入
                  </div>
                  <pre className="max-h-44 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                    {step.detail.trim()}
                  </pre>
                </div>
              )}
              {step.output?.trim() && (
                <div className="p-2.5">
                  <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground/75">
                    输出
                  </div>
                  <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                    {step.output.trim()}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ExecutionSteps({
  projectId,
  taskId,
  runId,
  summary,
  live = false,
  liveThinking,
  defaultExpanded,
}: {
  projectId: string | null;
  taskId: string;
  runId?: string;
  summary?: TaskMessageStepSummary;
  live?: boolean;
  liveThinking?: string;
  defaultExpanded?: boolean;
}) {
  const storeEvents = useStreamStore((s) => (runId ? s.tracesByRun[runId] : undefined));
  const mergeRunTraces = useStreamStore((s) => s.mergeRunTraces);

  const [expanded, setExpanded] = useState(() => defaultExpanded ?? live);
  const [showAll, setShowAll] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [fetchedEvents, setFetchedEvents] = useState<RunTraceEvent[] | null>(null);

  const hasStoreEvents = Boolean(storeEvents && storeEvents.length > 0);

  // Hydrate live run trace on mount if page refreshed mid-run.
  useEffect(() => {
    if (!live || !runId || hasStoreEvents) return;
    let cancelled = false;
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (!cancelled && res.events.length > 0) {
          mergeRunTraces(runId, res.events);
        }
      })
      .catch(() => {
        // Ignore transient fetch errors during live hydration.
      });
    return () => {
      cancelled = true;
    };
  }, [hasStoreEvents, live, mergeRunTraces, projectId, runId, taskId]);

  // Fetch persisted trace when expanded and not cached in store.
  useEffect(() => {
    if (live || !expanded || !runId || hasStoreEvents || fetchedEvents !== null) return;
    let cancelled = false;
    setLoading(true);
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (!cancelled) {
          setFetchedEvents(res.events);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedEvents([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, fetchedEvents, hasStoreEvents, live, projectId, runId, taskId]);

  const effectiveEvents = hasStoreEvents ? storeEvents! : (fetchedEvents ?? []);
  const steps = useMemo(
    () => extractExecutionSteps(effectiveEvents, live ? liveThinking : undefined),
    [effectiveEvents, live, liveThinking],
  );

  const summaryLabel = summary ? buildStepSummaryLine(summary) : "";
  if (!live && steps.length === 0 && !summaryLabel) {
    return null;
  }

  const runningCount = steps.filter((s) => s.status === "running").length;
  const errorCount = steps.filter((s) => s.status === "error").length;

  const headerText = live
    ? steps.length === 0
      ? "执行步骤 · 等待模型响应…"
      : runningCount > 0
        ? `执行步骤 · ${steps.length} 步（${runningCount} 进行中）`
        : `执行步骤 · 已完成 ${steps.length} 步`
    : summaryLabel
      ? `执行步骤 · ${summaryLabel}`
      : `执行步骤 · 共 ${steps.length} 步`;

  const hiddenCount = !showAll && steps.length > COMPACT_STEP_THRESHOLD ? steps.length - COMPACT_VISIBLE_STEPS : 0;
  const visibleSteps = hiddenCount > 0 ? steps.slice(-COMPACT_VISIBLE_STEPS) : steps;

  const toggleStep = (id: string) => {
    setOpenStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-testid={live ? "live-execution-steps" : "message-execution-steps"}
      className="mb-3 min-w-0 overflow-hidden rounded-xl border border-border/60 bg-muted/25"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-testid={live ? "live-execution-steps-trigger" : "message-execution-steps-trigger"}
            className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              {expanded ? (
                <ChevronDown className="size-3.5 shrink-0 opacity-75" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 opacity-75" />
              )}
              <span className="min-w-0 truncate font-medium text-foreground/85">{headerText}</span>
              {errorCount > 0 && (
                <span className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-[10.5px] font-medium text-destructive">
                  {errorCount} 失败
                </span>
              )}
            </span>
            <span className="shrink-0 text-[11px] text-muted-foreground/80">
              {expanded ? "收起" : "展开"}
            </span>
          </button>
        }
      />

      <CollapsiblePanel>
        <div className="min-w-0 border-t border-border/50 px-1.5 py-1.5">
          {loading ? (
            <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>加载执行步骤...</span>
            </div>
          ) : steps.length === 0 ? (
            live ? (
              <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
                <Spinner className="size-3 text-info" />
                <span>等待模型输出…</span>
              </div>
            ) : (
              <div className="px-2 py-1 text-xs text-muted-foreground">无更多步骤明细</div>
            )
          ) : (
            <div className="flex min-w-0 flex-col gap-0.5">
              {hiddenCount > 0 && (
                <button
                  type="button"
                  data-testid="execution-steps-show-all"
                  onClick={() => setShowAll(true)}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
                >
                  <ChevronRight className="size-3 shrink-0" />
                  <span>展开更早的 {hiddenCount} 个步骤（共 {steps.length} 步）</span>
                </button>
              )}
              {showAll && steps.length > COMPACT_STEP_THRESHOLD && (
                <button
                  type="button"
                  data-testid="execution-steps-show-recent"
                  onClick={() => setShowAll(false)}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
                >
                  <ChevronDown className="size-3 shrink-0" />
                  <span>仅显示最近 {COMPACT_VISIBLE_STEPS} 个步骤</span>
                </button>
              )}
              {visibleSteps.map((step) => (
                <StepRow
                  key={step.id}
                  step={step}
                  open={openStepIds.has(step.id)}
                  onToggle={() => toggleStep(step.id)}
                />
              ))}
            </div>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
