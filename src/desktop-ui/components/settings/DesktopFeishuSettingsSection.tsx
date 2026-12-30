import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, MessageCircle, Send, X } from "lucide-react";
import { GENERAL_WORKSPACE_ID } from "../../../core/types.ts";
import { Alert, AlertDescription, AlertTitle } from "../../../web/components/ui/alert.tsx";
import { Badge } from "../../../web/components/ui/badge.tsx";
import { Button } from "../../../web/components/ui/button.tsx";
import { Input } from "../../../web/components/ui/input.tsx";
import { Label } from "../../../web/components/ui/label.tsx";
import { SimpleSelect } from "../../../web/components/ui/select.tsx";
import { Switch } from "../../../web/components/ui/switch.tsx";
import { desktopIpc, hasTauriIpc, listenTauri } from "../../ipc.ts";
import type { StatusTone } from "../../logic.ts";
import type {
  DesktopFeishuConnectionState,
  DesktopFeishuSettingsView,
  WorkspaceSourceSnapshot,
} from "../../types.ts";

const STATE_BADGE: Record<
  DesktopFeishuConnectionState,
  { label: string; variant: "success" | "warning" | "error" | "secondary" }
> = {
  connected: { label: "已连接", variant: "success" },
  connecting: { label: "连接中", variant: "warning" },
  reconnecting: { label: "重连中", variant: "warning" },
  failed: { label: "连接失败", variant: "error" },
  incomplete: { label: "配置不完整", variant: "warning" },
  disabled: { label: "未启用", variant: "secondary" },
};

const AUTO_TARGET_VALUE = "__auto__";

export function DesktopFeishuSettingsSection({
  sources,
  onFeedback,
}: {
  sources: WorkspaceSourceSnapshot[];
  onFeedback: (text: string, tone: StatusTone) => void;
}) {
  const [data, setData] = useState<DesktopFeishuSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [appId, setAppId] = useState("");
  const [openId, setOpenId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [targetValue, setTargetValue] = useState(AUTO_TARGET_VALUE);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;

  const applyView = useCallback((next: DesktopFeishuSettingsView, resetDraft: boolean) => {
    setData(next);
    if (resetDraft) {
      setEnabled(next.enabled);
      setAppId(next.appId);
      setOpenId(next.openId);
      setAppSecret("");
      if (
        next.defaultTarget?.profileId &&
        next.defaultTarget?.projectId &&
        next.defaultTarget.projectId !== GENERAL_WORKSPACE_ID
      ) {
        setTargetValue(`${next.defaultTarget.profileId}::${next.defaultTarget.projectId}`);
      } else {
        setTargetValue(AUTO_TARGET_VALUE);
      }
    }
  }, []);

  useEffect(() => {
    if (!hasTauriIpc()) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void desktopIpc
      .getFeishuSettings()
      .then((res) => {
        if (!cancelled) applyView(res, true);
      })
      .catch((err) => {
        if (!cancelled) {
          onFeedbackRef.current(err instanceof Error ? err.message : String(err), "err");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const unsub = listenTauri<DesktopFeishuSettingsView>("desktop:feishu-status", (view) => {
      if (!cancelled && view) {
        setData(view);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [applyView]);

  const targetOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: AUTO_TARGET_VALUE, label: "自动（跟随默认通用对话设备）" },
    ];
    for (const s of sources) {
      const online = s.status === "online" && !s.stale;
      const suffix = online ? "" : "（离线）";
      for (const p of s.projects) {
        if (p.isGeneral || p.id === GENERAL_WORKSPACE_ID) continue;
        opts.push({
          value: `${s.profileId}::${p.id}`,
          label: `[${s.name}] ${p.name || p.id}${suffix}`,
        });
      }
    }
    return opts;
  }, [sources]);

  const savedTargetValue =
    data?.defaultTarget?.profileId &&
    data?.defaultTarget?.projectId &&
    data.defaultTarget.projectId !== GENERAL_WORKSPACE_ID
      ? `${data.defaultTarget.profileId}::${data.defaultTarget.projectId}`
      : AUTO_TARGET_VALUE;

  const isDirty = Boolean(
    data &&
      (enabled !== data.enabled ||
        appId.trim() !== data.appId ||
        openId.trim() !== data.openId ||
        targetValue !== savedTargetValue ||
        appSecret.trim() !== ""),
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      let defaultTarget: { profileId: string; projectId: string } | null = null;
      if (targetValue !== AUTO_TARGET_VALUE) {
        const sep = targetValue.indexOf("::");
        if (sep > 0) {
          defaultTarget = {
            profileId: targetValue.slice(0, sep),
            projectId: targetValue.slice(sep + 2),
          };
        }
      }
      const next = await desktopIpc.updateFeishuSettings({
        enabled,
        appId: appId.trim(),
        openId: openId.trim(),
        defaultTarget,
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
      });
      applyView(next, true);
      if (next.conflictDevices && next.conflictDevices.length > 0) {
        onFeedback(
          `飞书配置已保存，并已自动停用冲突设备上的旧机器人：${next.conflictDevices.join("、")}`,
          "ok",
        );
      } else {
        onFeedback(enabled ? "飞书机器人配置已保存，正在由桌面端托管连接。" : "飞书机器人已停用。", "ok");
      }
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await desktopIpc.testFeishu();
      onFeedback("测试消息已发送，请在飞书客户端查看。", "ok");
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setTesting(false);
    }
  };

  const handleClearFocus = async (taskId: string) => {
    try {
      const next = await desktopIpc.clearFeishuFocus(taskId);
      setData(next);
      onFeedback("已解除飞书当前焦点任务。", "ok");
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const badge = STATE_BADGE[data?.state ?? "disabled"];

  return (
    <div data-testid="settings-section-channels" className="space-y-5">
      <div className="flex items-start justify-between gap-4 border-b border-border/70 pb-3.5">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">消息渠道</h2>
            <Badge size="sm" variant={badge.variant} data-testid="desktop-feishu-state-badge">
              {badge.label}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            由桌面端统一托管飞书长连接机器人，一个机器人直接操控所有已连接设备的项目与任务。
          </p>
        </div>
        {data?.state === "connected" && (
          <Button
            size="sm"
            variant="outline"
            loading={testing}
            data-testid="desktop-feishu-test-btn"
            onClick={() => void handleTest()}
          >
            <Send aria-hidden="true" className="size-3.5" />
            <span>发送测试消息</span>
          </Button>
        )}
      </div>

      {data?.error && (
        <Alert variant={data.state === "failed" ? "error" : "warning"}>
          <AlertTriangle aria-hidden="true" />
          <AlertTitle className="text-xs">飞书连接提示</AlertTitle>
          <AlertDescription className="text-xs">{data.error}</AlertDescription>
        </Alert>
      )}

      {loading && !data ? (
        <div className="py-8 text-center text-xs text-muted-foreground">正在加载飞书渠道配置…</div>
      ) : (
        <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)]">
          {/* Enable Switch */}
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="flex items-center gap-2.5">
              <MessageCircle aria-hidden="true" className="size-4 text-muted-foreground" />
              <div>
                <div className="text-sm font-medium text-foreground">启用桌面端飞书机器人</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  开启后桌面端驻留托盘期间保持长连接，跨设备同步审批与任务进度。
                </p>
              </div>
            </div>
            <Switch
              checked={enabled}
              aria-label="启用桌面端飞书机器人"
              data-testid="desktop-feishu-enabled-switch"
              onCheckedChange={(v) => setEnabled(Boolean(v))}
            />
          </div>

          {/* Credentials */}
          <div className="space-y-3 px-4 py-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="desktop-feishu-app-id" className="text-xs text-muted-foreground">
                  App ID
                </Label>
                <Input
                  id="desktop-feishu-app-id"
                  data-testid="desktop-feishu-app-id"
                  size="sm"
                  value={appId}
                  onChange={(e) => setAppId(e.target.value)}
                  placeholder="cli_xxxxxxxxxxxxxxxx"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="desktop-feishu-secret" className="text-xs text-muted-foreground">
                  App Secret（存于系统钥匙串）
                </Label>
                <Input
                  id="desktop-feishu-secret"
                  data-testid="desktop-feishu-app-secret"
                  size="sm"
                  type="password"
                  value={appSecret}
                  onChange={(e) => setAppSecret(e.target.value)}
                  placeholder={data?.secretSet ? "已保存（留空则保持不变）" : "输入飞书应用 App Secret"}
                  className="font-mono text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="desktop-feishu-open-id" className="text-xs text-muted-foreground">
                  允许交互的个人 open_id
                </Label>
                <Input
                  id="desktop-feishu-open-id"
                  data-testid="desktop-feishu-open-id"
                  size="sm"
                  value={openId}
                  onChange={(e) => setOpenId(e.target.value)}
                  placeholder="ou_xxxxxxxxxxxxxxxx"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="desktop-feishu-default-target" className="text-xs text-muted-foreground">
                  默认派发设备与项目
                </Label>
                <SimpleSelect
                  id="desktop-feishu-default-target"
                  size="sm"
                  value={targetValue}
                  onValueChange={(v) => setTargetValue(v || AUTO_TARGET_VALUE)}
                  options={targetOptions}
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              {isDirty && data && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => applyView(data, true)}
                >
                  放弃
                </Button>
              )}
              <Button
                size="sm"
                variant="default"
                loading={saving}
                disabled={!isDirty}
                data-testid="desktop-feishu-save-btn"
                onClick={() => void handleSave()}
              >
                保存飞书配置
              </Button>
            </div>
          </div>

          {/* Active Focus Task */}
          {data?.focus && (
            <div className="flex items-center justify-between gap-3 bg-[var(--surface-sunken)]/40 px-4 py-3 text-xs">
              <div className="min-w-0">
                <span className="text-muted-foreground">当前焦点任务：</span>
                <span className="font-medium text-foreground">{data.focus.title}</span>
                {data.focus.profileName && (
                  <span className="ml-1.5 text-muted-foreground">({data.focus.profileName})</span>
                )}
              </div>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void handleClearFocus(data.focus!.taskId)}
              >
                <X aria-hidden="true" className="size-3" />
                <span>解除焦点</span>
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
