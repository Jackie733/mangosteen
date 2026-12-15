import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  Image as ImageIcon,
  Layers,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { isBriefPreToolCommentary } from "../../../core/reply_segments.ts";
import {
  GENERAL_WORKSPACE_ID,
  type RunToolCategory,
  type RunTraceEvent,
  type TaskMessageStepSummary,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { inferToolShape } from "../../lib/toolShape.ts";
import { cn } from "../../lib/utils.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useFileLinkHandler } from "./FileLinkContext.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";

export interface ExecutionStepItem {
  id: string;
  kind: "thinking" | "tool";
  category?: RunToolCategory;
  toolName?: string;
  parentCallId?: string;
  title: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  detail?: string;
  output?: string;
  exitCode?: number | null;
  filesTouched?: string[];
  startedAt?: number;
}

export type ProcessTimelineNode =
  | {
      kind: "thinking";
      id: string;
      text: string;
      status: "running" | "done";
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: "commentary";
      id: string;
      text: string;
    }
  | {
      kind: "tool";
      id: string;
      step: ExecutionStepItem;
      children: ExecutionStepItem[];
    }
  | {
      kind: "explore_group";
      id: string;
      steps: ExecutionStepItem[];
      status: "running" | "done";
      durationMs?: number;
    };

const COMPACT_VISIBLE_NODES = 12;
const COMPACT_NODE_THRESHOLD = 14;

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
    case "media":
      return "图像";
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
  const raw =
    (summary && summary.trim()) ||
    (filesTouched && filesTouched.length > 0 ? filesTouched.join(", ") : "") ||
    toolName;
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

function resolveTrailingLiveThinking(
  events: readonly RunTraceEvent[],
  liveThinking?: string,
): string {
  const trimmedLiveThinking = liveThinking?.trim() ?? "";
  if (!trimmedLiveThinking) return "";
  let flushedCount = 0;
  let lastFlushed = "";
  for (const ev of events) {
    if (ev.type === "thinking" && ev.text.trim()) {
      flushedCount += 1;
      lastFlushed = ev.text.trim();
    }
  }
  if (flushedCount === 0) return trimmedLiveThinking;
  if (!lastFlushed) return "";
  const anchor = lastFlushed.slice(-Math.min(80, lastFlushed.length));
  const anchorIdx = trimmedLiveThinking.lastIndexOf(anchor);
  if (anchorIdx >= 0) {
    return trimmedLiveThinking.slice(anchorIdx + anchor.length).trim();
  }
  return "";
}

export function extractExecutionSteps(
  events: readonly RunTraceEvent[],
  liveThinking?: string,
): ExecutionStepItem[] {
  const list: ExecutionStepItem[] = [];
  const byCallId = new Map<string, number>();

  for (const ev of events) {
    if (ev.type === "thinking") {
      const trimmed = ev.text.trim();
      if (!trimmed) continue;
      list.push({
        id: `thinking-${ev.seq}`,
        kind: "thinking",
        title: collapseOneLine(trimmed, 120) || "思考过程",
        status: "done",
        durationMs: ev.durationMs,
        detail: trimmed,
        startedAt: ev.ts,
      });
    } else if (ev.type === "tool.start") {
      const idx = byCallId.get(ev.callId);
      const item: ExecutionStepItem = {
        id: ev.callId,
        kind: "tool",
        category: ev.category,
        toolName: ev.toolName,
        parentCallId: ev.parentCallId,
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
          parentCallId: ev.parentCallId ?? prev.parentCallId,
          title:
            ev.summary && ev.summary.trim()
              ? cleanToolTitle(
                  ev.category || prev.category || "other",
                  ev.summary,
                  files,
                  ev.toolName || prev.toolName || "tool",
                )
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
          parentCallId: ev.parentCallId,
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

  const trailing = resolveTrailingLiveThinking(events, liveThinking);
  if (trailing) {
    list.push({
      id: "live-thinking",
      kind: "thinking",
      title: collapseOneLine(trailing, 120) || "思考中...",
      status: "running",
      detail: trailing,
    });
  }

  return list;
}

function isExploreCategory(category?: RunToolCategory): boolean {
  return category === "read" || category === "search" || category === "web";
}

/**
 * Route A chronological process timeline builder:
 * - Preserves thinking blocks with accurate durationMs
 * - Interleaves brief pre-tool commentary notes (from `assistant.message` before `tool.start`)
 * - Nests child tool calls under their parent subagent (`parentCallId`)
 * - Aggregates 2+ consecutive successful read-only exploration steps (`read`/`search`/`web`)
 *   into a single expandable group while keeping single steps, writes, commands, and errors prominent.
 */
export function buildProcessTimeline(
  events: readonly RunTraceEvent[],
  liveThinking?: string,
): ProcessTimelineNode[] {
  const rawEntries: Array<{ seq: number; node: ProcessTimelineNode }> = [];
  const toolNodeByCallId = new Map<string, Extract<ProcessTimelineNode, { kind: "tool" }>>();
  const childStepByCallId = new Map<string, { parent: Extract<ProcessTimelineNode, { kind: "tool" }>; idx: number }>();
  let pendingMsgs: Array<{ seq: number; text: string }> = [];

  for (const ev of events) {
    if (ev.type === "assistant.message") {
      const clean = ev.text.trim();
      if (clean) pendingMsgs.push({ seq: ev.seq, text: clean });
      continue;
    }

    if (ev.type === "thinking") {
      const trimmed = ev.text.trim();
      if (!trimmed) continue;
      rawEntries.push({
        seq: ev.seq,
        node: {
          kind: "thinking",
          id: `thinking-${ev.seq}`,
          text: trimmed,
          status: "done",
          durationMs: ev.durationMs,
          startedAt: ev.ts,
        },
      });
      continue;
    }

    if (ev.type === "tool.start") {
      if (pendingMsgs.length > 0) {
        for (const msg of pendingMsgs) {
          if (isBriefPreToolCommentary(msg.text, ev.toolName)) {
            rawEntries.push({
              seq: msg.seq,
              node: {
                kind: "commentary",
                id: `commentary-${msg.seq}`,
                text: msg.text,
              },
            });
          }
        }
        pendingMsgs = [];
      }

      const item: ExecutionStepItem = {
        id: ev.callId,
        kind: "tool",
        category: ev.category,
        toolName: ev.toolName,
        parentCallId: ev.parentCallId,
        title: cleanToolTitle(ev.category, ev.summary, ev.filesTouched, ev.toolName),
        status: "running",
        detail: ev.inputText,
        filesTouched: ev.filesTouched,
        startedAt: ev.ts,
      };

      const existingTop = toolNodeByCallId.get(ev.callId);
      if (existingTop) {
        existingTop.step = { ...existingTop.step, ...item };
        continue;
      }

      const parentNode = ev.parentCallId ? toolNodeByCallId.get(ev.parentCallId) : undefined;
      if (parentNode) {
        const existingChild = childStepByCallId.get(ev.callId);
        if (existingChild) {
          existingChild.parent.children[existingChild.idx] = {
            ...existingChild.parent.children[existingChild.idx]!,
            ...item,
          };
        } else {
          const childIdx = parentNode.children.length;
          parentNode.children.push(item);
          childStepByCallId.set(ev.callId, { parent: parentNode, idx: childIdx });
        }
        continue;
      }

      const node: Extract<ProcessTimelineNode, { kind: "tool" }> = {
        kind: "tool",
        id: ev.callId,
        step: item,
        children: [],
      };
      toolNodeByCallId.set(ev.callId, node);
      rawEntries.push({ seq: ev.seq, node });
      continue;
    }

    if (ev.type === "tool.end") {
      const existingTop = toolNodeByCallId.get(ev.callId);
      if (existingTop) {
        const prev = existingTop.step;
        const computedDuration =
          ev.durationMs ?? (prev.startedAt !== undefined ? Math.max(0, ev.ts - prev.startedAt) : undefined);
        const files = ev.filesTouched && ev.filesTouched.length > 0 ? ev.filesTouched : prev.filesTouched;
        existingTop.step = {
          ...prev,
          category: ev.category || prev.category,
          title:
            ev.summary && ev.summary.trim()
              ? cleanToolTitle(
                  ev.category || prev.category || "other",
                  ev.summary,
                  files,
                  ev.toolName || prev.toolName || "tool",
                )
              : prev.title,
          status: ev.isError ? "error" : "done",
          durationMs: computedDuration,
          output: ev.output,
          exitCode: ev.exitCode,
          filesTouched: files,
        };
        continue;
      }

      const existingChild = childStepByCallId.get(ev.callId);
      if (existingChild) {
        const prev = existingChild.parent.children[existingChild.idx]!;
        const computedDuration =
          ev.durationMs ?? (prev.startedAt !== undefined ? Math.max(0, ev.ts - prev.startedAt) : undefined);
        const files = ev.filesTouched && ev.filesTouched.length > 0 ? ev.filesTouched : prev.filesTouched;
        existingChild.parent.children[existingChild.idx] = {
          ...prev,
          category: ev.category || prev.category,
          title:
            ev.summary && ev.summary.trim()
              ? cleanToolTitle(
                  ev.category || prev.category || "other",
                  ev.summary,
                  files,
                  ev.toolName || prev.toolName || "tool",
                )
              : prev.title,
          status: ev.isError ? "error" : "done",
          durationMs: computedDuration,
          output: ev.output,
          exitCode: ev.exitCode,
          filesTouched: files,
        };
        continue;
      }

      const item: ExecutionStepItem = {
        id: ev.callId,
        kind: "tool",
        category: ev.category,
        toolName: ev.toolName,
        parentCallId: ev.parentCallId,
        title: cleanToolTitle(ev.category, ev.summary, ev.filesTouched, ev.toolName),
        status: ev.isError ? "error" : "done",
        durationMs: ev.durationMs,
        output: ev.output,
        exitCode: ev.exitCode,
        filesTouched: ev.filesTouched,
      };
      const parentNode = ev.parentCallId ? toolNodeByCallId.get(ev.parentCallId) : undefined;
      if (parentNode) {
        const childIdx = parentNode.children.length;
        parentNode.children.push(item);
        childStepByCallId.set(ev.callId, { parent: parentNode, idx: childIdx });
      } else {
        const node: Extract<ProcessTimelineNode, { kind: "tool" }> = {
          kind: "tool",
          id: ev.callId,
          step: item,
          children: [],
        };
        toolNodeByCallId.set(ev.callId, node);
        rawEntries.push({ seq: ev.seq, node });
      }
    }
  }

  // Sort strictly by original trace event sequence so commentary buffered before a thinking block
  // stays in true chronological order rather than moving behind the thinking block.
  rawEntries.sort((a, b) => a.seq - b.seq);
  const rawNodes = rawEntries.map((entry) => entry.node);

  const trailing = resolveTrailingLiveThinking(events, liveThinking);
  if (trailing) {
    rawNodes.push({
      kind: "thinking",
      id: "live-thinking",
      text: trailing,
      status: "running",
    });
  }

  // Group 2+ consecutive non-error read/search/web tool nodes into compact explore groups
  const grouped: ProcessTimelineNode[] = [];
  let exploreRun: Extract<ProcessTimelineNode, { kind: "tool" }>[] = [];

  const flushExploreRun = () => {
    if (exploreRun.length === 0) return;
    if (exploreRun.length === 1) {
      grouped.push(exploreRun[0]!);
    } else {
      const steps = exploreRun.map((n) => n.step);
      const anyRunning = steps.some((s) => s.status === "running");
      const totalMs = steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
      grouped.push({
        kind: "explore_group",
        id: `explore-${steps[0]!.id}`,
        steps,
        status: anyRunning ? "running" : "done",
        ...(totalMs > 0 ? { durationMs: totalMs } : {}),
      });
    }
    exploreRun = [];
  };

  for (const node of rawNodes) {
    if (
      node.kind === "tool" &&
      node.children.length === 0 &&
      node.step.status !== "error" &&
      isExploreCategory(node.step.category)
    ) {
      exploreRun.push(node);
    } else {
      flushExploreRun();
      grouped.push(node);
    }
  }
  flushExploreRun();

  return grouped;
}

function buildExploreGroupLabel(steps: readonly ExecutionStepItem[]): string {
  let reads = 0;
  let searches = 0;
  let webs = 0;
  for (const s of steps) {
    if (s.category === "read") reads += 1;
    else if (s.category === "search") searches += 1;
    else if (s.category === "web") webs += 1;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`查阅 ${reads} 个文件`);
  if (searches > 0) parts.push(`搜索 ${searches} 次`);
  if (webs > 0) parts.push(`联网 ${webs} 次`);
  return parts.join(" · ") || `探索 ${steps.length} 步`;
}

function StepIcon({ step }: { step: ExecutionStepItem }) {
  if (step.status === "running") {
    return <Spinner className="size-3 shrink-0 text-brand" />;
  }
  if (step.status === "error") {
    return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  }
  if (step.kind === "thinking") {
    return <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
  }
  switch (step.category) {
    case "read":
      return <FileText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    case "search":
      return <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    case "write":
      return <FilePenLine aria-hidden="true" className="size-3.5 shrink-0 text-success-foreground" />;
    case "bash":
    case "mgs_cli":
      return <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    case "web":
      return <Globe aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    case "subagent":
      return <Bot aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    case "media":
      return <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    default:
      return <Wrench aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

function ThinkingBlock({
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
  const [hasTopOverflow, setHasTopOverflow] = useState(false);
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
    if (!isLive || !viewportRef.current) {
      setHasTopOverflow(false);
      return;
    }
    const el = viewportRef.current;
    el.scrollTop = el.scrollHeight;
    setHasTopOverflow(el.scrollTop > 4);
  }, [isLive, node.text]);

  const durationText = isLive
    ? liveSec > 0
      ? `${liveSec}s`
      : ""
    : formatDurationMs(node.durationMs);
  const preview = collapseOneLine(node.text, 96);
  // Live streaming thinking stays visible in a compact bounded viewport unless user collapses it;
  // completed thinking auto-collapses cleanly to a single subtle row unless user expands it.
  const isOpen = isLive ? !open : open;

  return (
    <Collapsible
      open={isOpen}
      onOpenChange={onToggle}
      data-testid={`execution-step-${node.id}`}
      className="min-w-0 py-0.5"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-testid={`execution-step-toggle-${node.id}`}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {isLive ? (
          <Spinner className="size-3 shrink-0 text-brand" />
        ) : (
          <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-brand/75" />
        )}
        <span className="shrink-0 font-medium text-foreground/80">
          {isLive ? "正在思考" : "思考过程"}
        </span>
        {durationText && (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground/80 tabular-nums">
            {durationText}
          </span>
        )}
        {!isOpen && preview && (
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/75">
            · {preview}
          </span>
        )}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "ms-auto size-3 shrink-0 text-muted-foreground/75 transition-transform duration-150",
            isOpen && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div
          ref={viewportRef}
          data-testid={`execution-step-detail-${node.id}`}
          onScroll={(e) => {
            if (!isLive) return;
            setHasTopOverflow(e.currentTarget.scrollTop > 4);
          }}
          className={cn(
            "ms-3.5 me-2 mt-1 mb-1.5 overflow-auto border-s-2 border-brand/35 ps-3 pe-1 py-1 text-xs leading-relaxed text-muted-foreground",
            isLive ? "max-h-36" : "max-h-72",
            isLive && hasTopOverflow && "mgs-thinking-live-viewport",
          )}
        >
          <MarkdownContent
            content={node.text}
            className="gap-1.5 text-[12px] leading-[1.6] text-muted-foreground"
          />
        </div>
      </CollapsiblePanel>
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
        <Check aria-hidden="true" className="size-3 text-success-foreground" />
      ) : (
        <Copy aria-hidden="true" className="size-3" />
      )}
    </Button>
  );
}

function StepRow({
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
      <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
        {categoryLabel}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground/88",
          step.status === "error" && "text-destructive-foreground",
        )}
        title={step.title}
      >
        {step.title}
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground/85">
        {shape.kind === "patch" && (shape.additions > 0 || shape.deletions > 0) && (
          <span className="font-mono text-[11px] tabular-nums">
            <span className="text-success-foreground">+{shape.additions}</span>{" "}
            <span className="text-destructive-foreground">-{shape.deletions}</span>
          </span>
        )}
        {shape.kind === "command" && shape.exitCode !== null && step.status !== "running" && (
          <Badge
            size="sm"
            variant={shape.exitCode === 0 ? "success" : "error"}
            className="h-4.5 px-1.5 font-mono text-[10.5px] tabular-nums"
          >
            exit {shape.exitCode}
          </Badge>
        )}
        {step.status === "running" && <span className="text-brand">进行中</span>}
        {step.status === "error" && shape.kind !== "command" && (
          <span className="text-destructive-foreground">失败</span>
        )}
        {step.status === "done" && !durationLabel && step.kind === "tool" && shape.kind !== "command" && (
          <Check aria-hidden="true" className="size-3 text-success-foreground" />
        )}
        {durationLabel && <span className="font-mono tabular-nums">{durationLabel}</span>}
        {hasDetail && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/80 transition-transform duration-150",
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
              "flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs",
              step.status === "error" && "bg-destructive/6",
            )}
          >
            {rowContent}
          </div>
        </div>
      ) : (
        <Collapsible
          open={open}
          onOpenChange={onToggle}
          data-testid={`execution-step-${step.id}`}
          className="min-w-0"
        >
          <CollapsibleTrigger
            render={
              <button
                type="button"
                data-testid={`execution-step-toggle-${step.id}`}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors hover:bg-background/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  step.status === "error" && "bg-destructive/6 hover:bg-destructive/10",
                )}
              />
            }
          >
            {rowContent}
          </CollapsibleTrigger>

          <CollapsiblePanel>
            <div
              data-testid={`execution-step-detail-${step.id}`}
              className="ms-4 me-2 mt-1 mb-1.5 min-w-0 overflow-hidden rounded-e-lg border-s-2 border-border bg-background/85"
            >
              {shape.kind === "command" ? (
                <div className="divide-y divide-border/50">
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 font-mono text-[11px]">
                    <span className="min-w-0 flex-1 truncate text-foreground/90" title={shape.command}>
                      $ {shape.command}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <CopyIconButton text={shape.command} label="复制命令" />
                      {shape.exitCode !== null && (
                        <span
                          className={cn(
                            "shrink-0 text-[11px] tabular-nums",
                            shape.exitCode === 0 ? "text-success-foreground" : "text-destructive-foreground",
                          )}
                        >
                          exit {shape.exitCode}
                        </span>
                      )}
                    </div>
                  </div>
                  {step.output?.trim() && (
                    <div className="p-2.5">
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span>
                          {shape.truncated && !showFullOutput
                            ? `尾部 5 行（共 ${shape.totalOutputLines} 行）`
                            : `输出（${shape.totalOutputLines} 行）`}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {shape.truncated && !showFullOutput && (
                            <Button
                              type="button"
                              size="xs"
                              variant="link"
                              onClick={() => setShowFullOutput(true)}
                              className="h-auto p-0 text-[11px] text-brand"
                            >
                              展开全部输出
                            </Button>
                          )}
                          <CopyIconButton text={step.output.trim()} label="复制输出" />
                        </div>
                      </div>
                      <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                        {showFullOutput || !shape.truncated ? step.output.trim() : shape.tailLines.join("\n")}
                      </pre>
                    </div>
                  )}
                </div>
              ) : shape.kind === "patch" ? (
                <div className="divide-y divide-border/50">
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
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
                      <span className="font-mono text-muted-foreground">补丁改动</span>
                    )}
                    <span className="shrink-0 font-mono text-[11px] tabular-nums">
                      <span className="text-success-foreground">+{shape.additions}</span>{" "}
                      <span className="text-destructive-foreground">-{shape.deletions}</span>
                    </span>
                  </div>
                  {shape.diffLines.length > 0 && (
                    <div className="max-h-60 overflow-auto font-mono text-[11px] leading-relaxed">
                      {shape.diffLines.map((line, i) => (
                        <div
                          key={i}
                          className={cn(
                            "px-2.5 whitespace-pre-wrap break-all",
                            line.kind === "add"
                              ? "bg-success/10 text-success-foreground"
                              : line.kind === "del"
                                ? "bg-destructive/10 text-destructive-foreground"
                                : line.kind === "hunk"
                                  ? "bg-muted/50 text-muted-foreground"
                                  : "text-foreground/75",
                          )}
                        >
                          {line.text || " "}
                        </div>
                      ))}
                      {shape.truncated && (
                        <div className="border-t border-border/50 px-2.5 py-1 text-[11px] text-muted-foreground">
                          <button
                            type="button"
                            onClick={() => openFileInPanel(shape.filePath)}
                            className="console-link font-sans text-[11px]"
                          >
                            查看完整 Diff
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : shape.kind === "write" ? (
                <div className="divide-y divide-border/50">
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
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
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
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
                      <div className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
                        <span>输入</span>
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
                      <pre className="max-h-44 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                        {step.detail.trim()}
                      </pre>
                    </div>
                  )}
                  {step.output?.trim() && (
                    <div className="p-2.5">
                      <div className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
                        <span>输出</span>
                        <CopyIconButton text={step.output.trim()} label="复制输出" />
                      </div>
                      <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                        {step.output.trim()}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      )}

      {hasChildren && (
        <div className="ms-4 mt-0.5 flex flex-col gap-0.5 border-s border-border/70 ps-2">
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

function ExploreGroupRow({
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
  const summaryLabel = buildExploreGroupLabel(node.steps);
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
            className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {node.status === "running" ? (
          <Spinner className="size-3 shrink-0 text-brand" />
        ) : (
          <Layers aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/85" />
        )}
        <span className="shrink-0 font-medium text-foreground/80">{summaryLabel}</span>
        {runningStep && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
            {runningStep.title}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground/80">
          {durationLabel && <span className="font-mono tabular-nums">{durationLabel}</span>}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 transition-transform duration-150",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="ms-3.5 mt-0.5 mb-1 flex flex-col gap-0.5 border-s border-border/70 ps-2">
          {node.steps.map((step) => (
            <StepRow
              key={step.id}
              step={step}
              open={openStepIds.has(step.id)}
              onToggle={() => onToggleStepId(step.id)}
            />
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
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
  const [userToggled, setUserToggled] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [fetchedEvents, setFetchedEvents] = useState<RunTraceEvent[] | null>(null);

  // Sync automatic collapse when a newer turn starts unless the user manually toggled this block.
  useEffect(() => {
    if (live || userToggled || defaultExpanded === undefined) return;
    setExpanded(defaultExpanded);
  }, [defaultExpanded, live, userToggled]);

  const hasStoreEvents = Boolean(storeEvents && storeEvents.length > 0);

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
  const flatSteps = useMemo(
    () => extractExecutionSteps(effectiveEvents, live ? liveThinking : undefined),
    [effectiveEvents, live, liveThinking],
  );
  const timelineNodes = useMemo(
    () => buildProcessTimeline(effectiveEvents, live ? liveThinking : undefined),
    [effectiveEvents, live, liveThinking],
  );

  const summaryLabel = summary ? buildStepSummaryLine(summary) : "";
  if (!live && timelineNodes.length === 0 && !summaryLabel) {
    return null;
  }

  const runningCount = flatSteps.filter((s) => s.status === "running").length;
  const errorCount = flatSteps.filter((s) => s.status === "error").length;

  const headerText = live
    ? flatSteps.length === 0
      ? "执行过程 · 等待模型响应…"
      : runningCount > 0
        ? `执行过程 · ${flatSteps.length} 步（${runningCount} 进行中）`
        : `执行过程 · 已完成 ${flatSteps.length} 步`
    : summaryLabel
      ? `执行过程 · ${summaryLabel}`
      : `执行过程 · 共 ${flatSteps.length} 步`;

  const hiddenCount =
    !showAll && timelineNodes.length > COMPACT_NODE_THRESHOLD
      ? timelineNodes.length - COMPACT_VISIBLE_NODES
      : 0;
  const visibleNodes = hiddenCount > 0 ? timelineNodes.slice(-COMPACT_VISIBLE_NODES) : timelineNodes;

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
      onOpenChange={(next) => {
        setUserToggled(true);
        setExpanded(next);
      }}
      data-testid={live ? "live-execution-steps" : "message-execution-steps"}
      className="mb-3 min-w-0 overflow-hidden rounded-xl border border-border/55 bg-muted/30"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-testid={live ? "live-execution-steps-trigger" : "message-execution-steps-trigger"}
            className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {expanded ? (
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          ) : (
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground/85">{headerText}</span>
          {errorCount > 0 && (
            <Badge size="sm" variant="error" className="h-4.5 shrink-0 px-1.5 text-[10.5px]">
              {errorCount} 失败
            </Badge>
          )}
        </span>
        <span className="shrink-0 text-[11px] text-muted-foreground/80">
          {expanded ? "收起" : "展开"}
        </span>
      </CollapsibleTrigger>

      <CollapsiblePanel>
        <div className="min-w-0 border-t border-border/50 px-1.5 py-1.5">
          {loading ? (
            <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>加载执行过程…</span>
            </div>
          ) : timelineNodes.length === 0 ? (
            live ? (
              <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
                <Spinner className="size-3 text-brand" />
                <span>等待模型输出…</span>
              </div>
            ) : (
              <div className="px-2 py-1 text-xs text-muted-foreground">无更多步骤明细</div>
            )
          ) : (
            <div className="flex min-w-0 flex-col gap-0.5">
              {hiddenCount > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="execution-steps-show-all"
                  onClick={() => setShowAll(true)}
                  className="w-full justify-start text-[11px] font-normal text-muted-foreground"
                >
                  <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                  <span>展开更早的 {hiddenCount} 项过程记录（共 {timelineNodes.length} 项）</span>
                </Button>
              )}
              {showAll && timelineNodes.length > COMPACT_NODE_THRESHOLD && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="execution-steps-show-recent"
                  onClick={() => setShowAll(false)}
                  className="w-full justify-start text-[11px] font-normal text-muted-foreground"
                >
                  <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
                  <span>仅显示最近 {COMPACT_VISIBLE_NODES} 项</span>
                </Button>
              )}
              {visibleNodes.map((node) => {
                if (node.kind === "thinking") {
                  return (
                    <ThinkingBlock
                      key={node.id}
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                    />
                  );
                }
                if (node.kind === "commentary") {
                  return (
                    <div
                      key={node.id}
                      data-testid={`execution-commentary-${node.id}`}
                      className="mx-2 my-1 border-s border-border/75 ps-2.5 text-[12px] leading-relaxed text-muted-foreground"
                    >
                      {node.text}
                    </div>
                  );
                }
                if (node.kind === "explore_group") {
                  return (
                    <ExploreGroupRow
                      key={node.id}
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                      openStepIds={openStepIds}
                      onToggleStepId={toggleStep}
                    />
                  );
                }
                return (
                  <StepRow
                    key={node.id}
                    step={node.step}
                    open={openStepIds.has(node.id)}
                    onToggle={() => toggleStep(node.id)}
                    nestedChildren={node.children}
                    openStepIds={openStepIds}
                    onToggleStepId={toggleStep}
                  />
                );
              })}
            </div>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
