import { useMemo, useRef, useState } from "react";
import { ChevronsUpDown } from "lucide-react";
import { hasActiveModelVisibilityFilter } from "../../../hub/model_visibility.ts";
import type {
  HarnessId,
  HarnessInfo,
  HubModelVisibilityConfig,
  ModelTarget,
} from "../../../hub/types.ts";
import {
  collectRoutingModelOptions,
  effortLabel,
  formatEffortTriggerSuffix,
  getModelEffortCapability,
  parseRunnerKey,
  resolveNextEffortForModelSwitch,
} from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import { useLastModelStore } from "../../stores/lastModelStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { ModelEffortSection } from "../ui/ModelEffortSection.tsx";
import { ModelPickerMenu } from "../ui/ModelPickerMenu.tsx";
import { ModelVendorIcon } from "../ui/ModelVendorIcon.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";

/** Unified model + reasoning-effort picker shared by manual review and delivery settings. */
export function ModelTargetSettings({
  value,
  harnesses,
  modelVisibility,
  onChange,
  selectTestId,
  effortTestId,
  ariaLabel,
  effortTitle = "思考深度",
  disabled = false,
}: {
  value: ModelTarget;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  onChange: (target: ModelTarget) => void;
  selectTestId: string;
  effortTestId: string;
  ariaLabel: string;
  effortTitle: string;
  disabled?: boolean;
}) {
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const effortByModelKey = useLastModelStore((s) => s.effortByModelKey);
  const rememberModelEffort = useLastModelStore((s) => s.rememberModelEffort);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const currentKey = `${value.harness}::${value.model}`;
  const options = useMemo(
    () => collectRoutingModelOptions(harnesses, currentKey, modelVisibility),
    [harnesses, currentKey, modelVisibility],
  );
  const selected = options.find((option) => option.key === currentKey);
  const filtered = hasActiveModelVisibilityFilter(modelVisibility);
  const effortCap = getModelEffortCapability(harnesses, value.harness, value.model);
  const currentEffort =
    effortCap.mode === "configurable" &&
    value.reasoningEffort &&
    effortCap.efforts.includes(value.reasoningEffort)
      ? value.reasoningEffort
      : undefined;
  const effortSuffix = formatEffortTriggerSuffix(effortCap, currentEffort, value.model);
  const baseLabel = selected?.label ?? `${value.harness} · ${value.model}`;

  const triggerTitle = (() => {
    if (effortCap.mode === "configurable") {
      return currentEffort
        ? `${baseLabel} · ${effortTitle}：${effortLabel(currentEffort)} (${currentEffort})`
        : effortCap.defaultEffort
          ? `${baseLabel} · ${effortTitle}：默认（CLI 默认：${effortLabel(effortCap.defaultEffort)}）`
          : `${baseLabel} · ${effortTitle}：默认`;
    }
    if (effortCap.mode === "locked") {
      const locked = effortCap.defaultEffort ?? effortCap.efforts[0];
      return `${baseLabel} · ${effortTitle}：固定 · ${locked ? effortLabel(locked) : "内置"}`;
    }
    return `${baseLabel} · 不支持配置思考深度`;
  })();

  const handleSelectModelKey = (key: string) => {
    const parsed = parseRunnerKey(key);
    if (!parsed) return;
    const nextEffort = resolveNextEffortForModelSwitch({
      harnesses,
      harnessId: parsed.harness,
      modelId: parsed.model,
      currentEffort,
      rememberedModelEffort: effortByModelKey[key],
    });
    onChange({
      harness: parsed.harness as HarnessId,
      model: parsed.model,
      ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
    });
  };

  return (
    <div
      className={cn("w-full min-w-0", disabled && "opacity-64")}
      aria-disabled={disabled || undefined}
    >
      <select
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        disabled={disabled}
        data-field="route-model-select"
        data-testid={selectTestId}
        value={currentKey}
        onChange={(event) => handleSelectModelKey(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.key} value={option.key}>
            {option.harnessId} · {option.modelId}
            {option.unverified ? " · 未验证" : ""}
            {option.preserved ? " · 已保留" : ""}
          </option>
        ))}
      </select>
      <Popover open={disabled ? false : open} onOpenChange={(next) => !disabled && setOpen(next)}>
        <span
          ref={anchorRef}
          className="inline-flex w-full min-w-0 max-w-full"
          data-testid={`${selectTestId}-anchor`}
        >
          <PopoverTrigger
            render={
              <Button
                ref={triggerRef}
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                className="w-full min-w-0 shrink justify-between gap-2"
                data-testid={`${selectTestId}-trigger`}
                data-effort={currentEffort ?? "default"}
                data-effort-mode={effortCap.mode}
                data-effort-explicit={currentEffort ? "true" : "false"}
                aria-label={
                  effortSuffix
                    ? `${ariaLabel}：${baseLabel} · ${effortSuffix.text}`
                    : `${ariaLabel}：${baseLabel}`
                }
                title={disabled ? undefined : triggerTitle}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {selected && (
                    <ModelVendorIcon
                      vendor={resolveModelVendor(selected)}
                      className="size-3.5 shrink-0"
                    />
                  )}
                  <span className="min-w-0 truncate font-mono text-xs">{baseLabel}</span>
                  {effortSuffix && (
                    <>
                      <span aria-hidden="true" className="shrink-0 opacity-45">
                        ·
                      </span>
                      <span
                        data-testid={`${effortTestId}-label`}
                        className={cn(
                          "shrink-0 text-xs",
                          effortSuffix.explicit
                            ? "font-medium text-brand"
                            : "text-muted-foreground/80",
                        )}
                      >
                        {effortSuffix.text}
                      </span>
                    </>
                  )}
                </span>
                <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 opacity-64" />
              </Button>
            }
          />
        </span>
        <PopoverPopup
          align="start"
          anchor={anchorRef}
          className="w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-xl p-0"
          finalFocus={triggerRef}
          positionerClassName="z-[80]"
          sideOffset={6}
          viewportClassName="p-0"
        >
          <ModelPickerMenu
            options={options}
            selectedKey={currentKey}
            testIdPrefix={selectTestId}
            filtered={filtered}
            onManageModels={() => {
              setOpen(false);
              setGlobalSettingsOpen(true, "cli");
            }}
            onSelect={(option) => {
              handleSelectModelKey(option.key);
              setOpen(false);
            }}
            footerAddon={
              <ModelEffortSection
                capability={effortCap}
                value={currentEffort}
                testIdPrefix={effortTestId}
                title={effortTitle}
                disabled={disabled}
                onChange={(nextEffort, meta) => {
                  rememberModelEffort(currentKey, nextEffort);
                  onChange({
                    harness: value.harness,
                    model: value.model,
                    ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
                  });
                  if (!meta?.fromArrowKey) {
                    setOpen(false);
                  }
                }}
              />
            }
          />
        </PopoverPopup>
      </Popover>
    </div>
  );
}
