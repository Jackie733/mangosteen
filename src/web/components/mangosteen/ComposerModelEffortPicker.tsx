import { useMemo, useRef, useState } from "react";
import { Brain, Check, ChevronDown, Search, Star, X } from "lucide-react";
import type { HarnessId, HarnessInfo, ModelTarget, ReasoningEffort } from "../../../hub/types.ts";
import {
  effortDescription,
  effortLabel,
  filterRunnerModelOptions,
  formatEffortTriggerSuffix,
  getModelEffortCapability,
  splitFavoriteRunnerModelOptions,
  type RunnerModelOption,
} from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import { useModelFavoritesStore } from "../../stores/modelFavoritesStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ModelEffortSection } from "../ui/ModelEffortSection.tsx";
import { ModelPickerMenu } from "../ui/ModelPickerMenu.tsx";
import { ModelVendorIcon } from "../ui/ModelVendorIcon.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";

function shortcutPrefix(): string {
  if (typeof navigator === "undefined") return "Ctrl+";
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl+";
}

export interface ComposerModelEffortPickerProps {
  harnesses: HarnessInfo[];
  options: RunnerModelOption[];
  activeTarget: ModelTarget;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filtered: boolean;
  activeCountByOptionKey: Record<string, number>;
  cooldownUntilByOptionKey: Record<string, number>;
  activeTargetCooldownLabel: string | null;
  activeTargetPoolLabel: string;
  activeTargetPoolCount: number;
  disabled?: boolean;
  mobile?: boolean;
  onSelectModel: (option: RunnerModelOption) => void;
  onSelectEffort: (effort: ReasoningEffort | undefined) => void;
  onManageModels?: () => void;
}

function formatMobileCooldown(until: number, now: number): string {
  const sec = Math.max(1, Math.ceil((until - now) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.ceil(sec / 60)}m`;
}

export function ComposerModelEffortPicker({
  harnesses,
  options,
  activeTarget,
  open,
  onOpenChange,
  filtered,
  activeCountByOptionKey,
  cooldownUntilByOptionKey,
  activeTargetCooldownLabel,
  activeTargetPoolLabel,
  activeTargetPoolCount,
  disabled = false,
  mobile = false,
  onSelectModel,
  onSelectEffort,
  onManageModels,
}: ComposerModelEffortPickerProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const favorites = useModelFavoritesStore((s) => s.favorites);
  const toggleFavorite = useModelFavoritesStore((s) => s.toggleFavorite);
  const [mobileQuery, setMobileQuery] = useState("");

  const selectedKey = `${activeTarget.harness}::${activeTarget.model}`;
  const modelLabel = `${activeTarget.harness}/${activeTarget.model}`;
  const activeOption = options.find(
    (option) => option.harnessId === activeTarget.harness && option.modelId === activeTarget.model,
  );
  const activeModelVendor = resolveModelVendor({
    harnessId: activeTarget.harness,
    modelId: activeTarget.model,
    provider: activeOption?.provider,
  });

  const effortCap = getModelEffortCapability(harnesses, activeTarget.harness, activeTarget.model);
  const currentEffort =
    effortCap.mode === "configurable" &&
    activeTarget.reasoningEffort &&
    effortCap.efforts.includes(activeTarget.reasoningEffort)
      ? activeTarget.reasoningEffort
      : undefined;
  const effortSuffix = formatEffortTriggerSuffix(effortCap, currentEffort, activeTarget.model);

  const visibleMobileOptions = useMemo(
    () => (mobile ? filterRunnerModelOptions(options, mobileQuery) : []),
    [mobile, options, mobileQuery],
  );
  const mobileFavoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const mobileSections = useMemo(
    () => (mobile ? splitFavoriteRunnerModelOptions(visibleMobileOptions, mobileFavoriteSet) : { favorites: [], groups: [] }),
    [mobile, visibleMobileOptions, mobileFavoriteSet],
  );

  const mod = shortcutPrefix();
  const triggerTitle = (() => {
    const parts = [`模型：${modelLabel}`];
    if (effortCap.mode === "configurable") {
      parts.push(
        currentEffort
          ? `思考深度：${effortLabel(currentEffort)} (${currentEffort})`
          : effortCap.defaultEffort
            ? `思考深度：默认（CLI 默认：${effortLabel(effortCap.defaultEffort)}）`
            : "思考深度：默认",
      );
      parts.push(`${mod}/ 切换模型 · ${mod}. 切换深度`);
    } else if (effortCap.mode === "locked") {
      const locked = effortCap.defaultEffort ?? effortCap.efforts[0];
      parts.push(`思考深度：固定 · ${locked ? effortLabel(locked) : "内置"}`);
      parts.push(`${mod}/ 切换模型`);
    } else {
      parts.push("思考深度：当前模型不支持");
      parts.push(`${mod}/ 切换模型`);
    }
    return parts.join(" · ");
  })();

  const triggerAriaLabel = effortSuffix
    ? `选择模型与思考深度：${modelLabel} · ${effortSuffix.text}`
    : `选择模型：${modelLabel}`;

  if (mobile) {
    const effortItems: Array<{ key: string; value: ReasoningEffort | undefined; label: string }> =
      effortCap.mode === "configurable"
        ? [
            { key: "default", value: undefined, label: "默认" },
            ...effortCap.efforts.map((eff) => ({ key: eff, value: eff, label: effortLabel(eff) })),
          ]
        : [];
    const effortHint =
      effortCap.mode === "configurable"
        ? currentEffort
          ? `${effortLabel(currentEffort)} · ${effortDescription(currentEffort)}`
          : effortCap.defaultEffort
            ? `跟随 CLI 默认（${effortLabel(effortCap.defaultEffort)}）`
            : "跟随 CLI 默认"
        : effortCap.mode === "locked"
          ? `固定 · ${effortLabel(effortCap.defaultEffort ?? effortCap.efforts[0] ?? "medium")}`
          : "当前模型不支持调节思考深度";

    const renderMobileModelRow = (option: RunnerModelOption, showHarness: boolean) => {
      const selected = selectedKey === option.key;
      const fav = mobileFavoriteSet.has(option.key);
      const activeCount = activeCountByOptionKey[option.key] ?? 0;
      const cooldownUntil = cooldownUntilByOptionKey[option.key];
      const now = Date.now();
      return (
        <div
          key={option.key}
          data-testid={`composer-model-row-${option.key}`}
          className={cn(
            "flex items-center border-t border-border/60 first:border-t-0",
            selected && "bg-brand-soft/60",
          )}
        >
          <button
            type="button"
            data-testid={`composer-model-option-${option.key}`}
            onClick={() => {
              onSelectModel(option);
              setMobileQuery("");
            }}
            className="flex min-h-[52px] min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left transition-colors active:bg-brand-soft"
          >
            <ModelVendorIcon vendor={resolveModelVendor(option)} className="size-4.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className={cn("truncate font-mono text-sm", selected ? "font-semibold text-brand" : "text-foreground")}>
                {option.modelId}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {showHarness && <span>{option.harnessLabel || option.harnessId}</span>}
                {cooldownUntil && cooldownUntil > now && (
                  <Badge size="sm" variant="error">
                    冷却 {formatMobileCooldown(cooldownUntil, now)}
                  </Badge>
                )}
                {activeCount > 0 && (
                  <Badge size="sm" variant={activeCount >= 2 ? "warning" : "secondary"}>
                    {activeCount} 运行中
                  </Badge>
                )}
                {option.visibilityBadge ? (
                  <Badge size="sm" variant="warning">{option.visibilityBadge}</Badge>
                ) : (
                  option.preserved && <Badge size="sm" variant="warning">已保留</Badge>
                )}
              </div>
            </div>
            {selected && <Check aria-hidden="true" className="size-4.5 shrink-0 text-brand" />}
          </button>
          <button
            type="button"
            data-testid={`composer-model-fav-${option.key}`}
            aria-label={fav ? `取消收藏 ${option.modelId}` : `收藏 ${option.modelId}`}
            aria-pressed={fav}
            onClick={(e) => {
              e.stopPropagation();
              toggleFavorite(option.key);
            }}
            className={cn(
              "grid size-11 shrink-0 place-items-center text-muted-foreground active:bg-brand-soft",
              fav && "text-brand",
            )}
          >
            <Star aria-hidden="true" className={cn("size-4", fav && "fill-current")} />
          </button>
        </div>
      );
    };

    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          data-testid="composer-model-btn"
          data-effort={currentEffort ?? "default"}
          data-effort-mode={effortCap.mode}
          data-effort-explicit={currentEffort ? "true" : "false"}
          aria-label={triggerAriaLabel}
          onClick={() => {
            if (disabled) return;
            setMobileQuery("");
            onOpenChange(true);
          }}
          className="inline-flex h-10 min-w-0 max-w-full shrink items-center gap-1.5 rounded-full border border-border/80 bg-surface/80 px-3 text-xs font-medium text-foreground transition-colors active:bg-brand-soft disabled:opacity-50"
        >
          <ModelVendorIcon vendor={activeModelVendor} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate font-mono">{activeTarget.model}</span>
          {effortSuffix && (
            <span
              data-testid="composer-model-effort-label"
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-[11px]",
                effortSuffix.explicit
                  ? "bg-brand-soft font-semibold text-brand"
                  : "bg-background/80 text-muted-foreground",
              )}
            >
              {effortSuffix.text}
            </span>
          )}
          {activeTargetCooldownLabel && (
            <span className="shrink-0 rounded-full bg-[var(--danger-soft)] px-1.5 py-0.5 text-[11px] font-medium text-destructive">
              冷却
            </span>
          )}
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        </button>

        <Dialog
          open={disabled ? false : open}
          onOpenChange={(next) => {
            if (!next) setMobileQuery("");
            onOpenChange(next);
          }}
        >
          <DialogPopup
            className="mobile-sheet mobile-sheet-tall"
            data-testid="mobile-model-sheet"
            closeProps={{ "aria-label": "关闭模型选择" }}
          >
            <DialogHeader className="border-b border-border pb-3">
              <DialogTitle>模型与思考深度</DialogTitle>
            </DialogHeader>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Top Pinned Thinking Depth Card — thumb-first 1-tap adjustment */}
              <div
                data-testid="mobile-effort-section"
                className="shrink-0 border-b border-border bg-surface/60 px-4 py-3"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <Brain className="size-4 text-brand" aria-hidden="true" />
                    思考深度
                  </span>
                  <span className="truncate text-xs text-muted-foreground">{effortHint}</span>
                </div>
                {effortCap.mode === "configurable" && (
                  <div
                    role="radiogroup"
                    aria-label="思考深度"
                    className="grid gap-1.5"
                    style={{
                      gridTemplateColumns: `repeat(${Math.min(effortItems.length, 5)}, minmax(0, 1fr))`,
                    }}
                  >
                    {effortItems.map((item) => {
                      const selected = currentEffort === item.value;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-testid={`composer-effort-option-${item.key}`}
                          onClick={() => onSelectEffort(item.value)}
                          className={cn(
                            "flex min-h-[44px] items-center justify-center rounded-xl border px-2 text-sm font-medium transition-colors",
                            selected
                              ? "border-brand bg-brand-soft font-semibold text-brand"
                              : "border-border/80 bg-background text-muted-foreground active:bg-surface",
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Search bar (16px input to prevent iOS Safari zoom) */}
              {options.length > 5 && (
                <div className="shrink-0 border-b border-border px-4 py-2.5">
                  <div className="flex items-center gap-2 rounded-xl border border-border/80 bg-background px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
                    <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="搜索模型"
                      data-testid="composer-model-search"
                      placeholder="搜索模型或引擎…"
                      value={mobileQuery}
                      onChange={(e) => setMobileQuery(e.target.value)}
                      className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
                    />
                    {mobileQuery && (
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => setMobileQuery("")}
                        className="grid size-9 place-items-center text-muted-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Grouped Model List */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-6">
                {visibleMobileOptions.length === 0 ? (
                  <p className="py-10 text-center text-sm text-muted-foreground">
                    {options.length === 0 && filtered ? "当前没有可见模型" : "未找到匹配的模型"}
                  </p>
                ) : (
                  <div className="flex flex-col gap-4">
                    {mobileSections.favorites.length > 0 && (
                      <div data-testid="composer-model-favorites">
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          已收藏
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {mobileSections.favorites.map((opt) => renderMobileModelRow(opt, true))}
                        </div>
                      </div>
                    )}
                    {mobileSections.groups.map((group) => (
                      <div key={group.key} data-testid={`composer-model-group-${group.key}`}>
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {group.label}
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {group.items.map((opt) => renderMobileModelRow(opt, false))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Sticky Done Footer */}
              <div className="shrink-0 border-t border-border bg-background px-4 py-3">
                <Button
                  type="button"
                  data-testid="mobile-model-done-btn"
                  className="mobile-primary h-11 w-full font-medium"
                  onClick={() => onOpenChange(false)}
                >
                  完成（{activeTarget.model}
                  {effortSuffix ? ` · ${effortSuffix.text}` : ""}）
                </Button>
              </div>
            </div>
          </DialogPopup>
        </Dialog>
      </>
    );
  }

  return (
    <Popover open={disabled ? false : open} onOpenChange={(next) => !disabled && onOpenChange(next)}>
      <PopoverTrigger
        render={
          <Button
            ref={triggerRef}
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            data-testid="composer-model-btn"
            data-effort={currentEffort ?? "default"}
            data-effort-mode={effortCap.mode}
            data-effort-explicit={currentEffort ? "true" : "false"}
            aria-label={triggerAriaLabel}
            title={triggerTitle}
            className="max-w-[min(260px,54vw)] gap-1 text-muted-foreground"
          >
            <ModelVendorIcon vendor={activeModelVendor} className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{modelLabel}</span>
            {effortSuffix && (
              <>
                <span aria-hidden="true" className="shrink-0 opacity-45">
                  ·
                </span>
                <span
                  data-testid="composer-model-effort-label"
                  className={cn(
                    "shrink-0",
                    effortSuffix.explicit
                      ? "font-medium text-brand"
                      : "text-muted-foreground/80",
                  )}
                >
                  {effortSuffix.text}
                </span>
              </>
            )}
            {activeTargetCooldownLabel && (
              <Badge
                size="sm"
                variant="error"
                data-testid="composer-pool-cooldown-badge"
                title={`${activeTargetPoolLabel} 近期触发限流冷却（约剩余 ${activeTargetCooldownLabel}），建议切换其他订阅池模型`}
                className="shrink-0"
              >
                冷却 {activeTargetCooldownLabel}
              </Badge>
            )}
            {activeTargetPoolCount >= 2 && (
              <Badge
                size="sm"
                variant="warning"
                data-testid="composer-pool-concurrency-badge"
                title={`${activeTargetPoolLabel} 订阅池已有 ${activeTargetPoolCount} 个任务并发运行，建议错开到其他引擎/订阅池以降低限速`}
                className="shrink-0"
              >
                {activeTargetPoolCount} 并发
              </Badge>
            )}
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
          </Button>
        }
      />
      <PopoverPopup
        align="end"
        side="top"
        sideOffset={6}
        finalFocus={(closeType) => (closeType === "keyboard" ? triggerRef.current : false)}
        data-testid="composer-model-popover"
        className="w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-xl p-0"
        viewportClassName="p-0"
      >
        <ModelPickerMenu
          options={options}
          selectedKey={selectedKey}
          testIdPrefix="composer-model"
          filtered={filtered}
          activeCountByOptionKey={activeCountByOptionKey}
          cooldownUntilByOptionKey={cooldownUntilByOptionKey}
          onManageModels={
            onManageModels
              ? () => {
                  onOpenChange(false);
                  onManageModels();
                }
              : undefined
          }
          onSelect={(option) => {
            onSelectModel(option);
          }}
          footerAddon={
            <ModelEffortSection
              capability={effortCap}
              value={currentEffort}
              testIdPrefix="composer-effort"
              disabled={disabled}
              onChange={(nextEffort) => {
                onSelectEffort(nextEffort);
              }}
            />
          }
        />
      </PopoverPopup>
    </Popover>
  );
}

export type ComposerTargetSelection = {
  harness: HarnessId;
  model: string;
  reasoningEffort?: ReasoningEffort;
};
