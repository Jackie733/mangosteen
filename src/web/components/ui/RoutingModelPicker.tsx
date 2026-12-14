import { useMemo, useRef, useState } from "react";
import { ChevronsUpDown } from "lucide-react";
import { hasActiveModelVisibilityFilter } from "../../../hub/model_visibility.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { collectRoutingModelOptions } from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "./button.tsx";
import { ModelPickerMenu } from "./ModelPickerMenu.tsx";
import { ModelVendorIcon } from "./ModelVendorIcon.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover.tsx";

/**
 * 可搜索、可收藏、按 Harness 分组的模型选择器，保留未安装 Harness 与列表外已配置模型。
 */
export function RoutingModelPicker({
  testId,
  harnesses,
  modelVisibility,
  value,
  onChange,
  ariaLabel = "选择模型",
  disabled = false,
  size = "sm",
  dataField = "route-model-select",
}: {
  testId: string;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  value: string;
  onChange: (key: string) => void;
  ariaLabel?: string;
  disabled?: boolean;
  size?: "xs" | "sm";
  dataField?: string;
}) {
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const options = useMemo(
    () => collectRoutingModelOptions(harnesses, value, modelVisibility),
    [harnesses, value, modelVisibility],
  );
  const selected = options.find((option) => option.key === value);
  const filtered = hasActiveModelVisibilityFilter(modelVisibility);

  return (
    <>
      <select
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        disabled={disabled}
        data-field={dataField}
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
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
        <span ref={anchorRef} className="inline-flex w-full min-w-0 max-w-full" data-testid={`${testId}-anchor`}>
          <PopoverTrigger
            render={
              <Button
                ref={triggerRef}
                type="button"
                variant="outline"
                size={size}
                disabled={disabled}
                className="w-full min-w-0 shrink justify-between"
                data-testid={`${testId}-trigger`}
                aria-label={`${ariaLabel}：${selected?.label ?? value}`}
                title={selected?.label ?? value}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {selected && <ModelVendorIcon vendor={resolveModelVendor(selected)} className="size-3.5" />}
                  <span className="min-w-0 truncate font-mono text-xs">{selected?.label ?? value}</span>
                </span>
                <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 opacity-64" />
              </Button>
            }
          />
        </span>
        <PopoverPopup
          align="start"
          anchor={anchorRef}
          className="w-[min(360px,calc(100vw-2rem))] overflow-hidden rounded-xl p-0 before:rounded-[calc(var(--radius-xl)-1px)]"
          finalFocus={triggerRef}
          positionerClassName="z-[80]"
          sideOffset={6}
          viewportClassName="p-0"
        >
          <ModelPickerMenu
            options={options}
            selectedKey={value}
            testIdPrefix={testId}
            filtered={filtered}
            onManageModels={() => {
              setOpen(false);
              setGlobalSettingsOpen(true, "cli");
            }}
            onSelect={(option) => {
              if (option.key !== value) onChange(option.key);
              setOpen(false);
            }}
          />
        </PopoverPopup>
      </Popover>
    </>
  );
}
