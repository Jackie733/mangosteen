import { useMemo } from "react";
import {
  Check,
  FileCode2,
  GitCompareArrows,
  Minus,
  Plus,
  SendHorizontal,
  Sparkles,
} from "lucide-react";
import { parseDecisionSpec, type DecisionOptionItem } from "../../lib/decisionSpec.ts";
import { usePersistedBlockState } from "../../lib/markdownBlockState.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useWidgetActions } from "./WidgetActionContext.tsx";

export function DecisionCard({
  code,
  streaming = false,
  stateKey = null,
}: {
  code: string;
  streaming?: boolean;
  stateKey?: string | null;
}) {
  const widgetActions = useWidgetActions();
  const spec = useMemo(() => (streaming ? null : parseDecisionSpec(code)), [code, streaming]);
  const [viewMode, setViewMode] = usePersistedBlockState<"cards" | "source">(
    stateKey ? `${stateKey}:decision:mode` : null,
    "cards",
  );
  const [chosenId, setChosenId] = usePersistedBlockState<string | null>(
    stateKey ? `${stateKey}:decision:chosen` : null,
    null,
  );

  if (streaming) {
    return (
      <div data-testid="decision-card-streaming" className="console-msg-codeblock">
        <div className="console-msg-code-head">
          <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <Spinner className="size-3.5 text-brand" />
            <span className="text-foreground">正在整理方案对比…</span>
          </span>
        </div>
        <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 bg-background/60 px-4 py-6 text-xs text-muted-foreground">
          <GitCompareArrows aria-hidden="true" className="size-5 text-brand/70" />
          <span>对比数据生成完成后将自动呈现选项卡片</span>
        </div>
      </div>
    );
  }

  if (!spec) {
    return (
      <div className="console-msg-codeblock" data-testid="markdown-codeblock" data-lang="options">
        <div className="console-msg-code-head">
          <span className="console-msg-code-lang">options</span>
        </div>
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      </div>
    );
  }

  const handleSelectOption = (item: DecisionOptionItem) => {
    setChosenId(item.id);
    if (!widgetActions) return;
    const text = item.actionPrompt || `采纳方案「${item.title}」，请按此方向继续推进。`;
    widgetActions.fillComposer(text, {
      mode: "append",
      toast: `已将「${item.title}」填入输入框`,
    });
  };

  return (
    <div data-testid="markdown-decision-card" className="console-msg-codeblock">
      <div className="console-msg-code-head flex-wrap">
        <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <GitCompareArrows aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
          <span className="truncate text-foreground">{spec.title || "方案对比"}</span>
          {spec.subtitle && (
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              · {spec.subtitle}
            </span>
          )}
        </span>
        <SegmentedControl size="sm" className="p-0.5">
          <SegmentedControlItem
            data-checked={viewMode === "cards" ? "" : undefined}
            onClick={() => setViewMode("cards")}
            className="h-5 px-2 text-xs"
          >
            卡片
          </SegmentedControlItem>
          <SegmentedControlItem
            data-checked={viewMode === "source" ? "" : undefined}
            onClick={() => setViewMode("source")}
            className="h-5 px-2 text-xs"
          >
            源码
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {viewMode === "cards" ? (
        <div
          className={cn(
            "grid gap-3 bg-background/60 p-3",
            spec.items.length === 2 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3",
          )}
        >
          {spec.items.map((item) => {
            const isChosen = chosenId === item.id;
            return (
              <div
                key={item.id}
                data-testid={`decision-option-${item.id}`}
                className={cn(
                  "flex min-w-0 flex-col justify-between gap-3 rounded-lg border bg-surface p-3 transition-colors",
                  item.recommended ? "border-brand/50" : "border-border",
                  isChosen && "ring-1 ring-brand/60",
                )}
              >
                <div className="flex flex-col gap-2">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">{item.title}</span>
                    {(item.recommended || item.badge) && (
                      <Badge
                        size="sm"
                        variant={item.recommended ? "info" : "secondary"}
                        className="shrink-0"
                      >
                        {item.recommended && <Sparkles aria-hidden="true" className="size-2.5" />}
                        <span>{item.badge || "推荐"}</span>
                      </Badge>
                    )}
                  </div>

                  {item.summary && (
                    <p className="text-xs leading-5 text-muted-foreground">{item.summary}</p>
                  )}

                  {item.metrics.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {item.metrics.map((m, idx) => (
                        <span
                          key={idx}
                          className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        >
                          <span>{m.label}</span>
                          <span className="font-mono font-medium text-foreground">{m.value}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {item.pros.length > 0 && (
                    <ul className="flex flex-col gap-1 pt-0.5 text-xs text-foreground/90">
                      {item.pros.map((pro, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <Plus aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-success-foreground" />
                          <span>{pro}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {item.cons.length > 0 && (
                    <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
                      {item.cons.map((con, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <Minus aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-warning-foreground" />
                          <span>{con}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {(widgetActions || item.filePath) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                    {item.filePath && widgetActions?.openFile ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-6 px-1.5 font-mono text-xs text-muted-foreground"
                        onClick={() => widgetActions.openFile?.(item.filePath!)}
                      >
                        <FileCode2 aria-hidden="true" className="size-3" />
                        <span className="max-w-36 truncate">{item.filePath}</span>
                      </Button>
                    ) : (
                      <span />
                    )}
                    {widgetActions && (
                      <Button
                        type="button"
                        size="xs"
                        variant={isChosen || item.recommended ? "secondary" : "outline"}
                        data-testid={`decision-choose-${item.id}`}
                        onClick={() => handleSelectOption(item)}
                      >
                        {isChosen ? (
                          <>
                            <Check aria-hidden="true" className="size-3 text-success-foreground" />
                            <span>已填入输入框</span>
                          </>
                        ) : (
                          <>
                            <SendHorizontal aria-hidden="true" className="size-3" />
                            <span>采纳此方案</span>
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
          <pre className="console-msg-code">
            <code>{code}</code>
          </pre>
        </ScrollArea>
      )}
    </div>
  );
}
