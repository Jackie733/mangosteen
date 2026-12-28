import {
  findNextToolNameAfter,
  isBriefPreToolCommentary,
  isUserInteractionTool,
} from "../../../../core/reply_segments.ts";
import type {
  AssistantMessagePhase,
  RunToolCategory,
  RunTraceEvent,
  TaskMessageStepSummary,
} from "../../../../core/types.ts";
import { findLastTimelineStepSeq, inferToolShape, type LiveReplyDeltaInput } from "../../../lib/toolShape.ts";
import { MAX_STREAM_TRACE_EVENTS } from "../../../stores/streamStore.ts";
import type {
  ExecutionStepItem,
  ExecutionTimelineBlock,
  ExploreGroupItem,
  ProcessTimelineNode,
  RenderableTimelineEntry,
  WorkLogDiffStats,
} from "./types.ts";

export const COMPACT_VISIBLE_NODES = 14;
export const COMPACT_NODE_THRESHOLD = 18;
export const EMPTY_EDITED_FILES: string[] = [];
export const EMPTY_EVENTS: RunTraceEvent[] = [];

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

export function collapseOneLine(text: string, maxLen = 140): string {
  const firstNonEmpty =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const compact = firstNonEmpty.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

export function collapseLastLine(text: string, maxLen = 140): string {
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

export function cleanToolTitle(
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

export function formatDurationMs(ms?: number): string | null {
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

export function buildNestedChildNodes(children: readonly ExecutionStepItem[]): ProcessTimelineNode[] {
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

export function buildSubagentGroupLabel(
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

export function computeWorkLogDiffStats(flatSteps: readonly ExecutionStepItem[]): WorkLogDiffStats {
  let additions = 0;
  let deletions = 0;
  for (const step of flatSteps) {
    if (step.kind !== "tool" || step.category !== "write") continue;
    const shape = inferToolShape(step);
    if (shape.kind === "patch") {
      additions += shape.additions;
      deletions += shape.deletions;
    }
  }
  return { additions, deletions };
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

export function buildExploreGroupLabel(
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
