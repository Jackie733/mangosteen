import type { RunTraceEvent } from "./types.ts";

const USER_INTERACTION_TOOL_RE =
  /^(?:question|ask_user|ask_user_question|askuserquestion|request_user_input|elicitation)(?:$|\b|[_-])/i;

const MARKDOWN_BLOCK_RE =
  /(?:^|\n)[ \t]*(?:#{1,6}\s+|```|~~~|>\s+|(?:[-*+]|\d+\.)\s+|\|.+\|)/;

const BRIEF_COMMENTARY_MAX_CHARS = 220;
const BACKGROUND_WAIT_COMMENTARY_MAX_CHARS = 600;

const BACKGROUND_WAIT_SUBJECT_RE =
  /(?:\b(?:background|asynchronous|async|sub-?agents?|completion\s+notification|notifications?|commands?|test\s+suite|tests|build|checks?|workers?|tasks?)\b|后台|异步|子代理|子任务|完成通知|回执|运行中|执行中|测试|构建|命令)/i;

const BACKGROUND_WAIT_ACTION_RE =
  /(?:\b(?:i(?:'ll|'m|\s+will|\s+am)?\s+(?:pause|wait|hold|stand\s+by)|(?:now\s+|currently\s+)?(?:running|executing)\s+in\s+the\s+background|(?:waiting|pausing|awaiting)\s+(?:here\s+)?(?:for|until)|wait\s+for\s+(?:the\s+)?(?:completion|results?|output|notification|them|it)|once\s+(?:it|they|the\s+\w+)\s+(?:finish(?:es)?|complete(?:s)?|return(?:s)?|report(?:s)?)|until\s+(?:it|they)\s+(?:finish(?:es)?|complete(?:s)?)|when\s+(?:it|they)\s+(?:finish(?:es)?|complete(?:s)?))\b|(?:正在|目前|现已|已在|先在|我会先?|将|请稍候|稍等)[^。\n]{0,20}(?:等待|暂停|稍候|运行中|执行中|后台运行|后台执行)|等(?:待)?[^。\n]{0,20}(?:完成|结束|返回|回执|通知|结果)(?:后|再)|收到[^。\n]{0,12}(?:回执|通知|结果)(?:后|再))/iu;

/**
 * 识别面向人类交互提问的工具（如 OpenCode 的 `question` / ACP `elicitation`）。
 * 这类工具之前输出的正文属于正式回复，绝不能归入折叠调研步骤。
 */
export function isUserInteractionTool(toolName?: string): boolean {
  const normalized = (toolName ?? "").trim();
  if (!normalized) return false;
  return USER_INTERACTION_TOOL_RE.test(normalized);
}

/**
 * 判断一段出现在工具调用之前的 `assistant.message` 是否仅为简短过渡旁白（如「我先核对文档和代码。」）。
 * 只有满足「简短、单段、无 Markdown 结构且后续并非交互提问工具」时才归入折叠步骤区；
 * 具备正文长度或 Markdown 结构的输出始终保留在正式回复区，避免把完整回答隐藏进思考/调研折叠框。
 */
export function isBriefPreToolCommentary(text: string, nextToolName?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isUserInteractionTool(nextToolName)) return false;
  if (trimmed.length > BRIEF_COMMENTARY_MAX_CHARS) return false;
  if (/\n\s*\n/.test(trimmed)) return false;
  if (trimmed.split(/\r?\n/).length > 2) return false;
  if (MARKDOWN_BLOCK_RE.test(trimmed)) return false;
  return true;
}

/**
 * 识别 AGY 异步子代理/后台命令回执 (`system_message`) 之前的等待态过渡旁白：
 * - ≤ 220 字符的简短单段旁白沿用普通工具前判定；
 * - 221–600 字符仅在单段无 Markdown 结构且明确表达「正在等待后台/子代理执行结果」时才过滤，
 *   避免把正常的普通文本结论误当成等待旁白丢弃。
 */
export function isBackgroundWaitCommentary(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (isBriefPreToolCommentary(trimmed)) return true;
  if (trimmed.length > BACKGROUND_WAIT_COMMENTARY_MAX_CHARS) return false;
  if (/\n\s*\n/.test(trimmed)) return false;
  if (trimmed.split(/\r?\n/).length > 4) return false;
  if (MARKDOWN_BLOCK_RE.test(trimmed)) return false;
  return BACKGROUND_WAIT_SUBJECT_RE.test(trimmed) && BACKGROUND_WAIT_ACTION_RE.test(trimmed);
}

export interface ReplySegmentTracker {
  pushAssistantMessage: (text: string) => void;
  onToolCall: (toolName?: string) => void;
  onBackgroundTaskBoundary: () => void;
  buildReply: () => string;
  reset: () => void;
}

/**
 * 统一的驱动层回复分段收集器：
 * - 简短工具前过渡旁白不混入最终正式答复（仍保留在 trace 供折叠步骤查看）；
 * - 实质性正文或交互提问工具前的回答会被提升保留，不会被后续工具调用清空。
 */
export function createReplySegmentTracker(): ReplySegmentTracker {
  const allSegments: string[] = [];
  const retainedSegments: string[] = [];
  let pendingSegments: string[] = [];

  return {
    pushAssistantMessage(text: string) {
      const clean = text.trim();
      if (!clean) return;
      allSegments.push(clean);
      pendingSegments.push(clean);
    },
    onToolCall(toolName?: string) {
      if (pendingSegments.length === 0) return;
      for (const seg of pendingSegments) {
        if (!isBriefPreToolCommentary(seg, toolName)) {
          retainedSegments.push(seg);
        }
      }
      pendingSegments = [];
    },
    onBackgroundTaskBoundary() {
      if (pendingSegments.length === 0) return;
      for (const seg of pendingSegments) {
        if (!isBackgroundWaitCommentary(seg)) {
          retainedSegments.push(seg);
        }
      }
      pendingSegments = [];
    },
    buildReply() {
      const combined = [...retainedSegments, ...pendingSegments].join("\n\n").trim();
      if (combined) return combined;
      return allSegments[allSegments.length - 1]?.trim() ?? "";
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
 * - `commentaryNotes`: 仅属于工具前简短过渡旁白的片段（展示于折叠调研步骤内）；
 * - `answerSegments`: 正式正文片段（持续展示在主回复气泡中，不因工具调用被收进折叠框）；
 * - `allAssistantMessages`: 所有非空 assistant.message 原文。
 */
export function partitionTraceAssistantMessages(events: readonly RunTraceEvent[]): {
  commentaryNotes: string[];
  answerSegments: string[];
  allAssistantMessages: string[];
} {
  const commentaryNotes: string[] = [];
  const retainedAnswers: string[] = [];
  const allAssistantMessages: string[] = [];
  let pendingMsgs: string[] = [];

  for (const ev of events) {
    if (ev.type === "assistant.message" && ev.text.trim()) {
      const clean = ev.text.trim();
      allAssistantMessages.push(clean);
      pendingMsgs.push(clean);
    } else if (ev.type === "tool.start") {
      if (pendingMsgs.length > 0) {
        for (const msg of pendingMsgs) {
          if (isBriefPreToolCommentary(msg, ev.toolName)) {
            commentaryNotes.push(msg);
          } else {
            retainedAnswers.push(msg);
          }
        }
        pendingMsgs = [];
      }
    }
  }

  return {
    commentaryNotes,
    answerSegments: [...retainedAnswers, ...pendingMsgs],
    allAssistantMessages,
  };
}
