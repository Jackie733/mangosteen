import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  Lock,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  buildRecommendedContent,
  canApplyAllRecommended,
  extractUrlHost,
  fieldAllowsCustomReplacement,
  parseSafeHttpUrl,
  validateElicitationResponseContent,
} from "../../core/elicitation.ts";
import type {
  ElicitationField,
  ElicitationResponsePayload,
  PendingElicitationItem,
} from "../../core/types.ts";
import { api } from "../api.ts";
import {
  detectApprovalRisk,
  FOCUS_ELICITATION_EVENT,
  type FocusElicitationDetail,
} from "../components/mangosteen/ElicitationCard.tsx";
import { Button } from "../components/ui/button.tsx";
import { SnapSheet, SNAP_SHEET_PEEK } from "../components/ui/snap-sheet.tsx";
import { resolveElicitationInstructions, splitOptionLabel } from "../lib/elicitationDisplay.ts";
import { cn } from "../lib/utils.ts";
import { pruneResolvedElicitationFromCache, qk, queryClient } from "../queries.ts";
import { useStreamStore } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";

interface MobileFieldDraft {
  value: string | number | boolean | string[] | undefined;
  customText: string;
}

function buildInitialDrafts(fields: readonly ElicitationField[]): Record<string, MobileFieldDraft> {
  const drafts: Record<string, MobileFieldDraft> = {};
  for (const field of fields) {
    let value = field.defaultValue;
    if (value === undefined && field.kind === "multi_select") {
      value = [];
    }
    drafts[field.key] = { value, customText: "" };
  }
  return drafts;
}

function buildContentFromDrafts(
  fields: readonly ElicitationField[],
  drafts: Record<string, MobileFieldDraft>,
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

export function MobileApprovalHost({
  projectId,
  pendingElicitations,
}: {
  projectId: string | null;
  pendingElicitations: readonly PendingElicitationItem[];
}) {
  const showToast = useUiStore((s) => s.showToast);
  const handleElicitationResolved = useStreamStore((s) => s.handleElicitationResolved);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, MobileFieldDraft>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<ReadonlySet<string>>(new Set());
  const [busyAction, setBusyAction] = useState<"recommend" | "confirm" | "skip" | null>(null);

  const activeIdx = useMemo(() => {
    if (pendingElicitations.length === 0) return -1;
    if (activeId) {
      const idx = pendingElicitations.findIndex((item) => item.elicitationId === activeId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [pendingElicitations, activeId]);

  const activeItem = activeIdx >= 0 ? pendingElicitations[activeIdx]! : null;

  useEffect(() => {
    if (pendingElicitations.length === 0) {
      setSheetOpen(false);
      setActiveId(null);
      return;
    }
    if (!activeId || !pendingElicitations.some((item) => item.elicitationId === activeId)) {
      setActiveId(pendingElicitations[0]!.elicitationId);
    }
  }, [pendingElicitations, activeId]);

  useEffect(() => {
    if (!activeItem) {
      setDrafts({});
      return;
    }
    setDrafts(buildInitialDrafts(activeItem.fields));
    setRevealedSecrets(new Set());
  }, [activeItem?.elicitationId]);

  // Listen to mgs:focus-elicitation from ExecutionSteps "去回答" buttons
  useEffect(() => {
    const onFocusReq = (ev: Event) => {
      if (pendingElicitations.length === 0) return;
      const detail = (ev as CustomEvent<FocusElicitationDetail | undefined>).detail;
      if (detail?.targetId) {
        const matched = pendingElicitations.find((item) => item.elicitationId === detail.targetId);
        if (matched) setActiveId(matched.elicitationId);
      } else if (detail?.toolCallId) {
        const matched = pendingElicitations.find((item) => item.toolCallId === detail.toolCallId);
        if (matched) setActiveId(matched.elicitationId);
      }
      setSheetOpen(true);
    };
    window.addEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
    return () => window.removeEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
  }, [pendingElicitations]);

  if (!activeItem) return null;

  const risk = detectApprovalRisk(activeItem);
  const total = pendingElicitations.length;
  const canRecommend = activeItem.mode === "form" && canApplyAllRecommended(activeItem.fields);
  const resolvedInstructions = resolveElicitationInstructions({
    message: activeItem.message,
    source: activeItem.source,
    fields: activeItem.fields,
  });
  const headline =
    resolvedInstructions || activeItem.fields[0]?.title || activeItem.message || "需要你的确认";
  const safeUrl = activeItem.mode === "url" ? parseSafeHttpUrl(activeItem.url) : null;
  const urlHost = safeUrl ? extractUrlHost(safeUrl) : null;

  const submitPayload = async (
    payload: ElicitationResponsePayload,
    actionKey: "recommend" | "confirm" | "skip",
  ) => {
    if (busyAction) return;
    setBusyAction(actionKey);
    try {
      await api.resolveElicitation(
        activeItem.runId,
        activeItem.elicitationId,
        payload,
        projectId,
      );
      handleElicitationResolved(activeItem.elicitationId);
      pruneResolvedElicitationFromCache(activeItem.elicitationId);
      void queryClient.invalidateQueries({ queryKey: qk.task(projectId, activeItem.taskId) });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
      void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
      if (total <= 1) {
        setSheetOpen(false);
      }
      showToast(
        actionKey === "skip" ? "已跳过该确认项" : "已提交确认结果",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "提交确认失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyRecommended = () => {
    const content = buildRecommendedContent(activeItem.fields);
    if (!content) return;
    void submitPayload({ action: "accept", content }, "recommend");
  };

  const handleConfirm = () => {
    if (activeItem.mode === "url") {
      void submitPayload({ action: "accept" }, "confirm");
      return;
    }
    const content = buildContentFromDrafts(activeItem.fields, drafts);
    const validation = validateElicitationResponseContent(activeItem.fields, content);
    if (!validation.ok) {
      showToast(validation.error || "请先完成必填项", "warning");
      return;
    }
    void submitPayload({ action: "accept", content }, "confirm");
  };

  const handleSkip = () => {
    void submitPayload({ action: "decline" }, "skip");
  };

  const updateFieldDraft = (fieldKey: string, patch: Partial<MobileFieldDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [fieldKey]: {
        value: prev[fieldKey]?.value,
        customText: prev[fieldKey]?.customText ?? "",
        ...patch,
      },
    }));
  };

  return (
    <>
      {/* Compact High-Contrast Approval Banner above Mobile Composer */}
      <div
        role="region"
        aria-label="待确认事项"
        data-testid="mobile-approval-banner"
        data-risk={risk}
        className={cn(
          "mx-3 mb-2 flex shrink-0 items-center gap-2 rounded-xl border px-3 py-2 shadow-[var(--elev-1)]",
          risk === "danger"
            ? "border-[var(--status-danger-raw)]/45 bg-[var(--status-danger-soft)]"
            : "border-brand/40 bg-[var(--surface-raised)]",
        )}
      >
        <ShieldAlert
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            risk === "danger" ? "text-[var(--status-danger-text)]" : "text-brand",
          )}
        />
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              "text-xs font-semibold leading-tight tabular-nums",
              risk === "danger" ? "text-[var(--status-danger-text)]" : "text-brand",
            )}
          >
            待确认 ({activeIdx + 1}/{total})
          </div>
          <div className="truncate text-xs font-medium text-foreground">{headline}</div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canRecommend && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busyAction !== null}
              loading={busyAction === "recommend"}
              data-testid="mobile-approval-recommend-btn"
              className="min-h-9 rounded-lg bg-[var(--surface-paper)] px-2.5 text-xs font-medium"
              onClick={handleApplyRecommended}
            >
              <Sparkles aria-hidden="true" className="size-3 text-brand" />
              <span>按推荐</span>
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            disabled={busyAction !== null}
            data-testid="mobile-approval-open-btn"
            className="mobile-primary min-h-9 gap-0.5 rounded-lg px-3 text-xs font-semibold"
            onClick={() => setSheetOpen(true)}
          >
            <span>回答</span>
            <ChevronRight aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Dedicated vaul Snap Sheet (layer="dialog", 48px touch option rows + sticky 跳过/确认 footer) */}
      <SnapSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        layer="dialog"
        initialSnap={SNAP_SHEET_PEEK}
        title={
          <span className="flex items-center gap-1.5 tabular-nums">
            <ShieldAlert
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0",
                risk === "danger" ? "text-[var(--status-danger-text)]" : "text-brand",
              )}
            />
            <span>待确认 ({activeIdx + 1}/{total})</span>
          </span>
        }
        description={headline}
        closeLabel="关闭确认面板"
        testId="mobile-approval-sheet"
        headerActions={
          total > 1 ? (
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-xl"
                aria-label="上一项"
                disabled={activeIdx <= 0}
                className="size-9 rounded-full"
                onClick={() => setActiveId(pendingElicitations[Math.max(0, activeIdx - 1)]!.elicitationId)}
              >
                <ChevronLeft className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xl"
                aria-label="下一项"
                disabled={activeIdx >= total - 1}
                className="size-9 rounded-full"
                onClick={() =>
                  setActiveId(pendingElicitations[Math.min(total - 1, activeIdx + 1)]!.elicitationId)
                }
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          ) : undefined
        }
        footer={
          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="outline"
              disabled={busyAction !== null}
              loading={busyAction === "skip"}
              data-testid="mobile-approval-skip-btn"
              className="h-11 min-w-20 rounded-xl px-4 text-sm font-medium"
              onClick={handleSkip}
            >
              跳过
            </Button>
            {canRecommend && (
              <Button
                type="button"
                variant="outline"
                disabled={busyAction !== null}
                loading={busyAction === "recommend"}
                className="h-11 rounded-xl px-3.5 text-sm font-medium"
                onClick={handleApplyRecommended}
              >
                <Sparkles aria-hidden="true" className="size-3.5 text-brand" />
                <span>按推荐</span>
              </Button>
            )}
            <Button
              type="button"
              disabled={busyAction !== null}
              loading={busyAction === "confirm"}
              data-testid="mobile-approval-confirm-btn"
              className="mobile-primary h-11 flex-1 rounded-xl text-sm font-semibold"
              onClick={handleConfirm}
            >
              确认
            </Button>
          </div>
        }
      >
        <div
          data-vaul-no-drag=""
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
        >
          {!(activeItem.mode !== "url" && activeItem.fields.length === 1 && headline === (activeItem.fields[0]?.title || activeItem.fields[0]?.key)) && (
            <p className="mb-4 text-sm font-medium leading-relaxed text-foreground">
              {headline}
            </p>
          )}

          {activeItem.mode === "url" ? (
            <div className="rounded-xl border border-border bg-[var(--surface-sunken)] p-4">
              <div className="text-xs text-muted-foreground">外部授权链接</div>
              {safeUrl ? (
                <a
                  href={safeUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-2 inline-flex min-h-11 items-center gap-2 rounded-lg bg-brand-soft px-3.5 py-2 text-sm font-medium text-brand"
                >
                  <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
                  <span className="truncate">{urlHost || safeUrl}</span>
                </a>
              ) : (
                <p className="mt-2 text-xs text-destructive-foreground">链接无效或不受支持</p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {activeItem.fields.map((field) => {
                const draft = drafts[field.key] ?? { value: undefined, customText: "" };
                const isSecretRevealed = revealedSecrets.has(field.key);

                return (
                  <div key={field.key} className="flex flex-col gap-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {field.title || field.key}
                        {field.required && <span className="ml-1 text-destructive-foreground">*</span>}
                      </span>
                      {field.kind === "multi_select" && (
                        <span className="text-xs text-muted-foreground">可多选</span>
                      )}
                    </div>
                    {field.description && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {field.description}
                      </p>
                    )}

                    {(field.kind === "single_select" || field.kind === "multi_select") && (
                      <div
                        role={field.kind === "single_select" ? "radiogroup" : "group"}
                        aria-label={field.title || field.key}
                        className="flex flex-col gap-2"
                      >
                        {(field.options ?? []).map((opt) => {
                          const isSelected =
                            field.kind === "single_select"
                              ? draft.value === opt.value
                              : Array.isArray(draft.value) && draft.value.includes(opt.value);
                          const { title: optTitle, description: optDetail } = splitOptionLabel(
                            opt.label,
                            opt.description,
                          );
                          const isRec =
                            field.defaultValue !== undefined &&
                            (Array.isArray(field.defaultValue)
                              ? field.defaultValue.includes(opt.value)
                              : field.defaultValue === opt.value);

                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role={field.kind === "single_select" ? "radio" : "checkbox"}
                              aria-checked={isSelected}
                              data-testid={`mobile-approval-option-${field.key}-${opt.value}`}
                              onClick={() => {
                                if (field.kind === "single_select") {
                                  updateFieldDraft(field.key, { value: opt.value, customText: "" });
                                } else {
                                  const prevArr = Array.isArray(draft.value) ? draft.value : [];
                                  const nextArr = prevArr.includes(opt.value)
                                    ? prevArr.filter((v) => v !== opt.value)
                                    : [...prevArr, opt.value];
                                  updateFieldDraft(field.key, { value: nextArr });
                                }
                              }}
                              className={cn(
                                "flex min-h-12 w-full items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors",
                                isSelected
                                  ? "border-brand bg-brand-soft"
                                  : "border-border bg-[var(--surface-paper)] active:bg-accent",
                              )}
                            >
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "mt-0.5 grid size-5 shrink-0 place-items-center border-2",
                                  field.kind === "single_select" ? "rounded-full" : "rounded-md",
                                  isSelected
                                    ? "border-brand bg-brand text-brand-foreground"
                                    : "border-[var(--border-strong)] bg-transparent",
                                )}
                              >
                                {isSelected && <Check className="size-3 stroke-[3]" />}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                                  <span>{optTitle}</span>
                                  {isRec && (
                                    <span className="rounded bg-brand-soft px-1.5 py-0.5 text-xs font-semibold text-brand">
                                      推荐
                                    </span>
                                  )}
                                </span>
                                {optDetail && (
                                  <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                                    {optDetail}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}

                        {field.customFieldKey && (
                          <input
                            type="text"
                            value={draft.customText}
                            placeholder={field.customPlaceholder || "输入其他说明…"}
                            onChange={(e) =>
                              updateFieldDraft(field.key, {
                                customText: e.target.value,
                                ...(field.kind === "single_select" &&
                                fieldAllowsCustomReplacement(field) &&
                                e.target.value.trim()
                                  ? { value: undefined }
                                  : {}),
                              })
                            }
                            className="min-h-12 w-full rounded-xl border border-border bg-[var(--surface-paper)] px-3.5 text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft"
                          />
                        )}
                      </div>
                    )}

                    {field.kind === "boolean" && (
                      <div role="radiogroup" aria-label={field.title || field.key} className="grid grid-cols-2 gap-2">
                        {[
                          { val: true, label: "是 / 允许" },
                          { val: false, label: "否 / 拒绝" },
                        ].map((opt) => {
                          const selected = draft.value === opt.val;
                          return (
                            <button
                              key={String(opt.val)}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              data-testid={`mobile-approval-bool-${field.key}-${String(opt.val)}`}
                              onClick={() => updateFieldDraft(field.key, { value: opt.val })}
                              className={cn(
                                "min-h-12 rounded-xl border px-3 text-sm font-medium transition-colors",
                                selected
                                  ? "border-brand bg-brand-soft text-brand"
                                  : "border-border bg-[var(--surface-paper)] text-foreground",
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {field.kind === "text" && (
                      <div className="relative flex items-center">
                        {field.secret && (
                          <Lock
                            aria-hidden="true"
                            className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
                          />
                        )}
                        <input
                          type={field.secret && !isSecretRevealed ? "password" : "text"}
                          value={typeof draft.value === "string" ? draft.value : ""}
                          placeholder={field.description || "请输入…"}
                          onChange={(e) => updateFieldDraft(field.key, { value: e.target.value })}
                          className={cn(
                            "min-h-12 w-full rounded-xl border border-border bg-[var(--surface-paper)] px-3.5 text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft",
                            field.secret && "pl-9 pr-11",
                          )}
                        />
                        {field.secret && (
                          <button
                            type="button"
                            aria-label={isSecretRevealed ? "隐藏内容" : "显示内容"}
                            onClick={() =>
                              setRevealedSecrets((prev) => {
                                const next = new Set(prev);
                                if (next.has(field.key)) next.delete(field.key);
                                else next.add(field.key);
                                return next;
                              })
                            }
                            className="absolute right-0.5 grid size-11 place-items-center text-muted-foreground"
                          >
                            {isSecretRevealed ? <EyeOff aria-hidden="true" className="size-4" /> : <Eye aria-hidden="true" className="size-4" />}
                          </button>
                        )}
                      </div>
                    )}

                    {field.kind === "number" && (
                      <input
                        type="number"
                        value={typeof draft.value === "number" ? String(draft.value) : ""}
                        min={field.minimum}
                        max={field.maximum}
                        step={field.integer ? 1 : "any"}
                        onChange={(e) => {
                          const parsed = Number(e.target.value);
                          updateFieldDraft(field.key, {
                            value: e.target.value.trim() === "" || Number.isNaN(parsed) ? undefined : parsed,
                          });
                        }}
                        className="min-h-12 w-full rounded-xl border border-border bg-[var(--surface-paper)] px-3.5 text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SnapSheet>
    </>
  );
}
