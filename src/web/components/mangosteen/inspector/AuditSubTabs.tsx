import type { ReactNode } from "react";
import { Activity, Layers } from "lucide-react";
import { ScrollArea } from "../../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../ui/segmented-control.tsx";

export type AuditSubTab = "context" | "runs";

export function AuditSubTabs({
  activeSubTab,
  onSubTabChange,
  contextContent,
  runsContent,
  runsCount,
}: {
  activeSubTab: AuditSubTab;
  onSubTabChange: (tab: AuditSubTab) => void;
  contextContent: ReactNode;
  runsContent: ReactNode;
  runsCount?: number;
}) {
  return (
    <div data-testid="audit-subtabs" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-[var(--surface-paper)] px-4 py-2">
        <SegmentedControl
          size="sm"
          role="tablist"
          aria-label="审计视图切换"
          className="w-full max-w-xs"
        >
          <SegmentedControlItem
            role="tab"
            aria-selected={activeSubTab === "context"}
            data-checked={activeSubTab === "context" ? "" : undefined}
            data-testid="right-tab-context"
            data-audit-subtab="context"
            className="flex-1"
            onClick={() => onSubTabChange("context")}
          >
            <Layers aria-hidden="true" className="size-3.5" />
            <span>上下文</span>
          </SegmentedControlItem>
          <SegmentedControlItem
            role="tab"
            aria-selected={activeSubTab === "runs"}
            data-checked={activeSubTab === "runs" ? "" : undefined}
            data-testid="right-tab-runs"
            data-audit-subtab="runs"
            className="flex-1"
            onClick={() => onSubTabChange("runs")}
          >
            <Activity aria-hidden="true" className="size-3.5" />
            <span>运行记录</span>
            {typeof runsCount === "number" && runsCount > 0 && (
              <span className="rounded bg-[var(--surface-sunken)] px-1 font-mono text-xs tabular-nums text-muted-foreground">
                {runsCount}
              </span>
            )}
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      <ScrollArea className="min-h-0 flex-1" contentProps={{ className: "p-4" }}>
        {activeSubTab === "context" ? contextContent : runsContent}
      </ScrollArea>
    </div>
  );
}
