import { useEffect, useState } from "react";
import {
  Bell,
  Cpu,
  FolderGit2,
  FolderPlus,
  Globe,
  Moon,
  RefreshCw,
  Send,
  Settings,
  SlidersHorizontal,
  Sun,
  TerminalSquare,
  Webhook,
} from "lucide-react";
import type { OutputLanguage } from "../../../core/types.ts";
import { areModelVisibilityConfigsEqual, normalizeModelVisibilityConfig } from "../../../hub/model_visibility.ts";
import type { HubModelVisibilityConfig, HubNotificationsConfig } from "../../../hub/types.ts";
import { api } from "../../api.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { cn } from "../../lib/utils.ts";
import { queryClient, qk, useHubStateQuery } from "../../queries.ts";
import { useUiStore, type GlobalSettingsSection, type ThemeMode } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { DialogClose } from "../ui/dialog.tsx";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { CliModelSettingsSection } from "./CliModelSettingsSection.tsx";
import { SettingsDialogLayout, type SettingsNavGroup } from "./SettingsDialogLayout.tsx";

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
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery(open);
  const [outputLanguage, setOutputLanguage] = useState<OutputLanguage>("zh-CN");
  const [modelVisibilityDraft, setModelVisibilityDraft] = useState<HubModelVisibilityConfig>({});
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [publicBaseUrl, setPublicBaseUrl] = useState("");
  const [allowRemoteTerminal, setAllowRemoteTerminal] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshingCli, setRefreshingCli] = useState(false);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | "unsupported">(() =>
    getBrowserNotificationPermission(),
  );

  const savedLanguage: OutputLanguage = hub?.outputLanguage ?? "zh-CN";
  const savedModelVisibility: HubModelVisibilityConfig = hub?.modelVisibility ?? {};
  const savedNotifications: HubNotificationsConfig = hub?.notifications ?? {};
  const savedAllowRemoteTerminal = Boolean(hub?.terminal?.allowRemote);
  const langDirty = Boolean(hub && outputLanguage !== savedLanguage);
  const cliDirty = Boolean(hub && !areModelVisibilityConfigsEqual(modelVisibilityDraft, savedModelVisibility));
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
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (hub?.outputLanguage) {
      setOutputLanguage(hub.outputLanguage);
    }
  }, [hub?.outputLanguage, open]);

  useEffect(() => {
    if (!open || !hub) return;
    setModelVisibilityDraft(normalizeModelVisibilityConfig(hub.modelVisibility) ?? {});
  }, [hub?.modelVisibility, open]);

  useEffect(() => {
    if (!open || !hub) return;
    setWebhookEnabled(Boolean(hub.notifications?.webhookEnabled));
    setWebhookUrl(hub.notifications?.webhookUrl ?? "");
    setPublicBaseUrl(hub.notifications?.publicBaseUrl ?? "");
    setAllowRemoteTerminal(Boolean(hub.terminal?.allowRemote));
  }, [hub?.notifications, hub?.terminal, open]);

  const harnesses = hub?.harnesses ?? [];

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
    setRefreshingCli(true);
    try {
      await api.refreshHarnesses();
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("已重新探测本机 CLI 模型", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "探测失败", "error");
    } finally {
      setRefreshingCli(false);
    }
  };

  const handleClearCooldown = async () => {
    setClearingCooldown(true);
    try {
      await api.clearCooldown();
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
      await api.updateHubPreferences({
        ...(langDirty ? { outputLanguage } : {}),
        ...(cliDirty ? { modelVisibility: normalizeModelVisibilityConfig(modelVisibilityDraft) ?? null } : {}),
        ...(notifDirty ? { notifications: nextNotifications } : {}),
        ...(terminalDirty ? { terminal: { allowRemote: allowRemoteTerminal } } : {}),
      });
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
    setModelVisibilityDraft(normalizeModelVisibilityConfig(savedModelVisibility) ?? {});
    setWebhookEnabled(Boolean(savedNotifications.webhookEnabled));
    setWebhookUrl(savedNotifications.webhookUrl ?? "");
    setPublicBaseUrl(savedNotifications.publicBaseUrl ?? "");
    setAllowRemoteTerminal(savedAllowRemoteTerminal);
  };

  const groups: SettingsNavGroup<GlobalSettingsSection>[] = [
    {
      title: "全局偏好",
      items: [
        {
          id: "general",
          label: "常规与外观",
          description: "管理工作台明暗主题、后台桌面与 Webhook 提醒、以及全局默认输出语言。",
          icon: SlidersHorizontal,
          dirty: langDirty || notifDirty || terminalDirty,
        },
        {
          id: "cli",
          label: "CLI 与模型",
          description: "管理启用的 Coding Agent CLI / Provider、模型选择框可见范围与限流冷却状态。",
          icon: Cpu,
          dirty: cliDirty,
        },
        {
          id: "workspace",
          label: "Hub 与项目",
          description: "查看当前 Mangosteen Hub 运行状态与已纳管项目快捷入口。",
          icon: FolderGit2,
        },
      ],
    },
  ];

  const sectionAction =
    section === "cli" ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="global-refresh-cli-btn"
        loading={refreshingCli}
        onClick={() => void handleRefreshCli()}
      >
        <RefreshCw aria-hidden="true" className="size-3" />
        <span>重新探测 CLI</span>
      </Button>
    ) : section === "workspace" && hub?.hubMode ? (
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
    ) : undefined;

  const permissionBadge = () => {
    switch (notifPermission) {
      case "granted":
        return <Badge size="sm" variant="success">已允许</Badge>;
      case "denied":
        return <Badge size="sm" variant="error">已拒绝</Badge>;
      case "unsupported":
        return <Badge size="sm" variant="secondary">不支持</Badge>;
      default:
        return <Badge size="sm" variant="outline">待授权</Badge>;
    }
  };

  return (
    <SettingsDialogLayout
      open={open}
      onOpenChange={setGlobalSettingsOpen}
      testId="global-settings-modal"
      title="全局设置"
      icon={Settings}
      dialogClassName="sm:max-w-4xl"
      headerBadge={
        <Badge variant="secondary" size="sm" className="font-normal">
          Mangosteen Hub
        </Badge>
      }
      groups={groups}
      activeSection={section}
      onSelectSection={setSection}
      sectionAction={sectionAction}
      footer={
        <>
          {anyDirty && (
            <Button
              type="button"
              variant="ghost"
              data-testid="global-settings-discard"
              disabled={saving}
              onClick={handleDiscardChanges}
            >
              放弃更改
            </Button>
          )}
          <DialogClose render={<Button type="button" variant="ghost" />}>
            关闭
          </DialogClose>
          {anyDirty && (
            <Button
              type="button"
              data-testid="global-settings-save"
              loading={saving}
              onClick={() => void handleSavePreferences()}
            >
              保存全局偏好
            </Button>
          )}
        </>
      }
    >
      {section === "general" && (
        <div className="divide-y divide-border/60 text-xs" data-testid="global-pane-general">
          {/* Theme */}
          <section className="flex flex-wrap items-center justify-between gap-4 pb-4">
            <div className="min-w-0 flex flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                {theme === "dark" ? (
                  <Moon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                ) : (
                  <Sun aria-hidden="true" className="size-3.5 text-muted-foreground" />
                )}
                <h4 className="font-semibold text-foreground">界面主题</h4>
              </div>
              <p className="text-muted-foreground">选择工作台明暗外观，立即生效并保存在当前浏览器。</p>
            </div>
            <SegmentedControl size="sm" role="radiogroup" aria-label="界面主题">
              {(
                [
                  { id: "light", label: "浅色", icon: Sun },
                  { id: "dark", label: "深色", icon: Moon },
                ] as Array<{ id: ThemeMode; label: string; icon: typeof Sun }>
              ).map((option) => {
                const Icon = option.icon;
                const selected = theme === option.id;
                return (
                  <SegmentedControlItem
                    key={option.id}
                    role="radio"
                    aria-checked={selected}
                    aria-pressed={selected}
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
          <section className="flex items-start justify-between gap-4 py-4">
            <div className="min-w-0 flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Bell aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <Label htmlFor="global-desktop-notif" className="cursor-pointer font-semibold text-foreground text-xs sm:text-xs">
                  后台桌面提醒
                </Label>
                {permissionBadge()}
              </div>
              <p className="leading-relaxed text-muted-foreground">
                切走浏览器标签页后，在任务执行完成、失败、审查阻塞或需要确认信息时弹出系统桌面通知（点击通知自动跳回对应任务）。
              </p>
            </div>
            <Switch
              id="global-desktop-notif"
              checked={desktopNotifications}
              onCheckedChange={(v) => void handleToggleDesktopNotifications(Boolean(v))}
              className="mt-0.5 shrink-0"
            />
          </section>

          {/* Remote Webhook */}
          <section className="flex flex-col gap-3 py-4" data-testid="global-webhook-section">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Webhook aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <Label htmlFor="global-webhook-toggle" className="cursor-pointer font-semibold text-foreground text-xs sm:text-xs">
                    远端 Webhook 推送（Anywhere ADE）
                  </Label>
                </div>
                <p className="leading-relaxed text-muted-foreground">
                  自动兼容飞书 / 钉钉 / 企业微信 / Slack / Discord / 通用 JSON Webhook，仅在需要人工介入或待交付时推送。
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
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
                <Switch
                  id="global-webhook-toggle"
                  data-testid="global-webhook-enabled"
                  checked={webhookEnabled}
                  onCheckedChange={(v) => setWebhookEnabled(Boolean(v))}
                />
              </div>
            </div>
            <div className={cn("grid grid-cols-1 gap-3 sm:grid-cols-2 transition-opacity", !webhookEnabled && "opacity-60")}>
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
                  工作台访问地址（可选，生成直达任务链接）
                </Label>
                <Input
                  id="global-public-base-url"
                  data-testid="global-public-base-url"
                  size="sm"
                  value={publicBaseUrl}
                  onChange={(e) => setPublicBaseUrl(e.target.value)}
                  placeholder="http://192.168.1.10:4318"
                  className="font-mono text-xs"
                />
              </div>
            </div>
          </section>

          {/* Default Output Language */}
          <section className="flex flex-wrap items-center justify-between gap-4 py-4">
            <div className="min-w-0 flex flex-1 flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <Globe aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <Label htmlFor="global-output-lang" className="font-semibold text-foreground text-xs sm:text-xs">
                  全局默认 Agent 输出语言
                </Label>
              </div>
              <p className="text-muted-foreground">
                未在单个项目内覆写语言时，所有项目的 Agent 对话、规划与审查默认继承该设置。
              </p>
            </div>
            <div className="w-full sm:w-52 shrink-0">
              <SimpleSelect
                id="global-output-lang"
                data-testid="global-output-language-select"
                size="sm"
                value={outputLanguage}
                onValueChange={(v) => setOutputLanguage(v as OutputLanguage)}
                options={[
                  { value: "zh-CN", label: "简体中文（默认）" },
                  { value: "en", label: "English" },
                  { value: "auto", label: "跟随用户输入语言" },
                ]}
              />
            </div>
          </section>

          {/* Worktree Terminal Security */}
          <section className="flex items-start justify-between gap-4 pt-4" data-testid="global-terminal-section">
            <div className="min-w-0 flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <TerminalSquare aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <Label htmlFor="global-terminal-toggle" className="cursor-pointer font-semibold text-foreground text-xs sm:text-xs">
                  允许局域网远程打开 Worktree 交互终端
                </Label>
              </div>
              <p className="leading-relaxed text-muted-foreground">
                默认关闭（仅允许本机 127.0.0.1 访问）。开启后局域网已登录设备可获得本机 Shell 权限，请仅在可信内网开启。
              </p>
            </div>
            <Switch
              id="global-terminal-toggle"
              checked={allowRemoteTerminal}
              onCheckedChange={(v) => setAllowRemoteTerminal(Boolean(v))}
              data-testid="global-terminal-allow-remote"
              className="mt-0.5 shrink-0"
            />
          </section>
        </div>
      )}

      {section === "cli" && (
        <CliModelSettingsSection
          harnesses={harnesses}
          value={modelVisibilityDraft}
          onChange={setModelVisibilityDraft}
          cooldownCount={hub?.cooldownCount ?? 0}
          clearingCooldown={clearingCooldown}
          onClearCooldown={() => void handleClearCooldown()}
        />
      )}

      {section === "workspace" && (
        <div className="flex flex-col gap-5 text-xs" data-testid="global-pane-workspace">
          {/* Single borderless KPI stat strip */}
          <div className="grid grid-cols-3 divide-x divide-border/50 overflow-hidden rounded-xl bg-muted/40">
            <div className="px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">运行模式</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground">
                {hub?.hubMode ? "多项目 Hub" : "单项目模式"}
              </div>
            </div>
            <div className="px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">已纳管项目</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {hub?.hubMode ? hub.projects.length : 1}
              </div>
            </div>
            <div className="px-3.5 py-2.5">
              <div className="text-[11px] text-muted-foreground">运行中任务</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {hub?.activeRuns.length ?? 0}
              </div>
            </div>
          </div>

          <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <h4 className="font-semibold text-foreground">项目快捷配置入口</h4>
              <p className="text-muted-foreground">
                各项目的自动化、Checks 与 Worktree 属于项目级配置，可在左侧项目菜单或下方快捷打开。
              </p>
            </div>
            {hub?.hubMode ? (
              hub.projects.length === 0 ? (
                <Empty className="gap-1.5 rounded-xl bg-muted/30 px-4 py-8">
                  <EmptyHeader className="gap-1">
                    <EmptyTitle className="text-xs font-medium">尚未纳管任何项目</EmptyTitle>
                    <EmptyDescription className="text-[11px]">
                      点击右上角「添加项目」纳管本地 Git 仓库。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y divide-border/60 border-y border-border/60">
                  {hub.projects.map((proj) => (
                    <div key={proj.id} className="flex items-center justify-between gap-3 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 font-medium text-foreground">
                          <span className="truncate">{proj.name}</span>
                          {!proj.initialized && <Badge size="sm" variant="outline">未初始化</Badge>}
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">{proj.root}</div>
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
              )
            ) : (
              <div className="flex items-center justify-between border-y border-border/60 py-3">
                <span className="text-muted-foreground">当前以单项目模式启动</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setGlobalSettingsOpen(false);
                    setSettingsOpen(true, null);
                  }}
                >
                  打开当前项目设置
                </Button>
              </div>
            )}
          </section>
        </div>
      )}
    </SettingsDialogLayout>
  );
}
