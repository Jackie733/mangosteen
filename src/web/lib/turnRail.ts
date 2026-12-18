import type { AgentRunRecord, TaskMessage } from "../../core/types.ts";
import type { LiveRunInfo } from "../api.ts";
import { splitMessageWithPasteBlocks } from "./composerPaste.ts";

export const MIN_TURN_RAIL_COUNT = 2;
const MAX_PREVIEW_CHARS = 180;
const EDGE_TOLERANCE_PX = 8;

export type TurnRailStatus = "running" | "failed" | "cancelled";

export interface TurnRailItem {
  id: string;
  index: number;
  turnNumber: number;
  at: number;
  previewText: string;
  badge?: string;
  attachmentCount: number;
  status?: TurnRailStatus;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncatePreview(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildTurnPreviewText(msg: TaskMessage): string {
  let raw = msg.text;
  if (raw && msg.pasteBlocks && msg.pasteBlocks.length > 0) {
    const segments = splitMessageWithPasteBlocks(raw, msg.pasteBlocks);
    raw = segments
      .map((seg) =>
        seg.type === "paste"
          ? `[${seg.block.kind === "code" ? "粘贴代码" : "粘贴文本"} · ${seg.block.lineCount} 行]`
          : seg.text,
      )
      .join(" ");
  }

  const normalized = collapseWhitespace(raw);
  if (normalized) {
    return truncatePreview(normalized);
  }

  if (msg.slashCommand) {
    return `/${msg.slashCommand}`;
  }
  if (msg.skillName) {
    return `skill:${msg.skillName}`;
  }
  if (msg.attachments && msg.attachments.length > 0) {
    const count = msg.attachments.length;
    const allImages = msg.attachments.every((a) => a.mimeType.startsWith("image/"));
    if (allImages) {
      return count > 1 ? `[图片] ×${count}` : `[图片] ${msg.attachments[0]!.name}`;
    }
    return count > 1
      ? `[附件] ${msg.attachments[0]!.name} 等 ${count} 个`
      : `[附件] ${msg.attachments[0]!.name}`;
  }
  if (msg.mentions && msg.mentions.length > 0) {
    const count = msg.mentions.length;
    const first = msg.mentions[0]!;
    return count > 1 ? `@${first.path} 等 ${count} 处` : `@${first.path}`;
  }
  return "（空消息）";
}

function resolveTurnBadge(msg: TaskMessage, previewText: string): string | undefined {
  if (msg.slashCommand) {
    const label = `/${msg.slashCommand}`;
    return previewText === label ? undefined : label;
  }
  if (msg.skillName) {
    const label = `skill:${msg.skillName}`;
    return previewText === label ? undefined : label;
  }
  if (msg.mode === "plan") {
    return "Plan";
  }
  return undefined;
}

export function buildTurnRailItems(
  messages: readonly TaskMessage[],
  runs: readonly AgentRunRecord[] = [],
  activeRun: LiveRunInfo | null = null,
): TurnRailItem[] {
  const runsById = new Map<string, AgentRunRecord>();
  for (const run of runs) {
    runsById.set(run.id, run);
  }

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === "user") {
      userIndices.push(i);
    }
  }

  const hasLiveTurnRun = Boolean(
    activeRun && activeRun.status === "running" && activeRun.action !== "summarize",
  );

  return userIndices.map((msgIndex, turnIdx) => {
    const msg = messages[msgIndex]!;
    const nextUserIndex = userIndices[turnIdx + 1] ?? messages.length;
    const isLastTurn = turnIdx === userIndices.length - 1;

    let status: TurnRailStatus | undefined;
    if (isLastTurn && hasLiveTurnRun) {
      status = "running";
    } else {
      for (let j = nextUserIndex - 1; j > msgIndex; j--) {
        const reply = messages[j]!;
        if (reply.role === "assistant" && reply.runId) {
          const rec = runsById.get(reply.runId);
          if (rec?.status === "failed") {
            status = "failed";
          } else if (rec?.status === "cancelled") {
            status = "cancelled";
          }
          break;
        }
      }
    }

    const previewText = buildTurnPreviewText(msg);
    const badge = resolveTurnBadge(msg, previewText);

    return {
      id: msg.id,
      index: turnIdx,
      turnNumber: turnIdx + 1,
      at: msg.at,
      previewText,
      badge,
      attachmentCount: msg.attachments?.length ?? 0,
      status,
    };
  });
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatTurnTimestamp(at: number, now: number = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const ref = new Date(now);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameYear = d.getFullYear() === ref.getFullYear();
  if (sameYear && d.getMonth() === ref.getMonth() && d.getDate() === ref.getDate()) {
    return hhmm;
  }
  const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (sameYear) {
    return `${mmdd} ${hhmm}`;
  }
  return `${d.getFullYear()}-${mmdd} ${hhmm}`;
}

export function resolveActiveTurnIndex(params: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  viewportTop: number;
  itemTops: readonly number[];
  pinnedIndex?: number | null;
}): number {
  const { scrollTop, scrollHeight, clientHeight, viewportTop, itemTops, pinnedIndex } = params;
  if (itemTops.length === 0) return -1;
  if (
    pinnedIndex !== null &&
    pinnedIndex !== undefined &&
    pinnedIndex >= 0 &&
    pinnedIndex < itemTops.length
  ) {
    return pinnedIndex;
  }
  if (itemTops.length === 1) return 0;

  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (maxScroll - scrollTop <= EDGE_TOLERANCE_PX) {
    return itemTops.length - 1;
  }
  if (scrollTop <= EDGE_TOLERANCE_PX) {
    return 0;
  }

  const anchorOffset = Math.min(120, Math.max(32, clientHeight * 0.25));
  const anchorY = viewportTop + anchorOffset;

  let active = 0;
  for (let i = 0; i < itemTops.length; i++) {
    if (itemTops[i]! <= anchorY) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

export function clampPopoverTop(
  dotCenterY: number,
  cardHeight: number,
  containerHeight: number,
  padding = 12,
): number {
  const idealTop = dotCenterY - cardHeight / 2;
  const maxTop = Math.max(padding, containerHeight - cardHeight - padding);
  return Math.max(padding, Math.min(maxTop, idealTop));
}
