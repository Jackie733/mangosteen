import { useEffect, useState } from "react";
import { MessageCircle, Send, X } from "lucide-react";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../../core/types.ts";
import type { FeishuConnectionState, FeishuSettingsView } from "../../../hub/channels/feishu_manager.ts";
import { api } from "../../api.ts";
import { queryClient, qk, useFeishuSettingsQuery, useHubStateQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";

const STATE_BADGE: Record<FeishuConnectionState, { label: string; variant: "success" | "warning" | "error" | "secondary" }> = {
  connected: { label: "已连接", variant: "success" },
  connecting: { label: "连接中", variant: "warning" },
  reconnecting: { label: "重连中", variant: "warning" },
  failed: { label: "连接失败", variant: "error" },
  incomplete: { label: "配置不完整", variant: "warning" },
  disabled: { label: "未启用", variant: "secondary" },
};

/** Settings pane for the Feishu private-chat bot. Saves independently of the global settings footer. */
export function FeishuChannelSettings({
  open,
  onDirtyChange,
}: {
  open: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const { data } = useFeishuSettingsQuery(open);
  const { data: hub } = useHubStateQuery(open);
  const [enabled, setEnabled] = useState(false);
  const [appId, setAppId] = useState("");
  const [openId, setOpenId] = useState("");
  const [defaultProjectId, setDefaultProjectId] = useState<string>(GENERAL_WORKSPACE_ID);
  const [appSecret, setAppSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!open || !data) return;
    setEnabled(data.enabled);
    setAppId(data.appId);
    setOpenId(data.openId);
    setDefaultProjectId(data.defaultProjectId || GENERAL_WORKSPACE_ID);
    setAppSecret("");
  }, [open, data?.enabled, data?.appId, data?.openId, data?.defaultProjectId]);

  const readOnly = data?.source === "env";
  const dirty = Boolean(data) && !readOnly && (
    enabled !== data!.enabled
    || appId.trim() !== data!.appId
    || openId.trim() !== data!.openId
    || defaultProjectId !== (data!.defaultProjectId || GENERAL_WORKSPACE_ID)
    || appSecret.trim() !== ""
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  if (!data) {
    return <div className="py-6 text-sm text-muted-foreground" data-testid="feishu-settings-loading">加载中…</div>;
  }

  const badge = STATE_BADGE[data.state];

  const apply = (next: FeishuSettingsView) => {
    queryClient.setQueryData(qk.feishu, next);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const next = await api.updateFeishuSettings({
        enabled,
        appId: appId.trim(),
        openId: openId.trim(),
        defaultProjectId,
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
      });
      apply(next);
      setAppSecret("");
      showToast(enabled ? "飞书机器人配置已保存，正在连接" : "飞书机器人已停用", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await api.testFeishu();
      showToast("测试消息已发送，请在飞书查看", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "测试消息发送失败", "error");
    } finally {
      setTesting(false);
    }
  };

  const handleClearFocus = async (taskId: string) => {
    try {
      apply(await api.clearFeishuFocus(taskId));
      showToast("已解除手机端当前任务", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
      void queryClient.invalidateQueries({ queryKey: qk.feishu });
    }
  };

  const formatProjectLabel = (p: { name: string; nodeId?: string; nodeName?: string; nodeOnline?: boolean }) => {
    const isRemote = Boolean(p.nodeId && p.nodeId !== "local");
    const base = isRemote ? `[${p.nodeName || p.nodeId}] ${p.name}` : p.name;
    return p.nodeOnline === false ? `${base}（离线）` : base;
  };
  const selectedDefaultProject = hub?.projects.find((p) => p.id === defaultProjectId);

  return (
    <div className="flex flex-col divide-y divide-border text-sm" data-testid="feishu-settings">
      <section className="flex items-center justify-between gap-4 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <MessageCircle aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <Label htmlFor="feishu-enabled" className="cursor-pointer font-medium text-foreground text-sm">
            飞书机器人
          </Label>
          <Badge size="sm" variant={badge.variant} data-testid="feishu-state">{badge.label}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {data.state === "connected" && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="feishu-test-btn"
              loading={testing}
              disabled={testing || dirty}
              onClick={() => void handleTest()}
            >
              <Send aria-hidden="true" className="size-3" />
              <span>发送测试消息</span>
            </Button>
          )}
          <Switch
            id="feishu-enabled"
            data-testid="feishu-enabled"
            checked={enabled}
            disabled={readOnly}
            onCheckedChange={(v) => setEnabled(Boolean(v))}
          />
        </div>
      </section>

      {readOnly && (
        <p className="py-3 text-xs text-muted-foreground" data-testid="feishu-env-note">
          当前由环境变量 MANGOSTEEN_FEISHU_* 管理，移除环境变量并重启 Hub 后可在此修改。
        </p>
      )}
      {data.error && data.state !== "disabled" && (
        <p role="alert" className="py-3 text-xs text-destructive-foreground" data-testid="feishu-error">{data.error}</p>
      )}

      <section className="grid grid-cols-1 gap-3 py-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="feishu-app-id" className="text-xs text-muted-foreground">App ID</Label>
          <Input
            id="feishu-app-id"
            data-testid="feishu-app-id"
            size="sm"
            value={appId}
            disabled={readOnly}
            onChange={(e) => setAppId(e.target.value)}
            placeholder="cli_xxxxxxxxxxxx"
            className="font-mono text-xs"
            autoComplete="off"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="feishu-app-secret" className="text-xs text-muted-foreground">
            App Secret{data.secretSet ? "（已设置，留空则不修改）" : ""}
          </Label>
          <Input
            id="feishu-app-secret"
            data-testid="feishu-app-secret"
            size="sm"
            type="password"
            value={appSecret}
            disabled={readOnly}
            onChange={(e) => setAppSecret(e.target.value)}
            placeholder={data.secretSet ? "••••••••" : "仅保存在本机，不会回显"}
            className="font-mono text-xs"
            autoComplete="new-password"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="feishu-open-id" className="text-xs text-muted-foreground">
            允许操作的用户 open_id
          </Label>
          <Input
            id="feishu-open-id"
            data-testid="feishu-open-id"
            size="sm"
            value={openId}
            disabled={readOnly}
            onChange={(e) => setOpenId(e.target.value)}
            placeholder="ou_xxxxxxxxxxxx"
            className="font-mono text-xs"
            autoComplete="off"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="feishu-default-project" className="text-xs text-muted-foreground">
            新对话默认工作空间
          </Label>
          <SimpleSelect
            id="feishu-default-project"
            data-testid="feishu-default-project"
            size="sm"
            disabled={readOnly}
            value={defaultProjectId}
            onValueChange={(v) => setDefaultProjectId(v)}
            options={[
              { value: GENERAL_WORKSPACE_ID, label: GENERAL_WORKSPACE_NAME },
              ...(hub?.projects ?? []).map((p) => ({ value: p.id, label: formatProjectLabel(p) })),
            ]}
          />
        </div>
        {!readOnly && (
          <div className="flex justify-end sm:col-span-2">
            <Button
              type="button"
              size="sm"
              data-testid="feishu-save"
              loading={saving}
              disabled={(!dirty && !(enabled && data.state === "failed")) || saving}
              onClick={() => void handleSave()}
            >
              {!dirty && enabled && data.state === "failed" ? "重新连接" : "保存飞书配置"}
            </Button>
          </div>
        )}
      </section>

      <section className="flex items-center justify-between gap-4 pt-3" data-testid="feishu-focus">
        <div className="min-w-0">
          <div className="font-medium text-foreground">手机端当前任务</div>
          <div className="truncate text-xs text-muted-foreground">
            {data.focus
              ? `${data.focus.nodeId ? `[${data.focus.nodeName || data.focus.nodeId}] ` : ""}${data.focus.title}（${data.focus.taskId}）`
              : `无，下一条消息将在「${defaultProjectId === GENERAL_WORKSPACE_ID ? GENERAL_WORKSPACE_NAME : (selectedDefaultProject ? formatProjectLabel(selectedDefaultProject) : GENERAL_WORKSPACE_NAME)}」新建对话`}
          </div>
        </div>
        {data.focus && (
          <Button type="button" size="xs" variant="outline" data-testid="feishu-clear-focus" onClick={() => void handleClearFocus(data.focus!.taskId)}>
            <X aria-hidden="true" className="size-3" />
            <span>解除</span>
          </Button>
        )}
      </section>
    </div>
  );
}
