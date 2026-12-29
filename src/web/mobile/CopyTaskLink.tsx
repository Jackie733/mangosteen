import { useState } from "react";
import { Link2 } from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { buildPublicTaskShareUrl, parseRemoteRoute } from "../lib/taskRoute.ts";

export function CopyTaskLink({ compact = false }: { compact?: boolean }) {
  const [status, setStatus] = useState("");
  const route = parseRemoteRoute(window.location.search);
  if (!route?.taskId || !route.projectId) return null;
  const url = buildPublicTaskShareUrl(route);
  if (!url) return null;
  return (
    <div className="flex flex-col items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        className={compact ? "size-11" : undefined}
        size={compact ? "icon-xl" : "lg"}
        aria-label="复制任务链接"
        onClick={async () =>
          setStatus((await copyTextToClipboard(url)) ? "链接已复制" : "请长按链接复制")
        }
      >
        <Link2 />
        {!compact && "复制任务链接，在 Safari 打开"}
      </Button>
      {status && (
        <div
          role="status"
          className={
            compact
              ? "absolute inset-x-4 top-[calc(4rem+env(safe-area-inset-top))] z-20 rounded-lg border bg-background p-3 text-center shadow"
              : "text-sm"
          }
        >
          {status}
          {status.startsWith("请") && <p className="select-all break-all">{url}</p>}
          <Button type="button" variant="link" size="sm" onClick={() => setStatus("")}>
            知道了
          </Button>
        </div>
      )}
    </div>
  );
}
