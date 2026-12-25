import { create } from "zustand";
import type { TaskMessage } from "../../core/types.ts";
import type { OptimisticUserMessage } from "./optimisticStore.ts";

export const MAX_CHAT_SCROLL_ENTRIES = 120;

export type TurnTopAnchorRef =
  | {
      kind: "persisted";
      messageId: string;
    }
  | {
      kind: "optimistic";
      tempId: string;
      text: string;
      sentAt: number;
      baselineLastMessageId: string | null;
      creatingTask: boolean;
    };

export interface ReadingScrollPosition {
  /** Stable `data-scroll-item-key` of the topmost visible feed item. */
  anchorItemKey: string | null;
  /** `itemRect.top - viewportRect.top` at capture time (negative when scrolled inside a tall item). */
  offsetFromViewportTop: number;
  /** Height of the anchored item at capture time, used to clamp negative offsets if reflow shrinks it. */
  anchorItemHeight?: number | null;
  /** Raw `scrollTop` fallback when the anchor item no longer exists (e.g. after rewind). */
  scrollTop: number;
}

export type ScrollIntentState =
  | { mode: "bottom" }
  | { mode: "turn-top" }
  | ({ mode: "reading"; needsSpacer?: boolean } & ReadingScrollPosition);

export type ChatScrollSnapshot =
  | {
      mode: "bottom";
      updatedAt: number;
    }
  | {
      mode: "turn-top";
      anchor: TurnTopAnchorRef;
      updatedAt: number;
    }
  | ({
      mode: "reading";
      /** Present only when the saved reading offset depends on an active turn-top bottom spacer. */
      spacerTurnAnchor?: TurnTopAnchorRef;
      updatedAt: number;
    } & ReadingScrollPosition);

export function makeChatScrollKey(
  projectId: string | null | undefined,
  taskId: string | null | undefined,
): string | null {
  if (!taskId) return null;
  return `${projectId ?? "__local__"}::${taskId}`;
}

/**
 * Validates or upgrades a saved `turn-top` anchor against the current task messages.
 * - Persisted anchors survive as long as the message still exists.
 * - Optimistic anchors stay optimistic if still unconfirmed, or promote to the matching
 *   persisted user message (using the same baseline/text/timestamp rule as `optimisticStore`).
 */
export function resolveRestoredTurnTopAnchor(
  anchor: TurnTopAnchorRef,
  persistedMessages: readonly TaskMessage[],
  unconfirmedOptimistic: readonly OptimisticUserMessage[],
): TurnTopAnchorRef | null {
  if (anchor.kind === "persisted") {
    const exists = persistedMessages.some((m) => m.role === "user" && m.id === anchor.messageId);
    return exists ? anchor : null;
  }

  if (unconfirmedOptimistic.some((o) => o.tempId === anchor.tempId)) {
    return anchor;
  }

  let startIdx = 0;
  if (anchor.baselineLastMessageId) {
    const baselineIdx = persistedMessages.findIndex((m) => m.id === anchor.baselineLastMessageId);
    if (baselineIdx >= 0) startIdx = baselineIdx + 1;
  }
  const normText = anchor.text.trim();
  for (let i = startIdx; i < persistedMessages.length; i++) {
    const candidate = persistedMessages[i]!;
    if (candidate.role !== "user") continue;
    if (candidate.text.trim() === normText && candidate.at >= anchor.sentAt - 10_000) {
      return { kind: "persisted", messageId: candidate.id };
    }
  }
  return null;
}

const MAX_CLAMPED_VISIBLE_TAIL_PX = 48;

/**
 * Computes the restored `scrollTop` for a `reading` snapshot.
 * Uses the live DOM top of the anchored item when present so width changes or layout shifts
 * above the reading point stay anchored; clamps deep negative offsets against the item's
 * current height so widening/reflow never scrolls past the anchored item; falls back to
 * `fallbackScrollTop` when missing.
 */
export function computeReadingRestoreScrollTop(input: {
  currentScrollTop: number;
  viewportTop: number;
  viewportBottom: number;
  anchorItemTop: number | null;
  anchorItemHeight?: number | null;
  savedItemHeight?: number | null;
  savedOffsetFromViewportTop: number;
  fallbackScrollTop: number;
}): number {
  const {
    currentScrollTop,
    viewportTop,
    viewportBottom,
    anchorItemTop,
    anchorItemHeight,
    savedItemHeight,
    savedOffsetFromViewportTop,
    fallbackScrollTop,
  } = input;
  const clampedBottom = Math.max(0, viewportBottom);
  let effectiveOffset = savedOffsetFromViewportTop;
  if (
    anchorItemTop !== null &&
    effectiveOffset < 0 &&
    anchorItemHeight !== null &&
    anchorItemHeight !== undefined &&
    Number.isFinite(anchorItemHeight) &&
    anchorItemHeight > 0
  ) {
    const savedVisibleTail =
      savedItemHeight !== null &&
      savedItemHeight !== undefined &&
      Number.isFinite(savedItemHeight) &&
      savedItemHeight > 0
        ? Math.max(1, savedItemHeight + savedOffsetFromViewportTop)
        : MAX_CLAMPED_VISIBLE_TAIL_PX;
    const minVisibleTail = Math.min(anchorItemHeight, Math.min(MAX_CLAMPED_VISIBLE_TAIL_PX, savedVisibleTail));
    const minOffset = -(anchorItemHeight - minVisibleTail);
    if (effectiveOffset < minOffset) {
      effectiveOffset = minOffset;
    }
  }
  const raw =
    anchorItemTop !== null
      ? currentScrollTop + (anchorItemTop - viewportTop) - effectiveOffset
      : fallbackScrollTop;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(clampedBottom, Math.round(raw)));
}

interface ChatScrollStoreState {
  snapshots: Map<string, ChatScrollSnapshot>;
  getSnapshot: (key: string | null) => ChatScrollSnapshot | null;
  setSnapshot: (key: string | null, snapshot: ChatScrollSnapshot) => void;
  clearSnapshot: (key: string | null) => void;
  resetAll: () => void;
}

export const useChatScrollStore = create<ChatScrollStoreState>((_set, get) => ({
  snapshots: new Map<string, ChatScrollSnapshot>(),

  getSnapshot: (key) => {
    if (!key) return null;
    const map = get().snapshots;
    const found = map.get(key);
    if (!found) return null;
    // Refresh LRU recency on read.
    map.delete(key);
    map.set(key, found);
    return found;
  },

  setSnapshot: (key, snapshot) => {
    if (!key) return;
    const map = get().snapshots;
    map.delete(key);
    map.set(key, snapshot);
    while (map.size > MAX_CHAT_SCROLL_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  },

  clearSnapshot: (key) => {
    if (!key) return;
    get().snapshots.delete(key);
  },

  resetAll: () => {
    get().snapshots.clear();
  },
}));

export function getChatScrollSnapshot(key: string | null): ChatScrollSnapshot | null {
  return useChatScrollStore.getState().getSnapshot(key);
}

export function setChatScrollSnapshot(key: string | null, snapshot: ChatScrollSnapshot): void {
  useChatScrollStore.getState().setSnapshot(key, snapshot);
}

export function clearChatScrollSnapshot(key: string | null): void {
  useChatScrollStore.getState().clearSnapshot(key);
}

export function resetChatScrollStore(): void {
  useChatScrollStore.getState().resetAll();
}
