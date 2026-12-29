import { useState } from "react";
import { Link2 } from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { buildPublicTaskShareUrl, parseRemoteRoute } from "../lib/taskRoute.ts";
import { useUiStore } from "../stores/uiStore.ts";

export function CopyTaskLink({ compact = false }: { compact?: boolean }) {
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const showToast = useUiStore((s) => s.showToast);
  const route = parseRemoteRoute(window.location.search);
  if (!route?.taskId || !route.projectId) return null;
  const url = buildPublicTaskShareUrl(route);
  if (!url) return null;
  return (
    <div className="flex flex-col items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        className={compact ? "size-11" : "h-11"}
        size={compact ? "icon-xl" : "lg"}
        aria-label="复制任务链接"
        onClick={async () => {
          const ok = await copyTextToClipboard(url);
          if (ok) {
            setFallbackUrl(null);
            showToast("已复制任务链接", "info");
          } else {
            setFallbackUrl(url);
          }
        }}
      >
        <Link2 aria-hidden="true" />
        {!compact && "复制任务链接"}
      </Button>
      {fallbackUrl && (
        <div
          role="status"
          className={
            compact
              ? "absolute inset-x-4 top-14 z-[var(--z-popover)] rounded-lg border border-border bg-[var(--surface-floating)] p-3 text-center text-xs shadow-elev-3"
              : "text-center text-xs text-muted-foreground"
          }
        >
          <p className="select-all break-all font-mono text-foreground">{fallbackUrl}</p>
          <Button type="button" variant="link" size="sm" onClick={() => setFallbackUrl(null)}>
            关闭
          </Button>
        </div>
      )}
    </div>
  );
}
