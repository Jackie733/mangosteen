import { useRef } from "react";
import { Brain } from "lucide-react";
import type { ReasoningEffort } from "../../../core/types.ts";
import {
  effortDescription,
  effortLabel,
  type ModelEffortCapability,
} from "../../lib/models.ts";
import { cn } from "../../lib/utils.ts";

export interface ModelEffortChangeMeta {
  fromArrowKey?: boolean;
}

export interface ModelEffortSectionProps {
  capability: ModelEffortCapability;
  value: ReasoningEffort | undefined;
  onChange: (next: ReasoningEffort | undefined, meta?: ModelEffortChangeMeta) => void;
  testIdPrefix: string;
  title?: string;
  disabled?: boolean;
}

interface EffortItem {
  key: string;
  value: ReasoningEffort | undefined;
  label: string;
  title: string;
}

export function ModelEffortSection({
  capability,
  value,
  onChange,
  testIdPrefix,
  title = "思考深度",
  disabled = false,
}: ModelEffortSectionProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeValue =
    capability.mode === "configurable" && value && capability.efforts.includes(value)
      ? value
      : undefined;

  if (capability.mode === "locked") {
    const lockedEffort = capability.defaultEffort ?? capability.efforts[0];
    const lockedLabel = `固定 · ${lockedEffort ? effortLabel(lockedEffort) : "内置"}`;
    return (
      <div
        data-testid={`${testIdPrefix}-locked`}
        className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface/60 px-2.5 py-2 text-xs"
        title={`${lockedLabel}（该模型思考深度由模型变体固定）`}
      >
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground">
          <Brain aria-hidden="true" className="size-3.5" />
          <span>{title}</span>
        </span>
        <span className="truncate font-mono text-[11px] text-muted-foreground">
          {lockedLabel}
        </span>
      </div>
    );
  }

  if (capability.mode === "unsupported") {
    return (
      <div
        data-testid={`${testIdPrefix}-unsupported`}
        className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface/60 px-2.5 py-2 text-xs"
        title="当前模型不支持配置思考深度"
      >
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground">
          <Brain aria-hidden="true" className="size-3.5" />
          <span>{title}</span>
        </span>
        <span className="truncate text-[11px] text-muted-foreground">当前模型不支持</span>
      </div>
    );
  }

  const items: EffortItem[] = [
    {
      key: "default",
      value: undefined,
      label: "默认",
      title: capability.defaultEffort
        ? `默认（跟随 CLI 配置，默认：${effortLabel(capability.defaultEffort)} / ${capability.defaultEffort}）`
        : "默认（跟随 CLI 本地配置）",
    },
    ...capability.efforts.map((eff) => ({
      key: eff,
      value: eff,
      label: effortLabel(eff),
      title: `${effortLabel(eff)} (${eff}) · ${effortDescription(eff)}`,
    })),
  ];

  const compactGrid = items.length <= 6;
  const headerHint = activeValue
    ? `${activeValue} · ${effortDescription(activeValue)}`
    : capability.defaultEffort
      ? `CLI 默认：${effortLabel(capability.defaultEffort)}`
      : "跟随 CLI 默认";

  return (
    <div
      data-testid={`${testIdPrefix}-section`}
      className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-surface/60 px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <Brain aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span>{title}</span>
        </span>
        <span
          data-testid={`${testIdPrefix}-hint`}
          className="min-w-0 truncate text-[11px] text-muted-foreground"
        >
          {headerHint}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label={title}
        data-testid={`${testIdPrefix}-group`}
        className={cn(
          "rounded-lg bg-muted",
          compactGrid ? "grid gap-0.5 p-0.5" : "flex flex-wrap gap-1 p-1",
        )}
        style={
          compactGrid
            ? { gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }
            : undefined
        }
      >
        {items.map((item, idx) => {
          const selected = activeValue === item.value;
          const isExplicitSelected = selected && item.value !== undefined;
          return (
            <button
              key={item.key}
              ref={(el) => {
                buttonRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              data-testid={`${testIdPrefix}-option-${item.key}`}
              data-effort-value={item.key}
              title={item.title}
              onClick={() => onChange(item.value, { fromArrowKey: false })}
              onKeyDown={(event) => {
                let nextIdx: number | null = null;
                if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                  nextIdx = (idx + 1) % items.length;
                } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                  nextIdx = (idx - 1 + items.length) % items.length;
                }
                if (nextIdx === null) return;
                event.preventDefault();
                const targetItem = items[nextIdx]!;
                buttonRefs.current[nextIdx]?.focus();
                onChange(targetItem.value, { fromArrowKey: true });
              }}
              className={cn(
                "cursor-pointer truncate rounded-md px-2 py-1 text-center text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                !compactGrid && "min-w-[44px]",
                selected
                  ? isExplicitSelected
                    ? "bg-background font-semibold text-brand shadow-xs"
                    : "bg-background font-medium text-foreground shadow-xs"
                  : "font-medium text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
