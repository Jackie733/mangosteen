import { useEffect, useState } from "react";
import {
  Bell,
  Cpu,
  Download,
  FolderGit2,
  FolderPlus,
  Globe,
  MessageCircle,
  Monitor,
  Moon,
  Plug,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Settings,
  SlidersHorizontal,
  Sun,
  TerminalSquare,
  Webhook,
} from "lucide-react";
import type { OutputLanguage } from "../../../core/types.ts";
import { areModelVisibilityConfigsEqual, normalizeModelVisibilityConfig } from "../../../hub/model_visibility.ts";
import type { HubModelVisibilityConfig, HubNotificationsConfig } from "../../../hub/types.ts";
import { api, type HubUpdateCheckResponse, type HubVersionInfoResponse } from "../../api.ts";
import {
  checkDesktopAppUpdate,
  openDesktopExternalUrl,
  openDesktopLauncher,
  type DesktopUpdateCheckResult,
} from "../../lib/desktopBridge.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { useDesktopRuntimeInfo } from "./DesktopTitlebar.tsx";
import { isMultiNodeHub, LOCAL_NODE_ID } from "../../lib/nodeScope.ts";
import {
  getRuntimeRequestHeaders,
  getRuntimeTransport,
  resolveApiUrl,
} from "../../lib/runtimeTransport.ts";
import { queryClient, qk, useHubStateQuery } from "../../queries.ts";
import { useUiStore, type GlobalSettingsSection, type ThemeMode } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { CliModelSettingsSection } from "./CliModelSettingsSection.tsx";
import { FeishuChannelSettings } from "./FeishuChannelSettings.tsx";
import { McpSettingsSection } from "./McpSettingsSection.tsx";
import {
  NodesSettingsSection,
  type NodeOperationNotice,
  type NodeOperationState,
} from "./NodesSettingsSection.tsx";
import {
  requestCloseSettingsBeforeAction,
  SettingsDialogLayout,
  type SettingsNavGroup,
} from "./SettingsDialogLayout.tsx";

export function GlobalSettingsModal() {
  const open = useUiStore((s) => s.globalSettingsOpen);
  const section = useUiStore((s) => s.globalSettingsSection);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setSection = useUiStore((s) => s.setGlobalSettingsSection);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUiStore((s) => s.setDesktopNotifications);
  const { isDesktop, info: desktopInfo } = useDesktopRuntimeInfo();
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery(open);
  const multiNode = isMultiNodeHub(hub);
  const [cliNodeId, setCliNodeId] = useState<string>(LOCAL_NODE_ID);
  const [outputLanguage, setOutputLanguage] = useState<OutputLanguage>("auto");
  const [modelVisibilityDrafts, setModelVisibilityDrafts] = useState<Record<string, HubModelVisibilityConfig>>({});
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [publicBaseUrl, setPublicBaseUrl] = useState("");
  const [allowRemoteTerminal, setAllowRemoteTerminal] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [hubVersionInfo, setHubVersionInfo] = useState<HubVersionInfoResponse | null>(null);
  const [updateCheck, setUpdateCheck] = useState<HubUpdateCheckResponse | null>(null);
  const [desktopUpdateCheck, setDesktopUpdateCheck] = useState<DesktopUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [restartingHub, setRestartingHub] = useState(false);
  const [upgradingHub, setUpgradingHub] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feishuDirty, setFeishuDirty] = useState(false);
  const [refreshingCli, setRefreshingCli] = useState(false);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const [nodeOps, setNodeOps] = useState<Record<string, NodeOperationState>>({});
  const [nodeNotices, setNodeNotices] = useState<Record<string, NodeOperationNotice>>({});
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | "unsupported">(() =>
    getBrowserNotificationPermission(),
  );

  const handleNodeOpChange = (nodeId: string, next: NodeOperationState | null) => {
    setNodeOps((prev) => {
      if (!next) {
        if (!(nodeId in prev)) return prev;
        const copy = { ...prev };
        delete copy[nodeId];
        return copy;
      }
      return { ...prev, [nodeId]: next };
    });
  };

  const handleNodeNoticeChange = (nodeId: string, next: NodeOperationNotice | null) => {
    setNodeNotices((prev) => {
      if (!next) {
        if (!(nodeId in prev)) return prev;
        const copy = { ...prev };
        delete copy[nodeId];
        return copy;
      }
      return { ...prev, [nodeId]: next };
    });
  };

  const selectedCliNode = hub?.nodes?.find((n) => n.id === cliNodeId) ?? hub?.nodes?.find((n) => n.isLocal) ?? null;
  const savedVisibilityForNode = (nodeId: string): HubModelVisibilityConfig => {
    if (nodeId === LOCAL_NODE_ID) {
      return hub?.nodes?.find((n) => n.isLocal)?.modelVisibility ?? hub?.modelVisibility ?? {};
    }
    return hub?.nodes?.find((n) => n.id === nodeId)?.modelVisibility ?? {};
  };

  const savedLanguage: OutputLanguage = hub?.outputLanguage ?? "auto";
  const savedNotifications: HubNotificationsConfig = hub?.notifications ?? {};
  const savedAllowRemoteTerminal = Boolean(hub?.terminal?.allowRemote);
  const langDirty = Boolean(hub && outputLanguage !== savedLanguage);
  const dirtyCliNodeIds = hub
    ? Object.keys(modelVisibilityDrafts).filter((nid) => {
        const node = hub.nodes?.find((n) => n.id === nid);
        if (nid !== LOCAL_NODE_ID && node && !node.online) return false;
        return !areModelVisibilityConfigsEqual(modelVisibilityDrafts[nid], savedVisibilityForNode(nid));
      })
    : [];
  const cliDirty = dirtyCliNodeIds.length > 0;
  const notifDirty = Boolean(
    hub &&
      (webhookEnabled !== Boolean(savedNotifications.webhookEnabled) ||
        webhookUrl.trim() !== (savedNotifications.webhookUrl ?? "") ||
        publicBaseUrl.trim().replace(/\/+$/, "") !== (savedNotifications.publicBaseUrl ?? "")),
  );
  const terminalDirty = Boolean(hub && allowRemoteTerminal !== savedAllowRemoteTerminal);
  const anyDirty = langDirty || cliDirty || notifDirty || terminalDirty;

  useEffect(() => {
    if (!open) return;
    setNotifPermission(getBrowserNotificationPermission());
    setCliNodeId(LOCAL_NODE_ID);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (hub?.outputLanguage) {
      setOutputLanguage(hub.outputLanguage);
    }
  }, [hub?.outputLanguage, open]);

  useEffect(() => {
    if (!open || section !== "general" || !hub?.hubMode) return;
    let cancelled = false;
    void api
      .hubVersion()
      .then((v) => {
        if (!cancelled) setHubVersionInfo(v);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, section, hub?.hubMode]);

  const readCurrentHealthPid = async (): Promise<number | null> => {
    try {
      const res = await fetch(resolveApiUrl("/api/health"), {
        cache: "no-store",
        headers: getRuntimeRequestHeaders(),
        credentials: getRuntimeTransport().apiBaseUrl ? "omit" : "same-origin",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { ok?: boolean; serverPid?: number };
      return body.ok && typeof body.serverPid === "number" ? body.serverPid : null;
    } catch {
      return null;
    }
  };

  const waitForHubBackAndReload = async (previousPid: number | null): Promise<boolean> => {
    const deadline = Date.now() + 25_000;
    let observedDown = false;
    await new Promise((r) => setTimeout(r, 800));
    while (Date.now() < deadline) {
      try {
        const res = await fetch(resolveApiUrl("/api/health"), {
          cache: "no-store",
          headers: getRuntimeRequestHeaders(),
          credentials: getRuntimeTransport().apiBaseUrl ? "omit" : "same-origin",
        });
        if (res.ok) {
          const body = (await res.json()) as { ok?: boolean; serverPid?: number };
          const nextPid = typeof body.serverPid === "number" ? body.serverPid : null;
          const pidChanged =
            previousPid !== null && nextPid !== null
              ? nextPid !== previousPid
              : observedDown;
          if (body.ok && pidChanged) {
            window.location.reload();
            return true;
          }
        } else {
          observedDown = true;
        }
      } catch {
        observedDown = true;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    showToast("未检测到新 Hub 进程上线，请检查服务日志或稍后手动刷新", "warning");
    return false;
  };

  const handleCheckHubUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const [res, desktopRes] = await Promise.all([
        api.checkHubUpdate(),
        isDesktop ? checkDesktopAppUpdate() : Promise.resolve(null),
      ]);
      setUpdateCheck(res);
      if (desktopRes) setDesktopUpdateCheck(desktopRes);
      if (res.error) {
        showToast(res.error, "warning");
      } else if (res.updateAvailable && desktopRes?.updateAvailable) {
        showToast(`发现新版本：Hub v${res.latestVersion ?? ""} 与 Desktop v${desktopRes.latestVersion ?? ""}`, "info");
      } else if (res.updateAvailable) {
        showToast(`发现新版本 Hub v${res.latestVersion ?? ""}`, "info");
      } else if (desktopRes?.updateAvailable) {
        showToast(`发现新版本 Desktop v${desktopRes.latestVersion ?? ""}`, "info");
      } else {
        showToast("当前版本已是最新", "success");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "检查更新失败", "error");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleRestartHub = async () => {
    setRestartingHub(true);
    try {
      const beforePid = await readCurrentHealthPid();
      const res = await api.restartHub();
      const prevPid = typeof res.previousPid === "number" ? res.previousPid : beforePid;
      showToast("正在重启 Hub 服务，新进程就绪后将自动刷新…", "info");
      await waitForHubBackAndReload(prevPid);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重启 Hub 失败", "error");
    } finally {
      setRestartingHub(false);
    }
  };

  const handleUpgradeHub = async () => {
    setUpgradingHub(true);
    try {
      const beforePid = await readCurrentHealthPid();
      const res = await api.upgradeHub();
      if (!res.restarting) {
        showToast(res.message || "当前已是最新版本", "success");
        return;
      }
      const prevPid = typeof res.previousPid === "number" ? res.previousPid : beforePid;
      showToast(res.message || "正在更新并重启 Hub…", "info");
      await waitForHubBackAndReload(prevPid);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "升级 Hub 失败", "error");
    } finally {
      setUpgradingHub(false);
    }
  };

  useEffect(() => {
    if (!open || !hub) return;
    const nextDrafts: Record<string, HubModelVisibilityConfig> = {
      [LOCAL_NODE_ID]: normalizeModelVisibilityConfig(savedVisibilityForNode(LOCAL_NODE_ID)) ?? {},
    };
    for (const node of hub.nodes ?? []) {
      if (!node.isLocal) {
        nextDrafts[node.id] = normalizeModelVisibilityConfig(node.modelVisibility) ?? {};
      }
    }
    setModelVisibilityDrafts(nextDrafts);
  }, [hub?.modelVisibility, hub?.nodes, open]);

  useEffect(() => {
    if (!open || !hub) return;
    setWebhookEnabled(Boolean(hub.notifications?.webhookEnabled));
    setWebhookUrl(hub.notifications?.webhookUrl ?? "");
    setPublicBaseUrl(hub.notifications?.publicBaseUrl ?? "");
    setAllowRemoteTerminal(Boolean(hub.terminal?.allowRemote));
  }, [hub?.notifications, hub?.terminal, open]);

  const effectiveCliNodeId = selectedCliNode?.id ?? LOCAL_NODE_ID;
  const cliNodeOnline = selectedCliNode ? selectedCliNode.online : true;
  const harnesses = selectedCliNode ? selectedCliNode.harnesses : (hub?.harnesses ?? []);
  const activeCooldownCount = selectedCliNode ? selectedCliNode.activeCooldowns.length : (hub?.cooldownCount ?? 0);
  const activeModelVisibilityDraft =
    modelVisibilityDrafts[effectiveCliNodeId] ??
    normalizeModelVisibilityConfig(savedVisibilityForNode(effectiveCliNodeId)) ??
    {};

  const handleToggleDesktopNotifications = async (checked: boolean) => {
    if (!checked) {
      setDesktopNotifications(false);
      showToast("已关闭后台桌面提醒", "info");
      return;
    }
    const perm = getBrowserNotificationPermission();
    setNotifPermission(perm);
    if (perm === "unsupported") {
      showToast("当前浏览器不支持系统通知", "warning");
      return;
    }
    if (perm === "denied") {
      showToast("浏览器已拒绝通知权限，请在站点设置中重新允许", "warning");
      return;
    }
    const result = perm === "granted" ? "granted" : await Notification.requestPermission();
    setNotifPermission(result);
    if (result === "granted") {
      setDesktopNotifications(true);
      showToast("已开启后台桌面提醒（切走标签页时通知）", "success");
    } else {
      showToast("未获得系统通知权限", "warning");
    }
  };

  const handleRefreshCli = async () => {
    if (!cliNodeOnline) return;
    setRefreshingCli(true);
    try {
      await api.refreshHarnesses(effectiveCliNodeId);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(
        effectiveCliNodeId === LOCAL_NODE_ID
          ? "已重新探测本机 CLI 模型"
          : `已重新探测 ${selectedCliNode?.name ?? effectiveCliNodeId} CLI 模型`,
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "探测失败", "error");
    } finally {
      setRefreshingCli(false);
    }
  };

  const handleClearCooldown = async () => {
    if (!cliNodeOnline) return;
    setClearingCooldown(true);
    try {
      await api.clearCooldown(effectiveCliNodeId);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("已清除所有模型限流冷却", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "清除失败", "error");
    } finally {
      setClearingCooldown(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    try {
      await api.testWebhookNotification({
        webhookUrl: webhookUrl.trim(),
        publicBaseUrl: publicBaseUrl.trim() || undefined,
      });
      showToast("测试通知已发送成功", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "测试通知发送失败", "error");
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleSavePreferences = async () => {
    setSaving(true);
    try {
      const nextNotifications: HubNotificationsConfig = {
        webhookEnabled,
        ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
        ...(publicBaseUrl.trim() ? { publicBaseUrl: publicBaseUrl.trim().replace(/\/+$/, "") } : {}),
      };
      const localCliDirty = dirtyCliNodeIds.includes(LOCAL_NODE_ID);
      if (langDirty || localCliDirty || notifDirty || terminalDirty) {
        await api.updateHubPreferences({
          ...(langDirty ? { outputLanguage } : {}),
          ...(localCliDirty
            ? { modelVisibility: normalizeModelVisibilityConfig(modelVisibilityDrafts[LOCAL_NODE_ID]) ?? null }
            : {}),
          ...(notifDirty ? { notifications: nextNotifications } : {}),
          ...(terminalDirty ? { terminal: { allowRemote: allowRemoteTerminal } } : {}),
        });
      }
      for (const remoteNodeId of dirtyCliNodeIds) {
        if (remoteNodeId === LOCAL_NODE_ID) continue;
        await api.updateHubPreferences(
          { modelVisibility: normalizeModelVisibilityConfig(modelVisibilityDrafts[remoteNodeId]) ?? null },
          remoteNodeId,
        );
      }
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("全局默认设置已保存", "success");
      setGlobalSettingsOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDiscardChanges = () => {
    setOutputLanguage(savedLanguage);
    const resetDrafts: Record<string, HubModelVisibilityConfig> = {
      [LOCAL_NODE_ID]: normalizeModelVisibilityConfig(savedVisibilityForNode(LOCAL_NODE_ID)) ?? {},
    };
    for (const node of hub?.nodes ?? []) {
      if (!node.isLocal) {
        resetDrafts[node.id] = normalizeModelVisibilityConfig(node.modelVisibility) ?? {};
      }
    }
    setModelVisibilityDrafts(resetDrafts);
    setWebhookEnabled(Boolean(savedNotifications.webhookEnabled));
    setWebhookUrl(savedNotifications.webhookUrl ?? "");
    setPublicBaseUrl(savedNotifications.publicBaseUrl ?? "");
    setAllowRemoteTerminal(savedAllowRemoteTerminal);
  };

  const groups: SettingsNavGroup<GlobalSettingsSection>[] = [
    {
      items: [
        {
          id: "general",
          label: "常规",
          icon: SlidersHorizontal,
          dirty: langDirty || notifDirty || terminalDirty,
        },
        ...(hub?.hubMode
          ? [
              { id: "nodes" as const, label: "设备节点", icon: Server },
              { id: "channels" as const, label: "消息渠道", icon: MessageCircle, dirty: feishuDirty },
            ]
          : []),
        {
          id: "cli",
          label: "CLI 与模型",
          icon: Cpu,
          dirty: cliDirty,
        },
        {
          id: "mcp",
          label: "MCP",
          icon: Plug,
        },
        {
          id: "workspace",
          label: "项目",
          icon: FolderGit2,
        },
      ],
    },
  ];

  const permissionBadge = () => {
    switch (notifPermission) {
      case "denied":
        return <Badge size="sm" variant="error">已拒绝</Badge>;
      case "unsupported":
        return <Badge size="sm" variant="secondary">不支持</Badge>;
      default:
        return null;
    }
  };

  const hasUnsavedChanges = anyDirty || feishuDirty;

  return (
    <SettingsDialogLayout
      open={open}
      onOpenChange={setGlobalSettingsOpen}
      testId="global-settings-modal"
      title="全局设置"
      icon={Settings}
      dirty={hasUnsavedChanges}
      onDiscard={() => {
        handleDiscardChanges();
        setFeishuDirty(false);
      }}
      groups={groups}
      activeSection={section}
      onSelectSection={setSection}
      footer={
        anyDirty ? (
          <>
            <Button
              type="button"
              data-testid="global-settings-save"
              loading={saving}
              onClick={() => void handleSavePreferences()}
            >
              保存
            </Button>
            <Button
              type="button"
              variant="ghost"
              data-testid="global-settings-discard"
              disabled={saving}
              onClick={handleDiscardChanges}
            >
              放弃
            </Button>
          </>
        ) : undefined
      }
    >
      {section === "general" && (
        <div className="divide-y divide-border text-sm" data-testid="global-pane-general">
          {/* Theme */}
          <section className="flex flex-wrap items-center justify-between gap-4 pb-3">
            <div className="flex min-w-0 items-center gap-2">
              {theme === "system" ? (
                <Monitor aria-hidden="true" className="size-3.5 text-muted-foreground" />
              ) : theme === "dark" ? (
                <Moon aria-hidden="true" className="size-3.5 text-muted-foreground" />
              ) : (
                <Sun aria-hidden="true" className="size-3.5 text-muted-foreground" />
              )}
              <h4 className="font-medium text-foreground">界面主题</h4>
            </div>
            <SegmentedControl size="sm" role="radiogroup" aria-label="界面主题">
              {(
                [
                  { id: "light", label: "浅色", icon: Sun },
                  { id: "dark", label: "深色", icon: Moon },
                  { id: "system", label: "跟随设备", icon: Monitor },
                ] as Array<{ id: ThemeMode; label: string; icon: typeof Sun }>
              ).map((option) => {
                const Icon = option.icon;
                const selected = theme === option.id;
                return (
                  <SegmentedControlItem
                    key={option.id}
                    role="radio"
                    aria-checked={selected}
                    data-testid={`global-theme-${option.id}`}
                    data-checked={selected ? "" : undefined}
                    onClick={() => setTheme(option.id)}
                    className="px-3 text-xs"
                  >
                    <Icon aria-hidden="true" className="size-3.5" />
                    <span>{option.label}</span>
                  </SegmentedControlItem>
                );
              })}
            </SegmentedControl>
          </section>

          {/* Desktop Notifications */}
          <section className="flex items-center justify-between gap-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <Bell aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <Label htmlFor="global-desktop-notif" className="cursor-pointer font-medium text-foreground text-sm">
                后台桌面提醒
              </Label>
              {permissionBadge()}
            </div>
            <Switch
              id="global-desktop-notif"
              checked={desktopNotifications}
              onCheckedChange={(v) => void handleToggleDesktopNotifications(Boolean(v))}
              className="shrink-0"
            />
          </section>

          {/* Remote Webhook */}
          <section className="flex flex-col gap-3 py-3" data-testid="global-webhook-section">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 items-center gap-2">
                <Webhook aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <Label htmlFor="global-webhook-toggle" className="cursor-pointer font-medium text-foreground text-sm">
                  Webhook 推送
                </Label>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {webhookEnabled && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="global-webhook-test-btn"
                    disabled={!webhookUrl.trim() || testingWebhook}
                    loading={testingWebhook}
                    onClick={() => void handleTestWebhook()}
                  >
                    <Send aria-hidden="true" className="size-3" />
                    <span>测试推送</span>
                  </Button>
                )}
                <Switch
                  id="global-webhook-toggle"
                  data-testid="global-webhook-enabled"
                  checked={webhookEnabled}
                  onCheckedChange={(v) => setWebhookEnabled(Boolean(v))}
                />
              </div>
            </div>
            {webhookEnabled && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="global-webhook-url" className="text-xs text-muted-foreground">
                    Webhook URL
                  </Label>
                  <Input
                    id="global-webhook-url"
                    data-testid="global-webhook-url"
                    size="sm"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="global-public-base-url" className="text-xs text-muted-foreground">
                    外部访问地址
                  </Label>
                  <Input
                    id="global-public-base-url"
                    data-testid="global-public-base-url"
                    size="sm"
                    value={publicBaseUrl}
                    onChange={(e) => setPublicBaseUrl(e.target.value)}
                    placeholder="http://192.168.1.10:4318 或 mangosteen://open"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            )}
          </section>

          {/* Default Output Language */}
          <section className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <Globe aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <Label htmlFor="global-output-lang" className="font-medium text-foreground text-sm">
                默认输出语言
              </Label>
            </div>
            <div className="w-full sm:w-52 shrink-0">
              <SimpleSelect
                id="global-output-lang"
                data-testid="global-output-language-select"
                size="sm"
                value={outputLanguage}
                onValueChange={(v) => setOutputLanguage(v as OutputLanguage)}
                options={[
                  { value: "zh-CN", label: "简体中文" },
                  { value: "en", label: "English" },
                  { value: "auto", label: "跟随用户输入" },
                ]}
              />
            </div>
          </section>

          {/* Worktree Terminal Security */}
          <section
            className={`flex items-center justify-between gap-4 ${hub?.hubMode ? "py-3" : "pt-3"}`}
            data-testid="global-terminal-section"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <TerminalSquare aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <Label htmlFor="global-terminal-toggle" className="cursor-pointer font-medium text-foreground text-sm">
                允许局域网访问交互终端
              </Label>
              {allowRemoteTerminal && (
                <Badge size="sm" variant="warning">授予本机 Shell 权限</Badge>
              )}
            </div>
            <Switch
              id="global-terminal-toggle"
              checked={allowRemoteTerminal}
              onCheckedChange={(v) => setAllowRemoteTerminal(Boolean(v))}
              data-testid="global-terminal-allow-remote"
              className="shrink-0"
            />
          </section>

          {/* Hub Version, Restart & Self-Upgrade (Hub mode only) */}
          {hub?.hubMode && (
          <section className="flex flex-col gap-2.5 pt-3" data-testid="global-hub-version-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Server aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span className="font-medium text-foreground text-sm">服务版本与更新</span>
                {hubVersionInfo && (
                  <Badge size="sm" variant="outline" className="font-mono font-normal" data-testid="hub-version-badge">
                    Hub v{hubVersionInfo.version}
                    {hubVersionInfo.commit ? ` (${hubVersionInfo.commit.slice(0, 7)})` : ""}
                  </Badge>
                )}
                {hubVersionInfo && (
                  <Badge size="sm" variant="secondary" className="font-normal">
                    {hubVersionInfo.installMode === "binary" ? "独立二进制" : "源码模式"}
                  </Badge>
                )}
                {isDesktop && desktopInfo?.version && (
                  <Badge size="sm" variant="outline" className="font-mono font-normal">
                    Desktop v{desktopInfo.version}
                  </Badge>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="hub-check-update-btn"
                  disabled={checkingUpdate || restartingHub || upgradingHub}
                  loading={checkingUpdate}
                  onClick={() => void handleCheckHubUpdate()}
                >
                  <RefreshCw aria-hidden="true" className="size-3" />
                  <span>检查更新</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={updateCheck?.updateAvailable ? "default" : "outline"}
                  data-testid="hub-upgrade-btn"
                  disabled={checkingUpdate || restartingHub || upgradingHub}
                  loading={upgradingHub}
                  onClick={() => void handleUpgradeHub()}
                >
                  <Download aria-hidden="true" className="size-3" />
                  <span>{updateCheck?.updateAvailable ? `升级至 v${updateCheck.latestVersion}` : "更新并重启"}</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="hub-restart-btn"
                  disabled={checkingUpdate || restartingHub || upgradingHub}
                  loading={restartingHub}
                  onClick={() => void handleRestartHub()}
                >
                  <RotateCcw aria-hidden="true" className="size-3" />
                  <span>重启 Hub</span>
                </Button>
              </div>
            </div>
            {updateCheck?.updateAvailable && (
              <div className="text-xs text-muted-foreground">
                发现新版本 <span className="font-mono font-medium text-foreground">v{updateCheck.latestVersion}</span>
                {updateCheck.latestCommit ? ` (${updateCheck.latestCommit.slice(0, 7)})` : ""}，点击「升级」将自动更新并重启服务。
              </div>
            )}
            {desktopUpdateCheck?.updateAvailable && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs">
                <span className="text-muted-foreground">
                  发现新版桌面端{" "}
                  <span className="font-mono font-medium text-foreground">v{desktopUpdateCheck.latestVersion}</span>
                  （当前 v{desktopUpdateCheck.currentVersion}）
                </span>
                {(desktopUpdateCheck.downloadUrl || desktopUpdateCheck.releaseUrl) && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void openDesktopExternalUrl(
                        (desktopUpdateCheck.downloadUrl || desktopUpdateCheck.releaseUrl)!,
                      )
                    }
                  >
                    <Download aria-hidden="true" className="size-3" />
                    <span>下载安装包</span>
                  </Button>
                )}
              </div>
            )}
          </section>
          )}
        </div>
      )}

      {/* Kept mounted while the modal is open so switching sections never drops an unsaved draft (incl. the secret). */}
      {hub?.hubMode && (
        <div hidden={section !== "channels"}>
          <FeishuChannelSettings open={open} onDirtyChange={setFeishuDirty} />
        </div>
      )}

      {section === "cli" && (
        <div className="flex flex-col gap-4">
          {multiNode && (hub?.nodes?.length ?? 0) > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Server aria-hidden="true" className="size-3.5" />
                <Label htmlFor="cli-settings-node" className="text-xs font-normal text-muted-foreground">
                  配置设备
                </Label>
              </div>
              <div className="w-full sm:w-56">
                <SimpleSelect
                  id="cli-settings-node"
                  aria-label="配置设备"
                  data-testid="cli-settings-node-select"
                  size="sm"
                  value={effectiveCliNodeId}
                  onValueChange={(next) => {
                    if (next) setCliNodeId(next);
                  }}
                  options={(hub?.nodes ?? []).map((n) => ({
                    value: n.id,
                    label: n.isLocal
                      ? `${n.name}（本机）`
                      : `${n.name}${n.online ? "" : "（离线）"}`,
                  }))}
                />
              </div>
            </div>
          )}

          {!cliNodeOnline ? (
            <div className="rounded-xl border border-border bg-muted/30 px-4 py-6 text-center text-xs text-muted-foreground">
              设备「{selectedCliNode?.name ?? effectiveCliNodeId}」当前离线，上线后可查看并配置其 CLI 与模型可见性。
            </div>
          ) : (
            <CliModelSettingsSection
              nodeId={effectiveCliNodeId}
              harnesses={harnesses}
              value={activeModelVisibilityDraft}
              onChange={(next) =>
                setModelVisibilityDrafts((prev) => ({
                  ...prev,
                  [effectiveCliNodeId]: next,
                }))
              }
              cooldownCount={activeCooldownCount}
              clearingCooldown={clearingCooldown}
              onClearCooldown={() => void handleClearCooldown()}
              refreshingCli={refreshingCli}
              onRefreshCli={() => void handleRefreshCli()}
            />
          )}
        </div>
      )}

      {section === "nodes" && hub?.hubMode && (
        <div className="flex flex-col gap-4">
          {isDesktop && desktopInfo && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5 text-xs">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span>当前主控服务器（Hub）：{desktopInfo.activeProfileName || "主控 Hub"}</span>
                  {desktopInfo.activeHubUrl && (
                    <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
                      {desktopInfo.activeHubUrl}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  下方「设备节点」用于把 WSL / Mac 等执行机接入当前主控 Hub；只有切换另一套独立 Hub 时才需修改主控服务器。
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  requestCloseSettingsBeforeAction(() => {
                    void openDesktopLauncher();
                  })
                }
              >
                切换主控服务器…
              </Button>
            </div>
          )}
          <NodesSettingsSection
            nodes={hub.nodes ?? []}
            nodeOps={nodeOps}
            nodeNotices={nodeNotices}
            onNodeOpChange={handleNodeOpChange}
            onNodeNoticeChange={handleNodeNoticeChange}
          />
        </div>
      )}

      {section === "mcp" && (
        <div className="flex flex-col gap-4">
          {multiNode && (hub?.nodes?.length ?? 0) > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Server aria-hidden="true" className="size-3.5" />
                <Label htmlFor="mcp-settings-node" className="text-xs font-normal text-muted-foreground">
                  配置设备
                </Label>
              </div>
              <div className="w-full sm:w-56">
                <SimpleSelect
                  id="mcp-settings-node"
                  aria-label="配置设备"
                  data-testid="mcp-settings-node-select"
                  size="sm"
                  value={effectiveCliNodeId}
                  onValueChange={(next) => {
                    if (next) setCliNodeId(next);
                  }}
                  options={(hub?.nodes ?? []).map((n) => ({
                    value: n.id,
                    label: n.isLocal
                      ? `${n.name}（本机）`
                      : `${n.name}${n.online ? "" : "（离线）"}`,
                  }))}
                />
              </div>
            </div>
          )}

          {!cliNodeOnline ? (
            <div className="rounded-xl border border-border bg-muted/30 px-4 py-6 text-center text-xs text-muted-foreground">
              设备「{selectedCliNode?.name ?? effectiveCliNodeId}」当前离线，上线后可查看并配置其全局 MCP Server。
            </div>
          ) : (
            <McpSettingsSection
              key={effectiveCliNodeId}
              scope="global"
              nodeId={multiNode ? effectiveCliNodeId : undefined}
              open={open && section === "mcp"}
            />
          )}
        </div>
      )}

      {section === "workspace" && (
        <div className="flex flex-col gap-4 text-sm" data-testid="global-pane-workspace">
          {hub?.hubMode ? (
            hub.projects.length === 0 ? (
              <Empty className="gap-3 rounded-xl bg-muted px-4 py-8">
                <EmptyHeader className="gap-1">
                  <EmptyTitle className="text-sm font-medium">尚未纳管项目</EmptyTitle>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setGlobalSettingsOpen(false);
                      setAddProjectOpen(true);
                    }}
                  >
                    <FolderPlus aria-hidden="true" className="size-3" />
                    <span>添加项目</span>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 tabular-nums">
                    <span className="font-medium text-foreground">{hub.projects.length} 个项目</span>
                    {hub.activeRuns.length > 0 && (
                      <Badge size="sm" variant="info">{hub.activeRuns.length} 运行中</Badge>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setGlobalSettingsOpen(false);
                      setAddProjectOpen(true);
                    }}
                  >
                    <FolderPlus aria-hidden="true" className="size-3" />
                    <span>添加项目</span>
                  </Button>
                </div>
                <div className="divide-y divide-border border-y border-border">
                  {hub.projects.map((proj) => (
                    <div key={proj.id} className="flex items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-medium text-foreground">
                          <span className="truncate">{proj.name}</span>
                          {!proj.initialized && <Badge size="sm" variant="outline">未初始化</Badge>}
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">{proj.root}</div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`global-open-project-settings-${proj.id}`}
                        onClick={() => {
                          setGlobalSettingsOpen(false);
                          setSettingsOpen(true, proj.id);
                        }}
                      >
                        项目设置
                      </Button>
                    </div>
                  ))}
                </div>
              </>
            )
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-xl bg-muted px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="font-medium text-foreground">当前项目</span>
                {(hub?.activeRuns.length ?? 0) > 0 && (
                  <Badge size="sm" variant="info" className="tabular-nums">
                    {hub?.activeRuns.length} 运行中
                  </Badge>
                )}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setGlobalSettingsOpen(false);
                  setSettingsOpen(true, null);
                }}
              >
                项目设置
              </Button>
            </div>
          )}
        </div>
      )}
    </SettingsDialogLayout>
  );
}
