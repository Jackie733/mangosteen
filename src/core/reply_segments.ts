import type { AssistantMessagePhase, RunTraceEvent } from "./types.ts";

const USER_INTERACTION_TOOL_RE =
  /^(?:run\s+)?(?:question|ask_question|ask_user|ask_user_question|askuserquestion|request_user_input|elicitation)(?:$|\b|[_-])/i;

const MARKDOWN_BLOCK_RE =
  /(?:^|\n)[ \t]*(?:#{1,6}\s+|```|~~~|>\s+|(?:[-*+]|\d+\.)\s+|\|.+\|)/;

const BRIEF_COMMENTARY_MAX_CHARS = 220;

/**
 * 识别面向人类交互提问的工具（如 `ask_question` / `request_user_input` / ACP `elicitation`）。
 * 这类工具之前输出的正文属于正式回复，绝不能归入折叠调研步骤。
 */
export function isUserInteractionTool(toolName?: string): boolean {
  const normalized = (toolName ?? "").trim();
  if (!normalized) return false;
  return USER_INTERACTION_TOOL_RE.test(normalized);
}

/**
 * 判断一段出现在工具调用之前的 `assistant.message` 是否仅为简短过渡旁白（如「我先核对文档和代码。」）。
 * 若底层协议已显式提供 `phase`（如 Codex App Server 的 `commentary` / `final_answer`），优先尊重协议语义；
 * 否则在「简短、单段、无 Markdown 结构且后续并非交互提问工具」时归入过程旁白；
 * 具备正文长度或 Markdown 结构的输出始终保留在正式回复区，避免把完整回答隐藏进折叠摘要。
 */
export function isBriefPreToolCommentary(
  text: string,
  nextToolName?: string,
  phase?: AssistantMessagePhase,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isUserInteractionTool(nextToolName)) return false;
  if (phase === "final_answer") return false;
  if (phase === "commentary") return true;
  if (trimmed.length > BRIEF_COMMENTARY_MAX_CHARS) return false;
  if (/\n\s*\n/.test(trimmed)) return false;
  if (trimmed.split(/\r?\n/).length > 2) return false;
  if (MARKDOWN_BLOCK_RE.test(trimmed)) return false;
  return true;
}

export interface ReplySegmentTracker {
  pushAssistantMessage: (text: string, phase?: AssistantMessagePhase) => void;
  onToolCall: (toolName?: string) => void;
  buildReply: () => string;
  reset: () => void;
}

interface PendingAssistantSegment {
  text: string;
  phase?: AssistantMessagePhase;
}

/**
 * 统一的驱动层回复分段收集器：
 * - 简短工具前过渡旁白（或显式 `phase: "commentary"`）不混入最终正式答复（仍保留在 trace 供时间线展示）；
 * - 实质性正文、`phase: "final_answer"` 或交互提问工具前的回答会被提升保留，不会被后续工具调用清空。
 */
export function createReplySegmentTracker(): ReplySegmentTracker {
  const allSegments: PendingAssistantSegment[] = [];
  const retainedSegments: PendingAssistantSegment[] = [];
  let pendingSegments: PendingAssistantSegment[] = [];

  return {
    pushAssistantMessage(text: string, phase?: AssistantMessagePhase) {
      const clean = text.trim();
      if (!clean) return;
      const entry: PendingAssistantSegment = phase ? { text: clean, phase } : { text: clean };
      allSegments.push(entry);
      pendingSegments.push(entry);
    },
    onToolCall(toolName?: string) {
      if (pendingSegments.length === 0) return;
      for (const seg of pendingSegments) {
        if (!isBriefPreToolCommentary(seg.text, toolName, seg.phase)) {
          retainedSegments.push(seg);
        }
      }
      pendingSegments = [];
    },
    buildReply() {
      const hasExplicitFinal =
        retainedSegments.some((s) => s.phase === "final_answer") ||
        pendingSegments.some((s) => s.phase === "final_answer");
      const effectivePending = hasExplicitFinal
        ? pendingSegments.filter((s) => s.phase !== "commentary")
        : pendingSegments;
      const combined = [...retainedSegments, ...effectivePending]
        .map((s) => s.text)
        .join("\n\n")
        .trim();
      if (combined) return combined;
      return allSegments[allSegments.length - 1]?.text.trim() ?? "";
    },
    reset() {
      allSegments.length = 0;
      retainedSegments.length = 0;
      pendingSegments = [];
    },
  };
}

/**
 * 在前端按与后端一致的规则，将 trace 中的 `assistant.message` 划分为：
 * - `commentaryNotes`: 仅属于工具前过程旁白的片段；
 * - `answerSegments`: 正式正文片段；
 * - `allAssistantMessages`: 所有非空 assistant.message 原文。
 */
export function partitionTraceAssistantMessages(events: readonly RunTraceEvent[]): {
  commentaryNotes: string[];
  answerSegments: string[];
  allAssistantMessages: string[];
} {
  const commentaryNotes: string[] = [];
  const retainedAnswers: PendingAssistantSegment[] = [];
  const allAssistantMessages: string[] = [];
  let pendingMsgs: PendingAssistantSegment[] = [];

  for (const ev of events) {
    if (ev.type === "assistant.message" && ev.text.trim()) {
      const clean = ev.text.trim();
      allAssistantMessages.push(clean);
      pendingMsgs.push(ev.phase ? { text: clean, phase: ev.phase } : { text: clean });
    } else if (ev.type === "tool.start") {
      if (pendingMsgs.length > 0) {
        for (const msg of pendingMsgs) {
          if (isBriefPreToolCommentary(msg.text, ev.toolName, msg.phase)) {
            commentaryNotes.push(msg.text);
          } else {
            retainedAnswers.push(msg);
          }
        }
        pendingMsgs = [];
      }
    }
  }

  const hasExplicitFinal =
    retainedAnswers.some((s) => s.phase === "final_answer") ||
    pendingMsgs.some((s) => s.phase === "final_answer");
  const effectivePending = hasExplicitFinal
    ? pendingMsgs.filter((s) => {
        if (s.phase === "commentary") {
          commentaryNotes.push(s.text);
          return false;
        }
        return true;
      })
    : pendingMsgs;

  return {
    commentaryNotes,
    answerSegments: [...retainedAnswers, ...effectivePending].map((s) => s.text),
    allAssistantMessages,
  };
}

/**
 * Look ahead in a chronological trace event array starting after `fromIndex`
 * to find the first `tool.start` tool name before any subsequent `assistant.message`.
 * Shared between backend block persistence and frontend timeline segmentation so both
 * agree on whether an `assistant.message` precedes a user-interaction tool.
 */
export function findNextToolNameAfter(
  events: readonly RunTraceEvent[],
  fromIndex: number,
): string | undefined {
  for (let i = fromIndex + 1; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "assistant.message") return undefined;
    if (ev.type === "tool.start") return ev.toolName;
  }
  return undefined;
}

/**
 * Strictly match and strip every leading inline prose block from a persisted `msg.text`.
 * Returns `matchedAll: false` (and the untouched `fullText`) if ANY rendered segment fails
 * to match at its expected prefix position (e.g. after attachment URL rewriting), so callers
 * never silently skip an unmatched segment and render duplicate prose.
 */
export function matchRenderedProsePrefix(
  fullText: string,
  renderedProseTexts: readonly string[],
): { matchedAll: boolean; remaining: string } {
  const trimmedFull = fullText.trim();
  if (renderedProseTexts.length === 0) {
    return { matchedAll: true, remaining: trimmedFull };
  }

  let remaining = trimmedFull;
  for (const seg of renderedProseTexts) {
    const cleanSeg = seg.trim();
    if (!cleanSeg) continue;
    if (!remaining) {
      return { matchedAll: false, remaining: trimmedFull };
    }
    if (remaining === cleanSeg) {
      remaining = "";
      continue;
    }
    if (remaining.startsWith(cleanSeg)) {
      const after = remaining.slice(cleanSeg.length);
      if (after.startsWith("\n") || after.trim() === "") {
        remaining = after.trimStart();
        continue;
      }
    }
    return { matchedAll: false, remaining: trimmedFull };
  }
  return { matchedAll: true, remaining };
}

/**
 * 判断持久化回复文本 `replyText` 是否只是运行中断前（无实质正文、无最终答复）由
 * `createReplySegmentTracker().buildReply()` 回退兜底的最后一条过程旁白。
 * 为 true 时，该文本已由前面的旁白块展示，持久化和渲染层都不应再在末尾重复输出。
 */
export function isFallbackCommentaryReply(input: {
  replyText: string;
  hasSubstantialInlineProse: boolean;
  hasPostStepAssistantMessage: boolean;
  emittedCommentaryTexts: readonly string[];
}): boolean {
  if (input.hasSubstantialInlineProse || input.hasPostStepAssistantMessage) {
    return false;
  }
  const trimmed = input.replyText.trim();
  if (!trimmed || input.emittedCommentaryTexts.length === 0) {
    return false;
  }
  return input.emittedCommentaryTexts[input.emittedCommentaryTexts.length - 1]!.trim() === trimmed;
}

/**
 * Strip leading paragraphs from a persisted `msg.text` that were already rendered inline
 * as chronological prose blocks, avoiding duplicate display while preserving trailing text.
 */
export function stripRenderedProsePrefix(
  fullText: string,
  renderedProseTexts: readonly string[],
): string {
  return matchRenderedProsePrefix(fullText, renderedProseTexts).remaining;
}
