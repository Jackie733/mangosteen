import { create } from "zustand";
import type {
  AttachmentMeta,
  QueuedTurn,
  SlashCommandKind,
  TaskFileMention,
  TaskInteractionMode,
  TaskMessage,
  TaskPasteBlock,
} from "../../core/types.ts";

export interface OptimisticUserMessage {
  tempId: string;
  projectId: string | null;
  taskId: string | null;
  dispatch: "send" | "steer";
  text: string;
  sentAt: number;
  mode?: TaskInteractionMode;
  slashCommand?: SlashCommandKind;
  skillName?: string;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  pasteBlocks?: TaskPasteBlock[];
  /** Persisted message ID at the moment of dispatch; deduplication only considers messages after this anchor. */
  baselineLastMessageId: string | null;
  /** True while creating a brand-new task from the blank canvas (`taskId === null`). */
  creatingTask?: boolean;
  /** Contextual status label shown while creating a task (e.g. preparing worktree vs session). */
  creatingLabel?: string;
}

export interface OptimisticQueuedTurn {
  tempId: string;
  projectId: string | null;
  taskId: string;
  text: string;
  mode: TaskInteractionMode;
  createdAt: number;
  baselineQueuedIds: string[];
}

export function optimisticTaskKey(projectId: string | null | undefined, taskId: string | null | undefined): string {
  return `${projectId ?? "__local__"}::${taskId ?? "__new__"}`;
}

export const EMPTY_OPTIMISTIC_MESSAGES: OptimisticUserMessage[] = [];
export const EMPTY_OPTIMISTIC_QUEUED: OptimisticQueuedTurn[] = [];

/**
 * Filters out optimistic user messages that have already been confirmed in persisted `messages`
 * (strictly scanning messages appearing after each optimistic entry's `baselineLastMessageId`).
 */
export function filterUnconfirmedOptimisticMessages(
  optimisticMessages: readonly OptimisticUserMessage[],
  persistedMessages: readonly TaskMessage[],
): OptimisticUserMessage[] {
  if (optimisticMessages.length === 0) return [];
  if (persistedMessages.length === 0) return [...optimisticMessages];

  const matchedPersistedIds = new Set<string>();
  const kept: OptimisticUserMessage[] = [];

  for (const opt of optimisticMessages) {
    let startIdx = 0;
    if (opt.baselineLastMessageId) {
      const idx = persistedMessages.findIndex((m) => m.id === opt.baselineLastMessageId);
      if (idx >= 0) startIdx = idx + 1;
    }
    const normOptText = opt.text.trim();
    let matchedId: string | null = null;
    for (let i = startIdx; i < persistedMessages.length; i++) {
      const candidate = persistedMessages[i]!;
      if (candidate.role !== "user") continue;
      if (matchedPersistedIds.has(candidate.id)) continue;
      if (candidate.text.trim() === normOptText && candidate.at >= opt.sentAt - 10_000) {
        matchedId = candidate.id;
        break;
      }
    }
    if (matchedId) {
      matchedPersistedIds.add(matchedId);
    } else {
      kept.push(opt);
    }
  }

  return kept;
}

/**
 * Filters out optimistic queued turns that already exist in persisted `queuedTurns`.
 */
export function filterUnconfirmedOptimisticQueued(
  optimisticQueued: readonly OptimisticQueuedTurn[],
  persistedQueued: readonly QueuedTurn[],
): OptimisticQueuedTurn[] {
  if (optimisticQueued.length === 0) return [];
  if (persistedQueued.length === 0) return [...optimisticQueued];

  const matchedIds = new Set<string>();
  const kept: OptimisticQueuedTurn[] = [];
  for (const opt of optimisticQueued) {
    const baseline = new Set(opt.baselineQueuedIds);
    const norm = opt.text.trim();
    const found = persistedQueued.find(
      (q) => !baseline.has(q.id) && !matchedIds.has(q.id) && q.text.trim() === norm,
    );
    if (found) {
      matchedIds.add(found.id);
    } else {
      kept.push(opt);
    }
  }
  return kept;
}

interface OptimisticStoreState {
  messagesByKey: Record<string, OptimisticUserMessage[]>;
  queuedByKey: Record<string, OptimisticQueuedTurn[]>;

  addMessage: (msg: OptimisticUserMessage) => void;
  removeMessage: (projectId: string | null, taskId: string | null, tempId: string) => void;
  addQueuedTurn: (item: OptimisticQueuedTurn) => void;
  removeQueuedTurn: (projectId: string | null, taskId: string, tempId: string) => void;
  promoteMessageToQueue: (
    projectId: string | null,
    taskId: string,
    tempId: string,
    baselineQueuedIds?: string[],
  ) => void;
  clearTask: (projectId: string | null, taskId: string | null) => void;
  resetAll: () => void;
}

export const useOptimisticStore = create<OptimisticStoreState>((set) => ({
  messagesByKey: {},
  queuedByKey: {},

  addMessage: (msg) =>
    set((state) => {
      const key = optimisticTaskKey(msg.projectId, msg.taskId);
      const prev = state.messagesByKey[key] ?? [];
      return {
        messagesByKey: {
          ...state.messagesByKey,
          [key]: [...prev.filter((m) => m.tempId !== msg.tempId), msg],
        },
      };
    }),

  removeMessage: (projectId, taskId, tempId) =>
    set((state) => {
      const key = optimisticTaskKey(projectId, taskId);
      const prev = state.messagesByKey[key];
      if (!prev || prev.length === 0) return state;
      const nextList = prev.filter((m) => m.tempId !== tempId);
      if (nextList.length === prev.length) return state;
      const nextMap = { ...state.messagesByKey };
      if (nextList.length > 0) nextMap[key] = nextList;
      else delete nextMap[key];
      return { messagesByKey: nextMap };
    }),

  addQueuedTurn: (item) =>
    set((state) => {
      const key = optimisticTaskKey(item.projectId, item.taskId);
      const prev = state.queuedByKey[key] ?? [];
      return {
        queuedByKey: {
          ...state.queuedByKey,
          [key]: [...prev.filter((q) => q.tempId !== item.tempId), item],
        },
      };
    }),

  removeQueuedTurn: (projectId, taskId, tempId) =>
    set((state) => {
      const key = optimisticTaskKey(projectId, taskId);
      const prev = state.queuedByKey[key];
      if (!prev || prev.length === 0) return state;
      const nextList = prev.filter((q) => q.tempId !== tempId);
      if (nextList.length === prev.length) return state;
      const nextMap = { ...state.queuedByKey };
      if (nextList.length > 0) nextMap[key] = nextList;
      else delete nextMap[key];
      return { queuedByKey: nextMap };
    }),

  promoteMessageToQueue: (projectId, taskId, tempId, baselineQueuedIds = []) =>
    set((state) => {
      const key = optimisticTaskKey(projectId, taskId);
      const prevMsgs = state.messagesByKey[key] ?? [];
      const target = prevMsgs.find((m) => m.tempId === tempId);
      if (!target) return state;
      const nextMsgs = prevMsgs.filter((m) => m.tempId !== tempId);
      const nextMsgMap = { ...state.messagesByKey };
      if (nextMsgs.length > 0) nextMsgMap[key] = nextMsgs;
      else delete nextMsgMap[key];

      const prevQueued = state.queuedByKey[key] ?? [];
      const queuedItem: OptimisticQueuedTurn = {
        tempId: target.tempId,
        projectId,
        taskId,
        text: target.text,
        mode: target.mode ?? "auto",
        createdAt: target.sentAt,
        baselineQueuedIds,
      };
      return {
        messagesByKey: nextMsgMap,
        queuedByKey: {
          ...state.queuedByKey,
          [key]: [...prevQueued.filter((q) => q.tempId !== tempId), queuedItem],
        },
      };
    }),

  clearTask: (projectId, taskId) =>
    set((state) => {
      const key = optimisticTaskKey(projectId, taskId);
      const hasMsg = key in state.messagesByKey;
      const hasQ = key in state.queuedByKey;
      if (!hasMsg && !hasQ) return state;
      const nextMsgMap = hasMsg ? { ...state.messagesByKey } : state.messagesByKey;
      const nextQMap = hasQ ? { ...state.queuedByKey } : state.queuedByKey;
      if (hasMsg) delete nextMsgMap[key];
      if (hasQ) delete nextQMap[key];
      return { messagesByKey: nextMsgMap, queuedByKey: nextQMap };
    }),

  resetAll: () => set({ messagesByKey: {}, queuedByKey: {} }),
}));
