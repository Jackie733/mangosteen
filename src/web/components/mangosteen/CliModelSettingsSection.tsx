import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Plug,
  RotateCcw,
  Search,
  Star,
  X,
} from "lucide-react";
import {
  collectHarnessSubProviders,
  countVisibleModels,
  getHarnessVisibilityRule,
  getVisibleModelsForHarness,
  hasActiveModelVisibilityFilter,
  isHarnessDisabled,
  isModelVisible,
  isSubProviderDisabled,
  normalizeHarnessVisibilityRule,
  normalizeModelVisibilityConfig,
  resolveModelSubProvider,
} from "../../../hub/model_visibility.ts";
import type {
  DiscoveredModel,
  HarnessId,
  HarnessInfo,
  HarnessVisibilityRule,
  HubModelVisibilityConfig,
} from "../../../hub/types.ts";
import { api, type AcpAgentsResponse } from "../../api.ts";
import { matchesModelQuery } from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import { useModelFavoritesStore } from "../../stores/modelFavoritesStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input } from "../ui/input.tsx";
import { ModelVendorIcon } from "../ui/ModelVendorIcon.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";

type ModelStatusFilter = "all" | "visible" | "hidden";

const SECTION_CARD = "min-w-0 space-y-3.5 rounded-xl border bg-background p-4";

function tierTone(tier: DiscoveredModel["tier"]): string {
  if (tier === "sota") return "bg-blue-500/10 text-blue-600 dark:text-blue-400";
  if (tier === "fast") return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  if (tier === "review") return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
  return "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400";
}

function updateHarnessRule(
  current: HubModelVisibilityConfig,
  harnessId: HarnessId,
  updater: (prev: HarnessVisibilityRule | undefined) => HarnessVisibilityRule | undefined,
): HubModelVisibilityConfig {
  const nextHarnesses: Partial<Record<HarnessId, HarnessVisibilityRule>> = {
    ...(current.harnesses ?? {}),
  };
  const nextRule = normalizeHarnessVisibilityRule(updater(nextHarnesses[harnessId]));
  if (nextRule) {
    nextHarnesses[harnessId] = nextRule;
  } else {
    delete nextHarnesses[harnessId];
  }
  return normalizeModelVisibilityConfig({ harnesses: nextHarnesses }) ?? {};
}

function modelMatchesSearch(harness: HarnessInfo, model: DiscoveredModel, query: string): boolean {
  const subProvider = resolveModelSubProvider(model) ?? "";
  const haystack = [harness.id, harness.label, subProvider, model.id, model.label ?? ""].filter(Boolean).join(" ");
  return matchesModelQuery(haystack, query);
}

function ModelCheckRow({
  harness,
  model,
  checked,
  favorite,
  disabled,
  onToggle,
}: {
  harness: HarnessInfo;
  model: DiscoveredModel;
  checked: boolean;
  favorite: boolean;
  disabled: boolean;
  onToggle: (nextChecked: boolean) => void;
}) {
  const isDefault = harness.defaultModel === model.id;
  const subLabel = model.label && model.label !== model.id ? model.label : null;
  const vendor = resolveModelVendor({ harnessId: harness.id, modelId: model.id, provider: model.provider });

  return (
    <label
      data-testid={`cli-model-row-${harness.id}::${model.id}`}
      className={cn(
        "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors",
        disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer hover:bg-muted/55",
        !checked && !disabled && "text-muted-foreground",
      )}
    >
      <Checkbox
        data-testid={`cli-model-check-${harness.id}::${model.id}`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onToggle(Boolean(v))}
      />
      <ModelVendorIcon vendor={vendor} className="size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-xs text-foreground">{model.id}</div>
        {subLabel && <div className="truncate text-[11px] text-muted-foreground">{subLabel}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isDefault && (
          <Badge size="sm" variant="outline" className="font-normal">
            默认
          </Badge>
        )}
        {model.isLegacy && (
          <Badge size="sm" variant="secondary" className="font-normal">
            旧版
          </Badge>
        )}
        <span className={cn("rounded px-1.5 py-0.5 text-[10px] uppercase", tierTone(model.tier))}>
          {model.tier}
        </span>
        {favorite && (
          <Star
            className="size-3 fill-amber-500 text-amber-500 dark:fill-amber-400 dark:text-amber-400"
            aria-label="已收藏"
          />
        )}
      </div>
    </label>
  );
}

export function CliModelSettingsSection({
  harnesses,
  value,
  onChange,
  cooldownCount,
  clearingCooldown,
  onClearCooldown,
}: {
  harnesses: HarnessInfo[];
  value: HubModelVisibilityConfig;
  onChange: (next: HubModelVisibilityConfig) => void;
  cooldownCount: number;
  clearingCooldown: boolean;
  onClearCooldown: () => void;
}) {
  const favorites = useModelFavoritesStore((s) => s.favorites);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ModelStatusFilter>("all");
  const [expandedHarnesses, setExpandedHarnesses] = useState<Record<string, boolean>>({});
  const [collapsedProviders, setCollapsedProviders] = useState<Record<string, boolean>>({});

  const trimmedQuery = query.trim();
  const hasFilter = hasActiveModelVisibilityFilter(value);

  const installedHarnesses = useMemo(() => harnesses.filter((h) => h.installed), [harnesses]);
  const enabledInstalledCount = useMemo(
    () => installedHarnesses.filter((h) => !isHarnessDisabled(value, h.id)).length,
    [installedHarnesses, value],
  );
  const modelCounts = useMemo(
    () => countVisibleModels(harnesses, value, { installedOnly: true }),
    [harnesses, value],
  );
  const allHiddenWarning = installedHarnesses.length > 0 && modelCounts.visible === 0;

  const toggleHarnessExpanded = (harnessId: HarnessId) => {
    setExpandedHarnesses((prev) => ({ ...prev, [harnessId]: !prev[harnessId] }));
  };

  const toggleProviderCollapsed = (key: string) => {
    setCollapsedProviders((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleToggleHarnessEnabled = (harness: HarnessInfo, enabled: boolean) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => ({
        ...prev,
        disabled: enabled ? undefined : true,
      })),
    );
    if (!enabled) {
      setExpandedHarnesses((prev) => ({ ...prev, [harness.id]: false }));
    }
  };

  const handleSetHarnessMode = (harness: HarnessInfo, mode: "all" | "allowlist") => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        if (mode === "all") {
          return {
            ...(prev?.disabled ? { disabled: true } : {}),
            ...(prev?.disabledProviders?.length ? { disabledProviders: prev.disabledProviders } : {}),
          };
        }
        return {
          ...prev,
          mode: "allowlist",
          allowedModels:
            prev?.mode === "allowlist"
              ? [...(prev.allowedModels ?? [])]
              : harness.models.map((m) => m.id),
        };
      }),
    );
  };

  const handleToggleModel = (harness: HarnessInfo, modelId: string, nextChecked: boolean) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        if (prev?.mode !== "allowlist") {
          if (nextChecked) return prev;
          return {
            ...prev,
            mode: "allowlist",
            allowedModels: harness.models.map((m) => m.id).filter((id) => id !== modelId),
          };
        }
        const existing = new Set(prev.allowedModels ?? []);
        if (nextChecked) existing.add(modelId);
        else existing.delete(modelId);
        return {
          ...prev,
          mode: "allowlist",
          allowedModels: Array.from(existing),
        };
      }),
    );
  };

  const handleSelectAllHarness = (harness: HarnessInfo) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        if (prev?.mode === "allowlist") {
          return {
            ...prev,
            mode: "allowlist",
            allowedModels: harness.models.map((m) => m.id),
          };
        }
        return prev;
      }),
    );
  };

  const handleClearHarness = (harness: HarnessInfo) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => ({
        ...prev,
        mode: "allowlist",
        allowedModels: [],
      })),
    );
  };

  const handleHideLegacyHarness = (harness: HarnessInfo) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        const legacyIds = new Set(harness.models.filter((m) => m.isLegacy).map((m) => m.id));
        const base =
          prev?.mode === "allowlist"
            ? (prev.allowedModels ?? [])
            : harness.models.map((m) => m.id);
        return {
          ...prev,
          mode: "allowlist",
          allowedModels: base.filter((id) => !legacyIds.has(id)),
        };
      }),
    );
  };

  const handleResetHarness = (harnessId: HarnessId) => {
    onChange(updateHarnessRule(value, harnessId, () => undefined));
  };

  const handleToggleSubProvider = (harness: HarnessInfo, subProvider: string, enabled: boolean) => {
    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        const nextSet = new Set(prev?.disabledProviders ?? []);
        if (enabled) nextSet.delete(subProvider);
        else nextSet.add(subProvider);
        return {
          ...prev,
          disabledProviders: Array.from(nextSet),
        };
      }),
    );
    const providerKey = `${harness.id}::${subProvider}`;
    setCollapsedProviders((prev) => ({ ...prev, [providerKey]: !enabled }));
  };

  const handleBatchSubProvider = (harness: HarnessInfo, subProvider: string, selectAll: boolean) => {
    const providerModelIds = harness.models
      .filter((m) => resolveModelSubProvider(m) === subProvider)
      .map((m) => m.id);
    const providerIdSet = new Set(providerModelIds);

    onChange(
      updateHarnessRule(value, harness.id, (prev) => {
        const baseSet = new Set(
          prev?.mode === "allowlist"
            ? (prev.allowedModels ?? [])
            : harness.models.map((m) => m.id),
        );
        if (selectAll) {
          for (const id of providerModelIds) baseSet.add(id);
        } else {
          for (const id of providerIdSet) baseSet.delete(id);
        }
        if (selectAll && prev?.mode !== "allowlist") return prev;
        return {
          ...prev,
          mode: "allowlist",
          allowedModels: Array.from(baseSet),
        };
      }),
    );
  };

  const filteredHarnesses = useMemo(() => {
    return harnesses
      .map((harness) => {
        const rule = getHarnessVisibilityRule(value, harness.id);
        const disabled = Boolean(rule?.disabled);
        const harnessHeaderMatches =
          trimmedQuery.length > 0 &&
          matchesModelQuery(`${harness.id} ${harness.label}`, trimmedQuery);
        const subProviders = collectHarnessSubProviders(harness, rule);

        const modelsMatchingSearch = trimmedQuery
          ? harnessHeaderMatches
            ? harness.models
            : harness.models.filter((m) => modelMatchesSearch(harness, m, trimmedQuery))
          : harness.models;

        const modelsMatchingStatus = modelsMatchingSearch.filter((m) => {
          if (statusFilter === "all") return true;
          const visible = isModelVisible(value, harness.id, m);
          return statusFilter === "visible" ? visible : !visible;
        });

        const hasDisabledSubProvider = (rule?.disabledProviders?.length ?? 0) > 0;
        const keepHarness = (() => {
          if (trimmedQuery) {
            if (harnessHeaderMatches) return true;
            if (modelsMatchingStatus.length > 0) return true;
            if (
              subProviders.some((sp) => matchesModelQuery(sp, trimmedQuery)) &&
              (statusFilter !== "visible" || !disabled)
            ) {
              return true;
            }
            return false;
          }
          if (statusFilter === "visible") {
            return !disabled && (modelsMatchingStatus.length > 0 || harness.models.length === 0);
          }
          if (statusFilter === "hidden") {
            return disabled || hasDisabledSubProvider || modelsMatchingStatus.length > 0;
          }
          return true;
        })();

        return {
          harness,
          rule,
          disabled,
          subProviders,
          models: modelsMatchingStatus,
          keep: keepHarness,
          autoExpand:
            trimmedQuery.length > 0 &&
            !disabled &&
            (modelsMatchingStatus.length > 0 || subProviders.some((sp) => matchesModelQuery(sp, trimmedQuery))),
        };
      })
      .filter((entry) => entry.keep);
  }, [harnesses, value, trimmedQuery, statusFilter]);

  return (
    <div className="space-y-3 text-xs" data-testid="global-pane-cli">
      {/* KPI summary */}
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-xl border bg-background px-3 py-2.5">
          <div className="text-[11px] text-muted-foreground">已启用 CLI</div>
          <div
            className="mt-0.5 flex items-baseline gap-1.5 text-sm font-semibold text-foreground tabular-nums"
            data-testid="cli-kpi-enabled"
          >
            <span>
              {enabledInstalledCount} / {installedHarnesses.length}
            </span>
            <span className="text-[11px] font-normal text-muted-foreground">共 {harnesses.length}</span>
          </div>
        </div>
        <div className="rounded-xl border bg-background px-3 py-2.5">
          <div className="text-[11px] text-muted-foreground">下拉框可见模型</div>
          <div
            className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
            data-testid="cli-kpi-visible-models"
          >
            {modelCounts.visible} / {modelCounts.total}
          </div>
        </div>
        <div className="rounded-xl border bg-background px-3 py-2.5">
          <div className="text-[11px] text-muted-foreground">限流冷却池</div>
          <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">{cooldownCount}</div>
        </div>
      </div>

      {/* All-empty warning */}
      {allHiddenWarning && (
        <div
          data-testid="cli-visibility-empty-warning"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-amber-800 dark:text-amber-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span>当前没有任何可见模型，新建任务及模型选择框将为空。</span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="cli-visibility-restore-all-btn"
            onClick={() => onChange({})}
          >
            恢复全部显示
          </Button>
        </div>
      )}

      {/* CLI & Model Management Card */}
      <section className={SECTION_CARD}>
        <div className="space-y-0.5">
          <h4 className="font-semibold text-foreground">CLI、Provider 与可见模型管理</h4>
          <p className="text-muted-foreground">
            关闭某个 CLI 或子 Provider 后，其模型会从所有模型选择框与默认路由中隐藏；展开任意 CLI 可精细配置仅显示哪些模型。
          </p>
        </div>

        {/* Search & Filter Toolbar */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[180px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid="cli-model-search"
              size="sm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 CLI、Provider 或模型名..."
              className="ps-8 pe-7"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          <SegmentedControl size="sm">
            {(
              [
                ["all", "全部"],
                ["visible", "已显示"],
                ["hidden", "已隐藏"],
              ] as const
            ).map(([id, label]) => (
              <SegmentedControlItem
                key={id}
                data-testid={`cli-filter-${id}`}
                data-checked={statusFilter === id ? "" : undefined}
                onClick={() => setStatusFilter(id)}
                className="px-2.5 text-xs"
              >
                {label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>

          {hasFilter && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="cli-visibility-reset-all"
              onClick={() => onChange({})}
            >
              全部重置
            </Button>
          )}
        </div>

        {/* Harness Accordion List */}
        {harnesses.length === 0 ? (
          <div className="rounded-lg border border-border/70 p-4 text-center text-muted-foreground">
            正在加载本机 CLI 探测结果…
          </div>
        ) : filteredHarnesses.length === 0 ? (
          <div
            data-testid="cli-model-filter-empty"
            className="rounded-lg border border-dashed border-border p-5 text-center text-muted-foreground"
          >
            没有匹配当前筛选条件的 CLI 或模型
          </div>
        ) : (
          <div className="space-y-2">
            {filteredHarnesses.map(({ harness, rule, disabled, subProviders, models, autoExpand }) => {
              const isExpanded = Boolean(expandedHarnesses[harness.id] ?? autoExpand);
              const visibleModelsCount = getVisibleModelsForHarness(harness, value).length;
              const totalCount = harness.models.length;
              const isAllowlist = rule?.mode === "allowlist";
              const useMultiProvider = subProviders.length >= 2 || (rule?.disabledProviders?.length ?? 0) > 0;
              const enabledSubProviderCount = subProviders.filter(
                (sp) => !isSubProviderDisabled(value, harness.id, sp),
              ).length;
              const hasLegacyModels = harness.models.some((m) => m.isLegacy);
              const allowedSet = isAllowlist ? new Set(rule?.allowedModels ?? []) : null;

              const summaryBadge = (() => {
                if (disabled) {
                  return (
                    <Badge size="sm" variant="outline" data-testid={`cli-summary-${harness.id}`}>
                      已关闭
                    </Badge>
                  );
                }
                if (useMultiProvider && enabledSubProviderCount < subProviders.length) {
                  return (
                    <Badge size="sm" variant="info" data-testid={`cli-summary-${harness.id}`}>
                      {enabledSubProviderCount}/{subProviders.length} Provider · {visibleModelsCount}/{totalCount}
                    </Badge>
                  );
                }
                if (isAllowlist) {
                  return (
                    <Badge
                      size="sm"
                      variant={visibleModelsCount === 0 ? "warning" : "info"}
                      data-testid={`cli-summary-${harness.id}`}
                    >
                      仅显示 {visibleModelsCount} / {totalCount}
                    </Badge>
                  );
                }
                return (
                  <Badge size="sm" variant="secondary" data-testid={`cli-summary-${harness.id}`}>
                    全部 {totalCount} 模型
                  </Badge>
                );
              })();

              return (
                <div
                  key={harness.id}
                  data-testid={`cli-card-${harness.id}`}
                  data-disabled={disabled ? "true" : "false"}
                  className={cn(
                    "overflow-hidden rounded-xl border border-border/80 bg-background transition-colors",
                    disabled && "bg-muted/20 opacity-75",
                  )}
                >
                  {/* Card Header */}
                  <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                    <button
                      type="button"
                      data-testid={`cli-expand-${harness.id}`}
                      aria-expanded={isExpanded}
                      onClick={() => toggleHarnessExpanded(harness.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                    >
                      {isExpanded ? (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-foreground">{harness.label}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">{harness.id}</span>
                          <Badge size="sm" variant={harness.installed ? "success" : "secondary"}>
                            {harness.installed ? "已安装" : "未安装"}
                          </Badge>
                          {summaryBadge}
                        </div>
                        {harness.installed && (harness.executable || harness.defaultModel) && (
                          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {harness.executable ?? harness.defaultModel}
                          </div>
                        )}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-2 ps-2">
                      <span className="text-[11px] text-muted-foreground">
                        {disabled ? "已关闭" : "启用"}
                      </span>
                      <Switch
                        size="sm"
                        data-testid={`cli-toggle-${harness.id}`}
                        aria-label={`启用 ${harness.label}`}
                        checked={!disabled}
                        onCheckedChange={(checked) => handleToggleHarnessEnabled(harness, Boolean(checked))}
                      />
                    </div>
                  </div>

                  {/* Expanded Body */}
                  {isExpanded && (
                    <div
                      data-testid={`cli-panel-${harness.id}`}
                      className="space-y-2.5 border-t border-border/60 bg-muted/15 px-3 py-3"
                    >
                      {disabled ? (
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-background/60 px-3 py-2.5 text-muted-foreground">
                          <span>该 CLI 已关闭，不会出现在模型选择框或默认路由中。</span>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => handleToggleHarnessEnabled(harness, true)}
                          >
                            重新启用
                          </Button>
                        </div>
                      ) : (
                        <>
                          {/* Mode & Batch Toolbar */}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[11px] text-muted-foreground">显示模式</span>
                              <SegmentedControl size="sm">
                                <SegmentedControlItem
                                  data-testid={`cli-mode-all-${harness.id}`}
                                  data-checked={!isAllowlist ? "" : undefined}
                                  onClick={() => handleSetHarnessMode(harness, "all")}
                                  className="px-2 text-[11px]"
                                >
                                  全部显示
                                </SegmentedControlItem>
                                <SegmentedControlItem
                                  data-testid={`cli-mode-allowlist-${harness.id}`}
                                  data-checked={isAllowlist ? "" : undefined}
                                  onClick={() => handleSetHarnessMode(harness, "allowlist")}
                                  className="px-2 text-[11px]"
                                >
                                  仅显示已选
                                </SegmentedControlItem>
                              </SegmentedControl>
                            </div>

                            <div className="flex flex-wrap items-center gap-1">
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                data-testid={`cli-select-all-${harness.id}`}
                                onClick={() => handleSelectAllHarness(harness)}
                              >
                                全选
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                data-testid={`cli-clear-all-${harness.id}`}
                                onClick={() => handleClearHarness(harness)}
                              >
                                清空
                              </Button>
                              {hasLegacyModels && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  data-testid={`cli-hide-legacy-${harness.id}`}
                                  onClick={() => handleHideLegacyHarness(harness)}
                                >
                                  隐藏旧版
                                </Button>
                              )}
                              {rule && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  data-testid={`cli-reset-${harness.id}`}
                                  onClick={() => handleResetHarness(harness.id)}
                                >
                                  恢复默认
                                </Button>
                              )}
                            </div>
                          </div>

                          {/* Models List (Multi-provider grouped OR flat) */}
                          {harness.models.length === 0 ? (
                            <div className="rounded-lg border border-dashed border-border p-3 text-center text-muted-foreground">
                              暂未探测到可用模型
                            </div>
                          ) : useMultiProvider ? (
                            <div className="space-y-2">
                              {subProviders.map((subProvider) => {
                                const allProviderModels = harness.models.filter(
                                  (m) => resolveModelSubProvider(m) === subProvider,
                                );
                                const providerModels = models.filter(
                                  (m) => resolveModelSubProvider(m) === subProvider,
                                );
                                const subDisabled = isSubProviderDisabled(value, harness.id, subProvider);
                                const subMatchesQuery =
                                  trimmedQuery.length > 0 && matchesModelQuery(subProvider, trimmedQuery);

                                // Respect search & status filters for each sub-provider group.
                                if (trimmedQuery && !subMatchesQuery && providerModels.length === 0) {
                                  return null;
                                }
                                if (statusFilter === "visible" && (subDisabled || providerModels.length === 0)) {
                                  return null;
                                }
                                if (statusFilter === "hidden" && !subDisabled && providerModels.length === 0) {
                                  return null;
                                }

                                const visibleInProvider = subDisabled
                                  ? 0
                                  : allProviderModels.filter((m) =>
                                      isAllowlist ? Boolean(allowedSet?.has(m.id)) : true,
                                    ).length;
                                const providerKey = `${harness.id}::${subProvider}`;
                                const isCollapsed =
                                  trimmedQuery.length > 0
                                    ? false
                                    : collapsedProviders[providerKey] ?? subDisabled;

                                return (
                                  <div
                                    key={subProvider}
                                    data-testid={`cli-provider-group-${harness.id}-${subProvider}`}
                                    className={cn(
                                      "overflow-hidden rounded-lg border border-border/70 bg-background",
                                      subDisabled && "bg-muted/25 opacity-75",
                                    )}
                                  >
                                    <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                                      <button
                                        type="button"
                                        aria-expanded={!isCollapsed}
                                        onClick={() => toggleProviderCollapsed(providerKey)}
                                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                      >
                                        {isCollapsed ? (
                                          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                                        ) : (
                                          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                                        )}
                                        <span className="truncate font-mono font-semibold text-foreground">
                                          {subProvider}
                                        </span>
                                        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                                          {subDisabled
                                            ? `已关闭 · ${allProviderModels.length} 模型`
                                            : isAllowlist
                                              ? `已选 ${visibleInProvider} / ${allProviderModels.length}`
                                              : `${allProviderModels.length} 模型`}
                                        </span>
                                      </button>

                                      <div className="flex shrink-0 items-center gap-1.5">
                                        {!subDisabled && allProviderModels.length > 0 && (
                                          <>
                                            <button
                                              type="button"
                                              className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                                              onClick={() => handleBatchSubProvider(harness, subProvider, true)}
                                            >
                                              全选
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                                              onClick={() => handleBatchSubProvider(harness, subProvider, false)}
                                            >
                                              清空
                                            </button>
                                          </>
                                        )}
                                        <Switch
                                          size="sm"
                                          data-testid={`cli-provider-toggle-${harness.id}-${subProvider}`}
                                          aria-label={`启用 ${harness.id} 的 ${subProvider}`}
                                          checked={!subDisabled}
                                          onCheckedChange={(checked) =>
                                            handleToggleSubProvider(harness, subProvider, Boolean(checked))
                                          }
                                        />
                                      </div>
                                    </div>

                                    {!isCollapsed && !subDisabled && (
                                      <div className="max-h-56 overflow-y-auto border-t border-border/50 p-1">
                                        {(subMatchesQuery && providerModels.length === 0
                                          ? allProviderModels
                                          : providerModels
                                        ).map((model) => {
                                          const checked = isAllowlist ? Boolean(allowedSet?.has(model.id)) : true;
                                          return (
                                            <ModelCheckRow
                                              key={model.id}
                                              harness={harness}
                                              model={model}
                                              checked={checked}
                                              favorite={favoriteSet.has(`${harness.id}::${model.id}`)}
                                              disabled={false}
                                              onToggle={(nextChecked) =>
                                                handleToggleModel(harness, model.id, nextChecked)
                                              }
                                            />
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="max-h-60 overflow-y-auto rounded-lg border border-border/70 bg-background p-1">
                              {models.length === 0 ? (
                                <div className="p-3 text-center text-muted-foreground">无匹配模型</div>
                              ) : (
                                models.map((model) => {
                                  const checked = isAllowlist ? Boolean(allowedSet?.has(model.id)) : true;
                                  return (
                                    <ModelCheckRow
                                      key={model.id}
                                      harness={harness}
                                      model={model}
                                      checked={checked}
                                      favorite={favoriteSet.has(`${harness.id}::${model.id}`)}
                                      disabled={false}
                                      onToggle={(nextChecked) =>
                                        handleToggleModel(harness, model.id, nextChecked)
                                      }
                                    />
                                  );
                                })
                              )}
                            </div>
                          )}

                          {harness.note && (
                            <p className="text-[11px] text-muted-foreground">{harness.note}</p>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Custom ACP Agents (~/.mangosteen-hub/acp.json) */}
      <CustomAcpAgentsCard />

      {/* Rate-limit Cooldown Management */}
      <section className={SECTION_CARD}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h4 className="font-semibold text-foreground">模型限流冷却管理</h4>
            <p className="text-muted-foreground">
              当某个模型触发上游速率限制时会进入短暂冷却；若已恢复额度，可手动立即解除。
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={cooldownCount === 0 || clearingCooldown}
            loading={clearingCooldown}
            onClick={onClearCooldown}
          >
            <RotateCcw className="size-3" />
            <span>清除冷却</span>
          </Button>
        </div>
      </section>
    </div>
  );
}

function CustomAcpAgentsCard() {
  const showToast = useUiStore((s) => s.showToast);
  const [data, setData] = useState<AcpAgentsResponse | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});

  useEffect(() => {
    let cancelled = false;
    api
      .getAcpAgents()
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch(() => {
        // Ignore transient fetch errors when modal is closing
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleTest = async (agentId: string) => {
    setTestingId(agentId);
    try {
      const res = await api.testAcpAgent(agentId);
      const detail = res.ok
        ? `握手成功 (${res.latencyMs}ms)`
        : res.error || "握手失败";
      setTestResults((prev) => ({ ...prev, [agentId]: { ok: res.ok, detail } }));
      showToast(res.ok ? `ACP Agent ${agentId} 连接成功` : `ACP Agent ${agentId} 测试失败：${detail}`, res.ok ? "success" : "error");
    } catch (err) {
      const detail = err instanceof Error ? err.message : "测试失败";
      setTestResults((prev) => ({ ...prev, [agentId]: { ok: false, detail } }));
      showToast(detail, "error");
    } finally {
      setTestingId(null);
    }
  };

  return (
    <section className={SECTION_CARD} data-testid="custom-acp-agents-section">
      <div className="space-y-0.5">
        <div className="flex items-center gap-2">
          <Plug className="size-3.5 text-muted-foreground" />
          <h4 className="font-semibold text-foreground">自定义 ACP Agent</h4>
        </div>
        <p className="text-muted-foreground">
          通过 <code className="font-mono text-[11px]">{data?.configPath ?? "~/.mangosteen-hub/acp.json"}</code> 接入外部 ACP stdio Agent，Plan / Review 仍自动受系统只读沙箱保护。
        </p>
      </div>

      {data && !data.ok && (
        <Alert variant="error" data-testid="custom-acp-corrupt-alert">
          <AlertTriangle />
          <AlertTitle>acp.json 配置损坏（Fail-Closed）</AlertTitle>
          <AlertDescription>{data.error}</AlertDescription>
        </Alert>
      )}

      {data && data.ok && data.agents.length === 0 && (
        <div className="rounded-lg border border-dashed border-border/70 px-3 py-2.5 text-[11px] text-muted-foreground">
          尚未配置自定义 ACP Agent。可在 <code className="font-mono">acp.json</code> 中添加兼容 ACP 协议的 CLI。
        </div>
      )}

      {data && data.ok && data.agents.length > 0 && (
        <div className="flex flex-col gap-2">
          {data.agents.map((agent) => {
            const testRes = testResults[agent.id];
            return (
              <div
                key={agent.id}
                data-testid={`custom-acp-agent-${agent.id}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{agent.name}</span>
                    <Badge size="sm" variant="outline" className="font-mono text-[10px]">
                      acp/{agent.id}
                    </Badge>
                    {!agent.enabled && (
                      <Badge size="sm" variant="secondary">
                        已停用
                      </Badge>
                    )}
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {[agent.command, ...agent.args].join(" ")}
                  </div>
                  {testRes && (
                    <div
                      className={`text-[11px] ${
                        testRes.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                      }`}
                    >
                      {testRes.detail}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={testingId !== null}
                  loading={testingId === agent.id}
                  data-testid={`custom-acp-test-${agent.id}`}
                  onClick={() => void handleTest(agent.id)}
                >
                  测试连接
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
