import { useEffect, useState } from "react";
import { ArrowUpCircle, RotateCcw, TerminalSquare } from "lucide-react";
import { Badge } from "../../../web/components/ui/badge.tsx";
import { Button } from "../../../web/components/ui/button.tsx";
import { Switch } from "../../../web/components/ui/switch.tsx";
import { createDeviceApi, resolveDeviceApiBaseUrl } from "../../deviceApi.ts";
import type { StatusTone } from "../../logic.ts";
import type { WorkspaceSourceSnapshot } from "../../types.ts";

export function DeviceOperationalControls({
  source,
  onFeedback,
  onAfterRestart,
  onUpgrade,
  upgrading = false,
}: {
  source: WorkspaceSourceSnapshot;
  onFeedback: (text: string, tone: StatusTone) => void;
  onAfterRestart: () => void;
  onUpgrade?: () => void;
  upgrading?: boolean;
}) {
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [allowRemoteTerminal, setAllowRemoteTerminal] = useState<boolean | null>(null);
  const [savingTerminal, setSavingTerminal] = useState(false);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const resolved = await resolveDeviceApiBaseUrl(source);
        if (cancelled) return;
        setBaseUrl(resolved);
        const hub = await createDeviceApi(resolved).hubState();
        if (!cancelled) {
          setAllowRemoteTerminal(Boolean(hub.terminal?.allowRemote));
        }
      } catch {
        // Non-fatal: leave switch unavailable if device is temporarily unreachable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source.profileId, source.generation]);

  const canEditRemoteTerminal = source.directStatus?.via !== "direct_http";

  const handleToggleRemoteTerminal = async (checked: boolean) => {
    if (!baseUrl || !canEditRemoteTerminal || savingTerminal) return;
    const prev = allowRemoteTerminal;
    setAllowRemoteTerminal(checked);
    setSavingTerminal(true);
    try {
      await createDeviceApi(baseUrl).updatePreferences({
        terminal: { allowRemote: checked },
      });
      onFeedback(
        checked
          ? `已允许局域网访问「${source.name}」的交互终端。`
          : `已关闭「${source.name}」的局域网交互终端访问。`,
        "ok",
      );
    } catch (err) {
      setAllowRemoteTerminal(prev);
      onFeedback(err instanceof Error ? err.message : "更新终端安全配置失败", "err");
    } finally {
      setSavingTerminal(false);
    }
  };

  const handleRestartHub = async () => {
    if (!baseUrl || restarting) return;
    setRestarting(true);
    try {
      await createDeviceApi(baseUrl).restartHub();
      onFeedback(`已触发重启「${source.name}」的 Hub 服务，稍后将自动重连。`, "info");
      setTimeout(() => onAfterRestart(), 1500);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : "重启 Hub 服务失败", "err");
    } finally {
      setRestarting(false);
    }
  };

  const isLocalBundled = source.kind === "local_windows" || source.kind === "local_mac";

  return (
    <div data-testid={`device-ops-strip-${source.profileId}`} className="space-y-3">
      {/* Security Setting Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-[var(--surface-paper)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <TerminalSquare
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                允许局域网访问交互终端
              </span>
              {allowRemoteTerminal && (
                <Badge size="sm" variant="warning">
                  授予本机 Shell 权限
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {!canEditRemoteTerminal
                ? "仅本机或 SSH 加密隧道连接可修改终端安全策略"
                : allowRemoteTerminal
                  ? "已向局域网客户端开放此设备的交互式终端权限"
                  : "关闭时仅允许通过本机安全通道使用交互终端"}
            </p>
          </div>
        </div>

        <Switch
          size="sm"
          checked={Boolean(allowRemoteTerminal)}
          disabled={!canEditRemoteTerminal || allowRemoteTerminal === null || savingTerminal}
          aria-label={`切换 ${source.name} 允许局域网访问交互终端`}
          data-testid={`device-remote-terminal-switch-${source.profileId}`}
          onCheckedChange={(checked) => void handleToggleRemoteTerminal(Boolean(checked))}
        />
      </div>

      {/* Maintenance Actions Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-xs text-muted-foreground">
          {isLocalBundled ? "本机服务随桌面端内置版本自动同步" : "可随时重启或更新该设备的后台服务"}
        </span>

        <div className="flex shrink-0 items-center gap-2">
          {onUpgrade && !isLocalBundled && (
            <Button
              size="xs"
              variant="outline"
              loading={upgrading}
              disabled={upgrading || restarting}
              data-testid={`device-upgrade-hub-btn-${source.profileId}`}
              onClick={onUpgrade}
            >
              <ArrowUpCircle aria-hidden="true" className="size-3.5" />
              <span>升级服务</span>
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            loading={restarting}
            disabled={!baseUrl || restarting || upgrading}
            data-testid={`device-restart-hub-btn-${source.profileId}`}
            onClick={() => void handleRestartHub()}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            <span>重启服务</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
