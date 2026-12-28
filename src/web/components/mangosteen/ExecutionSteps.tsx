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
  HelpCircle,
  Image as ImageIcon,
  Layers,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  findNextToolNameAfter,
  isBriefPreToolCommentary,
  isUserInteractionTool,
} from "../../../core/reply_segments.ts";
import {
  GENERAL_WORKSPACE_ID,
  type AssistantMessagePhase,
  type RunToolCategory,
  type RunTraceEvent,
  type TaskMessageStepSummary,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { formatDiffStatsDelta, TOOL_PATCH_COMPARISON } from "../../lib/diffLabels.ts";
import { findLastTimelineStepSeq, inferToolShape, type LiveReplyDeltaInput } from "../../lib/toolShape.ts";
import { cn } from "../../lib/utils.ts";
import { MAX_STREAM_TRACE_EVENTS, useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useFileLinkHandler } from "./FileLinkContext.tsx";
import { dispatchFocusElicitationCard } from "./ElicitationCard.tsx";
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
  inputTruncated?: boolean;
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  filesTouched?: string[];
  startedAt?: number;
  /** Trace sequence number of the matching `tool.end` event so parallel tools retain completion order. */
  completedSeq?: number;
}

export type ExploreGroupItem =
  | {
      kind: "thinking";
      id: string;
      text: string;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: "tool";
      step: ExecutionStepItem;
    };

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
      phase?: AssistantMessagePhase;
      /** True when this intermediate text is substantial prose (or precedes a user interaction tool / final_answer) and should split the timeline into top-level blocks. */
      substantial?: boolean;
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
      items: ExploreGroupItem[];
      thinkingCount: number;
      thinkingMs: number;
      status: "running" | "done";
      durationMs?: number;
    }
  | {
      kind: "subagent_group";
      id: string;
      entries: Array<{ step: ExecutionStepItem; children: ExecutionStepItem[] }>;
      spawnedCount: number;
      completedCount: number;
      runningCount: number;
      errorCount: number;
      status: "running" | "done" | "error";
      durationMs?: number;
    }
  | {
      kind: "notice";
      id: string;
      tone: "info" | "warn";
      label: string;
      detail?: string;
    };

const COMPACT_VISIBLE_NODES = 14;
const COMPACT_NODE_THRESHOLD = 18;
const EMPTY_EDITED_FILES: string[] = [];
const EMPTY_EVENTS: RunTraceEvent[] = [];

export function formatShortFileLabels(paths: readonly string[]): string[] {
  const normalized = paths.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""));
  const baseCounts = new Map<string, number>();
  const bases = normalized.map((p) => {
    const idx = p.lastIndexOf("/");
    const base = idx >= 0 ? p.slice(idx + 1) : p;
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    return base || p;
  });
  return normalized.map((p, i) => {
    const base = bases[i]!;
    if ((baseCounts.get(base) ?? 0) <= 1) return base;
    const parts = p.split("/").filter(Boolean);
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    return base;
  });
}

export function buildStepSummaryLine(summary: TaskMessageStepSummary): string {
  const parts: string[] = [];
  if (summary.thinkingMs && summary.thinkingMs > 0) {
    parts.push(`思考 ${Math.max(1, Math.round(summary.thinkingMs / 1000))}s`);
  }
  if (summary.readFiles > 0) {
    parts.push(`读取 ${summary.readFiles} 个文件`);
  }
  const editedTotal = Math.max(summary.editedFilesCount ?? 0, summary.editedFiles.length);
  if (editedTotal > 0) {
    if (editedTotal <= 2 && summary.editedFiles.length === editedTotal) {
      parts.push(`编辑 ${formatShortFileLabels(summary.editedFiles).join("、")}`);
    } else if (summary.editedFiles.length > 0) {
      const sample = formatShortFileLabels(summary.editedFiles.slice(0, 2)).join("、");
      parts.push(`编辑 ${sample} 等 ${editedTotal} 个文件`);
    } else {
      parts.push(`编辑 ${editedTotal} 个文件`);
    }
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
      return isUserInteractionTool(step.toolName) ? "提问" : "工具";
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

function collapseLastLine(text: string, maxLen = 140): string {
  const lines = text.split(/\r?\n/);
  let fallback = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (!fallback) fallback = trimmed;
    const cleaned = trimmed
      .replace(/^#+\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned && /[\p{L}\p{N}]/u.test(cleaned)) {
      return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
    }
  }
  const compact = fallback.replace(/\s+/g, " ").trim();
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

export function resolveTrailingLiveThinking(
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
        ...(ev.inputTruncated ? { inputTruncated: true } : {}),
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
          completedSeq: ev.seq,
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
          completedSeq: ev.seq,
        });
      }
    }
  }

  const trailing = resolveTrailingLiveThinking(events, liveThinking);
  if (trailing) {
    list.push({
      id: "live-thinking",
      kind: "thinking",
      title: collapseOneLine(trailing, 120) || "思考",
      status: "running",
      detail: trailing,
    });
  }

  return list;
}

function isExploreCategory(category?: RunToolCategory): boolean {
  return category === "read" || category === "search" || category === "web";
}

function isSubagentLifecycleHelper(step: ExecutionStepItem): boolean {
  const shape = inferToolShape(step);
  return shape.kind === "subagent" && (shape.action === "wait" || shape.action === "close");
}

function buildNestedChildNodes(children: readonly ExecutionStepItem[]): ProcessTimelineNode[] {
  const nodes: ProcessTimelineNode[] = [];
  let exploreRun: ExecutionStepItem[] = [];

  const flushExplore = () => {
    if (exploreRun.length === 0) return;
    if (exploreRun.length >= 2) {
      const steps = [...exploreRun];
      const totalMs = steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
      nodes.push({
        kind: "explore_group",
        id: `explore-child-${steps[0]!.id}`,
        steps,
        items: steps.map((s) => ({ kind: "tool" as const, step: s })),
        thinkingCount: 0,
        thinkingMs: 0,
        status: steps.some((s) => s.status === "running") ? "running" : "done",
        ...(totalMs > 0 ? { durationMs: totalMs } : {}),
      });
    } else {
      const only = exploreRun[0]!;
      nodes.push({ kind: "tool", id: only.id, step: only, children: [] });
    }
    exploreRun = [];
  };

  for (const child of children) {
    if (child.status !== "error" && isExploreCategory(child.category)) {
      exploreRun.push(child);
    } else {
      flushExplore();
      nodes.push({ kind: "tool", id: child.id, step: child, children: [] });
    }
  }
  flushExplore();
  return nodes;
}

function buildSubagentGroupLabel(
  node: Extract<ProcessTimelineNode, { kind: "subagent_group" }>,
): string {
  const count = node.spawnedCount;
  const parts: string[] = [];
  if (node.completedCount > 0) parts.push(`${node.completedCount} 完成`);
  if (node.runningCount > 0) parts.push(`${node.runningCount} 运行中`);
  if (node.errorCount > 0) parts.push(`${node.errorCount} 失败`);
  const detail = parts.length > 0 ? `（${parts.join(" / ")}）` : "";
  return `子代理探索 · ${count} 个子代理${detail}`;
}

function isQuietExplorationNode(
  node: ProcessTimelineNode,
): node is
  | Extract<ProcessTimelineNode, { kind: "thinking" }>
  | Extract<ProcessTimelineNode, { kind: "tool" }> {
  if (node.kind === "thinking") {
    return node.status === "done";
  }
  if (node.kind === "tool") {
    return (
      node.children.length === 0 &&
      node.step.status !== "error" &&
      isExploreCategory(node.step.category)
    );
  }
  return false;
}

/**
 * Append-only chronological interleaved timeline builder:
 * - Preserves ALL intermediate `assistant.message` blocks emitted before subsequent tools or thinking
 *   in exact chronological order (never dropping or teleporting text across zones!)
 * - Prefers untruncated live delta text from `delta.trackedBoundaries` when trace events are bounded
 * - Nests child tool calls under their parent subagent (`parentCallId`)
 * - Merges consecutive quiet exploration cycles (completed `thinking` + non-error `read`/`search`/`web`
 *   when >= 2 explore tools or >= 2 thinking blocks) into a single compact expandable group while
 *   keeping live thinking, prose, writes, commands, subagents, questions, and errors prominent.
 */
export function buildProcessTimeline(
  events: readonly RunTraceEvent[],
  liveThinking?: string,
  delta?: LiveReplyDeltaInput,
): ProcessTimelineNode[] {
  const untruncatedMsgBySeq = new Map<number, { text: string; phase?: AssistantMessagePhase }>();
  const preToolTextBySeq = new Map<number, string>();
  if (delta?.trackedBoundaries) {
    for (const b of delta.trackedBoundaries) {
      if (b.kind === "assistant.message" && b.text?.trim()) {
        untruncatedMsgBySeq.set(b.seq, {
          text: b.text.trim(),
          ...(b.phase ? { phase: b.phase } : {}),
        });
      } else if (b.kind === "tool.start" && b.preToolText?.trim()) {
        preToolTextBySeq.set(b.seq, b.preToolText.trim());
      }
    }
  }

  const rawEntries: Array<{ seq: number; node: ProcessTimelineNode }> = [];
  const toolNodeByCallId = new Map<string, Extract<ProcessTimelineNode, { kind: "tool" }>>();
  const childStepByCallId = new Map<string, { parent: Extract<ProcessTimelineNode, { kind: "tool" }>; idx: number }>();
  let pendingMsgs: Array<{ seq: number; text: string; phase?: AssistantMessagePhase; eventIndex: number }> = [];

  const flushPendingMsgs = (explicitNextToolName?: string) => {
    if (pendingMsgs.length === 0) return;
    for (const msg of pendingMsgs) {
      const nextToolName = explicitNextToolName ?? findNextToolNameAfter(events, msg.eventIndex);
      const substantial = !isBriefPreToolCommentary(msg.text, nextToolName, msg.phase);
      rawEntries.push({
        seq: msg.seq,
        node: {
          kind: "commentary",
          id: `commentary-${msg.seq}`,
          text: msg.text,
          ...(msg.phase ? { phase: msg.phase } : {}),
          ...(substantial ? { substantial: true } : {}),
        },
      });
    }
    pendingMsgs = [];
  };

  // Reconstruct earlier prose evicted from the 400-event trace ring buffer using trackedBoundaries,
  // provided those prose entries occurred strictly before a later timeline step or live thinking.
  const trailing = resolveTrailingLiveThinking(events, liveThinking);
  if (delta?.trackedBoundaries && delta.trackedBoundaries.length > 0) {
    let earliestEventSeq = Number.POSITIVE_INFINITY;
    for (const ev of events) {
      if (ev.seq < earliestEventSeq) earliestEventSeq = ev.seq;
    }
    const lastStepSeq = findLastTimelineStepSeq(events, delta);
    const hasLaterLiveThinking = Boolean(trailing);
    let lastEvictedProse = "";

    const findNextBoundaryToolName = (fromBoundaryIdx: number): string | undefined => {
      for (let j = fromBoundaryIdx + 1; j < delta.trackedBoundaries!.length; j++) {
        const nextB = delta.trackedBoundaries![j]!;
        if (nextB.kind === "assistant.message") return undefined;
        if (nextB.kind === "tool.start") return nextB.toolName;
      }
      for (const ev of events) {
        if (ev.type === "assistant.message") return undefined;
        if (ev.type === "tool.start") return ev.toolName;
      }
      return undefined;
    };

    for (let bi = 0; bi < delta.trackedBoundaries.length; bi++) {
      const b = delta.trackedBoundaries[bi]!;
      if (b.seq >= earliestEventSeq) continue;
      if (b.kind === "assistant.message") {
        const clean = b.text?.trim() ?? "";
        if (clean && (b.seq < lastStepSeq || hasLaterLiveThinking)) {
          const nextToolName = findNextBoundaryToolName(bi);
          const substantial = !isBriefPreToolCommentary(clean, nextToolName, b.phase);
          rawEntries.push({
            seq: b.seq,
            node: {
              kind: "commentary",
              id: `commentary-${b.seq}`,
              text: clean,
              ...(b.phase ? { phase: b.phase } : {}),
              ...(substantial ? { substantial: true } : {}),
            },
          });
          lastEvictedProse = clean;
        }
      } else if (b.kind === "tool.start") {
        const preTool = b.preToolText?.trim() ?? "";
        if (
          preTool &&
          preTool !== lastEvictedProse &&
          !lastEvictedProse.endsWith(preTool) &&
          (b.seq <= lastStepSeq || hasLaterLiveThinking)
        ) {
          const substantial = !isBriefPreToolCommentary(preTool, b.toolName, undefined);
          rawEntries.push({
            seq: b.seq - 0.5,
            node: {
              kind: "commentary",
              id: `commentary-pre-${b.seq}`,
              text: preTool,
              ...(substantial ? { substantial: true } : {}),
            },
          });
          lastEvictedProse = preTool;
        }
      }
    }
  }

  for (let evIndex = 0; evIndex < events.length; evIndex++) {
    const ev = events[evIndex]!;
    if (ev.type === "assistant.message") {
      const untruncated = untruncatedMsgBySeq.get(ev.seq);
      const clean = (untruncated && untruncated.text.length >= ev.text.trim().length
        ? untruncated.text
        : ev.text
      ).trim();
      const phase = ev.phase ?? untruncated?.phase;
      if (clean) {
        pendingMsgs.push({
          seq: ev.seq,
          text: clean,
          eventIndex: evIndex,
          ...(phase ? { phase } : {}),
        });
      }
      continue;
    }

    if (ev.type === "thinking") {
      const trimmed = ev.text.trim();
      if (!trimmed) continue;
      // Keep any preceding assistant text strictly ABOVE this thinking block.
      flushPendingMsgs();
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
      const lastPendingText = pendingMsgs.length > 0 ? pendingMsgs[pendingMsgs.length - 1]!.text : "";
      flushPendingMsgs(ev.toolName);
      const preTool = preToolTextBySeq.get(ev.seq);
      if (preTool && preTool !== lastPendingText && !lastPendingText.endsWith(preTool)) {
        const substantial = !isBriefPreToolCommentary(preTool, ev.toolName, undefined);
        rawEntries.push({
          seq: ev.seq - 0.5,
          node: {
            kind: "commentary",
            id: `commentary-pre-${ev.seq}`,
            text: preTool,
            ...(substantial ? { substantial: true } : {}),
          },
        });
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
        ...(ev.inputTruncated ? { inputTruncated: true } : {}),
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

    if (ev.type === "tool.progress") {
      const existingTop = toolNodeByCallId.get(ev.callId);
      const existingChild = childStepByCallId.get(ev.callId);
      const targetStep = existingTop
        ? existingTop.step
        : existingChild
          ? existingChild.parent.children[existingChild.idx]
          : undefined;
      if (targetStep && targetStep.status === "running") {
        const nextOut = ev.outputDelta
          ? `${targetStep.output ?? ""}${ev.outputDelta}`.slice(-4096)
          : targetStep.output;
        const updatedStep: ExecutionStepItem = {
          ...targetStep,
          ...(nextOut !== undefined ? { output: nextOut } : {}),
          ...(ev.statusText ? { title: collapseOneLine(ev.statusText, 160) } : {}),
        };
        if (existingTop) existingTop.step = updatedStep;
        else if (existingChild) existingChild.parent.children[existingChild.idx] = updatedStep;
      }
      continue;
    }

    if (ev.type === "context.compaction") {
      flushPendingMsgs();
      const reclaimed =
        ev.beforeTokens && ev.afterTokens && ev.beforeTokens > ev.afterTokens
          ? `（${Math.round(ev.beforeTokens / 1000)}k → ${Math.round(ev.afterTokens / 1000)}k）`
          : "";
      rawEntries.push({
        seq: ev.seq,
        node: {
          kind: "notice",
          id: `compaction-${ev.seq}`,
          tone: "info",
          label: `已压缩上下文${reclaimed}`,
          ...(ev.summary ? { detail: ev.summary } : {}),
        },
      });
      continue;
    }

    if (ev.type === "user.steer") {
      flushPendingMsgs();
      rawEntries.push({
        seq: ev.seq,
        node: {
          kind: "notice",
          id: `steer-${ev.seq}`,
          tone: "info",
          label: `实时纠偏：${collapseOneLine(ev.text, 120)}`,
        },
      });
      continue;
    }

    if (ev.type === "approval.requested") {
      flushPendingMsgs();
      rawEntries.push({
        seq: ev.seq,
        node: {
          kind: "notice",
          id: `approval-req-${ev.seq}`,
          tone: "warn",
          label: `权限请求：${ev.toolName}${ev.summary ? ` (${collapseOneLine(ev.summary, 80)})` : ""}`,
          ...(ev.reason ? { detail: ev.reason } : {}),
        },
      });
      continue;
    }

    if (ev.type === "approval.resolved") {
      const denied = ev.resolution === "denied" || ev.resolution === "auto_denied" || ev.resolution === "cancelled";
      if (denied) {
        flushPendingMsgs();
        rawEntries.push({
          seq: ev.seq,
          node: {
            kind: "notice",
            id: `approval-res-${ev.seq}`,
            tone: "warn",
            label: `权限已拒绝${ev.reason ? `：${collapseOneLine(ev.reason, 100)}` : ""}`,
          },
        });
      }
      continue;
    }

    if (ev.type === "trace.truncated") {
      rawEntries.push({
        seq: ev.seq,
        node: {
          kind: "notice",
          id: `truncated-${ev.seq}`,
          tone: "warn",
          label: "过程轨迹已达容量上限，完整详情请查看运行日志",
        },
      });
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
          ...(ev.outputTruncated ? { outputTruncated: true } : {}),
          exitCode: ev.exitCode,
          filesTouched: files,
          completedSeq: ev.seq,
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
          ...(ev.outputTruncated ? { outputTruncated: true } : {}),
          exitCode: ev.exitCode,
          filesTouched: files,
          completedSeq: ev.seq,
        };
        continue;
      }

      // Orphan tool.end (no prior tool.start, e.g. Codex fileChange) creates a new timeline node,
      // so flush any preceding assistant prose to stay symmetric with findLastTimelineStepSeq().
      flushPendingMsgs();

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
        ...(ev.outputTruncated ? { outputTruncated: true } : {}),
        exitCode: ev.exitCode,
        filesTouched: ev.filesTouched,
        completedSeq: ev.seq,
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

  if (trailing) {
    // If live thinking starts after a flushed assistant message, keep that message above live thinking.
    flushPendingMsgs();
  }

  // Sort strictly by original trace event sequence so all prose, thinking, and tools stay chronological.
  rawEntries.sort((a, b) => a.seq - b.seq);
  const rawNodes = rawEntries.map((entry) => entry.node);

  if (trailing) {
    rawNodes.push({
      kind: "thinking",
      id: "live-thinking",
      text: trailing,
      status: "running",
    });
  }

  // Group consecutive quiet exploration cycles (completed thinking + read/search/web tools)
  // when there are >= 2 explore tools or >= 2 thinking blocks, eliminating alternating zebra stripes.
  const grouped: ProcessTimelineNode[] = [];
  let quietRun: Array<
    Extract<ProcessTimelineNode, { kind: "thinking" }> | Extract<ProcessTimelineNode, { kind: "tool" }>
  > = [];

  const flushQuietRun = () => {
    if (quietRun.length === 0) return;
    let toolCount = 0;
    let thinkingCount = 0;
    for (const n of quietRun) {
      if (n.kind === "tool") toolCount += 1;
      else thinkingCount += 1;
    }

    if (toolCount >= 2 || thinkingCount >= 2) {
      const steps: ExecutionStepItem[] = [];
      const items: ExploreGroupItem[] = [];
      let thinkingMs = 0;
      let toolDurationMs = 0;

      for (const n of quietRun) {
        if (n.kind === "tool") {
          steps.push(n.step);
          items.push({ kind: "tool", step: n.step });
          toolDurationMs += n.step.durationMs ?? 0;
        } else {
          items.push({
            kind: "thinking",
            id: n.id,
            text: n.text,
            durationMs: n.durationMs,
            startedAt: n.startedAt,
          });
          thinkingMs += n.durationMs ?? 0;
        }
      }

      const anyRunning = steps.some((s) => s.status === "running");
      const totalMs = toolDurationMs + thinkingMs;
      const firstItem = items[0]!;
      const fallbackId = firstItem.kind === "thinking" ? firstItem.id : firstItem.step.id;
      const groupId = steps.length > 0 ? `explore-${steps[0]!.id}` : `explore-${fallbackId}`;
      grouped.push({
        kind: "explore_group",
        id: groupId,
        steps,
        items,
        thinkingCount,
        thinkingMs,
        status: anyRunning ? "running" : "done",
        ...(totalMs > 0 ? { durationMs: totalMs } : {}),
      });
    } else {
      for (const n of quietRun) {
        grouped.push(n);
      }
    }
    quietRun = [];
  };

  for (const node of rawNodes) {
    if (isQuietExplorationNode(node)) {
      quietRun.push(node);
    } else {
      flushQuietRun();
      grouped.push(node);
    }
  }
  flushQuietRun();

  // Fold >= 2 consecutive top-level subagent lifecycle calls (e.g. parallel spawn_agent + wait + close_agent)
  // into a single compact expandable `subagent_group` row, deduplicating wait/close from the count badge.
  const finalNodes: ProcessTimelineNode[] = [];
  let subagentRun: Array<Extract<ProcessTimelineNode, { kind: "tool" }>> = [];

  const flushSubagentRun = () => {
    if (subagentRun.length === 0) return;
    if (subagentRun.length >= 2) {
      const entries = subagentRun.map((n) => ({ step: n.step, children: n.children }));
      const primaryEntries = entries.filter((e) => !isSubagentLifecycleHelper(e.step));
      const counted = primaryEntries.length > 0 ? primaryEntries : entries;
      let completedCount = 0;
      let runningCount = 0;
      let errorCount = 0;
      for (const e of counted) {
        if (e.step.status === "error") errorCount += 1;
        else if (e.step.status === "running") runningCount += 1;
        else completedCount += 1;
      }
      const anyRunning = entries.some(
        (e) => e.step.status === "running" || e.children.some((c) => c.status === "running"),
      );
      const anyError = entries.some(
        (e) => e.step.status === "error" || e.children.some((c) => c.status === "error"),
      );
      const totalMs = entries.reduce((acc, e) => acc + (e.step.durationMs ?? 0), 0);
      finalNodes.push({
        kind: "subagent_group",
        id: `subagent-group-${entries[0]!.step.id}`,
        entries,
        spawnedCount: counted.length,
        completedCount,
        runningCount,
        errorCount,
        status: anyRunning ? "running" : anyError ? "error" : "done",
        ...(totalMs > 0 ? { durationMs: totalMs } : {}),
      });
    } else {
      finalNodes.push(subagentRun[0]!);
    }
    subagentRun = [];
  };

  for (const node of grouped) {
    if (node.kind === "tool" && node.step.category === "subagent") {
      subagentRun.push(node);
    } else {
      flushSubagentRun();
      finalNodes.push(node);
    }
  }
  flushSubagentRun();

  return finalNodes;
}

export type RenderableTimelineEntry =
  | { kind: "node"; node: ProcessTimelineNode }
  | { kind: "compacted"; id: string; hiddenCount: number };

/**
 * Compacts older non-prose steps when a long timeline exceeds `COMPACT_NODE_THRESHOLD`,
 * while keeping EVERY `commentary` (prose) node visible in exact chronological position
 * so persisted answer text stripped from the bottom is never hidden by compaction.
 */
export function selectVisibleTimelineEntries(
  nodes: readonly ProcessTimelineNode[],
  showAll: boolean,
): { entries: RenderableTimelineEntry[]; totalHidden: number } {
  if (showAll || nodes.length <= COMPACT_NODE_THRESHOLD) {
    return {
      entries: nodes.map((node) => ({ kind: "node", node })),
      totalHidden: 0,
    };
  }

  const cutoff = nodes.length - COMPACT_VISIBLE_NODES;
  const entries: RenderableTimelineEntry[] = [];
  let hiddenRunCount = 0;
  let hiddenRunStart = 0;
  let totalHidden = 0;

  const flushHiddenRun = () => {
    if (hiddenRunCount === 0) return;
    entries.push({
      kind: "compacted",
      id: `compacted-${hiddenRunStart}`,
      hiddenCount: hiddenRunCount,
    });
    hiddenRunCount = 0;
  };

  for (let i = 0; i < cutoff; i++) {
    const node = nodes[i]!;
    if (node.kind === "commentary") {
      flushHiddenRun();
      entries.push({ kind: "node", node });
    } else {
      if (hiddenRunCount === 0) hiddenRunStart = i;
      hiddenRunCount += 1;
      totalHidden += 1;
    }
  }
  flushHiddenRun();

  for (let i = cutoff; i < nodes.length; i++) {
    entries.push({ kind: "node", node: nodes[i]! });
  }

  return { entries, totalHidden };
}

export function extractRenderedProseTexts(nodes: readonly ProcessTimelineNode[]): string[] {
  const texts: string[] = [];
  for (const node of nodes) {
    if (node.kind === "commentary" && node.text.trim()) {
      texts.push(node.text.trim());
    }
  }
  return texts;
}

export type ExecutionTimelineBlock =
  | {
      kind: "steps";
      id: string;
      nodes: ProcessTimelineNode[];
    }
  | {
      kind: "prose";
      id: string;
      text: string;
      /** True for brief pre-tool transitional commentary surfaced outside collapsible steps (not part of `msg.text`). */
      commentary?: boolean;
    }
  | {
      kind: "question";
      id: string;
      step: ExecutionStepItem;
    };

/**
 * Partition chronological `ProcessTimelineNode[]` into top-level semantic blocks:
 * - All assistant prose/commentary (`commentary`) stays directly in the main conversation
 *   stream in exact chronological order and never gets pulled inside a collapsible step container.
 * - Completed user-interaction questions (`ask_question` / `elicitation`) surface as compact
 *   standalone chronological question cards, while active/running questions remain inside
 *   their live step group alongside the interactive ElicitationCard.
 * - Consecutive non-breaking steps (thinking, tools, explore groups, notices) group into
 *   independently collapsible `steps` blocks.
 */
export function buildExecutionBlocks(nodes: readonly ProcessTimelineNode[]): ExecutionTimelineBlock[] {
  const blocks: ExecutionTimelineBlock[] = [];
  let stepNodes: ProcessTimelineNode[] = [];
  let groupSeq = 0;

  const flushSteps = () => {
    if (stepNodes.length === 0) return;
    groupSeq += 1;
    const firstId = stepNodes[0]!.id;
    blocks.push({
      kind: "steps",
      id: `steps-${groupSeq}-${firstId}`,
      nodes: stepNodes,
    });
    stepNodes = [];
  };

  for (const node of nodes) {
    if (node.kind === "commentary" && node.text.trim()) {
      flushSteps();
      blocks.push({
        kind: "prose",
        id: node.id,
        text: node.text.trim(),
        ...(!node.substantial ? { commentary: true } : {}),
      });
      continue;
    }

    if (
      node.kind === "tool" &&
      isUserInteractionTool(node.step.toolName) &&
      node.step.status === "done"
    ) {
      flushSteps();
      blocks.push({
        kind: "question",
        id: `question-${node.step.id}`,
        step: node.step,
      });
      continue;
    }

    stepNodes.push(node);
  }
  flushSteps();

  return blocks;
}

export function extractSubstantialProseTexts(blocks: readonly ExecutionTimelineBlock[]): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.kind === "prose" && !block.commentary && block.text.trim()) {
      texts.push(block.text.trim());
    }
  }
  return texts;
}

export function flattenTimelineSteps(nodes: readonly ProcessTimelineNode[]): ExecutionStepItem[] {
  const flat: ExecutionStepItem[] = [];
  for (const node of nodes) {
    if (node.kind === "thinking") {
      flat.push({
        id: node.id,
        kind: "thinking",
        title: collapseOneLine(node.text, 120) || "思考",
        status: node.status,
        detail: node.text,
        durationMs: node.durationMs,
        startedAt: node.startedAt,
      });
    } else if (node.kind === "tool") {
      flat.push(node.step);
      for (const child of node.children) {
        flat.push(child);
      }
    } else if (node.kind === "explore_group") {
      for (const item of node.items) {
        if (item.kind === "thinking") {
          flat.push({
            id: item.id,
            kind: "thinking",
            title: collapseOneLine(item.text, 120) || "思考",
            status: "done",
            detail: item.text,
            durationMs: item.durationMs,
            startedAt: item.startedAt,
          });
        } else {
          flat.push(item.step);
        }
      }
    } else if (node.kind === "subagent_group") {
      for (const entry of node.entries) {
        flat.push(entry.step);
        for (const child of entry.children) {
          flat.push(child);
        }
      }
    }
  }
  return flat;
}

export function summarizeTimelineNodes(nodes: readonly ProcessTimelineNode[]): TaskMessageStepSummary | undefined {
  let readFiles = 0;
  const editedSet = new Set<string>();
  let commandsRun = 0;
  let commandsFailed = 0;
  let totalTools = 0;
  let thinkingCount = 0;
  let thinkingMsTotal = 0;

  const accountTool = (step: ExecutionStepItem) => {
    totalTools += 1;
    if (step.category === "read" || step.category === "search") {
      readFiles += 1;
    } else if (step.category === "write") {
      for (const f of step.filesTouched ?? []) {
        const clean = f.replace(/\\/g, "/").replace(/^\.\//, "").trim();
        if (clean) editedSet.add(clean);
      }
    } else if (step.category === "bash") {
      commandsRun += 1;
      if (step.status === "error") commandsFailed += 1;
    }
  };

  for (const node of nodes) {
    if (node.kind === "thinking") {
      thinkingCount += 1;
      thinkingMsTotal +=
        typeof node.durationMs === "number" && Number.isFinite(node.durationMs) && node.durationMs > 0
          ? node.durationMs
          : 1500;
    } else if (node.kind === "tool") {
      accountTool(node.step);
      for (const child of node.children) {
        accountTool(child);
      }
    } else if (node.kind === "explore_group") {
      for (const item of node.items) {
        if (item.kind === "thinking") {
          thinkingCount += 1;
          thinkingMsTotal +=
            typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0
              ? item.durationMs
              : 1500;
        } else {
          accountTool(item.step);
        }
      }
    } else if (node.kind === "subagent_group") {
      for (const entry of node.entries) {
        accountTool(entry.step);
        for (const child of entry.children) {
          accountTool(child);
        }
      }
    }
  }

  if (totalTools === 0 && thinkingCount === 0 && editedSet.size === 0) return undefined;
  return {
    ...(thinkingCount > 0 ? { thinkingMs: Math.round(thinkingMsTotal) } : {}),
    readFiles,
    editedFiles: Array.from(editedSet).slice(0, 500),
    editedFilesCount: editedSet.size,
    commandsRun,
    commandsFailed,
    totalTools,
  };
}

function formatLiveToolStepLabel(step: ExecutionStepItem, isRunning: boolean): string {
  if (isUserInteractionTool(step.toolName)) {
    const detail = collapseOneLine(step.title, 72);
    if (isRunning) {
      return detail ? `等待回答 · ${detail}` : "等待你的回答…";
    }
    return detail ? `提问 ${detail}` : "提问";
  }
  const label = getStepCategoryLabel(step);
  const detail = collapseOneLine(step.title, 72);
  return detail ? `${label} ${detail}` : isRunning ? `${label}…` : label;
}

function pickLatestCompletedTool(steps: readonly ExecutionStepItem[]): ExecutionStepItem | null {
  let bestWithSeq: ExecutionStepItem | null = null;
  let lastFallback: ExecutionStepItem | null = null;
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    lastFallback = step;
    if (
      typeof step.completedSeq === "number" &&
      (bestWithSeq === null || step.completedSeq >= (bestWithSeq.completedSeq ?? -1))
    ) {
      bestWithSeq = step;
    }
  }
  return bestWithSeq ?? lastFallback;
}

export function deriveLiveTimelineActivity(
  nodes: readonly ProcessTimelineNode[],
  hasTrailingText: boolean,
): string | null {
  if (hasTrailingText) return "生成回复…";

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    if (node.kind === "thinking" && node.status === "running") {
      return collapseLastLine(node.text, 72) || "等待响应…";
    }
    if (node.kind === "tool" && node.step.status === "running") {
      return formatLiveToolStepLabel(node.step, true);
    }
    if (node.kind === "explore_group" && node.status === "running") {
      const running = node.steps.find((s) => s.status === "running");
      if (running) return formatLiveToolStepLabel(running, true);
      return buildExploreGroupLabel(node);
    }
    if (node.kind === "subagent_group" && node.status === "running") {
      return buildSubagentGroupLabel(node);
    }
  }

  const latestCompletedTool = pickLatestCompletedTool(flattenTimelineSteps(nodes));
  if (latestCompletedTool) {
    return formatLiveToolStepLabel(latestCompletedTool, false);
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    if (node.kind === "thinking") {
      const preview = collapseLastLine(node.text, 72);
      if (preview) return preview;
    }
  }

  return null;
}

export function deriveLiveStepLabel(
  nodes: readonly ProcessTimelineNode[],
  flatSteps: readonly ExecutionStepItem[],
  hasTrailingText: boolean,
): string | null {
  const runningTools = flatSteps.filter((step) => step.kind === "tool" && step.status === "running");
  if (runningTools.length > 0) {
    const activeTool = runningTools[runningTools.length - 1]!;
    const suffix = runningTools.length > 1 ? ` (+${runningTools.length - 1})` : "";
    return `${formatLiveToolStepLabel(activeTool, true)}${suffix}`;
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    if (node.kind === "thinking" && node.status === "running") {
      const preview = collapseLastLine(node.text, 72);
      if (preview) return preview;
    }
  }

  if (hasTrailingText) {
    return "生成回复…";
  }

  const latestCompletedTool = pickLatestCompletedTool(flatSteps);
  if (latestCompletedTool) {
    return formatLiveToolStepLabel(latestCompletedTool, false);
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    if (node.kind === "thinking") {
      const preview = collapseLastLine(node.text, 72);
      if (preview) return preview;
    } else if (node.kind === "notice" && node.label.trim()) {
      return collapseOneLine(node.label, 72);
    } else if (node.kind === "commentary" && node.text.trim()) {
      return collapseOneLine(node.text, 72);
    }
  }

  return null;
}

function buildExploreGroupLabel(
  node: Extract<ProcessTimelineNode, { kind: "explore_group" }>,
): string {
  let reads = 0;
  let searches = 0;
  let webs = 0;
  for (const s of node.steps) {
    if (s.category === "read") reads += 1;
    else if (s.category === "search") searches += 1;
    else if (s.category === "web") webs += 1;
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`查阅 ${reads} 个文件`);
  if (searches > 0) parts.push(`搜索 ${searches} 次`);
  if (webs > 0) parts.push(`联网 ${webs} 次`);
  if (node.thinkingCount > 0) {
    if (node.thinkingMs > 0) {
      parts.push(`思考 ${Math.max(1, Math.round(node.thinkingMs / 1000))}s`);
    } else if (parts.length === 0) {
      parts.push(`思考 ${node.thinkingCount} 次`);
    } else {
      parts.push("思考");
    }
  }
  return parts.join(" · ") || `探索 ${node.steps.length} 步`;
}

/**
 * Computes a deterministic signature of any leading or interior trace sequence gaps.
 * Returns `null` when trace sequences are contiguous (respecting the ring buffer window).
 */
export function computeTraceSeqGapSignature(events: readonly RunTraceEvent[] | undefined): string | null {
  if (!events || events.length === 0) return null;
  const gaps: string[] = [];
  if (events.length < MAX_STREAM_TRACE_EVENTS && events[0]!.seq > 1) {
    gaps.push(`0->${events[0]!.seq}`);
  }
  for (let i = 1; i < events.length; i++) {
    const prevSeq = events[i - 1]!.seq;
    const currSeq = events[i]!.seq;
    if (currSeq > prevSeq + 1) {
      gaps.push(`${prevSeq}->${currSeq}`);
    }
  }
  return gaps.length > 0 ? gaps.join(",") : null;
}

/**
 * Shared run trace hook used by both AssistantMessageItem and standalone ExecutionSteps.
 * Handles live gap hydration (leading, interior, and WS reconnect catch-up) via WS+HTTP merge
 * and lazy HTTP fetch for persisted runs.
 */
export function useRunTraceEvents({
  projectId,
  taskId,
  runId,
  live,
  enabled,
}: {
  projectId: string | null;
  taskId: string;
  runId?: string;
  live: boolean;
  enabled: boolean;
}): {
  events: RunTraceEvent[];
  loading: boolean;
  trackedStepCount: number;
} {
  const storeEvents = useStreamStore((s) => (runId ? s.tracesByRun[runId] : undefined));
  const trackedStepCount = useStreamStore((s) => (runId ? (s.stepCountByRun[runId] ?? 0) : 0));
  const wsConnected = useStreamStore((s) => s.wsConnected);
  const mergeRunTraces = useStreamStore((s) => s.mergeRunTraces);

  const [loading, setLoading] = useState(false);
  const [fetchedEvents, setFetchedEvents] = useState<RunTraceEvent[] | null>(null);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const [hydrationSettledTick, setHydrationSettledTick] = useState(0);
  const prevWsConnectedRef = useRef(wsConnected);
  const activeHydrationTargetRef = useRef("");
  const currentHydrationKey = `${projectId ?? "__local__"}:${taskId}:${runId ?? ""}`;
  activeHydrationTargetRef.current = currentHydrationKey;
  const isUnmountedRef = useRef(false);
  const inFlightHydrationKeyRef = useRef<string | null>(null);
  const completedEmptyHydrationKeyRef = useRef<string | null>(null);
  const completedGapHydrationSigRef = useRef<string | null>(null);
  const completedReconnectHydrationRef = useRef<string | null>(null);
  const completedPersistedFetchKeyRef = useRef<string | null>(null);
  const latestGapTokenRef = useRef<string | null>(null);
  const latestReconnectTokenRef = useRef<string | null>(null);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
    };
  }, []);

  // Trigger a catch-up HTTP trace hydration whenever WS reconnects mid-run so silent
  // tail/interior drops during disconnect are healed immediately.
  useEffect(() => {
    const wasConnected = prevWsConnectedRef.current;
    prevWsConnectedRef.current = wsConnected;
    if (!wasConnected && wsConnected && live && runId) {
      completedGapHydrationSigRef.current = null;
      setReconnectEpoch((n) => n + 1);
    }
  }, [live, runId, wsConnected]);

  // Reset fetchedEvents when runId/taskId changes
  useEffect(() => {
    setFetchedEvents(null);
    setLoading(false);
    completedPersistedFetchKeyRef.current = null;
  }, [currentHydrationKey]);

  const storeEventCount = storeEvents?.length ?? 0;
  const hasStoreEvents = storeEventCount > 0;
  const gapSignature = useMemo(() => computeTraceSeqGapSignature(storeEvents), [storeEvents]);
  const hasSeqGap = gapSignature !== null;
  const gapHydrationToken = gapSignature ? `${currentHydrationKey}|${gapSignature}` : null;
  const reconnectHydrationToken = reconnectEpoch > 0 ? `${currentHydrationKey}|rc:${reconnectEpoch}` : null;
  latestGapTokenRef.current = gapHydrationToken;
  latestReconnectTokenRef.current = reconnectHydrationToken;

  const needsEmptyHydration = !hasStoreEvents && completedEmptyHydrationKeyRef.current !== currentHydrationKey;
  const needsGapHydration = Boolean(gapHydrationToken && completedGapHydrationSigRef.current !== gapHydrationToken);
  const needsReconnectHydration = Boolean(
    reconnectHydrationToken && completedReconnectHydrationRef.current !== reconnectHydrationToken,
  );
  const needsLiveHydration = Boolean(
    live &&
      runId &&
      inFlightHydrationKeyRef.current !== currentHydrationKey &&
      (needsEmptyHydration || needsGapHydration || needsReconnectHydration),
  );

  useEffect(() => {
    if (!needsLiveHydration || !runId) return;
    const reqKey = currentHydrationKey;
    if (inFlightHydrationKeyRef.current === reqKey) return;
    const capturedGapToken = gapHydrationToken;
    const capturedReconnectToken = reconnectHydrationToken;
    inFlightHydrationKeyRef.current = reqKey;
    const notifyQueuedRecoveryIfNeeded = () => {
      if (
        !isUnmountedRef.current &&
        activeHydrationTargetRef.current === reqKey &&
        (latestReconnectTokenRef.current !== capturedReconnectToken ||
          latestGapTokenRef.current !== capturedGapToken)
      ) {
        setHydrationSettledTick((n) => n + 1);
      }
    };
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (inFlightHydrationKeyRef.current === reqKey) {
          inFlightHydrationKeyRef.current = null;
        }
        if (isUnmountedRef.current || activeHydrationTargetRef.current !== reqKey) {
          return;
        }
        completedEmptyHydrationKeyRef.current = reqKey;
        if (capturedGapToken) {
          completedGapHydrationSigRef.current = capturedGapToken;
        }
        if (capturedReconnectToken) {
          completedReconnectHydrationRef.current = capturedReconnectToken;
        }
        if (res.events.length > 0) {
          mergeRunTraces(runId, res.events);
        }
        notifyQueuedRecoveryIfNeeded();
      })
      .catch(() => {
        if (inFlightHydrationKeyRef.current === reqKey) {
          inFlightHydrationKeyRef.current = null;
        }
        notifyQueuedRecoveryIfNeeded();
      });
  }, [
    currentHydrationKey,
    gapHydrationToken,
    hydrationSettledTick,
    mergeRunTraces,
    needsLiveHydration,
    projectId,
    reconnectHydrationToken,
    runId,
    storeEventCount,
    taskId,
  ]);

  useEffect(() => {
    if (
      live ||
      !enabled ||
      !runId ||
      (hasStoreEvents && !hasSeqGap) ||
      fetchedEvents !== null ||
      completedPersistedFetchKeyRef.current === currentHydrationKey
    ) {
      return;
    }
    let cancelled = false;
    const reqKey = currentHydrationKey;
    const hadRetainedEvents = hasStoreEvents;
    setLoading(true);
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (!cancelled) {
          completedPersistedFetchKeyRef.current = reqKey;
          setFetchedEvents(res.events);
        }
      })
      .catch(() => {
        if (!cancelled) {
          completedPersistedFetchKeyRef.current = reqKey;
          // Preserve retained storeEvents if a gap-fill fetch fails instead of blanking the timeline.
          if (!hadRetainedEvents) {
            setFetchedEvents([]);
          }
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
  }, [currentHydrationKey, enabled, fetchedEvents, hasSeqGap, hasStoreEvents, live, projectId, runId, taskId]);

  const events =
    !live && fetchedEvents !== null ? fetchedEvents : hasStoreEvents ? storeEvents! : (fetchedEvents ?? EMPTY_EVENTS);
  return { events, loading, trackedStepCount };
}

function StepIcon({ step }: { step: ExecutionStepItem }) {
  if (step.status === "running") {
    return <Spinner className="size-3 shrink-0 text-brand" />;
  }
  if (step.status === "error") {
    return <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  }
  if (step.kind === "thinking") {
    return <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
  }
  if (isUserInteractionTool(step.toolName)) {
    return <HelpCircle aria-hidden="true" className="size-3.5 shrink-0 text-brand" />;
  }
  switch (step.category) {
    case "read":
      return <FileText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
    case "search":
      return <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
    case "write":
      return <FilePenLine aria-hidden="true" className="size-3.5 shrink-0 text-success-foreground" />;
    case "bash":
    case "mgs_cli":
      return <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/85" />;
    case "web":
      return <Globe aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
    case "subagent":
      return <Bot aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    case "media":
      return <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />;
    default:
      return <Wrench aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/80" />;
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
            className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-surface/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {isLive ? (
          <Spinner className="size-3 shrink-0 text-brand" />
        ) : (
          <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
        )}
        <span className={cn("shrink-0 font-medium", isLive ? "text-foreground" : "text-muted-foreground")}>
          思考
        </span>
        {durationText && (
          <span className="shrink-0 font-mono text-xs text-muted-foreground/85 tabular-nums">
            {durationText}
          </span>
        )}
        {!open && preview && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground/80">
            · {preview}
          </span>
        )}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "ms-auto size-3 shrink-0 text-muted-foreground/70 transition-transform duration-150",
            open && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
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

  const rowContent = (
    <>
      <StepIcon step={step} />
      <span className={cn("shrink-0 text-xs", isHighSignal ? "font-medium text-foreground/85" : "text-muted-foreground")}>
        {categoryLabel}
      </span>
      {subagentLabel && (
        <Badge
          size="sm"
          variant="secondary"
          data-testid={`subagent-label-${step.id}`}
          className="h-4.5 max-w-28 shrink-0 truncate px-1.5 font-mono text-[11px]"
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
            ? "text-destructive-foreground"
            : isHighSignal
              ? "text-foreground"
              : "text-muted-foreground",
        )}
        title={shape.kind === "subagent" && shape.prompt ? shape.prompt : displayTitle}
      >
        {displayTitle}
      </span>
      <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        {isSubagentStep && subagentChildCount > 0 && (
          <span
            data-testid={`subagent-step-count-${step.id}`}
            className="shrink-0 font-mono text-xs text-muted-foreground/85 tabular-nums"
          >
            {subagentChildCount} 步
          </span>
        )}
        {shape.kind === "patch" && (shape.additions > 0 || shape.deletions > 0) && (
          <span className="font-mono text-xs tabular-nums">
            <span className="text-success-foreground">+{shape.additions}</span>{" "}
            <span className="text-destructive-foreground">-{shape.deletions}</span>
          </span>
        )}
        {shape.kind === "command" && shape.exitCode !== null && step.status !== "running" && (
          <Badge
            size="sm"
            variant={shape.exitCode === 0 ? "success" : "error"}
            className="h-5 px-2 font-mono text-xs tabular-nums"
          >
            exit {shape.exitCode}
          </Badge>
        )}
        {shape.kind === "question" && step.status === "running" ? (
          <span
            role="button"
            tabIndex={0}
            data-testid={`execution-step-focus-question-${step.id}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              dispatchFocusElicitationCard({ toolCallId: step.id });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                dispatchFocusElicitationCard({ toolCallId: step.id });
              }
            }}
            className="cursor-pointer rounded bg-brand-soft px-1.5 py-0.5 text-[11px] font-medium text-brand hover:bg-brand-soft/80"
          >
            去回答
          </span>
        ) : step.status === "running" ? (
          <span className="text-brand">进行中</span>
        ) : null}
        {step.status === "error" && shape.kind !== "command" && (
          <span className="text-destructive-foreground">失败</span>
        )}
        {step.status === "done" && !durationLabel && step.kind === "tool" && shape.kind !== "command" && (
          <Check aria-hidden="true" className="size-3 text-success-foreground" />
        )}
        {durationLabel && <span className="font-mono text-muted-foreground/85 tabular-nums">{durationLabel}</span>}
        {hasDetail && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/70 transition-transform duration-150",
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
              "flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs",
              step.status === "error" && "bg-destructive/8",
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
                  "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-xs transition-colors hover:bg-surface/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  isSubagentStep ? "h-7" : "py-1",
                  step.status === "error" && "bg-destructive/8 hover:bg-destructive/12",
                )}
              />
            }
          >
            {rowContent}
          </CollapsibleTrigger>

          <CollapsiblePanel>
            <div
              data-testid={`execution-step-detail-${step.id}`}
              className="ms-3 me-1 mt-1 mb-1.5 min-w-0 overflow-hidden rounded-lg border border-border/80 bg-surface/50"
            >
              {shape.kind === "command" ? (
                <div className="divide-y divide-border/80">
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
                            shape.exitCode === 0 ? "text-success-foreground" : "text-destructive-foreground",
                          )}
                        >
                          exit {shape.exitCode}
                        </span>
                      )}
                    </div>
                  </div>
                  {step.output?.trim() && (
                    <div className="p-3">
                      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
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
                <div className="divide-y divide-border/80">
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
                        className="shrink-0 rounded bg-surface px-1.5 py-0.5 font-sans text-xs text-muted-foreground"
                      >
                        {TOOL_PATCH_COMPARISON.compactLabel}
                      </span>
                    </div>
                    <span
                      className="shrink-0 font-mono text-xs tabular-nums"
                      aria-label={patchDelta.ariaLabel}
                    >
                      <span className="text-success-foreground">{patchDelta.additionsLabel}</span>{" "}
                      <span className="text-destructive-foreground">{patchDelta.deletionsLabel}</span>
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
                              ? "bg-success/10 text-success-foreground"
                              : line.kind === "del"
                                ? "bg-destructive/10 text-destructive-foreground"
                                : line.kind === "hunk"
                                  ? "bg-muted text-muted-foreground"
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
                <div className="divide-y divide-border/80">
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
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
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
                <div className="divide-y divide-border/80 text-xs">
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
                              <span className="text-[11px] font-normal text-muted-foreground">（多选）</span>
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
                    <div className="bg-muted/35 p-3">
                      <div className="mb-1 text-[11px] font-medium text-muted-foreground">回答摘要</div>
                      <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                        {shape.answerSummary}
                      </div>
                    </div>
                  )}
                </div>
              ) : shape.kind === "subagent" ? (
                <div className="divide-y divide-border/80 text-xs" data-testid={`subagent-panel-${step.id}`}>
                  {shape.prompt && (
                    <div className="px-3 py-2">
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                        <span>任务指令</span>
                        {shape.agentLabel && (
                          <span className="font-mono text-[11px] text-foreground/80">{shape.agentLabel}</span>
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
                          className="max-w-full truncate font-mono text-[11px]"
                        >
                          {entry.id.slice(0, 12)}: {entry.status}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {subagentNestedNodes.length > 0 && (
                    <div
                      data-testid={`subagent-children-${step.id}`}
                      className="flex flex-col gap-0.5 px-2 py-2"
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
                    <div className="bg-muted/25 px-3 py-2">
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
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
                <div className="divide-y divide-border/80">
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
          </CollapsiblePanel>
        </Collapsible>
      )}

      {hasChildren && !isSubagentStep && (
        <div className="ms-3 mt-0.5 flex flex-col gap-0.5 border-s border-border/70 ps-2.5">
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

function SubagentGroupRow({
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
              "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-surface/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              node.status === "error" && "bg-destructive/8 hover:bg-destructive/12",
            )}
          />
        }
      >
        {node.status === "running" ? (
          <Spinner className="size-3 shrink-0 text-brand" />
        ) : node.status === "error" ? (
          <XCircle aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Bot aria-hidden="true" className="size-3.5 shrink-0 text-brand/85" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90" title={summaryLabel}>
          {summaryLabel}
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground/85">
          {durationLabel && <span className="font-mono tabular-nums">{durationLabel}</span>}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/70 transition-transform duration-150",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div
          data-testid={`execution-subagent-group-panel-${node.id}`}
          className="ms-3 mt-1 mb-1 flex flex-col gap-0.5 border-s border-border/70 ps-2.5"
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
      </CollapsiblePanel>
    </Collapsible>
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
            className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-surface/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
        }
      >
        {node.status === "running" ? (
          <Spinner className="size-3 shrink-0 text-brand" />
        ) : (
          <Layers aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground/75" />
        )}
        <span className="shrink-0 font-medium text-muted-foreground">{summaryLabel}</span>
        {runningStep && (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground/80">
            {runningStep.title}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground/85">
          {durationLabel && <span className="font-mono tabular-nums">{durationLabel}</span>}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-muted-foreground/70 transition-transform duration-150",
              open && "rotate-90",
            )}
          />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="ms-3 mt-1 mb-1 flex flex-col gap-0.5 border-s border-border/70 ps-2.5">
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
      </CollapsiblePanel>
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
      className="my-2 min-w-0 rounded-lg border border-border/80 bg-surface/50 text-xs"
    >
      <button
        type="button"
        data-testid={`execution-question-toggle-${callId}`}
        aria-expanded={hasExpandableDetail ? open : undefined}
        onClick={handleToggle}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          hasExpandableDetail ? "cursor-pointer hover:bg-surface/90" : "cursor-default",
        )}
      >
        <HelpCircle aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
        <span className="shrink-0 font-medium text-muted-foreground">提问</span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
        <span className="ms-auto flex shrink-0 items-center gap-2 text-muted-foreground/85">
          {effectiveDuration && <span className="font-mono tabular-nums">{effectiveDuration}</span>}
          {hasExpandableDetail && (
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3 text-muted-foreground/70 transition-transform duration-150",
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
                      <span className="text-[11px] font-normal text-muted-foreground">（多选）</span>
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
            <div className="bg-muted/30 px-3 py-2.5">
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">回答摘要</div>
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

  const errorCount = flatSteps.filter((s) => s.status === "error").length;
  const liveStepLabel = live
    ? (liveStepLabelOverride !== undefined
        ? liveStepLabelOverride
        : deriveLiveStepLabel(timelineNodes, flatSteps, hasLiveContent)) ??
      livePhaseFallback ??
      null
    : null;
  const completedHeaderText =
    summaryLabel ||
    (flatSteps.length > 0
      ? `${flatSteps.length} 步`
      : runToolCallsCount && runToolCallsCount > 0
        ? `执行 ${runToolCallsCount} 个步骤`
        : "执行过程");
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
          className="group/steps inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-surface/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        />
      }
    >
      {expanded ? (
        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-65 transition-transform" />
      ) : (
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-65 transition-transform" />
      )}
      {live ? (
        <>
          <Spinner className="size-3 shrink-0 text-brand" />
          {liveStepLabel ? (
            <span
              data-testid="live-run-phase"
              className="min-w-0 truncate font-medium text-foreground/90"
            >
              {liveStepLabel}
            </span>
          ) : (
            <span className="min-w-0 truncate font-medium text-muted-foreground group-hover/steps:text-foreground">
              执行过程
            </span>
          )}
        </>
      ) : (
        <span className="min-w-0 truncate font-medium text-muted-foreground group-hover/steps:text-foreground">
          {completedHeaderText}
        </span>
      )}
      {liveActionBadge && (
        <Badge size="sm" variant="info" className="h-5 shrink-0 px-1.5 text-[11px]">
          {liveActionBadge}
        </Badge>
      )}
      {errorCount > 0 && (
        <Badge size="sm" variant="error" className="h-5 shrink-0 px-1.5 text-[11px]">
          {errorCount} 失败
        </Badge>
      )}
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

      <CollapsiblePanel>
        <div className="mt-1 min-w-0">
          {!live && editedFilesList.length > 0 && (
            <div
              data-testid="execution-steps-edited-files"
              className="mb-2 flex flex-wrap items-center gap-1.5 ps-1 text-xs"
            >
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <FilePenLine aria-hidden="true" className="size-3 shrink-0" />
                <span>已编辑 ({editedFilesTotal})</span>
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
                    className="max-w-44 cursor-pointer truncate rounded-md border border-border/80 bg-surface/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-brand/50 hover:text-brand focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {shortLabel}
                  </button>
                ) : (
                  <span
                    key={filePath}
                    title={filePath}
                    className="max-w-44 truncate rounded-md border border-border/80 bg-surface/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {shortLabel}
                  </span>
                );
              })}
              {hiddenEditedFilesCount > 0 && editedFilesList.length > 6 && !showAllEditedFiles && (
                <button
                  type="button"
                  onClick={() => setShowAllEditedFiles(true)}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
                >
                  +{hiddenEditedFilesCount} 个文件
                </button>
              )}
              {showAllEditedFiles && editedFilesList.length > 6 && (
                <button
                  type="button"
                  onClick={() => setShowAllEditedFiles(false)}
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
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
            <div className="flex min-w-0 flex-col gap-1">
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
              {visibleEntries.map((entry) => {
                if (entry.kind === "compacted") {
                  const testId = !renderedFirstCompacted ? "execution-steps-show-all" : undefined;
                  renderedFirstCompacted = true;
                  return (
                    <Button
                      key={entry.id}
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid={testId}
                      onClick={() => setShowAll(true)}
                      className="w-full justify-start px-1.5 text-xs font-normal text-muted-foreground"
                    >
                      <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
                      <span>
                        展开更早 {entry.hiddenCount} 项{hiddenCount > entry.hiddenCount ? `（共 ${hiddenCount} 项）` : ""}
                      </span>
                    </Button>
                  );
                }
                const node = entry.node;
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
                }
                if (node.kind === "notice") {
                  return (
                    <div
                      key={node.id}
                      data-testid={`execution-notice-${node.id}`}
                      className={cn(
                        "flex items-center gap-2 rounded-md px-2 py-1 text-xs",
                        node.tone === "warn"
                          ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                          : "bg-surface/70 text-muted-foreground",
                      )}
                    >
                      <Sparkles aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                      <span className="min-w-0 truncate">{node.label}</span>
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
                      onToggleStepId={(id) => toggleStep(id)}
                    />
                  );
                }
                if (node.kind === "subagent_group") {
                  return (
                    <SubagentGroupRow
                      key={node.id}
                      node={node}
                      open={openStepIds.has(node.id)}
                      onToggle={() => toggleStep(node.id)}
                      openStepIds={openStepIds}
                      onToggleStepId={(id) => toggleStep(id)}
                    />
                  );
                }
                return (
                  <StepRow
                    key={node.id}
                    step={node.step}
                    open={isStepOpen(node.step)}
                    onToggle={() => toggleStep(node.step.id, node.step.status === "error")}
                    nestedChildren={node.children}
                    openStepIds={openStepIds}
                    onToggleStepId={(id) => toggleStep(id)}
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
