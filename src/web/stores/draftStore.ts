import { create } from "zustand";
import type {
  AttachmentMeta,
  ModelTarget,
  TaskFileMention,
} from "../../core/types.ts";
import type { BranchSelection } from "./lastBranchStore.ts";
import { validatePlanQuote, type PlanQuoteValidation } from "../lib/planQuotes.ts";
import type { DiffLineComment } from "../lib/diffComments.ts";

export interface PlanQuoteDraft {
  id: string;
  text: string;
}

export interface PasteBlockDraft {
  id: string;
  text: string;
  lineCount: number;
  kind: "code" | "text";
}

export interface TaskComposerDraft {
  text: string;
  useWorktree: boolean;
  branchSelection?: BranchSelection | null;
  runnerOverride: ModelTarget | null;
  attachments: AttachmentMeta[];
  mentions: TaskFileMention[];
  skillName: string | null;
  planQuotes: PlanQuoteDraft[];
  pasteBlocks: PasteBlockDraft[];
  diffComments: DiffLineComment[];
  /** Non-null while rewound message attachments are still being re-uploaded into this draft. */
  restagingAttachmentsToken?: string | null;
}

export const EMPTY_DRAFT: TaskComposerDraft = {
  text: "",
  useWorktree: true,
  branchSelection: null,
  runnerOverride: null,
  attachments: [],
  mentions: [],
  skillName: null,
  planQuotes: [],
  pasteBlocks: [],
  diffComments: [],
  restagingAttachmentsToken: null,
};

export function hasUnsentDraftContent(draft: TaskComposerDraft): boolean {
  return Boolean(
    draft.text.trim() ||
    draft.attachments.length > 0 ||
    draft.mentions.length > 0 ||
    draft.skillName ||
    (draft.planQuotes?.length ?? 0) > 0 ||
    (draft.pasteBlocks?.length ?? 0) > 0 ||
    (draft.diffComments?.length ?? 0) > 0,
  );
}

export interface ClearAfterSendSnapshot {
  text: string;
  attachmentIds: string[];
  mentions: TaskFileMention[];
  planQuoteIds: string[];
  pasteBlockIds?: string[];
  skillName: string | null;
}

export interface DraftRollbackSnapshot {
  text: string;
  attachments: AttachmentMeta[];
  mentions: TaskFileMention[];
  planQuotes: PlanQuoteDraft[];
  pasteBlocks: PasteBlockDraft[];
  skillName: string | null;
}

export type AddPlanQuoteResult = PlanQuoteValidation | { ok: true; quote: PlanQuoteDraft };

interface DraftStoreState {
  draftsByKey: Record<string, TaskComposerDraft>;
  getDraft: (key: string) => TaskComposerDraft;
  patchDraft: (key: string, patch: Partial<TaskComposerDraft>) => void;
  addMention: (key: string, mention: TaskFileMention) => void;
  removeMention: (key: string, path: string) => void;
  addAttachments: (key: string, items: AttachmentMeta[]) => void;
  finishAttachmentRestaging: (key: string, token: string, items: AttachmentMeta[]) => boolean;
  removeAttachment: (key: string, id: string) => void;
  addPlanQuote: (key: string, text: string) => AddPlanQuoteResult;
  removePlanQuote: (key: string, id: string) => void;
  addPasteBlock: (key: string, input: Omit<PasteBlockDraft, "id">) => PasteBlockDraft;
  removePasteBlock: (key: string, id: string) => void;
  addDiffComment: (key: string, comment: Omit<DiffLineComment, "id">) => DiffLineComment;
  removeDiffComment: (key: string, id: string) => void;
  clearDiffComments: (key: string) => void;
  clearAfterSend: (key: string, snapshot?: ClearAfterSendSnapshot) => void;
  restoreAfterSendFailure: (key: string, rollback: DraftRollbackSnapshot) => void;
}

function newQuoteId(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `quote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const useDraftStore = create<DraftStoreState>((set, get) => ({
  draftsByKey: {},
  getDraft: (key) => get().draftsByKey[key] ?? EMPTY_DRAFT,
  patchDraft: (key, patch) =>
    set((s) => ({
      draftsByKey: {
        ...s.draftsByKey,
        [key]: { ...(s.draftsByKey[key] ?? EMPTY_DRAFT), ...patch },
      },
    })),
  addMention: (key, mention) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      if (prev.mentions.some((m) => m.path === mention.path && m.startLine === mention.startLine)) {
        return s;
      }
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, mentions: [...prev.mentions, mention] },
        },
      };
    }),
  removeMention: (key, filePath) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, mentions: prev.mentions.filter((m) => m.path !== filePath) },
        },
      };
    }),
  addAttachments: (key, items) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      const seen = new Set(prev.attachments.map((a) => a.id));
      const merged = [...prev.attachments, ...items.filter((i) => !seen.has(i.id))];
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, attachments: merged },
        },
      };
    }),
  finishAttachmentRestaging: (key, token, items) => {
    let applied = false;
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      if (prev.restagingAttachmentsToken !== token) return s;
      applied = true;
      const seen = new Set(prev.attachments.map((a) => a.id));
      const merged = [...prev.attachments, ...items.filter((i) => !seen.has(i.id))];
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: {
            ...prev,
            attachments: merged,
            restagingAttachmentsToken: null,
          },
        },
      };
    });
    return applied;
  },
  removeAttachment: (key, id) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, attachments: prev.attachments.filter((a) => a.id !== id) },
        },
      };
    }),
  addPlanQuote: (key, text) => {
    const prev = get().draftsByKey[key] ?? EMPTY_DRAFT;
    const validation = validatePlanQuote(prev.planQuotes ?? [], text);
    if (!validation.ok) return validation;
    const quote: PlanQuoteDraft = { id: newQuoteId(), text: validation.text };
    set((s) => {
      const current = s.draftsByKey[key] ?? EMPTY_DRAFT;
      // Re-validate against the latest state so a quote added concurrently is not silently lost.
      const again = validatePlanQuote(current.planQuotes ?? [], validation.text);
      if (!again.ok) return s;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...current, planQuotes: [...(current.planQuotes ?? []), quote] },
        },
      };
    });
    return { ok: true, quote };
  },
  removePlanQuote: (key, id) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, planQuotes: (prev.planQuotes ?? []).filter((q) => q.id !== id) },
        },
      };
    }),
  addPasteBlock: (key, input) => {
    const item: PasteBlockDraft = { ...input, id: newQuoteId() };
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      const existing = prev.pasteBlocks ?? [];
      if (existing.length >= 16) return s;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, pasteBlocks: [...existing, item] },
        },
      };
    });
    return item;
  },
  removePasteBlock: (key, id) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, pasteBlocks: (prev.pasteBlocks ?? []).filter((b) => b.id !== id) },
        },
      };
    }),
  addDiffComment: (key, input) => {
    const item: DiffLineComment = { ...input, id: newQuoteId() };
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, diffComments: [...(prev.diffComments ?? []), item] },
        },
      };
    });
    return item;
  },
  removeDiffComment: (key, id) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, diffComments: (prev.diffComments ?? []).filter((c) => c.id !== id) },
        },
      };
    }),
  clearDiffComments: (key) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: { ...prev, diffComments: [] },
        },
      };
    }),
  clearAfterSend: (key, snapshot) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      if (!snapshot) {
        return {
          draftsByKey: {
            ...s.draftsByKey,
            [key]: {
              ...prev,
              text: "",
              attachments: [],
              mentions: [],
              skillName: null,
              planQuotes: [],
              pasteBlocks: [],
              restagingAttachmentsToken: null,
            },
          },
        };
      }
      const sentAttachmentIds = new Set(snapshot.attachmentIds);
      const sentMentionKeys = new Set(snapshot.mentions.map((m) => `${m.path}:${m.startLine ?? ""}`));
      const sentQuoteIds = new Set(snapshot.planQuoteIds);
      const sentPasteIds = new Set(snapshot.pasteBlockIds ?? []);
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: {
            ...prev,
            // Only clear the text that was actually sent; keep anything typed while in flight.
            text: prev.text === snapshot.text ? "" : prev.text,
            attachments: prev.attachments.filter((a) => !sentAttachmentIds.has(a.id)),
            mentions: prev.mentions.filter((m) => !sentMentionKeys.has(`${m.path}:${m.startLine ?? ""}`)),
            skillName: prev.skillName === snapshot.skillName ? null : prev.skillName,
            planQuotes: (prev.planQuotes ?? []).filter((q) => !sentQuoteIds.has(q.id)),
            pasteBlocks: (prev.pasteBlocks ?? []).filter((b) => !sentPasteIds.has(b.id)),
            restagingAttachmentsToken: null,
          },
        },
      };
    }),
  restoreAfterSendFailure: (key, rollback) =>
    set((s) => {
      const prev = s.draftsByKey[key] ?? EMPTY_DRAFT;
      const mergedText = !prev.text.trim()
        ? rollback.text
        : rollback.text.trim()
          ? `${rollback.text}\n${prev.text}`
          : prev.text;
      const existingAttIds = new Set(prev.attachments.map((a) => a.id));
      const mergedAttachments = [
        ...rollback.attachments.filter((a) => !existingAttIds.has(a.id)),
        ...prev.attachments,
      ];
      const existingMentionKeys = new Set(prev.mentions.map((m) => `${m.path}:${m.startLine ?? ""}`));
      const mergedMentions = [
        ...rollback.mentions.filter((m) => !existingMentionKeys.has(`${m.path}:${m.startLine ?? ""}`)),
        ...prev.mentions,
      ];
      const existingQuoteIds = new Set((prev.planQuotes ?? []).map((q) => q.id));
      const mergedQuotes = [
        ...rollback.planQuotes.filter((q) => !existingQuoteIds.has(q.id)),
        ...(prev.planQuotes ?? []),
      ];
      const existingPasteIds = new Set((prev.pasteBlocks ?? []).map((b) => b.id));
      const mergedPastes = [
        ...rollback.pasteBlocks.filter((b) => !existingPasteIds.has(b.id)),
        ...(prev.pasteBlocks ?? []),
      ];
      return {
        draftsByKey: {
          ...s.draftsByKey,
          [key]: {
            ...prev,
            text: mergedText,
            attachments: mergedAttachments,
            mentions: mergedMentions,
            planQuotes: mergedQuotes,
            pasteBlocks: mergedPastes,
            skillName: prev.skillName ?? rollback.skillName,
          },
        },
      };
    }),
}));
