import type {
  HarnessId,
  HarnessInfo,
  HubModelVisibilityConfig,
  ModelTarget,
  ReasoningEffort,
} from "../../../hub/types.ts";
import { effortLabel, getModelEffortCapability, parseRunnerKey } from "../../lib/models.ts";
import { cn } from "../../lib/utils.ts";
import { RoutingModelPicker } from "../ui/RoutingModelPicker.tsx";
import { SimpleSelect } from "../ui/select.tsx";

export function EffortControl({
  harnesses,
  harness,
  model,
  value,
  onChange,
  testId,
  title = "思考深度（reasoningEffort）",
  disabled = false,
}: {
  harnesses: HarnessInfo[];
  harness: HarnessId;
  model: string;
  value?: ReasoningEffort;
  onChange: (next?: ReasoningEffort) => void;
  testId: string;
  title?: string;
  disabled?: boolean;
}) {
  const effortCap = getModelEffortCapability(harnesses, harness, model);
  const efforts = effortCap.efforts;
  const lockedEffort = effortCap.defaultEffort ?? efforts[0];
  const lockedLabel = `固定 · ${lockedEffort ? effortLabel(lockedEffort) : "内置"}`;

  if (effortCap.mode === "configurable") {
    return (
      <SimpleSelect
        size="sm"
        disabled={disabled}
        className="w-full min-w-0 font-mono text-xs sm:w-[152px]"
        data-testid={testId}
        title={title}
        value={value && efforts.includes(value) ? value : ""}
        onValueChange={(next) => onChange((next || undefined) as ReasoningEffort | undefined)}
        options={[
          {
            value: "",
            label: effortCap.defaultEffort ? `默认 (${effortCap.defaultEffort})` : "默认",
          },
          ...efforts.map((eff) => ({
            value: eff,
            label: effortLabel(eff),
          })),
        ]}
      />
    );
  }

  if (effortCap.mode === "locked") {
    return (
      <span
        className="inline-flex h-8 w-full items-center justify-center overflow-hidden rounded-lg bg-muted/70 px-2.5 font-mono text-xs text-muted-foreground sm:h-7 sm:w-[152px]"
        data-testid={`${testId}-locked`}
        title={`${lockedLabel}（该模型思考深度由模型变体固定）`}
      >
        <span className="min-w-0 truncate">{lockedLabel}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex h-8 w-full items-center justify-center overflow-hidden rounded-lg bg-muted/70 px-2.5 text-xs text-muted-foreground sm:h-7 sm:w-[152px]"
      data-testid={`${testId}-unsupported`}
      title="当前模型不支持配置思考深度"
    >
      <span className="min-w-0 truncate">不支持调节</span>
    </span>
  );
}

/** Generic model + reasoning-effort picker shared by manual review and delivery settings. */
export function ModelTargetSettings({
  value,
  harnesses,
  modelVisibility,
  onChange,
  selectTestId,
  effortTestId,
  ariaLabel,
  effortTitle,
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
  const effortCap = getModelEffortCapability(harnesses, value.harness, value.model);
  const showEffort = effortCap.mode !== "unsupported";

  return (
    <div
      className={cn(
        "grid items-center gap-2",
        showEffort && "sm:grid-cols-[minmax(0,1fr)_152px]",
        disabled && "opacity-64",
      )}
      aria-disabled={disabled || undefined}
    >
      <RoutingModelPicker
        testId={selectTestId}
        harnesses={harnesses}
        modelVisibility={modelVisibility}
        value={`${value.harness}::${value.model}`}
        ariaLabel={ariaLabel}
        disabled={disabled}
        size="sm"
        onChange={(key) => {
          const parsed = parseRunnerKey(key);
          if (!parsed) return;
          const cap = getModelEffortCapability(harnesses, parsed.harness, parsed.model);
          const effort = value.reasoningEffort;
          onChange({
            harness: parsed.harness as HarnessId,
            model: parsed.model,
            ...(effort && cap.mode === "configurable" && cap.efforts.includes(effort) ? { reasoningEffort: effort } : {}),
          });
        }}
      />
      {showEffort && (
        <EffortControl
          harnesses={harnesses}
          harness={value.harness}
          model={value.model}
          value={value.reasoningEffort}
          onChange={(reasoningEffort) => onChange({ ...value, reasoningEffort })}
          testId={effortTestId}
          title={disabled ? undefined : effortTitle}
          disabled={disabled}
        />
      )}
    </div>
  );
}
