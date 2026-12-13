import { useEffect, useMemo, useRef, useState } from "react";
import { Check, SlidersHorizontal, Star } from "lucide-react";
import {
  filterRunnerModelOptions,
  runnerModelSearchText,
  splitFavoriteRunnerModelOptions,
  type RunnerModelOption,
} from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import { useModelFavoritesStore } from "../../stores/modelFavoritesStore.ts";
import { Badge } from "./badge.tsx";
import {
  Command,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command.tsx";
import { ModelVendorIcon } from "./ModelVendorIcon.tsx";

function tierTone(tier: string): string {
  if (tier === "sota") return "bg-blue-500/10 text-blue-600 dark:text-blue-400";
  if (tier === "fast") return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  if (tier === "review") return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
  return "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400";
}

function formatCooldownRemaining(until: number, now: number): string {
  const sec = Math.max(1, Math.ceil((until - now) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.ceil(sec / 60)}m`;
}

function ModelPickerRow({
  option,
  selected,
  favorite,
  showHarness,
  activeCount = 0,
  cooldownUntil,
  testIdPrefix,
  onSelect,
  onToggleFavorite,
}: {
  option: RunnerModelOption;
  selected: boolean;
  favorite: boolean;
  showHarness: boolean;
  activeCount?: number;
  cooldownUntil?: number;
  testIdPrefix: string;
  onSelect: () => void;
  onToggleFavorite: () => void;
}) {
  const favoriteLabel = favorite
    ? `取消收藏 ${option.harnessLabel} · ${option.modelId}`
    : `收藏 ${option.harnessLabel} · ${option.modelId}`;
  const secondary =
    option.displayLabel !== option.modelId ? option.displayLabel : showHarness ? option.harnessLabel : "";

  return (
    <div className="flex items-center gap-1" data-testid={`${testIdPrefix}-row-${option.key}`}>
      <CommandItem
        value={runnerModelSearchText(option)}
        onClick={onSelect}
        data-testid={`${testIdPrefix}-option-${option.key}`}
        className={cn(
          "min-w-0 flex-1 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer data-highlighted:bg-[var(--accent-soft)] data-highlighted:text-foreground",
          selected && "font-semibold text-[var(--accent)]",
        )}
      >
        <ModelVendorIcon vendor={resolveModelVendor(option)} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-xs">
            {showHarness ? `${option.harnessId} · ${option.modelId}` : option.modelId}
          </div>
          {secondary && (
            <div className="truncate text-[11px] text-muted-foreground">
              {showHarness && option.displayLabel !== option.modelId
                ? `${option.harnessLabel} · ${secondary}`
                : secondary}
            </div>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {cooldownUntil && cooldownUntil > Date.now() && (
            <Badge
              size="sm"
              variant="error"
              data-testid={`${testIdPrefix}-cooldown-${option.key}`}
              title={`该模型或所属订阅池处于限流冷却中（约剩余 ${formatCooldownRemaining(cooldownUntil, Date.now())}）`}
            >
              冷却 {formatCooldownRemaining(cooldownUntil, Date.now())}
            </Badge>
          )}
          {activeCount > 0 && (
            <Badge
              size="sm"
              variant={activeCount >= 2 ? "warning" : "secondary"}
              title={`同订阅池当前已有 ${activeCount} 个任务运行中`}
            >
              {activeCount} 运行中
            </Badge>
          )}
          {option.visibilityBadge ? (
            <Badge size="sm" variant="warning">{option.visibilityBadge}</Badge>
          ) : (
            option.preserved && <Badge size="sm" variant="warning">已保留</Badge>
          )}
          {option.unverified && <Badge size="sm" variant="secondary">未验证</Badge>}
          <span className={cn("rounded px-1.5 py-0.5 text-[10px] uppercase", tierTone(option.tier))}>
            {option.tier}
          </span>
          {selected && <Check className="size-3.5" />}
        </span>
      </CommandItem>
      <button
        type="button"
        data-testid={`${testIdPrefix}-fav-${option.key}`}
        data-model-favorite={option.key}
        aria-label={favoriteLabel}
        aria-pressed={favorite}
        title={favoriteLabel}
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          favorite && "text-amber-500 dark:text-amber-400",
        )}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggleFavorite();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          onToggleFavorite();
        }}
      >
        <Star className={cn("size-3.5", favorite && "fill-current")} />
      </button>
    </div>
  );
}

export function ModelPickerMenu({
  options,
  selectedKey,
  onSelect,
  testIdPrefix,
  emptyText = "未找到匹配的模型",
  filtered = false,
  activeCountByOptionKey,
  cooldownUntilByOptionKey,
  onManageModels,
}: {
  options: RunnerModelOption[];
  selectedKey: string;
  onSelect: (option: RunnerModelOption) => void;
  testIdPrefix: string;
  emptyText?: string;
  filtered?: boolean;
  activeCountByOptionKey?: Record<string, number>;
  cooldownUntilByOptionKey?: Record<string, number>;
  onManageModels?: () => void;
}) {
  const favorites = useModelFavoritesStore((state) => state.favorites);
  const toggleFavorite = useModelFavoritesStore((state) => state.toggleFavorite);
  const [query, setQuery] = useState("");
  const [pendingFocusKey, setPendingFocusKey] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pendingFocusKey) return;
    const root = rootRef.current;
    const target = root
      ? Array.from(root.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")).find(
          (button) => button.dataset.modelFavorite === pendingFocusKey,
        )
      : undefined;
    target?.focus();
    setPendingFocusKey(null);
  }, [pendingFocusKey, favorites]);

  const toggleAndKeepFocus = (key: string) => {
    toggleFavorite(key);
    setPendingFocusKey(key);
  };

  const visibleOptions = useMemo(() => filterRunnerModelOptions(options, query), [options, query]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const sections = useMemo(
    () => splitFavoriteRunnerModelOptions(visibleOptions, favoriteSet),
    [visibleOptions, favoriteSet],
  );

  return (
    <div ref={rootRef} className="flex max-h-[360px] flex-col">
      <Command
        filter={null}
        value={query}
        onValueChange={(nextValue, eventDetails) => {
          if (eventDetails?.reason === "item-press") return;
          setQuery(nextValue);
        }}
      >
        <CommandInput
          data-testid={`${testIdPrefix}-search`}
          wrapperClassName="border-b border-border px-2 py-1"
          placeholder="搜索模型、CLI 或 Provider..."
          className="text-[12.5px]"
        />
        <CommandList className="p-1.5" viewportProps={{ className: "max-h-[310px]" }}>
          {visibleOptions.length === 0 && (
            <div data-testid={`${testIdPrefix}-empty`} className="space-y-2 py-6 text-center text-xs text-muted-foreground">
              <div>{options.length === 0 && filtered ? "当前没有可见模型" : emptyText}</div>
              {options.length === 0 && onManageModels && (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-manage-models-empty`}
                  onClick={onManageModels}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                >
                  <SlidersHorizontal className="size-3" />
                  <span>前往全局设置开启模型</span>
                </button>
              )}
            </div>
          )}
          {sections.favorites.length > 0 && (
            <CommandGroup data-testid={`${testIdPrefix}-favorites`}>
              <CommandGroupLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                已收藏
              </CommandGroupLabel>
              {sections.favorites.map((option) => (
                <ModelPickerRow
                  key={option.key}
                  option={option}
                  selected={selectedKey === option.key}
                  favorite
                  showHarness
                  activeCount={activeCountByOptionKey?.[option.key] ?? 0}
                  cooldownUntil={cooldownUntilByOptionKey?.[option.key]}
                  testIdPrefix={testIdPrefix}
                  onSelect={() => onSelect(option)}
                  onToggleFavorite={() => toggleAndKeepFocus(option.key)}
                />
              ))}
            </CommandGroup>
          )}
          {sections.groups.map((group) => (
            <CommandGroup key={group.key} data-testid={`${testIdPrefix}-group-${group.key}`}>
              <CommandGroupLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {group.label}
              </CommandGroupLabel>
              {group.items.map((option) => (
                <ModelPickerRow
                  key={option.key}
                  option={option}
                  selected={selectedKey === option.key}
                  favorite={favoriteSet.has(option.key)}
                  showHarness={false}
                  activeCount={activeCountByOptionKey?.[option.key] ?? 0}
                  cooldownUntil={cooldownUntilByOptionKey?.[option.key]}
                  testIdPrefix={testIdPrefix}
                  onSelect={() => onSelect(option)}
                  onToggleFavorite={() => toggleAndKeepFocus(option.key)}
                />
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </Command>
      {onManageModels && (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/25 px-2.5 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">{filtered ? "已按全局设置过滤" : "显示全部可用模型"}</span>
          <button
            type="button"
            data-testid={`${testIdPrefix}-manage-models`}
            onClick={onManageModels}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-medium text-foreground/85 hover:bg-muted hover:text-foreground"
          >
            <SlidersHorizontal className="size-3" />
            <span>管理显示模型</span>
          </button>
        </div>
      )}
    </div>
  );
}
