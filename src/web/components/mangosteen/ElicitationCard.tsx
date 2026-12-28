import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  ExternalLink,
  Eye,
  EyeOff,
  Lock,
  Sparkles,
} from "lucide-react";
import {
  buildRecommendedContent,
  canApplyAllRecommended,
  extractUrlHost,
  fieldAllowsCustomReplacement,
  formatElicitationAnswerPrompt,
  parseSafeHttpUrl,
  validateElicitationResponseContent,
} from "../../../core/elicitation.ts";
import type {
  ElicitationField,
  ElicitationResponsePayload,
  ElicitationSource,
  PendingElicitationItem,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { resolveElicitationInstructions, splitOptionLabel } from "../../lib/elicitationDisplay.ts";
import { cn } from "../../lib/utils.ts";
import { pruneResolvedElicitationFromCache, qk, queryClient } from "../../queries.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Tabs, TabsPanel, TabsPrimitive } from "../ui/tabs.tsx";

export const FOCUS_ELICITATION_EVENT = "mgs:focus-elicitation";

export interface FocusElicitationDetail {
  targetId?: string;
  toolCallId?: string;
}

export function dispatchFocusElicitationCard(target?: string | FocusElicitationDetail): void {
  if (typeof window === "undefined") return;
  const detail: FocusElicitationDetail =
    typeof target === "string" ? { targetId: target } : (target ?? {});
  window.dispatchEvent(new CustomEvent<FocusElicitationDetail>(FOCUS_ELICITATION_EVENT, { detail }));
}

interface FieldDraft {
  value: string | number | boolean | string[] | undefined;
  customText: string;
}

interface CachedCardDraft {
  drafts: Record<string, FieldDraft>;
  activeKey: string;
  collapsed: boolean;
}

/**
 * In-memory-only draft store keyed by cardId so paging between pending elicitations
 * preserves in-progress answers and active tab without persisting sensitive inputs to disk.
 */
const cardDraftCache = new Map<string, CachedCardDraft>();

export function clearElicitationCardDraft(cardId: string): void {
  cardDraftCache.delete(cardId);
}

export function pruneElicitationCardDrafts(activeElicitationIds: ReadonlySet<string>): void {
  for (const key of cardDraftCache.keys()) {
    if (!key.startsWith("async-") && !activeElicitationIds.has(key)) {
      cardDraftCache.delete(key);
    }
  }
}

function buildInitialDrafts(fields: readonly ElicitationField[]): Record<string, FieldDraft> {
  const drafts: Record<string, FieldDraft> = {};
  for (const field of fields) {
    let value = field.defaultValue;
    if (value === undefined && field.kind === "multi_select") {
      value = [];
    }
    drafts[field.key] = { value, customText: "" };
  }
  return drafts;
}

function restoreCachedCardState(
  cardId: string,
  fields: readonly ElicitationField[],
): CachedCardDraft {
  const initial = buildInitialDrafts(fields);
  const cached = cardDraftCache.get(cardId);
  if (!cached) {
    return { drafts: initial, activeKey: fields[0]?.key ?? "", collapsed: false };
  }
  const mergedDrafts: Record<string, FieldDraft> = { ...initial };
  for (const field of fields) {
    const prev = cached.drafts[field.key];
    if (prev) mergedDrafts[field.key] = prev;
  }
  const hasCachedActive = fields.some((f) => f.key === cached.activeKey);
  return {
    drafts: mergedDrafts,
    activeKey: hasCachedActive ? cached.activeKey : (fields[0]?.key ?? ""),
    collapsed: cached.collapsed,
  };
}

function isFieldAnswered(field: ElicitationField, draft: FieldDraft | undefined): boolean {
  if (!draft) return false;
  const custom = draft.customText.trim();
  const allowCustomReplace = fieldAllowsCustomReplacement(field);
  switch (field.kind) {
    case "single_select":
      return (typeof draft.value === "string" && draft.value.length > 0) || (allowCustomReplace && custom.length > 0);
    case "multi_select": {
      const selected = Array.isArray(draft.value) ? draft.value : [];
      if (selected.length > 0) {
        if (field.minItems !== undefined && selected.length < field.minItems) return false;
        if (field.maxItems !== undefined && selected.length > field.maxItems) return false;
        return true;
      }
      return allowCustomReplace && custom.length > 0;
    }
    case "text": {
      if (typeof draft.value !== "string") return false;
      const trimmed = draft.value.trim();
      if (trimmed.length === 0) return false;
      const charCount = [...trimmed].length;
      if (field.minLength !== undefined && charCount < field.minLength) return false;
      if (field.maxLength !== undefined && charCount > field.maxLength) return false;
      return true;
    }
    case "number": {
      if (typeof draft.value !== "number" || !Number.isFinite(draft.value)) return false;
      if (field.integer && !Number.isInteger(draft.value)) return false;
      if (field.minimum !== undefined && draft.value < field.minimum) return false;
      if (field.maximum !== undefined && draft.value > field.maximum) return false;
      return true;
    }
    case "boolean":
      return typeof draft.value === "boolean";
  }
}

function buildResponseContent(
  fields: readonly ElicitationField[],
  drafts: Record<string, FieldDraft>,
): Record<string, string | number | boolean | string[]> {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const draft = drafts[field.key];
    if (!draft) continue;
    const custom = draft.customText.trim();
    const allowCustomReplace = fieldAllowsCustomReplacement(field);
    if (field.kind === "single_select") {
      if (field.customFieldKey && custom) {
        content[field.customFieldKey] = custom;
        if (!allowCustomReplace && typeof draft.value === "string" && draft.value) {
          content[field.key] = draft.value;
        }
      } else if (typeof draft.value === "string" && draft.value) {
        content[field.key] = draft.value;
      }
    } else if (field.kind === "multi_select") {
      const selected = Array.isArray(draft.value) ? draft.value : [];
      if (selected.length > 0) content[field.key] = selected;
      if (field.customFieldKey && custom) content[field.customFieldKey] = custom;
    } else if (field.kind === "text") {
      if (typeof draft.value === "string" && draft.value.trim()) {
        content[field.key] = draft.value.trim();
      }
    } else if (field.kind === "number") {
      if (typeof draft.value === "number" && Number.isFinite(draft.value)) {
        content[field.key] = draft.value;
      }
    } else if (field.kind === "boolean") {
      if (typeof draft.value === "boolean") {
        content[field.key] = draft.value;
      }
    }
  }
  return content;
}

function mapFormatToInputType(format?: string): string {
  switch (format) {
    case "email":
      return "email";
    case "uri":
      return "url";
    case "date":
      return "date";
    case "date-time":
      return "datetime-local";
    default:
      return "text";
  }
}

export interface ElicitationPagerProps {
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
}

export type ElicitationCardVariant = "embedded" | "standalone" | "morphed";

export type ApprovalRiskTone = "info" | "danger";

const DESTRUCTIVE_APPROVAL_RE =
  /删除|清理|强制|覆盖|销毁|重置|高风险|危险|\b(delete|remove|force|drop|reset|overwrite|destroy|purge|wipe)\b|rm\s+-rf|push\s+--force|--hard/i;

export function detectApprovalRisk(
  item: PendingElicitationItem | null | undefined,
): ApprovalRiskTone {
  if (!item) return "info";
  if (item.fields.some((f) => f.secret)) return "danger";
  const text = `${item.serverName ?? ""} ${item.message ?? ""}`;
  if (DESTRUCTIVE_APPROVAL_RE.test(text)) return "danger";
  return "info";
}

interface QuestionCardCoreProps {
  cardId: string;
  toolCallId?: string;
  mode: "form" | "url";
  source?: ElicitationSource;
  isAsync?: boolean;
  variant?: ElicitationCardVariant;
  riskTone?: ApprovalRiskTone;
  onSwitchToSteer?: () => void;
  message: string;
  url?: string;
  serverName?: string;
  fields: readonly ElicitationField[];
  pager?: ElicitationPagerProps;
  primaryLabel: string;
  skipLabel: string;
  onAccept: (content?: Record<string, string | number | boolean | string[]>) => Promise<void>;
  onDecline: () => Promise<void>;
}

function QuestionCardCore({
  cardId,
  toolCallId,
  mode,
  source,
  isAsync = false,
  variant = "standalone",
  riskTone = "info",
  onSwitchToSteer,
  message,
  url,
  serverName,
  fields,
  pager,
  primaryLabel,
  skipLabel,
  onAccept,
  onDecline,
}: QuestionCardCoreProps) {
  const idPrefix = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);

  const initialRestored = useMemo(() => restoreCachedCardState(cardId, fields), [cardId]);
  const [drafts, setDrafts] = useState<Record<string, FieldDraft>>(() => initialRestored.drafts);
  const [activeKey, setActiveKey] = useState<string>(() => initialRestored.activeKey);
  const [collapsed, setCollapsed] = useState(() => initialRestored.collapsed);
  const [revealedSecretKeys, setRevealedSecretKeys] = useState<ReadonlySet<string>>(new Set());
  const [busyAction, setBusyAction] = useState<"accept" | "recommended" | "decline" | null>(null);

  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const stateRef = useRef({ drafts, activeKey, collapsed });
  stateRef.current = { drafts, activeKey, collapsed };

  const setActiveKeyAndCache = (nextKey: string) => {
    setActiveKey(nextKey);
    cardDraftCache.set(cardId, {
      drafts: stateRef.current.drafts,
      activeKey: nextKey,
      collapsed: stateRef.current.collapsed,
    });
  };

  const setCollapsedAndCache = (next: boolean | ((prev: boolean) => boolean)) => {
    setCollapsed((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      cardDraftCache.set(cardId, {
        drafts: stateRef.current.drafts,
        activeKey: stateRef.current.activeKey,
        collapsed: resolved,
      });
      return resolved;
    });
  };

  // Restore or initialize form state only when switching to a genuinely different cardId
  // (never on background WS snapshots that deliver a fresh `fields` array reference for the same cardId).
  useEffect(() => {
    const restored = restoreCachedCardState(cardId, fieldsRef.current);
    setDrafts(restored.drafts);
    setActiveKey(restored.activeKey);
    setCollapsed(restored.collapsed);
    setRevealedSecretKeys(new Set());
    setBusyAction(null);
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
  }, [cardId]);

  // Allow ExecutionSteps "去回答" button to expand and focus the matching card.
  useEffect(() => {
    const onFocusReq = (ev: Event) => {
      const detail = (ev as CustomEvent<FocusElicitationDetail | undefined>).detail;
      if (detail?.targetId && detail.targetId !== cardId) return;
      if (!detail?.targetId && detail?.toolCallId && toolCallId && detail.toolCallId !== toolCallId) {
        return;
      }
      setCollapsedAndCache(false);
      window.requestAnimationFrame(() => {
        cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        if (cardRef.current && !cardRef.current.contains(document.activeElement)) {
          cardRef.current.focus();
        }
      });
    };
    window.addEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
    return () => window.removeEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
  }, [cardId, toolCallId]);

  const cancelAutoAdvance = () => {
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  };

  const resolvedActiveIndex = useMemo(() => {
    if (fields.length === 0) return 0;
    const idx = fields.findIndex((f) => f.key === activeKey);
    return idx >= 0 ? idx : 0;
  }, [fields, activeKey]);

  const activeField = fields[resolvedActiveIndex];
  const isEmptyConfirmation = mode === "form" && fields.length === 0;
  const isMultiQuestion = mode === "form" && fields.length > 1;
  const builtContent = useMemo(() => buildResponseContent(fields, drafts), [fields, drafts]);
  const validation = useMemo(
    () => (mode === "url" ? { ok: true } : validateElicitationResponseContent(fields, builtContent)),
    [mode, fields, builtContent],
  );
  const answeredCount = useMemo(
    () => fields.filter((f) => isFieldAnswered(f, drafts[f.key])).length,
    [fields, drafts],
  );
  const invalidFieldCount = useMemo(
    () => (validation.fieldErrors ? Object.keys(validation.fieldErrors).length : 0),
    [validation],
  );
  const canSubmit = mode === "url" ? true : validation.ok;
  const showAcceptRecommended = mode === "form" && canApplyAllRecommended(fields);
  const safeUrl = mode === "url" ? parseSafeHttpUrl(url) : null;
  const urlHost = mode === "url" ? extractUrlHost(url) : null;

  const findNextUnansweredKey = (
    fromIndex: number,
    nextDrafts: Record<string, FieldDraft>,
  ): string | null => {
    for (let i = fromIndex + 1; i < fields.length; i++) {
      if (!isFieldAnswered(fields[i]!, nextDrafts[fields[i]!.key])) {
        return fields[i]!.key;
      }
    }
    for (let i = 0; i < fromIndex; i++) {
      if (!isFieldAnswered(fields[i]!, nextDrafts[fields[i]!.key])) {
        return fields[i]!.key;
      }
    }
    return null;
  };

  const updateField = (
    field: ElicitationField,
    updater: (prev: FieldDraft) => FieldDraft,
    opts?: { autoAdvanceIfNewlyAnswered?: boolean },
  ) => {
    cancelAutoAdvance();
    const fieldIndex = fields.findIndex((f) => f.key === field.key);
    setDrafts((prev) => {
      const cur = prev[field.key] ?? { value: undefined, customText: "" };
      const wasAnswered = isFieldAnswered(field, cur);
      const nextFieldDraft = updater(cur);
      const nextDrafts = { ...prev, [field.key]: nextFieldDraft };
      cardDraftCache.set(cardId, {
        drafts: nextDrafts,
        activeKey: stateRef.current.activeKey,
        collapsed: stateRef.current.collapsed,
      });

      if (
        opts?.autoAdvanceIfNewlyAnswered &&
        isMultiQuestion &&
        !wasAnswered &&
        isFieldAnswered(field, nextFieldDraft)
      ) {
        const nextKey = findNextUnansweredKey(fieldIndex, nextDrafts);
        if (nextKey) {
          autoAdvanceTimerRef.current = window.setTimeout(() => {
            autoAdvanceTimerRef.current = null;
            setActiveKeyAndCache(nextKey);
          }, 140);
        }
      }
      return nextDrafts;
    });
  };

  const handleSubmit = async (kind: "accept" | "recommended" | "decline") => {
    if (busyAction !== null) return;
    if (kind === "accept" && !canSubmit) return;
    cancelAutoAdvance();
    setBusyAction(kind);
    try {
      if (kind === "decline") {
        await onDecline();
      } else if (kind === "recommended") {
        await onAccept(buildRecommendedContent(fields));
      } else if (mode === "url") {
        await onAccept(undefined);
      } else {
        await onAccept(builtContent);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement | null;
    const insideInput = Boolean(
      target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable),
    );

    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      if (canSubmit && busyAction === null) {
        e.preventDefault();
        e.stopPropagation();
        void handleSubmit("accept");
      }
      return;
    }

    if (insideInput) return;

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setCollapsedAndCache((c) => !c);
      return;
    }

    if (
      isMultiQuestion &&
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      !target?.closest('[role="tablist"]')
    ) {
      e.preventDefault();
      e.stopPropagation();
      cancelAutoAdvance();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      const nextIdx = (resolvedActiveIndex + delta + fields.length) % fields.length;
      setActiveKeyAndCache(fields[nextIdx]!.key);
      return;
    }

    if (mode === "form" && activeField && /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const idx = Number(e.key) - 1;
      if (activeField.kind === "single_select" && activeField.options?.[idx]) {
        e.preventDefault();
        e.stopPropagation();
        const opt = activeField.options[idx]!;
        updateField(
          activeField,
          () => ({ value: opt.value, customText: "" }),
          { autoAdvanceIfNewlyAnswered: true },
        );
      } else if (activeField.kind === "multi_select" && activeField.options?.[idx]) {
        e.preventDefault();
        e.stopPropagation();
        const opt = activeField.options[idx]!;
        updateField(activeField, (prev) => {
          const arr = Array.isArray(prev.value) ? prev.value : [];
          const exists = arr.includes(opt.value);
          return {
            ...prev,
            value: exists ? arr.filter((v) => v !== opt.value) : [...arr, opt.value],
          };
        });
      } else if (activeField.kind === "boolean" && (idx === 0 || idx === 1)) {
        e.preventDefault();
        e.stopPropagation();
        updateField(
          activeField,
          (prev) => ({ ...prev, value: idx === 0 }),
          { autoAdvanceIfNewlyAnswered: true },
        );
      }
    }
  };

  const renderFieldBody = (field: ElicitationField) => {
    const draft = drafts[field.key] ?? { value: undefined, customText: "" };
    const inputId = `${idPrefix}-${field.key}`;
    const customInputId = `${idPrefix}-${field.key}-custom`;
    const allowCustomReplace = fieldAllowsCustomReplacement(field);
    const fieldError = validation.fieldErrors?.[field.key];
    const multiCountHint =
      field.minItems !== undefined && field.maxItems !== undefined
        ? `选 ${field.minItems}～${field.maxItems} 项`
        : field.minItems !== undefined
          ? `至少选 ${field.minItems} 项`
          : field.maxItems !== undefined
            ? `最多选 ${field.maxItems} 项`
            : "可多选";
    const textLengthHint =
      field.minLength !== undefined && field.maxLength !== undefined
        ? `长度：${field.minLength} ～ ${field.maxLength} 个字符`
        : field.minLength !== undefined
          ? `至少 ${field.minLength} 个字符`
          : field.maxLength !== undefined
            ? `最多 ${field.maxLength} 个字符`
            : null;
    const selectedMultiCount = Array.isArray(draft.value) ? draft.value.length : 0;
    const textTyped = typeof draft.value === "string" && draft.value.trim().length > 0;

    return (
      <div
        key={field.key}
        data-testid={`elicitation-field-${field.key}`}
        className="flex min-w-0 flex-col gap-2.5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <Label
            htmlFor={field.options?.length ? undefined : inputId}
            className="break-words text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground"
          >
            <span>{field.title}</span>
            {field.required && (
              <span className="ms-1 text-destructive-foreground" aria-hidden="true">
                *
              </span>
            )}
          </Label>
          {field.kind === "multi_select" && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {multiCountHint}
              {selectedMultiCount > 0 ? ` · 已选 ${selectedMultiCount} 项` : ""}
            </span>
          )}
        </div>

        {field.description && (
          <p className="break-words text-xs leading-relaxed text-muted-foreground">
            {field.description}
          </p>
        )}

        {field.kind === "single_select" && field.options && field.options.length > 0 && (
          <div
            role="radiogroup"
            aria-label={field.title}
            className="flex flex-col divide-y divide-border/60 border-y border-border/60"
          >
            {field.options.map((opt, optIdx) => {
              const selected = !(allowCustomReplace && draft.customText.trim()) && draft.value === opt.value;
              const display = splitOptionLabel(opt.label, opt.description);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busyAction !== null}
                  data-testid={`elicitation-option-${field.key}-${optIdx}`}
                  data-option-value={opt.value}
                  onClick={() =>
                    updateField(
                      field,
                      (prev) => ({ value: opt.value, customText: allowCustomReplace ? "" : prev.customText }),
                      { autoAdvanceIfNewlyAnswered: true },
                    )
                  }
                  className={cn(
                    "group flex w-full cursor-pointer items-start gap-3 px-1.5 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50",
                    selected
                      ? "bg-brand-soft/45"
                      : "hover:bg-muted/45",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors",
                      selected
                        ? "border-brand bg-brand text-brand-foreground"
                        : "border-muted-foreground/45 bg-transparent group-hover:border-foreground/60",
                    )}
                  >
                    {selected && <span className="size-1.5 rounded-full bg-current" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span
                        className={cn(
                          "whitespace-normal break-words text-[13px] leading-snug",
                          selected ? "font-semibold text-brand" : "font-medium text-foreground",
                        )}
                      >
                        {display.title}
                      </span>
                      {opt.recommended && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-brand">
                          <Sparkles aria-hidden="true" className="size-2.5" />
                          <span>推荐</span>
                        </span>
                      )}
                    </span>
                    {display.description && (
                      <span className="mt-1 block whitespace-normal break-words text-xs leading-relaxed text-muted-foreground">
                        {display.description}
                      </span>
                    )}
                  </span>
                  {optIdx < 9 && (
                    <span
                      aria-hidden="true"
                      className="mt-0.5 hidden shrink-0 px-1 font-mono text-[11px] text-muted-foreground/55 sm:inline"
                    >
                      {optIdx + 1}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {field.kind === "multi_select" && field.options && field.options.length > 0 && (
          <div
            role="group"
            aria-label={field.title}
            className="flex flex-col divide-y divide-border/60 border-y border-border/60"
          >
            {field.options.map((opt, optIdx) => {
              const arr = Array.isArray(draft.value) ? draft.value : [];
              const checked = arr.includes(opt.value);
              const display = splitOptionLabel(opt.label, opt.description);
              return (
                <label
                  key={opt.value}
                  data-testid={`elicitation-option-${field.key}-${optIdx}`}
                  data-option-value={opt.value}
                  className={cn(
                    "group flex w-full cursor-pointer items-start gap-3 px-1.5 py-2.5 text-left transition-colors",
                    checked
                      ? "bg-brand-soft/45"
                      : "hover:bg-muted/45",
                    busyAction !== null && "pointer-events-none opacity-50",
                  )}
                >
                  <Checkbox
                    checked={checked}
                    disabled={busyAction !== null}
                    className="mt-0.5 border-muted-foreground/45 [&_[data-slot=checkbox-indicator]]:data-checked:bg-brand [&_[data-slot=checkbox-indicator]]:text-brand-foreground"
                    onCheckedChange={(nextChecked) => {
                      updateField(field, (prev) => {
                        const prevArr = Array.isArray(prev.value) ? prev.value : [];
                        const nextArr = nextChecked
                          ? prevArr.includes(opt.value)
                            ? prevArr
                            : [...prevArr, opt.value]
                          : prevArr.filter((v) => v !== opt.value);
                        return { ...prev, value: nextArr };
                      });
                    }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span
                        className={cn(
                          "whitespace-normal break-words text-[13px] leading-snug",
                          checked ? "font-semibold text-brand" : "font-medium text-foreground",
                        )}
                      >
                        {display.title}
                      </span>
                      {opt.recommended && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-brand">
                          <Sparkles aria-hidden="true" className="size-2.5" />
                          <span>推荐</span>
                        </span>
                      )}
                    </span>
                    {display.description && (
                      <span className="mt-1 block whitespace-normal break-words text-xs leading-relaxed text-muted-foreground">
                        {display.description}
                      </span>
                    )}
                  </span>
                  {optIdx < 9 && (
                    <span
                      aria-hidden="true"
                      className="mt-0.5 hidden shrink-0 px-1 font-mono text-[11px] text-muted-foreground/55 sm:inline"
                    >
                      {optIdx + 1}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}

        {field.kind === "multi_select" && selectedMultiCount > 0 && fieldError && (
          <p className="text-[11px] text-destructive-foreground" role="alert">
            {fieldError}
          </p>
        )}

        {(field.kind === "single_select" || field.kind === "multi_select") && field.customFieldKey && (
          <div className="flex items-center gap-2">
            <input
              id={customInputId}
              type={field.secret && !revealedSecretKeys.has(field.key) ? "password" : "text"}
              value={draft.customText}
              disabled={busyAction !== null}
              data-testid={`elicitation-custom-${field.key}`}
              placeholder={field.customPlaceholder || "其他（输入自定义回答）…"}
              className="h-8 w-full border-0 border-b border-border/75 bg-transparent px-1 text-xs text-foreground placeholder:text-muted-foreground/65 transition-colors outline-none focus:border-brand disabled:opacity-50"
              onChange={(e) => {
                const nextCustom = e.target.value;
                updateField(field, (prev) => ({
                  value:
                    field.kind === "single_select" && allowCustomReplace && nextCustom.trim()
                      ? undefined
                      : prev.value,
                  customText: nextCustom,
                }));
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (isMultiQuestion) {
                    const nextKey = findNextUnansweredKey(resolvedActiveIndex, drafts);
                    if (nextKey) {
                      setActiveKeyAndCache(nextKey);
                      return;
                    }
                  }
                  if (canSubmit) void handleSubmit("accept");
                }
              }}
            />
          </div>
        )}

        {field.kind === "boolean" && (
          <div
            role="radiogroup"
            aria-label={field.title}
            className="grid grid-cols-2 divide-x divide-border/60 border-y border-border/60"
          >
            {(
              [
                [true, "是", 1],
                [false, "否", 2],
              ] as const
            ).map(([val, label, num]) => {
              const selected = draft.value === val;
              return (
                <button
                  key={String(val)}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busyAction !== null}
                  data-testid={`elicitation-option-${field.key}-${String(val)}`}
                  data-option-value={String(val)}
                  onClick={() =>
                    updateField(
                      field,
                      (prev) => ({ ...prev, value: val }),
                      { autoAdvanceIfNewlyAnswered: true },
                    )
                  }
                  className={cn(
                    "group flex cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50",
                    selected
                      ? "bg-brand-soft/45 font-semibold text-brand"
                      : "font-medium text-foreground hover:bg-muted/45",
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors",
                        selected
                          ? "border-brand bg-brand text-brand-foreground"
                          : "border-muted-foreground/45 bg-transparent group-hover:border-foreground/60",
                      )}
                    >
                      {selected && <span className="size-1.5 rounded-full bg-current" />}
                    </span>
                    <span>{label}</span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="hidden font-mono text-[11px] text-muted-foreground/55 sm:inline"
                  >
                    {num}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {field.kind === "text" && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <Input
                id={inputId}
                size="sm"
                type={
                  field.secret && !revealedSecretKeys.has(field.key)
                    ? "password"
                    : mapFormatToInputType(field.format)
                }
                value={typeof draft.value === "string" ? draft.value : ""}
                disabled={busyAction !== null}
                data-testid={`elicitation-input-${field.key}`}
                placeholder={field.secret ? "请输入敏感内容（已开启掩码保护）…" : "请输入回答…"}
                onChange={(e) => updateField(field, (prev) => ({ ...prev, value: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (isMultiQuestion) {
                      const nextKey = findNextUnansweredKey(resolvedActiveIndex, drafts);
                      if (nextKey) {
                        setActiveKeyAndCache(nextKey);
                        return;
                      }
                    }
                    if (canSubmit) void handleSubmit("accept");
                  }
                }}
              />
              {field.secret && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title={revealedSecretKeys.has(field.key) ? "隐藏内容" : "显示内容"}
                  aria-label={revealedSecretKeys.has(field.key) ? "隐藏内容" : "显示内容"}
                  onClick={() => {
                    setRevealedSecretKeys((prev) => {
                      const next = new Set(prev);
                      if (next.has(field.key)) next.delete(field.key);
                      else next.add(field.key);
                      return next;
                    });
                  }}
                >
                  {revealedSecretKeys.has(field.key) ? (
                    <EyeOff aria-hidden="true" className="size-3.5" />
                  ) : (
                    <Eye aria-hidden="true" className="size-3.5" />
                  )}
                </Button>
              )}
            </div>
            {textLengthHint && (
              <p className="text-[11px] text-muted-foreground">{textLengthHint}</p>
            )}
            {textTyped && fieldError && (
              <p className="text-[11px] text-destructive-foreground" role="alert">
                {fieldError}
              </p>
            )}
            {field.secret && (
              <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                <Lock aria-hidden="true" className="size-3 shrink-0" />
                <span>敏感输入不会以明文记录到执行摘要中</span>
              </p>
            )}
          </div>
        )}

        {field.kind === "number" && (
          <div className="flex flex-col gap-1">
            <Input
              id={inputId}
              size="sm"
              type="number"
              min={field.minimum}
              max={field.maximum}
              step={field.integer ? 1 : "any"}
              value={typeof draft.value === "number" ? String(draft.value) : ""}
              disabled={busyAction !== null}
              data-testid={`elicitation-input-${field.key}`}
              placeholder={field.integer ? "请输入整数…" : "请输入数字…"}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const num = raw === "" ? undefined : Number(raw);
                updateField(field, (prev) => ({
                  ...prev,
                  value: num !== undefined && Number.isFinite(num) ? num : undefined,
                }));
              }}
            />
            {(field.minimum !== undefined || field.maximum !== undefined) && (
              <p className="text-[11px] text-muted-foreground">
                范围：{field.minimum ?? "-∞"} ～ {field.maximum ?? "+∞"}
                {field.integer ? "（整数）" : ""}
              </p>
            )}
            {draft.value !== undefined && fieldError && (
              <p className="text-[11px] text-destructive-foreground" role="alert">
                {fieldError}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  const isMorphed = variant === "morphed";
  const isDanger = riskTone === "danger";
  const trimmedMessage = message.trim();
  const eyebrowTag =
    mode === "url"
      ? serverName
        ? `${serverName} · 网页授权`
        : "网页授权"
      : isAsync
        ? "待回复"
        : isDanger
          ? serverName
            ? `${serverName} · 高风险确认`
            : "高风险确认"
          : serverName
            ? `${serverName} · 需要确认`
            : "需要确认";
  const eyebrowClass = isMorphed
    ? isDanger
      ? "inline-flex shrink-0 items-center rounded-md bg-[var(--status-danger-soft)] px-1.5 py-0.5 font-semibold text-[var(--status-danger-text)]"
      : "inline-flex shrink-0 items-center rounded-md bg-[var(--status-info-soft)] px-1.5 py-0.5 font-semibold text-[var(--status-info-text)]"
    : "shrink-0 font-semibold text-brand";
  const instructions =
    mode === "form" && !isEmptyConfirmation
      ? resolveElicitationInstructions({
          message: trimmedMessage,
          source,
          isAsync,
          fields,
        })
      : null;
  const collapsedSummary =
    mode === "url"
      ? urlHost || trimmedMessage || "等待完成授权"
      : isMultiQuestion
        ? `已答 ${answeredCount}/${fields.length}`
        : fields[0]?.title || instructions || "点击展开回答";
  const progressPct =
    mode === "form" && fields.length > 0
      ? isMultiQuestion
        ? Math.max(12, Math.round((answeredCount / fields.length) * 100))
        : answeredCount > 0
          ? 100
          : 12
      : 100;

  const renderHeaderControls = () => (
    <div className="flex shrink-0 items-center gap-1">
      {pager && pager.total > 1 && (
        <div className="me-0.5 flex items-center gap-0.5 text-muted-foreground">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={pager.index <= 0}
            aria-label="上一条提问"
            onClick={pager.onPrev}
          >
            <ChevronLeft aria-hidden="true" className="size-3" />
          </Button>
          <span className="px-0.5 text-[11px] tabular-nums">
            {pager.index + 1}/{pager.total}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={pager.index >= pager.total - 1}
            aria-label="下一条提问"
            onClick={pager.onNext}
          >
            <ChevronRight aria-hidden="true" className="size-3" />
          </Button>
        </div>
      )}

      {onSwitchToSteer && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="composer-morph-steer-toggle"
          title="切回自由输入（发送 Steer / 排队消息，保留当前审批草稿）"
          onClick={onSwitchToSteer}
          className="h-6 gap-1 px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <CornerDownRight aria-hidden="true" className="size-3" />
          <span>切回自由输入</span>
        </Button>
      )}

      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        data-testid="elicitation-collapse-btn"
        title={collapsed ? "展开问题" : "折叠问题"}
        aria-label={collapsed ? "展开问题" : "折叠问题"}
        aria-expanded={!collapsed}
        onClick={() => setCollapsedAndCache((c) => !c)}
      >
        <ChevronDown
          aria-hidden="true"
          className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", !collapsed && "rotate-180")}
        />
      </Button>
    </div>
  );

  const renderExpandedInner = () => (
    <>
      {/* Editorial Eyebrow Row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground">
          <span className={eyebrowClass}>{eyebrowTag}</span>
          {isMultiQuestion && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/50">
                ·
              </span>
              <TabsPrimitive.List
                aria-label="问题列表"
                data-testid="elicitation-tabs-list"
                className="flex min-w-0 flex-wrap items-center gap-1"
              >
                {fields.map((field, idx) => {
                  const answered = isFieldAnswered(field, drafts[field.key]);
                  const tabLabel = field.header?.trim() || `问题 ${idx + 1}`;
                  return (
                    <TabsPrimitive.Tab
                      key={field.key}
                      value={field.key}
                      data-testid={`elicitation-tab-${idx}`}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors outline-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-active:bg-muted data-active:font-semibold data-active:text-foreground"
                    >
                      {answered ? (
                        <Check aria-hidden="true" className="size-3 shrink-0 text-success-foreground" />
                      ) : (
                        <span className="font-mono text-[10.5px] opacity-65">{idx + 1}</span>
                      )}
                      <span className="max-w-[140px] truncate">{tabLabel}</span>
                    </TabsPrimitive.Tab>
                  );
                })}
              </TabsPrimitive.List>
            </>
          )}
        </div>
        {renderHeaderControls()}
      </div>

      {/* Body */}
      {mode === "url" ? (
        <div className="flex flex-col gap-2.5">
          <p className="break-words text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground">
            {message}
          </p>
          {urlHost && (
            <div className="flex items-center justify-between gap-3 border-y border-border/60 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] text-muted-foreground">即将访问目标站点</div>
                <div className="truncate font-mono text-xs font-medium text-foreground">{urlHost}</div>
              </div>
              {safeUrl && (
                <a
                  href={safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="elicitation-url-link"
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-muted px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <span>打开授权页面</span>
                  <ExternalLink aria-hidden="true" className="size-3" />
                </a>
              )}
            </div>
          )}
        </div>
      ) : isEmptyConfirmation ? (
        <div data-testid="elicitation-empty-confirmation" className="flex flex-col gap-1.5">
          <p
            data-testid="elicitation-instructions"
            className="whitespace-pre-wrap break-words text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground"
          >
            {trimmedMessage || "请确认是否继续"}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {instructions && (
            <p
              data-testid="elicitation-instructions"
              className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground"
            >
              {instructions}
            </p>
          )}
          <ScrollArea className="h-auto" overscrollContain viewportProps={{ className: "max-h-[280px] pe-1" }}>
            {isMultiQuestion ? (
              fields.map((field) => (
                <TabsPanel key={field.key} value={field.key}>
                  {renderFieldBody(field)}
                </TabsPanel>
              ))
            ) : activeField ? (
              renderFieldBody(activeField)
            ) : null}
          </ScrollArea>
        </div>
      )}

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-1">
          {isMultiQuestion && (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={resolvedActiveIndex <= 0 || busyAction !== null}
                data-testid="elicitation-prev-question-btn"
                onClick={() => {
                  cancelAutoAdvance();
                  setActiveKeyAndCache(fields[Math.max(0, resolvedActiveIndex - 1)]!.key);
                }}
              >
                <ChevronLeft aria-hidden="true" className="size-3" />
                <span>上一题</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={resolvedActiveIndex >= fields.length - 1 || busyAction !== null}
                data-testid="elicitation-next-question-btn"
                onClick={() => {
                  cancelAutoAdvance();
                  setActiveKeyAndCache(fields[Math.min(fields.length - 1, resolvedActiveIndex + 1)]!.key);
                }}
              >
                <span>下一题</span>
                <ChevronRight aria-hidden="true" className="size-3" />
              </Button>
            </>
          )}
          {invalidFieldCount > 0 && mode === "form" && (
            <span className="ms-1 text-[11px] text-muted-foreground">
              还有 {invalidFieldCount} 项待完善
            </span>
          )}
        </div>

        <div className="ms-auto flex flex-wrap items-center gap-1.5">
          {showAcceptRecommended && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="font-medium text-brand hover:bg-brand-soft/60 hover:text-brand"
              data-testid="elicitation-accept-recommended-btn"
              disabled={busyAction !== null}
              loading={busyAction === "recommended"}
              onClick={() => void handleSubmit("recommended")}
            >
              <Sparkles aria-hidden="true" className="size-3" />
              <span>全部按推荐</span>
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="elicitation-skip-btn"
            disabled={busyAction !== null}
            loading={busyAction === "decline"}
            onClick={() => void handleSubmit("decline")}
          >
            {skipLabel}
          </Button>
          <Button
            type="button"
            size="xs"
            data-testid="elicitation-submit-btn"
            disabled={busyAction !== null || !canSubmit}
            loading={busyAction === "accept"}
            onClick={() => void handleSubmit("accept")}
          >
            {primaryLabel}
          </Button>
        </div>
      </div>
    </>
  );

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      onKeyDown={handleCardKeyDown}
      data-testid={`elicitation-card-${cardId}`}
      data-elicitation-mode={mode}
      data-elicitation-async={isAsync ? "true" : undefined}
      data-elicitation-risk={isDanger ? "danger" : "info"}
      className={cn(
        "min-w-0 overflow-hidden text-xs outline-none",
        variant === "morphed"
          ? "rounded-2xl bg-[var(--surface-raised)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          : variant === "embedded"
            ? "rounded-t-[11px] bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            : "rounded-lg border border-border/75 bg-background focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      {collapsed ? (
        <div className="flex items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className={cn("text-xs", eyebrowClass)}>{eyebrowTag}</span>
            <span aria-hidden="true" className="text-muted-foreground/50">
              ·
            </span>
            <span className="min-w-0 truncate text-xs text-muted-foreground" title={collapsedSummary}>
              {collapsedSummary}
            </span>
          </div>
          {renderHeaderControls()}
        </div>
      ) : (
        <>
          {/* Top 2px Editorial Progress Hairline */}
          <div aria-hidden="true" className="h-[2px] w-full overflow-hidden bg-border/50">
            <div
              className={cn(
                "h-full transition-[width] duration-200 ease-out motion-reduce:transition-none",
                isDanger
                  ? "bg-[var(--status-danger-raw)]"
                  : isMorphed
                    ? "bg-[var(--status-info-raw)]"
                    : "bg-brand",
              )}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {isMultiQuestion ? (
            <Tabs
              value={activeField?.key ?? fields[0]!.key}
              onValueChange={(nextVal) => {
                cancelAutoAdvance();
                setActiveKeyAndCache(String(nextVal));
              }}
              className="gap-3 px-4 pt-3 pb-3"
            >
              {renderExpandedInner()}
            </Tabs>
          ) : (
            <div className="flex flex-col gap-3 px-4 pt-3 pb-3">
              {renderExpandedInner()}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ElicitationCard({
  item,
  projectId,
  pager,
  variant = "standalone",
  riskTone,
  onSwitchToSteer,
}: {
  item: PendingElicitationItem;
  projectId: string | null;
  pager?: ElicitationPagerProps;
  variant?: ElicitationCardVariant;
  riskTone?: ApprovalRiskTone;
  onSwitchToSteer?: () => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const resolvedRisk = riskTone ?? detectApprovalRisk(item);

  const submitPayload = async (payload: ElicitationResponsePayload) => {
    try {
      await api.resolveElicitation(item.runId, item.elicitationId, payload, projectId);
      clearElicitationCardDraft(item.elicitationId);
      useStreamStore.getState().handleElicitationResolved(item.elicitationId);
      pruneResolvedElicitationFromCache(item.elicitationId);
      void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "提交回复失败", "error");
    }
  };

  return (
    <QuestionCardCore
      cardId={item.elicitationId}
      toolCallId={item.toolCallId}
      mode={item.mode === "url" ? "url" : "form"}
      source={item.source}
      variant={variant}
      riskTone={resolvedRisk}
      onSwitchToSteer={onSwitchToSteer}
      message={item.message ?? ""}
      url={item.url}
      serverName={item.serverName}
      fields={item.fields}
      pager={pager}
      primaryLabel={item.mode === "url" ? "已完成授权并继续" : "确认并继续"}
      skipLabel={item.mode === "url" ? "取消" : item.fields.length === 0 ? "拒绝" : "跳过"}
      onAccept={(content) =>
        submitPayload(content ? { action: "accept", content } : { action: "accept" })
      }
      onDecline={() => submitPayload({ action: "decline" })}
    />
  );
}

export function AsyncQuestionsCard({
  messageId,
  fields,
  variant = "standalone",
  onSwitchToSteer,
  onSubmitAnswer,
  onDismiss,
}: {
  messageId: string;
  fields: readonly ElicitationField[];
  variant?: ElicitationCardVariant;
  onSwitchToSteer?: () => void;
  onSubmitAnswer: (formattedPrompt: string) => Promise<void>;
  onDismiss: () => void;
}) {
  const cardId = `async-${messageId}`;

  return (
    <QuestionCardCore
      cardId={cardId}
      mode="form"
      isAsync
      variant={variant}
      riskTone="info"
      onSwitchToSteer={onSwitchToSteer}
      message=""
      fields={fields}
      primaryLabel="确认并发送"
      skipLabel="暂不回答"
      onAccept={async (content) => {
        const prompt = formatElicitationAnswerPrompt(fields, {
          action: "accept",
          content: content ?? {},
        });
        await onSubmitAnswer(prompt);
        clearElicitationCardDraft(cardId);
      }}
      onDecline={async () => {
        clearElicitationCardDraft(cardId);
        onDismiss();
      }}
    />
  );
}
