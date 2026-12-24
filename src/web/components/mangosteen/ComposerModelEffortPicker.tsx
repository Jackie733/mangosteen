import { useRef } from "react";
import { ChevronDown } from "lucide-react";
import type { HarnessId, HarnessInfo, ModelTarget, ReasoningEffort } from "../../../hub/types.ts";
import {
  effortLabel,
  formatEffortTriggerSuffix,
  getModelEffortCapability,
  type RunnerModelOption,
} from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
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
  onSelectModel: (option: RunnerModelOption) => void;
  onSelectEffort: (effort: ReasoningEffort | undefined) => void;
  onManageModels: () => void;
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
  onSelectModel,
  onSelectEffort,
  onManageModels,
}: ComposerModelEffortPickerProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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
        finalFocus={triggerRef}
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
          onManageModels={() => {
            onOpenChange(false);
            onManageModels();
          }}
          onSelect={(option) => {
            onSelectModel(option);
            onOpenChange(false);
          }}
          footerAddon={
            <ModelEffortSection
              capability={effortCap}
              value={currentEffort}
              testIdPrefix="composer-effort"
              disabled={disabled}
              onChange={(nextEffort, meta) => {
                onSelectEffort(nextEffort);
                if (!meta?.fromArrowKey) {
                  onOpenChange(false);
                }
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
