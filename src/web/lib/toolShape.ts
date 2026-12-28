import { parseRecommendedLabel } from "../../core/elicitation.ts";
import {
  isBriefPreToolCommentary,
  isUserInteractionTool,
  matchRenderedProsePrefix,
  partitionTraceAssistantMessages,
  stripRenderedProsePrefix,
} from "../../core/reply_segments.ts";
import type { RunToolCategory, RunTraceEvent } from "../../core/types.ts";

export interface ToolShapeInput {
  kind: "thinking" | "tool";
  category?: RunToolCategory;
  toolName?: string;
  title: string;
  status: "running" | "done" | "error";
  detail?: string;
  output?: string;
  exitCode?: number | null;
  filesTouched?: string[];
}

export interface DiffPreviewLine {
  kind: "add" | "del" | "hunk" | "ctx";
  text: string;
}

export interface PlanChecklistItem {
  label: string;
  status: "done" | "in_progress" | "pending" | "cancelled";
}

export interface QuestionStepOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface QuestionStepItem {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options?: QuestionStepOption[];
}

export interface SubagentStatusEntry {
  id: string;
  status: string;
}

export type SubagentActionKind = "spawn" | "wait" | "message" | "close" | "run";

export type ToolShape =
  | {
      kind: "command";
      command: string;
      exitCode: number | null;
      tailLines: string[];
      totalOutputLines: number;
      truncated: boolean;
    }
  | {
      kind: "patch";
      filePath?: string;
      additions: number;
      deletions: number;
      diffLines: DiffPreviewLine[];
      truncated: boolean;
    }
  | {
      kind: "write";
      filePath?: string;
      lineCount?: number;
      preview?: string;
    }
  | {
      kind: "plan";
      items: PlanChecklistItem[];
    }
  | {
      kind: "question";
      questions: QuestionStepItem[];
      answerSummary?: string;
    }
  | {
      kind: "subagent";
      action: SubagentActionKind;
      agentLabel?: string;
      prompt?: string;
      resultPreview?: string;
      agentStatuses?: SubagentStatusEntry[];
    }
  | {
      kind: "other";
    };

const COMMAND_TOOL_RE = /^(?:bash|shell|exec_command|run_command|terminal|sh|zsh|cmd)$/i;
const PATCH_TOOL_RE = /(?:edit|patch|diff|replace|apply_patch|str_replace)/i;
const PLAN_TOOL_RE = /(?:todo|update_plan|update_steps|task_list|plan_write|write_todos)/i;
const MAX_DIFF_PREVIEW_LINES = 60;
const COMMAND_TAIL_LINES = 5;

function tryParseJsonObject(raw?: string): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function extractCommandText(step: ToolShapeInput, jsonDetail: Record<string, unknown> | null): string {
  if (jsonDetail) {
    const cmd = firstString(jsonDetail, ["command", "cmd", "CommandLine", "script"]);
    if (cmd) return cmd;
  }
  const firstLine = step.detail
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine || step.title;
}

function extractTailLines(output?: string): { tailLines: string[]; totalOutputLines: number; truncated: boolean } {
  if (!output) return { tailLines: [], totalOutputLines: 0, truncated: false };
  const rawLines = output.replace(/\r\n/g, "\n").split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const totalOutputLines = rawLines.length;
  if (totalOutputLines <= COMMAND_TAIL_LINES) {
    return { tailLines: rawLines, totalOutputLines, truncated: false };
  }
  return {
    tailLines: rawLines.slice(-COMMAND_TAIL_LINES),
    totalOutputLines,
    truncated: true,
  };
}

function parseUnifiedDiff(text: string): {
  filePath?: string;
  additions: number;
  deletions: number;
  diffLines: DiffPreviewLine[];
  truncated: boolean;
} | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let sawDiffMarker = false;
  let filePath: string | undefined;
  let additions = 0;
  let deletions = 0;
  const diffLines: DiffPreviewLine[] = [];

  for (const line of lines) {
    if (line.startsWith("*** Update File:") || line.startsWith("*** Add File:")) {
      sawDiffMarker = true;
      const candidate = line.replace(/^\*\*\*\s+(?:Update|Add)\s+File:\s*/i, "").trim();
      if (candidate && !filePath) filePath = candidate;
      continue;
    }
    if (line.startsWith("+++ ")) {
      sawDiffMarker = true;
      const candidate = line.slice(4).trim().replace(/^b\//, "");
      if (candidate && candidate !== "/dev/null" && !filePath) filePath = candidate;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("diff --git ")) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("@@")) {
      sawDiffMarker = true;
      if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
        diffLines.push({ kind: "hunk", text: line });
      }
      continue;
    }
    if (sawDiffMarker) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        additions += 1;
        if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
          diffLines.push({ kind: "add", text: line });
        }
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        deletions += 1;
        if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
          diffLines.push({ kind: "del", text: line });
        }
      } else if (line.startsWith(" ") || line === "") {
        if (diffLines.length < MAX_DIFF_PREVIEW_LINES && diffLines.length > 0) {
          diffLines.push({ kind: "ctx", text: line });
        }
      }
    }
  }

  if (!sawDiffMarker || (additions === 0 && deletions === 0 && diffLines.length === 0)) {
    return null;
  }

  const totalBodyLines = additions + deletions;
  return {
    filePath,
    additions,
    deletions,
    diffLines,
    truncated: totalBodyLines > MAX_DIFF_PREVIEW_LINES || diffLines.length >= MAX_DIFF_PREVIEW_LINES,
  };
}

function buildReplacementDiff(
  oldText: string,
  newText: string,
  filePath?: string,
): {
  filePath?: string;
  additions: number;
  deletions: number;
  diffLines: DiffPreviewLine[];
  truncated: boolean;
} {
  const oldLines = oldText === "" ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
  const newLines = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
  const diffLines: DiffPreviewLine[] = [];
  for (const line of oldLines) {
    if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
      diffLines.push({ kind: "del", text: `-${line}` });
    }
  }
  for (const line of newLines) {
    if (diffLines.length < MAX_DIFF_PREVIEW_LINES) {
      diffLines.push({ kind: "add", text: `+${line}` });
    }
  }
  const totalLines = oldLines.length + newLines.length;
  return {
    filePath,
    additions: newLines.length,
    deletions: oldLines.length,
    diffLines,
    truncated: totalLines > MAX_DIFF_PREVIEW_LINES,
  };
}

function normalizePlanStatus(raw: unknown): PlanChecklistItem["status"] {
  if (typeof raw !== "string") return "pending";
  const lower = raw.trim().toLowerCase();
  if (lower === "done" || lower === "completed" || lower === "complete" || lower === "passed") {
    return "done";
  }
  if (lower === "in_progress" || lower === "in-progress" || lower === "running" || lower === "active") {
    return "in_progress";
  }
  if (lower === "cancelled" || lower === "canceled" || lower === "skipped") {
    return "cancelled";
  }
  return "pending";
}

function parsePlanItems(step: ToolShapeInput, jsonDetail: Record<string, unknown> | null): PlanChecklistItem[] | null {
  const candidates: unknown[] = [];
  if (jsonDetail) {
    const arr = jsonDetail.todos ?? jsonDetail.steps ?? jsonDetail.plan ?? jsonDetail.items;
    if (Array.isArray(arr)) candidates.push(...arr);
  }
  if (candidates.length > 0) {
    const items: PlanChecklistItem[] = [];
    for (const entry of candidates) {
      if (typeof entry === "string" && entry.trim()) {
        items.push({ label: entry.trim(), status: "pending" });
      } else if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const label = firstString(rec, ["content", "title", "step", "label", "text", "description"]);
        if (label) {
          items.push({ label, status: normalizePlanStatus(rec.status ?? rec.state) });
        }
      }
    }
    if (items.length > 0) return items;
  }

  const text = `${step.detail ?? ""}\n${step.output ?? ""}`;
  const checklist: PlanChecklistItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s+\[([ xX~-])\]\s+(.+)$/);
    if (!match) continue;
    const mark = match[1]!;
    const label = match[2]!.trim();
    if (!label) continue;
    checklist.push({
      label,
      status:
        mark === "x" || mark === "X"
          ? "done"
          : mark === "~"
            ? "in_progress"
            : mark === "-"
              ? "cancelled"
              : "pending",
    });
  }
  return checklist.length > 0 ? checklist : null;
}

function parseQuestionStepItems(jsonDetail: Record<string, unknown> | null): QuestionStepItem[] {
  if (!jsonDetail) return [];
  let rawQuestions = jsonDetail.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rawQuestions)) return [];
  const items: QuestionStepItem[] = [];
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const question =
      typeof rec.question === "string" && rec.question.trim()
        ? rec.question.trim()
        : typeof rec.title === "string" && rec.title.trim()
          ? rec.title.trim()
          : "";
    if (!question) continue;
    const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
    const multiSelect = rec.is_multi_select === true || rec.isMultiSelect === true;
    const options: QuestionStepOption[] = [];
    if (Array.isArray(rec.options)) {
      for (const rawOpt of rec.options) {
        if (typeof rawOpt === "string" && rawOpt.trim()) {
          const parsed = parseRecommendedLabel(rawOpt);
          options.push({
            label: parsed.label || rawOpt.trim(),
            ...(parsed.recommended ? { recommended: true } : {}),
          });
        } else if (rawOpt && typeof rawOpt === "object" && !Array.isArray(rawOpt)) {
          const oRec = rawOpt as Record<string, unknown>;
          const rawLabel =
            typeof oRec.label === "string"
              ? oRec.label
              : typeof oRec.title === "string"
                ? oRec.title
                : typeof oRec.value === "string"
                  ? oRec.value
                  : "";
          if (!rawLabel.trim()) continue;
          const parsed = parseRecommendedLabel(rawLabel);
          const description =
            typeof oRec.description === "string" && oRec.description.trim() ? oRec.description.trim() : undefined;
          options.push({
            label: parsed.label || rawLabel.trim(),
            ...(description ? { description } : {}),
            ...(parsed.recommended ? { recommended: true } : {}),
          });
        }
      }
    }
    items.push({
      ...(header ? { header } : {}),
      question,
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }
  return items;
}

function inferSubagentAction(toolName: string, jsonDetail: Record<string, unknown> | null): SubagentActionKind {
  const raw = (jsonDetail ? firstString(jsonDetail, ["tool", "action"]) : undefined) ?? toolName;
  const lower = raw.trim().toLowerCase();
  if (/^wait(?:_agent)?$|\bwait_agent\b/.test(lower)) return "wait";
  if (/^close(?:_agent)?$|\bclose_agent\b/.test(lower)) return "close";
  if (/^(?:send_input|send_message|message)$/.test(lower)) return "message";
  if (/^(?:spawn_agent|spawn|invoke_subagent|delegate|collab_agent|collab_tool)$/.test(lower)) return "spawn";
  return "run";
}

function parseSubagentOutput(output?: string): {
  resultPreview?: string;
  agentStatuses?: SubagentStatusEntry[];
} {
  if (!output || !output.trim()) return {};
  const trimmed = output.trim();
  const parsed = tryParseJsonObject(trimmed);
  if (parsed) {
    const statuses: SubagentStatusEntry[] = [];
    const previews: string[] = [];
    for (const [id, rawVal] of Object.entries(parsed)) {
      if (typeof rawVal === "string" && rawVal.trim()) {
        statuses.push({ id, status: rawVal.trim() });
      } else if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
        const rec = rawVal as Record<string, unknown>;
        const st = firstString(rec, ["status", "state"]);
        const msg = firstString(rec, ["message", "summary", "result", "output", "error", "completed"]);
        if (st) statuses.push({ id, status: st });
        else if (typeof rec.completed === "string" && rec.completed.trim()) {
          statuses.push({ id, status: "completed" });
        }
        if (msg) previews.push(msg);
      }
    }
    if (statuses.length > 0 || previews.length > 0) {
      const preview = previews.length > 0 ? previews.join("\n\n").slice(0, 2000) : undefined;
      return {
        ...(preview ? { resultPreview: preview } : {}),
        ...(statuses.length > 0 ? { agentStatuses: statuses.slice(0, 16) } : {}),
      };
    }
    const direct = firstString(parsed, ["result", "summary", "output", "message", "text"]);
    if (direct) return { resultPreview: direct.slice(0, 2000) };
  }
  const statusMatch = /^status=(\S+)$/i.exec(trimmed);
  if (statusMatch) {
    return { agentStatuses: [{ id: "agent", status: statusMatch[1]! }] };
  }
  return { resultPreview: trimmed.slice(0, 2000) };
}

export function inferToolShape(step: ToolShapeInput): ToolShape {
  if (step.kind !== "tool") return { kind: "other" };
  const toolName = step.toolName ?? "";
  const jsonDetail = tryParseJsonObject(step.detail);

  // 0. Interactive question / elicitation tools (AGY ask_question, Codex request_user_input, ACP question/elicitation)
  if (isUserInteractionTool(toolName)) {
    const questions = parseQuestionStepItems(jsonDetail);
    return {
      kind: "question",
      questions,
      ...(step.output?.trim() ? { answerSummary: step.output.trim() } : {}),
    };
  }

  // 0.5 Native subagent / collab agent tools
  if (step.category === "subagent") {
    const action = inferSubagentAction(toolName, jsonDetail);
    const agentLabel = jsonDetail
      ? firstString(jsonDetail, ["nickname", "agentType", "agent_type", "role", "subagent_type", "agent", "name"])
      : undefined;
    const prompt = jsonDetail
      ? firstString(jsonDetail, ["prompt", "message", "objective", "description", "task"])
      : undefined;
    const parsedOut = parseSubagentOutput(step.output);
    return {
      kind: "subagent",
      action,
      ...(agentLabel ? { agentLabel } : {}),
      ...(prompt ? { prompt } : {}),
      ...(parsedOut.resultPreview ? { resultPreview: parsedOut.resultPreview } : {}),
      ...(parsedOut.agentStatuses ? { agentStatuses: parsedOut.agentStatuses } : {}),
    };
  }

  // 1. Plan / todo checklist tools
  if (PLAN_TOOL_RE.test(toolName)) {
    const items = parsePlanItems(step, jsonDetail);
    if (items && items.length > 0) {
      return { kind: "plan", items };
    }
  }

  // 2. Shell / CLI command tools
  if (step.category === "bash" || step.category === "mgs_cli" || COMMAND_TOOL_RE.test(toolName)) {
    const command = extractCommandText(step, jsonDetail);
    const { tailLines, totalOutputLines, truncated } = extractTailLines(step.output);
    const exitCode =
      typeof step.exitCode === "number"
        ? step.exitCode
        : step.status === "error"
          ? 1
          : step.status === "done"
            ? 0
            : null;
    return {
      kind: "command",
      command,
      exitCode,
      tailLines,
      totalOutputLines,
      truncated,
    };
  }

  // 3. Patch / diff tools
  const filePath =
    step.filesTouched?.[0] ||
    (jsonDetail ? firstString(jsonDetail, ["path", "Path", "file_path", "filePath", "filename"]) : undefined);

  if (step.category === "write" || PATCH_TOOL_RE.test(toolName)) {
    if (jsonDetail) {
      const oldText =
        typeof jsonDetail.old_string === "string"
          ? jsonDetail.old_string
          : typeof jsonDetail.Target === "string"
            ? jsonDetail.Target
            : typeof jsonDetail.target === "string"
              ? jsonDetail.target
              : undefined;
      const newText =
        typeof jsonDetail.new_string === "string"
          ? jsonDetail.new_string
          : typeof jsonDetail.Replacement === "string"
            ? jsonDetail.Replacement
            : typeof jsonDetail.replacement === "string"
              ? jsonDetail.replacement
              : undefined;
      if (oldText !== undefined && newText !== undefined) {
        const built = buildReplacementDiff(oldText, newText, filePath);
        return { kind: "patch", ...built };
      }

      if (Array.isArray(jsonDetail.Edits) && jsonDetail.Edits.length > 0) {
        let additions = 0;
        let deletions = 0;
        const diffLines: DiffPreviewLine[] = [];
        let truncated = false;
        for (const edit of jsonDetail.Edits) {
          if (!edit || typeof edit !== "object") continue;
          const rec = edit as Record<string, unknown>;
          const t = typeof rec.Target === "string" ? rec.Target : "";
          const r = typeof rec.Replacement === "string" ? rec.Replacement : "";
          const part = buildReplacementDiff(t, r, filePath);
          additions += part.additions;
          deletions += part.deletions;
          for (const dl of part.diffLines) {
            if (diffLines.length < MAX_DIFF_PREVIEW_LINES) diffLines.push(dl);
            else truncated = true;
          }
          if (part.truncated) truncated = true;
        }
        if (additions > 0 || deletions > 0) {
          return { kind: "patch", filePath, additions, deletions, diffLines, truncated };
        }
      }
    }

    const parsedFromDetail = step.detail ? parseUnifiedDiff(step.detail) : null;
    if (parsedFromDetail) {
      return {
        kind: "patch",
        ...parsedFromDetail,
        filePath: filePath || parsedFromDetail.filePath,
      };
    }

    const parsedFromOutput = step.output ? parseUnifiedDiff(step.output) : null;
    if (parsedFromOutput) {
      return {
        kind: "patch",
        ...parsedFromOutput,
        filePath: filePath || parsedFromOutput.filePath,
      };
    }

    // 4. Plain write_file / create file
    if (step.category === "write") {
      const content = jsonDetail
        ? firstString(jsonDetail, ["content", "Content", "text"])
        : undefined;
      const lineCount = content ? content.replace(/\r\n/g, "\n").split("\n").length : undefined;
      const preview = content
        ? content.replace(/\r\n/g, "\n").split("\n").slice(0, 8).join("\n")
        : undefined;
      return {
        kind: "write",
        filePath,
        lineCount,
        preview,
      };
    }
  }

  return { kind: "other" };
}

export interface LiveReplyDeltaInput {
  text: string;
  thinking?: string;
  segmentText?: string;
  retainedSegments?: string[];
  pendingSegments?: string[];
  trackedBoundaries?: readonly {
    seq: number;
    kind: "assistant.message" | "tool.start";
    text?: string;
    phase?: "commentary" | "final_answer";
    toolName?: string;
    preToolText?: string;
  }[];
  hasTrackedSegments?: boolean;
}

/**
 * Resolve the live reply markdown shown during a running turn using the exact same
 * pre-tool commentary partitioning rules as backend persistence (`partitionTraceAssistantMessages`).
 * Prefers untruncated delta segments tracked in `streamStore` so long replies are never clipped
 * by bounded trace text or the 400-event trace ring buffer, falling back to trace events on reload.
 */
export function resolveLiveReplyText(
  events: readonly RunTraceEvent[],
  delta?: LiveReplyDeltaInput,
): string {
  const { answerSegments, allAssistantMessages } = partitionTraceAssistantMessages(events);
  const hasTraceMessages = allAssistantMessages.length > 0;
  const hasToolStart = events.some((ev) => ev.type === "tool.start");
  const useTrackedDelta = Boolean(delta?.hasTrackedSegments);

  // Unflushed streaming tokens after the most recent tool.start or assistant.message
  const trailing = (
    delta?.segmentText ?? (useTrackedDelta || hasTraceMessages || hasToolStart ? "" : (delta?.text ?? ""))
  ).trim();

  const parts: string[] = [];
  let lastFlushedSegment = "";
  if (useTrackedDelta) {
    if (delta?.retainedSegments && delta.retainedSegments.length > 0) {
      parts.push(...delta.retainedSegments);
    }
    if (delta?.pendingSegments && delta.pendingSegments.length > 0) {
      parts.push(...delta.pendingSegments);
    }
    lastFlushedSegment = parts[parts.length - 1] ?? "";
  } else if (hasTraceMessages) {
    parts.push(...answerSegments);
    lastFlushedSegment = allAssistantMessages[allAssistantMessages.length - 1] ?? "";
  } else if (delta?.retainedSegments && delta.retainedSegments.length > 0) {
    parts.push(...delta.retainedSegments);
    lastFlushedSegment = parts[parts.length - 1] ?? "";
  }

  if (trailing) {
    const alreadyFlushed =
      Boolean(lastFlushedSegment) &&
      (lastFlushedSegment === trailing || lastFlushedSegment.endsWith(trailing));
    if (!alreadyFlushed) {
      parts.push(trailing);
    }
  }

  // Fallback for drivers that emit delta.text without assistant.message or tool.start
  if (parts.length === 0 && !useTrackedDelta && !hasTraceMessages && !hasToolStart && delta?.text.trim()) {
    return delta.text.trim();
  }

  return parts.join("\n\n").trim();
}

/**
 * Compute the highest trace sequence number of any event that creates a timeline step or
 * flushes preceding assistant prose into the timeline (`thinking`, `tool.start`, orphan
 * `tool.end`, `context.compaction`, `user.steer`, `approval.requested`, or denied
 * `approval.resolved`). Shared between `buildProcessTimeline` and `resolveTrailingLiveText`
 * so that no `assistant.message` can ever be duplicated or dropped between both views.
 */
export function findLastTimelineStepSeq(
  events: readonly RunTraceEvent[],
  delta?: LiveReplyDeltaInput,
): number {
  const startedCallIds = new Set<string>();
  let lastStepSeq = -1;

  for (const ev of events) {
    if (ev.type === "thinking") {
      if (ev.text.trim() && ev.seq > lastStepSeq) lastStepSeq = ev.seq;
    } else if (ev.type === "tool.start") {
      startedCallIds.add(ev.callId);
      if (ev.seq > lastStepSeq) lastStepSeq = ev.seq;
    } else if (ev.type === "tool.end") {
      // Only an orphan tool.end (no prior tool.start for this callId) creates a new timeline node.
      if (!startedCallIds.has(ev.callId)) {
        startedCallIds.add(ev.callId);
        if (ev.seq > lastStepSeq) lastStepSeq = ev.seq;
      }
    } else if (
      ev.type === "context.compaction" ||
      ev.type === "user.steer" ||
      ev.type === "approval.requested" ||
      (ev.type === "approval.resolved" &&
        (ev.resolution === "denied" || ev.resolution === "auto_denied" || ev.resolution === "cancelled"))
    ) {
      if (ev.seq > lastStepSeq) lastStepSeq = ev.seq;
    }
  }

  if (delta?.trackedBoundaries) {
    for (const b of delta.trackedBoundaries) {
      if (b.kind === "tool.start" && b.seq > lastStepSeq) {
        lastStepSeq = b.seq;
      }
    }
  }

  return lastStepSeq;
}

/**
 * Resolve ONLY the trailing live prose that occurs AFTER the last timeline step
 * (`thinking`, `tool.start`, or orphan `tool.end`), for the flat append-only interleaved timeline.
 * Earlier intermediate prose (whether brief commentary or substantial markdown) stays
 * chronologically in place inside the timeline above the tools/thinking that followed it—
 * never teleporting or inverting order.
 */
export function resolveTrailingLiveText(
  events: readonly RunTraceEvent[],
  delta?: LiveReplyDeltaInput,
  hasLiveThinking = false,
): string {
  const lastStepSeq = findLastTimelineStepSeq(events, delta);

  // Build map of untruncated assistant.message text by seq from trackedBoundaries.
  const untruncatedBySeq = new Map<number, string>();
  if (delta?.trackedBoundaries) {
    for (const b of delta.trackedBoundaries) {
      if (b.kind === "assistant.message" && b.text?.trim()) {
        untruncatedBySeq.set(b.seq, b.text.trim());
      }
    }
  }

  // Collect assistant.message segments emitted strictly AFTER the last step.
  const trailingParts: string[] = [];
  const seenSeqs = new Set<number>();
  for (const ev of events) {
    if (ev.type === "assistant.message" && ev.seq > lastStepSeq) {
      const clean = (untruncatedBySeq.get(ev.seq) ?? ev.text).trim();
      if (clean) {
        trailingParts.push(clean);
        seenSeqs.add(ev.seq);
      }
    }
  }
  if (delta?.trackedBoundaries) {
    for (const b of delta.trackedBoundaries) {
      if (b.kind === "assistant.message" && b.seq > lastStepSeq && !seenSeqs.has(b.seq)) {
        const clean = b.text?.trim() ?? "";
        if (clean) {
          trailingParts.push(clean);
          seenSeqs.add(b.seq);
        }
      }
    }
  }

  // If live thinking is actively streaming AFTER flushed prose, those flushed prose items
  // belong inside the timeline ABOVE live-thinking (only unflushed delta after thinking stays trailing).
  const baseParts = hasLiveThinking ? [] : trailingParts;
  const lastFlushed = baseParts[baseParts.length - 1] ?? "";

  const hasAnyHistory = lastStepSeq >= 0 || seenSeqs.size > 0 || Boolean(delta?.hasTrackedSegments);
  const rawTrailing = (
    delta?.segmentText ?? (hasAnyHistory ? "" : (delta?.text ?? ""))
  ).trim();

  if (rawTrailing) {
    const alreadyFlushed =
      Boolean(lastFlushed) &&
      (lastFlushed === rawTrailing || lastFlushed.endsWith(rawTrailing));
    if (!alreadyFlushed) {
      baseParts.push(rawTrailing);
    }
  }

  if (baseParts.length === 0 && !hasAnyHistory && !hasLiveThinking && delta?.text.trim()) {
    return delta.text.trim();
  }

  return baseParts.join("\n\n").trim();
}

export { isBriefPreToolCommentary, matchRenderedProsePrefix, stripRenderedProsePrefix };
