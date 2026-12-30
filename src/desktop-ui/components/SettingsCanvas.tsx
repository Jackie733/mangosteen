import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpCircle,
  ArrowUpRight,
  Bell,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  FolderGit2,
  FolderPlus,
  Globe,
  Laptop,
  LogOut,
  MessageCircle,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Send,
  Server,
  Settings,
  SlidersHorizontal,
  Smartphone,
  Terminal,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { BrandMark } from "../../web/components/BrandMark.tsx";
import type { ThemeMode } from "../../web/lib/theme.ts";
import { cn } from "../../web/lib/utils.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../web/components/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../web/components/ui/alert-dialog.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../web/components/ui/empty.tsx";
import { Input } from "../../web/components/ui/input.tsx";
import { Label } from "../../web/components/ui/label.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../web/components/ui/menu.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../web/components/ui/segmented-control.tsx";
import { SimpleSelect } from "../../web/components/ui/select.tsx";
import { Switch } from "../../web/components/ui/switch.tsx";
import {
  directStatusMeta,
  getProfilePrimaryAction,
  getProfileSubtitle,
  getUndiscoveredWslDistros,
  isLocalHostProfileKind,
  keepaliveMeta,
  localServiceMeta,
  mobileExportMeta,
  profileStatusBadgeMeta,
  shortId,
  sourceSupportsGeneralWorkspace,
  type ClassifiedMigrationError,
  type ProvisionSummaryView,
  type SettingsSection,
  type StatusTone,
} from "../logic.ts";
import type {
  DesktopAppPreferencesView,
  DesktopEnvironmentInfo,
  DesktopInfo,
  DesktopUpdateCheckResult,
  HubProfileView,
  UpdateAppPreferencesInput,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { DesktopFeishuSettingsSection } from "./settings/DesktopFeishuSettingsSection.tsx";
import { DesktopMcpSettingsSection } from "./settings/DesktopMcpSettingsSection.tsx";
import { DesktopModelsSettingsSection } from "./settings/DesktopModelsSettingsSection.tsx";
import { DeviceOperationalControls } from "./settings/DeviceOperationalControls.tsx";
import { StatusBadge, StatusDot, toneToTextClass } from "./StatusPill.tsx";

export interface ManageLogState {
  running: boolean;
  title: string;
  lines: string[];
  summary: ProvisionSummaryView | null;
}

export interface DeviceOpProgress {
  kind: "upgrade" | "mobile_export";
  status: "running" | "ok" | "err";
  title: string;
  logs: string[];
  summary?: ProvisionSummaryView | null;
  error?: ClassifiedMigrationError | null;
}

export interface SettingsCanvasProps {
  section: SettingsSection;
  onSelectSection: (section: SettingsSection) => void;
  onClose: () => void;
  desktopInfo: DesktopInfo | null;
  envInfo: DesktopEnvironmentInfo | null;
  profiles: HubProfileView[];
  sources: WorkspaceSourceSnapshot[];
  activeProfileId?: string | null;
  refreshing: boolean;
  onRefreshAll: () => void;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  closeToTray: boolean;
  onToggleCloseToTray: (enabled: boolean) => void;
  quickBarShortcut: string;
  onSaveShortcut: (shortcut: string) => Promise<void>;
  appPreferences: DesktopAppPreferencesView;
  onUpdateAppPreferences: (input: UpdateAppPreferencesInput) => Promise<void>;
  onTestWebhook: (args: { webhookUrl: string; publicBaseUrl?: string }) => Promise<void>;
  onShowFeedback: (text: string, tone: StatusTone) => void;
  manageLog: ManageLogState | null;
  onDismissManageLog: () => void;
  deviceOps: ReadonlyMap<string, DeviceOpProgress>;
  onDismissDeviceOp: (profileId: string) => void;
  inFlightUpgrades: ReadonlySet<string>;
  inFlightKeepalive: ReadonlySet<string>;
  inFlightMobileExport: ReadonlySet<string>;
  busyProfileId: string | null;
  onOpenAddDevice: (preset?: { tab?: "local" | "wsl" | "ssh" | "manual"; distro?: string }) => void;
  onEditProfile: (profile: HubProfileView) => void;
  onJoinProfile: (profileId: string) => void;
  onLeaveProfile: (profileId: string) => void;
  onUpgradeProfile: (profileId: string) => void;
  onRebindProfile: (profileId: string) => Promise<void>;
  onDeleteProfile: (profileId: string) => Promise<void>;
  onOpenWorkbench: (profile: HubProfileView, mode: "local" | "aggregated") => void;
  onReconnectProfile: (profileId: string) => void;
  onToggleMobileExport: (source: WorkspaceSourceSnapshot, nextEnabled: boolean) => void;
  onConfigureMobileExport: (source: WorkspaceSourceSnapshot) => void;
  onToggleWslKeepalive: (profileId: string, enabled: boolean) => void;
  onAddProjectForDevice?: (profileId: string) => void;
  onOpenProjectSettings?: (source: WorkspaceSourceSnapshot, projectId: string) => void;
  checkingUpdate: boolean;
  updateResult: DesktopUpdateCheckResult | null;
  onCheckUpdate: () => void;
  onOpenExternalUrl: (url: string) => void;
}

function ProfileKindIcon({ kind }: { kind: string }) {
  if (kind === "local_wsl") return <Terminal aria-hidden="true" className="size-4 text-muted-foreground" />;
  if (kind === "remote_ssh") return <Server aria-hidden="true" className="size-4 text-muted-foreground" />;
  if (kind === "local_mac" || kind === "local_windows") return <Laptop aria-hidden="true" className="size-4 text-muted-foreground" />;
  return <Globe aria-hidden="true" className="size-4 text-muted-foreground" />;
}

function DeviceInlineOpLog({
  profileId,
  op,
  onDismiss,
}: {
  profileId: string;
  op: DeviceOpProgress;
  onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(op.status !== "ok");

  useEffect(() => {
    if (op.status === "running" || op.status === "err") {
      setExpanded(true);
    }
  }, [op.status]);

  return (
    <div
      data-testid={`device-inline-op-${profileId}`}
      className="space-y-2 border-t border-border/70 bg-[var(--surface-sunken)]/45 px-4 py-3"
    >
      {op.status === "ok" && op.summary && (
        <Alert variant={op.summary.warning ? "warning" : "success"}>
          <AlertTitle className="text-xs">{op.summary.title}</AlertTitle>
          <AlertDescription className="text-xs">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {op.summary.items.map((it) => (
                <span key={it.label}>
                  <span className="text-muted-foreground">{it.label}：</span>
                  <span className={cn("text-foreground", it.mono && "font-mono text-[11px]")}>
                    {it.value}
                  </span>
                </span>
              ))}
            </div>
            {op.summary.warning && <span>{op.summary.warning}</span>}
          </AlertDescription>
          <AlertAction>
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={onDismiss}>
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}

      {op.status === "err" && op.error && (
        <Alert variant="error">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle className="text-xs">{op.error.headline}</AlertTitle>
          <AlertDescription className="text-xs">{op.error.hint}</AlertDescription>
          <AlertAction>
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={onDismiss}>
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}

      {(op.status === "running" || op.logs.length > 0) && (
        <div className="overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)]">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              {expanded ? (
                <ChevronDown aria-hidden="true" className="size-3.5" />
              ) : (
                <ChevronRight aria-hidden="true" className="size-3.5" />
              )}
              <span>{op.status === "running" ? op.title : "操作日志"}</span>
              <span className="tabular-nums opacity-70">({op.logs.length} 行)</span>
            </span>
            <span>{expanded ? "收起" : "展开"}</span>
          </button>
          {expanded && (
            <pre className="max-h-44 overflow-auto border-t border-border/70 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words">
              {op.logs.length > 0 ? op.logs.join("\n") : "等待输出实时进度日志…"}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

const NAV_ITEMS: Array<{ id: SettingsSection; label: string; icon: typeof Server }> = [
  { id: "general", label: "通用", icon: SlidersHorizontal },
  { id: "connections", label: "设备", icon: Server },
  { id: "channels", label: "消息渠道", icon: MessageCircle },
  { id: "models", label: "CLI 与模型", icon: Cpu },
  { id: "mcp", label: "MCP", icon: Plug },
  { id: "projects", label: "项目", icon: FolderGit2 },
];

export function SettingsCanvas({
  section,
  onSelectSection,
  onClose,
  desktopInfo,
  envInfo,
  profiles,
  sources,
  activeProfileId,
  refreshing,
  onRefreshAll,
  themeMode,
  onSetThemeMode,
  closeToTray,
  onToggleCloseToTray,
  quickBarShortcut,
  onSaveShortcut,
  appPreferences,
  onUpdateAppPreferences,
  onTestWebhook,
  onShowFeedback,
  manageLog,
  onDismissManageLog,
  deviceOps,
  onDismissDeviceOp,
  inFlightUpgrades,
  inFlightKeepalive,
  inFlightMobileExport,
  busyProfileId,
  onOpenAddDevice,
  onEditProfile,
  onJoinProfile,
  onLeaveProfile,
  onUpgradeProfile,
  onRebindProfile,
  onDeleteProfile,
  onOpenWorkbench,
  onReconnectProfile,
  onToggleMobileExport,
  onConfigureMobileExport,
  onToggleWslKeepalive,
  onAddProjectForDevice,
  onOpenProjectSettings,
  checkingUpdate,
  updateResult,
  onCheckUpdate,
  onOpenExternalUrl,
}: SettingsCanvasProps) {
  const [shortcutDraft, setShortcutDraft] = useState(quickBarShortcut);
  const [savingShortcut, setSavingShortcut] = useState(false);
  const [savingLanguage, setSavingLanguage] = useState(false);
  const [savingDefaultGeneralDevice, setSavingDefaultGeneralDevice] = useState(false);
  const [webhookEnabledDraft, setWebhookEnabledDraft] = useState(appPreferences.webhookEnabled);
  const [webhookUrlDraft, setWebhookUrlDraft] = useState(appPreferences.webhookUrl);
  const [publicBaseUrlDraft, setPublicBaseUrlDraft] = useState(appPreferences.publicBaseUrl);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [rebindTarget, setRebindTarget] = useState<HubProfileView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HubProfileView | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [logExpanded, setLogExpanded] = useState(true);
  const [expandedProfileIds, setExpandedProfileIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    const preferred =
      (activeProfileId && sources.some((s) => s.profileId === activeProfileId)
        ? activeProfileId
        : null) ?? sources[0]?.profileId;
    if (preferred) initial.add(preferred);
    return initial;
  });

  // If no row was expanded yet when sources hydrate, auto-expand the active or first joined device.
  useEffect(() => {
    if (sources.length === 0) return;
    setExpandedProfileIds((prev) => {
      if (prev.size > 0) return prev;
      const preferred =
        (activeProfileId && sources.some((s) => s.profileId === activeProfileId)
          ? activeProfileId
          : null) ?? sources[0]?.profileId;
      return preferred ? new Set([preferred]) : prev;
    });
  }, [activeProfileId, sources]);

  const toggleExpandProfile = (profileId: string) => {
    setExpandedProfileIds((prev) => {
      const next = new Set(prev);
      if (next.has(profileId)) next.delete(profileId);
      else next.add(profileId);
      return next;
    });
  };

  useEffect(() => {
    setShortcutDraft(quickBarShortcut);
  }, [quickBarShortcut]);

  useEffect(() => {
    setWebhookEnabledDraft(appPreferences.webhookEnabled);
    setWebhookUrlDraft(appPreferences.webhookUrl);
    setPublicBaseUrlDraft(appPreferences.publicBaseUrl);
  }, [appPreferences.webhookEnabled, appPreferences.webhookUrl, appPreferences.publicBaseUrl]);

  useEffect(() => {
    if (manageLog?.running) {
      setLogExpanded(true);
    }
  }, [manageLog?.running]);

  // Dismiss in-canvas Settings on Escape unless a nested modal/menu is open
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (rebindTarget || deleteTarget) return;
      if (
        document.querySelector(
          '[data-slot="dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="menu-popup"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, rebindTarget, deleteTarget]);

  const undiscoveredWsl = getUndiscoveredWslDistros(envInfo, profiles);
  const sourceByProfileId = new Map(sources.map((s) => [s.profileId, s]));
  const onlineCount = sources.filter((s) => s.status === "online" && !s.stale).length;

  const handleSaveShortcut = async () => {
    const clean = shortcutDraft.trim();
    if (!clean || savingShortcut) return;
    setSavingShortcut(true);
    try {
      await onSaveShortcut(clean);
    } finally {
      setSavingShortcut(false);
    }
  };

  const handleChangeOutputLanguage = async (next: "auto" | "zh-CN" | "en") => {
    if (savingLanguage) return;
    setSavingLanguage(true);
    try {
      await onUpdateAppPreferences({ outputLanguage: next });
    } finally {
      setSavingLanguage(false);
    }
  };

  const handleChangeDefaultGeneralDevice = async (nextValue: string) => {
    if (savingDefaultGeneralDevice) return;
    setSavingDefaultGeneralDevice(true);
    try {
      await onUpdateAppPreferences({
        defaultGeneralProfileId: nextValue === "__auto__" ? null : nextValue,
      });
    } finally {
      setSavingDefaultGeneralDevice(false);
    }
  };

  const defaultGeneralDeviceOptions = (() => {
    const eligibleSources = sources.filter(
      (s) =>
        sourceSupportsGeneralWorkspace(s) ||
        ((s.status !== "online" || s.stale) && s.projects.length === 0),
    );
    const localHostSource = eligibleSources.find((s) => isLocalHostProfileKind(s.kind));
    const opts: Array<{ value: string; label: string }> = [
      {
        value: "__auto__",
        label: localHostSource ? `自动（优先 ${localHostSource.name}）` : "自动（优先本机）",
      },
    ];
    for (const s of eligibleSources) {
      const online = s.status === "online" && !s.stale;
      opts.push({
        value: s.profileId,
        label: online ? s.name : `${s.name}（离线）`,
      });
    }
    const savedId = appPreferences.defaultGeneralProfileId?.trim();
    if (savedId && !opts.some((o) => o.value === savedId)) {
      const savedProfile = profiles.find((p) => p.id === savedId);
      if (savedProfile) {
        const matchedSource = sources.find((s) => s.profileId === savedId);
        const suffix = matchedSource ? "（不支持通用对话）" : "（未加入）";
        opts.push({
          value: savedProfile.id,
          label: `${savedProfile.name}${suffix}`,
        });
      }
    }
    return opts;
  })();

  const defaultGeneralDeviceValue = (() => {
    const savedId = appPreferences.defaultGeneralProfileId?.trim();
    if (savedId && defaultGeneralDeviceOptions.some((o) => o.value === savedId)) {
      return savedId;
    }
    return "__auto__";
  })();

  const webhookDirty =
    webhookEnabledDraft !== appPreferences.webhookEnabled ||
    webhookUrlDraft.trim() !== appPreferences.webhookUrl ||
    publicBaseUrlDraft.trim().replace(/\/+$/, "") !== appPreferences.publicBaseUrl;

  const handleSaveWebhook = async () => {
    if (savingWebhook) return;
    setSavingWebhook(true);
    try {
      await onUpdateAppPreferences({
        webhookEnabled: webhookEnabledDraft,
        webhookUrl: webhookUrlDraft.trim(),
        publicBaseUrl: publicBaseUrlDraft.trim(),
      });
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleTestWebhook = async () => {
    if (!webhookUrlDraft.trim() || testingWebhook) return;
    setTestingWebhook(true);
    try {
      await onTestWebhook({
        webhookUrl: webhookUrlDraft.trim(),
        publicBaseUrl: publicBaseUrlDraft.trim() || undefined,
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleConfirmRebind = async () => {
    if (!rebindTarget || confirmBusy) return;
    setConfirmBusy(true);
    try {
      await onRebindProfile(rebindTarget.id);
      setRebindTarget(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || confirmBusy) return;
    setConfirmBusy(true);
    try {
      await onDeleteProfile(deleteTarget.id);
      setDeleteTarget(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全局设置"
      data-testid="settings-canvas"
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-[var(--surface-paper)] text-foreground"
    >
      {/* 48px Header matching SettingsDialogLayout.tsx */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-[var(--surface-paper)] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            size="xs"
            variant="ghost"
            data-testid="settings-back-btn"
            onClick={onClose}
            className="-ms-1 gap-1.5 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            <span>返回工作区</span>
          </Button>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
          <h1 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <Settings aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">全局设置</span>
          </h1>
        </div>

        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="关闭设置"
          title="关闭设置 (Esc)"
          data-testid="settings-close-btn"
          className="text-muted-foreground hover:text-foreground"
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      </header>

      {/* Split Layout: 200px left nav + right content */}
      <div className="flex min-h-0 flex-1 flex-row overflow-hidden">
        <nav
          aria-label="设置分类"
          data-testid="settings-nav"
          className="w-[200px] shrink-0 overflow-y-auto border-r border-border bg-[var(--surface-navigator)]/70 px-2.5 py-4"
        >
          <div className="flex flex-col gap-0.5">
            {NAV_ITEMS.map((item) => {
              const active = item.id === section;
              const ItemIcon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`settings-nav-${item.id}`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onSelectSection(item.id)}
                  className={cn(
                    "relative flex w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-brand-soft font-semibold text-brand before:absolute before:inset-y-1.5 before:start-0 before:w-[2.5px] before:rounded-full before:bg-brand"
                      : "font-medium text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <ItemIcon
                    aria-hidden="true"
                    className={cn("size-4 shrink-0", active && "text-brand")}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-paper)]">
          <ScrollArea className="min-h-0 flex-1">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-6 py-6 lg:px-8">
              {/* ================================================================
               * SECTION: 设备 (Device Connections, Service Ops & Security Boundary)
               * ================================================================ */}
              {section === "connections" && (
                <div data-testid="settings-section-connections" className="space-y-5">
                  <div className="flex items-start justify-between gap-4 border-b border-border/70 pb-3.5">
                    <div>
                      <div className="flex items-center gap-2.5">
                        <h2 className="text-base font-semibold tracking-tight text-foreground">
                          设备
                        </h2>
                        {sources.length > 0 && (
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {onlineCount}/{sources.length} 台在线
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        统一管理本机 WSL2、远程 SSH 主机与已有服务的运行状态、直连、升级重启、手机共享与终端安全。
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        title="刷新全部设备"
                        aria-label="刷新全部设备"
                        disabled={refreshing}
                        data-testid="settings-refresh-devices-btn"
                        onClick={onRefreshAll}
                      >
                        <RefreshCw
                          aria-hidden="true"
                          className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
                        />
                      </Button>
                      <Button
                        size="sm"
                        variant="default"
                        data-testid="settings-add-device-btn"
                        onClick={() => onOpenAddDevice()}
                      >
                        <Plus aria-hidden="true" className="size-3.5" />
                        <span>添加设备</span>
                      </Button>
                    </div>
                  </div>

                  {/* ONE quiet native Windows discovery suggestion when on Windows without a local_windows profile */}
                  {envInfo?.platform === "windows" &&
                    !profiles.some((p) => p.kind === "local_windows") && (
                      <div
                        data-testid="settings-windows-local-discovery-row"
                        className="flex items-center justify-between gap-3 rounded-lg border border-border bg-[var(--surface-sunken)]/60 px-3.5 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5 text-xs">
                          <Laptop aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                          <span className="truncate text-foreground">
                            可接入本机 Windows 原生环境（默认端口 {envInfo.defaultLocalPort ?? 4319}，管理 C:\ / D:\ 仓库与本机 Agent）
                          </span>
                        </div>
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="settings-windows-local-quick-setup-btn"
                          onClick={() => onOpenAddDevice({ tab: "local" })}
                        >
                          一键接入
                        </Button>
                      </div>
                    )}

                  {/* ONE quiet WSL discovery suggestion ONLY when Windows detects unsaved distro(s) */}
                  {undiscoveredWsl.length > 0 && (
                    <div
                      data-testid="settings-wsl-discovery-row"
                      className="flex items-center justify-between gap-3 rounded-lg border border-border bg-[var(--surface-sunken)]/60 px-3.5 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5 text-xs">
                        <Terminal aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                        <span className="truncate text-foreground">
                          发现本机 WSL2（{undiscoveredWsl.join("、")}）
                        </span>
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="settings-wsl-quick-setup-btn"
                        onClick={() =>
                          onOpenAddDevice({ tab: "wsl", distro: undiscoveredWsl[0] })
                        }
                      >
                        一键接入 / 迁移
                      </Button>
                    </div>
                  )}

                  {/* Live migration/upgrade log panel ONLY when running or recent run has output */}
                  {manageLog && (
                    <div data-testid="settings-live-log-panel" className="space-y-2">
                      {manageLog.summary && (
                        <Alert variant={manageLog.summary.warning ? "warning" : "success"}>
                          <AlertTitle className="text-xs">{manageLog.summary.title}</AlertTitle>
                          <AlertDescription className="text-xs">
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                              {manageLog.summary.items.map((it) => (
                                <span key={it.label}>
                                  <span className="text-muted-foreground">{it.label}：</span>
                                  <span className={cn("text-foreground", it.mono && "font-mono text-[11px]")}>
                                    {it.value}
                                  </span>
                                </span>
                              ))}
                            </div>
                            {manageLog.summary.warning && <span>{manageLog.summary.warning}</span>}
                          </AlertDescription>
                          <AlertAction>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label="关闭日志面板"
                              onClick={onDismissManageLog}
                            >
                              <X aria-hidden="true" className="size-3.5" />
                            </Button>
                          </AlertAction>
                        </Alert>
                      )}

                      {(manageLog.running || manageLog.lines.length > 0) && (
                        <div className="overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)]">
                          <div className="flex items-center justify-between px-3 py-1.5">
                            <button
                              type="button"
                              onClick={() => setLogExpanded((v) => !v)}
                              className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                            >
                              {logExpanded ? (
                                <ChevronDown aria-hidden="true" className="size-3.5" />
                              ) : (
                                <ChevronRight aria-hidden="true" className="size-3.5" />
                              )}
                              <span>{manageLog.title}</span>
                              <span className="tabular-nums opacity-70">
                                ({manageLog.lines.length} 行)
                              </span>
                            </button>
                            {!manageLog.running && (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="清除日志"
                                onClick={onDismissManageLog}
                              >
                                <X aria-hidden="true" className="size-3.5" />
                              </Button>
                            )}
                          </div>
                          {logExpanded && (
                            <pre className="max-h-48 overflow-auto border-t border-border/70 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words">
                              {manageLog.lines.length > 0
                                ? manageLog.lines.join("\n")
                                : "等待输出实时日志…"}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Saved devices: distinct breathing cards + clean layered details */}
                  {profiles.length === 0 ? (
                    <Empty className="rounded-xl border border-dashed border-border py-12">
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <Server aria-hidden="true" />
                        </EmptyMedia>
                        <EmptyTitle>尚未保存任何设备</EmptyTitle>
                        <EmptyDescription>
                          点击右上角「添加设备」连接本机 WSL2、远程 SSH 主机或已有服务。
                        </EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent>
                        <Button size="sm" variant="default" onClick={() => onOpenAddDevice()}>
                          <Plus aria-hidden="true" className="size-3.5" />
                          <span>添加设备</span>
                        </Button>
                      </EmptyContent>
                    </Empty>
                  ) : (
                    <div
                      data-testid="settings-profile-list"
                      className="space-y-3"
                    >
                      {profiles.map((profile) => {
                        const badge = profileStatusBadgeMeta(profile);
                        const primaryAction = getProfilePrimaryAction(profile);
                        const subtitle = getProfileSubtitle(profile);
                        const isLocalBundled =
                          profile.kind === "local_windows" || profile.kind === "local_mac";
                        const isWsl = profile.kind === "local_wsl";
                        const isUpgrading = inFlightUpgrades.has(profile.id);
                        const isBusy = busyProfileId === profile.id || isUpgrading;
                        const matchedSource = sourceByProfileId.get(profile.id) ?? null;
                        const isJoinedOnline = Boolean(
                          matchedSource && matchedSource.status === "online" && !matchedSource.stale,
                        );
                        const isExpanded = Boolean(matchedSource && expandedProfileIds.has(profile.id));
                        const canConfigureMobileExport = Boolean(
                          matchedSource &&
                            profile.includeInWorkspace &&
                            profile.connectionStatus !== "identity_mismatch" &&
                            profile.connectionStatus !== "upgrade_required" &&
                            matchedSource.mobileExportStatus?.state !== "unsupported",
                        );
                        const op = deviceOps.get(profile.id);

                        const localMeta = matchedSource
                          ? localServiceMeta(matchedSource.localServiceStatus, matchedSource)
                          : null;
                        const directMeta = matchedSource
                          ? directStatusMeta(matchedSource.directStatus, matchedSource)
                          : null;
                        const exportMeta = matchedSource
                          ? mobileExportMeta(matchedSource.mobileExportStatus)
                          : null;
                        const kaMeta = matchedSource
                          ? keepaliveMeta(matchedSource.keepaliveStatus, matchedSource)
                          : null;
                        const isExportBusy = inFlightMobileExport.has(profile.id);
                        const isKeepaliveBusy = inFlightKeepalive.has(profile.id);
                        const hubVersion =
                          matchedSource?.localServiceStatus?.version ||
                          matchedSource?.hubVersion ||
                          null;
                        const pid =
                          typeof matchedSource?.localServiceStatus?.pid === "number"
                            ? matchedSource.localServiceStatus.pid
                            : null;

                        return (
                          <div
                            key={profile.id}
                            data-testid={`profile-row-${profile.id}`}
                            className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] transition-colors"
                          >
                            {/* Card Summary Header */}
                            <div className="flex items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-accent/30">
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                {matchedSource ? (
                                  <button
                                    type="button"
                                    aria-label={isExpanded ? `收起 ${profile.name} 运行详情` : `展开 ${profile.name} 运行详情`}
                                    aria-expanded={isExpanded}
                                    data-testid={`profile-expand-${profile.id}`}
                                    onClick={() => toggleExpandProfile(profile.id)}
                                    className="-ml-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                  >
                                    {isExpanded ? (
                                      <ChevronDown aria-hidden="true" className="size-3.5" />
                                    ) : (
                                      <ChevronRight aria-hidden="true" className="size-3.5" />
                                    )}
                                  </button>
                                ) : (
                                  <span className="-ml-1 inline-block size-6 shrink-0" aria-hidden="true" />
                                )}

                                <div className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/80 bg-[var(--surface-sunken)]">
                                  <ProfileKindIcon kind={profile.kind} />
                                </div>

                                <div
                                  className={cn("min-w-0 flex-1", matchedSource && "cursor-pointer")}
                                  onClick={() => {
                                    if (matchedSource) toggleExpandProfile(profile.id);
                                  }}
                                >
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-semibold text-foreground">
                                      {profile.name}
                                    </span>
                                    <StatusBadge
                                      tone={badge.tone}
                                      data-testid={`profile-status-badge-${profile.id}`}
                                    >
                                      {badge.label}
                                    </StatusBadge>
                                    {hubVersion && (
                                      <span
                                        data-testid={`profile-version-${profile.id}`}
                                        className="font-mono text-xs text-muted-foreground"
                                      >
                                        v{hubVersion}
                                      </span>
                                    )}
                                    {isLocalBundled && (
                                      <span
                                        data-testid={`profile-bundled-badge-${profile.id}`}
                                        className="hidden text-xs text-muted-foreground sm:inline"
                                      >
                                        · 随桌面端同步
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                    <span className="truncate" title={subtitle}>
                                      {subtitle}
                                    </span>
                                    {exportMeta?.enabled && (
                                      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-sunken)] px-1.5 py-0.5 text-xs text-foreground/80">
                                        <StatusDot tone={exportMeta.tone} />
                                        <span>手机共享</span>
                                      </span>
                                    )}
                                    {isWsl && kaMeta?.enabled && (
                                      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-sunken)] px-1.5 py-0.5 text-xs text-foreground/80">
                                        <StatusDot tone={kaMeta.tone} />
                                        <span>登录保活</span>
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {/* AT MOST ONE smart contextual action button + coss overflow Menu */}
                              <div className="flex shrink-0 items-center gap-1.5">
                                {primaryAction === "upgrade" && (
                                  <Button
                                    size="sm"
                                    variant="default"
                                    loading={isUpgrading}
                                    disabled={isBusy}
                                    data-testid={`profile-action-${profile.id}`}
                                    data-action="upgrade"
                                    onClick={() => onUpgradeProfile(profile.id)}
                                  >
                                    一键升级
                                  </Button>
                                )}

                                {primaryAction === "rebind" && (
                                  <Button
                                    size="sm"
                                    variant="destructive-outline"
                                    disabled={isBusy}
                                    data-testid={`profile-action-${profile.id}`}
                                    data-action="rebind"
                                    onClick={() => setRebindTarget(profile)}
                                  >
                                    重新绑定
                                  </Button>
                                )}

                                {primaryAction === "join" && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    loading={busyProfileId === profile.id}
                                    disabled={isBusy}
                                    data-testid={`profile-action-${profile.id}`}
                                    data-action="join"
                                    onClick={() => onJoinProfile(profile.id)}
                                  >
                                    加入工作空间
                                  </Button>
                                )}

                                {primaryAction === "open" && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={isBusy}
                                    data-testid={`profile-action-${profile.id}`}
                                    data-action="open"
                                    onClick={() => onOpenWorkbench(profile, "local")}
                                  >
                                    <span>打开</span>
                                    <ArrowUpRight aria-hidden="true" className="size-3.5" />
                                  </Button>
                                )}

                                {primaryAction === "reconnect" && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={isBusy}
                                    data-testid={`profile-action-${profile.id}`}
                                    data-action="reconnect"
                                    onClick={() => onReconnectProfile(profile.id)}
                                  >
                                    重新连接
                                  </Button>
                                )}

                                <Menu>
                                  <MenuTrigger
                                    render={
                                      <Button
                                        size="icon-sm"
                                        variant="ghost"
                                        aria-label={`${profile.name} 更多操作`}
                                        data-testid={`profile-more-${profile.id}`}
                                      />
                                    }
                                  >
                                    <MoreHorizontal aria-hidden="true" className="size-4" />
                                  </MenuTrigger>
                                  <MenuPopup align="end">
                                    {matchedSource && (
                                      <MenuItem onClick={() => onReconnectProfile(profile.id)}>
                                        <RefreshCw aria-hidden="true" className="size-3.5" />
                                        <span>刷新状态</span>
                                      </MenuItem>
                                    )}
                                    {profile.kind !== "manual_url" && primaryAction !== "upgrade" && (
                                      <MenuItem
                                        disabled={isBusy}
                                        data-testid={`profile-menu-upgrade-${profile.id}`}
                                        onClick={() => onUpgradeProfile(profile.id)}
                                      >
                                        <ArrowUpCircle aria-hidden="true" className="size-3.5" />
                                        <span>{isLocalBundled ? "检查/修复本机服务" : "升级服务"}</span>
                                      </MenuItem>
                                    )}
                                    {canConfigureMobileExport && matchedSource && (
                                      <MenuItem
                                        onClick={() => onConfigureMobileExport(matchedSource)}
                                      >
                                        <Smartphone aria-hidden="true" className="size-3.5" />
                                        <span>配置手机共享</span>
                                      </MenuItem>
                                    )}
                                    <MenuItem onClick={() => onEditProfile(profile)}>
                                      <Pencil aria-hidden="true" className="size-3.5" />
                                      <span>编辑</span>
                                    </MenuItem>
                                    {profile.includeInWorkspace && (
                                      <MenuItem onClick={() => onLeaveProfile(profile.id)}>
                                        <LogOut aria-hidden="true" className="size-3.5" />
                                        <span>移出工作空间</span>
                                      </MenuItem>
                                    )}
                                    <MenuSeparator />
                                    <MenuItem
                                      variant="destructive"
                                      onClick={() => setDeleteTarget(profile)}
                                    >
                                      <Trash2 aria-hidden="true" className="size-3.5" />
                                      <span>删除</span>
                                    </MenuItem>
                                  </MenuPopup>
                                </Menu>
                              </div>
                            </div>

                            {/* Contextual Alert Strip ONLY for actionable error/upgrade states */}
                            {matchedSource && matchedSource.status === "identity_mismatch" && (
                              <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-[var(--status-danger-soft)] px-4 py-2.5 text-xs text-[var(--status-danger-text)]">
                                <span>
                                  身份变更：已绑定 {shortId(matchedSource.runtimeId)}，当前探测到{" "}
                                  {shortId(matchedSource.observedRuntimeId) || "未知"}，已阻断访问。
                                </span>
                                <Button
                                  size="xs"
                                  variant="destructive-outline"
                                  onClick={() => setRebindTarget(profile)}
                                >
                                  重新绑定
                                </Button>
                              </div>
                            )}

                            {matchedSource && matchedSource.status === "auth_required" && (
                              <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-[var(--status-warning-soft)] px-4 py-2.5 text-xs text-[var(--status-warning-text)]">
                                <span>{matchedSource.error || "该设备需要访问密码认证，请点击编辑更新密码。"}</span>
                                <Button size="xs" variant="outline" onClick={() => onEditProfile(profile)}>
                                  编辑密码
                                </Button>
                              </div>
                            )}

                            {/* Inline Per-Device Live Operation Progress / Result */}
                            {op && (
                              <DeviceInlineOpLog
                                profileId={profile.id}
                                op={op}
                                onDismiss={() => onDismissDeviceOp(profile.id)}
                              />
                            )}

                            {/* Collapsible Layered Detail Drawer (No 1-4 numbering, no N/A filler) */}
                            {matchedSource && isExpanded && localMeta && directMeta && exportMeta && kaMeta && (
                              <div
                                data-testid={`device-status-grid-${profile.id}`}
                                className="space-y-3 border-t border-border/70 bg-[var(--surface-sunken)]/30 px-4 py-4"
                              >
                                {/* Layer 1: Compact Runtime & Connection Summary Strip */}
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-0.5 text-xs">
                                  <span
                                    className={cn(
                                      "inline-flex items-center gap-1.5 font-medium",
                                      toneToTextClass(localMeta.tone),
                                    )}
                                  >
                                    <StatusDot tone={localMeta.tone} />
                                    <span>{localMeta.label}</span>
                                  </span>
                                  <span
                                    className={cn(
                                      "inline-flex items-center gap-1.5 font-medium",
                                      toneToTextClass(directMeta.tone),
                                    )}
                                  >
                                    <StatusDot tone={directMeta.tone} />
                                    <span>{directMeta.label}</span>
                                  </span>
                                  {pid && (
                                    <span className="font-mono text-muted-foreground">
                                      PID {pid}
                                    </span>
                                  )}
                                  {matchedSource.runtimeId && (
                                    <span
                                      className="font-mono text-muted-foreground"
                                      title={`runtimeId: ${matchedSource.runtimeId}`}
                                    >
                                      ID {shortId(matchedSource.runtimeId)}
                                    </span>
                                  )}
                                  {directMeta.detail && (
                                    <span className="text-muted-foreground">
                                      {directMeta.detail}
                                    </span>
                                  )}
                                </div>

                                {/* Layer 2: Applicable Capability Rows (Mobile Share + WSL Keepalive only for WSL) */}
                                <div className="overflow-hidden rounded-lg border border-border/70 bg-[var(--surface-paper)] divide-y divide-border/60">
                                  {/* 共享到手机入口 */}
                                  <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                                      <Smartphone
                                        aria-hidden="true"
                                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                                      />
                                      <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-2">
                                          <span className="text-xs font-medium text-foreground">
                                            共享到手机入口
                                          </span>
                                          <span
                                            className={cn(
                                              "inline-flex items-center gap-1 text-xs",
                                              toneToTextClass(exportMeta.tone),
                                            )}
                                          >
                                            <StatusDot tone={exportMeta.tone} />
                                            <span>{exportMeta.label}</span>
                                          </span>
                                        </div>
                                        <p
                                          className="mt-0.5 truncate text-xs text-muted-foreground"
                                          title={exportMeta.detail}
                                        >
                                          {exportMeta.detail}
                                        </p>
                                      </div>
                                    </div>

                                    <div className="flex shrink-0 items-center gap-2">
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        disabled={isExportBusy || !canConfigureMobileExport}
                                        data-testid={`device-export-config-btn-${profile.id}`}
                                        className="text-muted-foreground hover:text-foreground"
                                        onClick={() => onConfigureMobileExport(matchedSource)}
                                      >
                                        <SlidersHorizontal aria-hidden="true" className="size-3" />
                                        <span>配置…</span>
                                      </Button>
                                      <Switch
                                        size="sm"
                                        checked={exportMeta.enabled}
                                        disabled={isExportBusy || !canConfigureMobileExport}
                                        aria-label={`切换 ${profile.name} 共享到手机入口`}
                                        data-testid={`device-export-switch-${profile.id}`}
                                        onCheckedChange={(checked) =>
                                          onToggleMobileExport(matchedSource, checked)
                                        }
                                      />
                                    </div>
                                  </div>

                                  {/* WSL 登录后保持在线 — ONLY rendered for WSL devices */}
                                  {isWsl && (
                                    <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                                        <Terminal
                                          aria-hidden="true"
                                          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                                        />
                                        <div className="min-w-0">
                                          <div className="flex flex-wrap items-center gap-2">
                                            <span className="text-xs font-medium text-foreground">
                                              WSL 登录后保持在线
                                            </span>
                                            <span
                                              className={cn(
                                                "inline-flex items-center gap-1 text-xs",
                                                toneToTextClass(kaMeta.tone),
                                              )}
                                            >
                                              <StatusDot tone={kaMeta.tone} />
                                              <span>{kaMeta.label}</span>
                                            </span>
                                          </div>
                                          <p
                                            className="mt-0.5 truncate text-xs text-muted-foreground"
                                            title={kaMeta.detail}
                                          >
                                            {kaMeta.detail}
                                          </p>
                                        </div>
                                      </div>

                                      <Switch
                                        size="sm"
                                        checked={kaMeta.enabled}
                                        disabled={!kaMeta.supported || isKeepaliveBusy}
                                        aria-label={`为 ${profile.name} 开启 WSL 登录后保持在线`}
                                        data-testid={`device-keepalive-switch-${profile.id}`}
                                        onCheckedChange={(checked) =>
                                          onToggleWslKeepalive(profile.id, checked)
                                        }
                                      />
                                    </div>
                                  )}
                                </div>

                                {/* Layer 3: Terminal Security & Service Maintenance */}
                                {isJoinedOnline && (
                                  <DeviceOperationalControls
                                    source={matchedSource}
                                    onFeedback={onShowFeedback}
                                    onAfterRestart={() => onReconnectProfile(profile.id)}
                                    onUpgrade={
                                      profile.kind !== "manual_url"
                                        ? () => onUpgradeProfile(profile.id)
                                        : undefined
                                    }
                                    upgrading={isUpgrading}
                                  />
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* ================================================================
               * SECTION: 通用 (Appearance, Output Language, Tray & Shortcut)
               * ================================================================ */}
              {section === "general" && (
                <div data-testid="settings-section-general" className="space-y-5">
                  <div className="border-b border-border/70 pb-3.5">
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      通用
                    </h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      调整外观主题、默认输出语言、窗口托盘、系统通知与版本更新。
                    </p>
                  </div>

                  <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                    {/* Appearance Theme */}
                    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <div className="text-sm font-medium text-foreground">外观主题</div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          所有窗口共享 Plum 浅色 / 深色主题设置。
                        </p>
                      </div>
                      <SegmentedControl size="sm" aria-label="外观主题">
                        <SegmentedControlItem
                          data-testid="settings-theme-system"
                          data-checked={themeMode === "system" ? "" : undefined}
                          onClick={() => onSetThemeMode("system")}
                        >
                          跟随系统
                        </SegmentedControlItem>
                        <SegmentedControlItem
                          data-testid="settings-theme-light"
                          data-checked={themeMode === "light" ? "" : undefined}
                          onClick={() => onSetThemeMode("light")}
                        >
                          浅色
                        </SegmentedControlItem>
                        <SegmentedControlItem
                          data-testid="settings-theme-dark"
                          data-checked={themeMode === "dark" ? "" : undefined}
                          onClick={() => onSetThemeMode("dark")}
                        >
                          深色
                        </SegmentedControlItem>
                      </SegmentedControl>
                    </div>

                    {/* Global Default Output Language */}
                    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex items-start gap-2.5">
                        <Globe aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        <div>
                          <div className="text-sm font-medium text-foreground">默认输出语言</div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            应用级偏好，修改后自动同步至所有在线设备。
                          </p>
                        </div>
                      </div>
                      <div className="w-full shrink-0 sm:w-48">
                        <SimpleSelect
                          id="desktop-output-language"
                          data-testid="settings-output-language-select"
                          size="sm"
                          disabled={savingLanguage}
                          value={appPreferences.outputLanguage || "auto"}
                          onValueChange={(v) => {
                            if (v === "auto" || v === "zh-CN" || v === "en") {
                              void handleChangeOutputLanguage(v);
                            }
                          }}
                          options={[
                            { value: "zh-CN", label: "简体中文" },
                            { value: "en", label: "English" },
                            { value: "auto", label: "跟随用户输入" },
                          ]}
                        />
                      </div>
                    </div>

                    {/* Default General Conversation Execution Device */}
                    {sources.length > 0 && (
                      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex items-start gap-2.5">
                          <MessageSquare aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                          <div>
                            <div className="text-sm font-medium text-foreground">默认通用对话设备</div>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              新建通用对话与飞书自动入口优先使用此设备，离线时自动回退到其他在线设备。
                            </p>
                          </div>
                        </div>
                        <div className="w-full shrink-0 sm:w-56">
                          <SimpleSelect
                            id="desktop-default-general-device"
                            data-testid="settings-default-general-device-select"
                            size="sm"
                            disabled={savingDefaultGeneralDevice}
                            value={defaultGeneralDeviceValue}
                            onValueChange={(v) => {
                              if (v) void handleChangeDefaultGeneralDevice(v);
                            }}
                            options={defaultGeneralDeviceOptions}
                          />
                        </div>
                      </div>
                    )}

                    {/* Close to Tray */}
                    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                      <div>
                        <div className="text-sm font-medium text-foreground">
                          关闭主窗口最小化到托盘
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          关闭主窗口时保持后台设备监听与系统通知，可从托盘随时恢复。
                        </p>
                      </div>
                      <Switch
                        checked={closeToTray}
                        aria-label="关闭主窗口最小化到托盘"
                        data-testid="settings-close-to-tray-switch"
                        onCheckedChange={onToggleCloseToTray}
                      />
                    </div>

                    {/* Global New Task Shortcut */}
                    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <div className="text-sm font-medium text-foreground">
                          全局新建任务快捷键
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          在任意应用中按下快捷键唤起主窗口并直达新建任务输入框。
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Input
                          size="sm"
                          value={shortcutDraft}
                          onChange={(e) => setShortcutDraft(e.target.value)}
                          placeholder="CommandOrControl+Shift+M"
                          aria-label="全局新建任务快捷键"
                          data-testid="settings-shortcut-input"
                          className="w-52 font-mono"
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          loading={savingShortcut}
                          disabled={!shortcutDraft.trim()}
                          data-testid="settings-shortcut-save-btn"
                          onClick={() => void handleSaveShortcut()}
                        >
                          保存
                        </Button>
                      </div>
                    </div>
                  </div>

                  {/* Notifications & Webhook (unified inside 通用 to match Web GlobalSettingsModal) */}
                  <div
                    data-testid="settings-section-notifications"
                    className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70"
                  >
                    {/* Native OS Notifications */}
                    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                      <div className="flex items-start gap-2.5">
                        <Bell aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        <div>
                          <div className="text-sm font-medium text-foreground">桌面原生系统提醒</div>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            窗口处于后台或最小化到托盘时，通过系统通知提醒待审批、任务完成与异常。
                          </p>
                        </div>
                      </div>
                      <Switch
                        checked={appPreferences.notificationsEnabled}
                        aria-label="桌面原生系统提醒"
                        data-testid="settings-notifications-switch"
                        onCheckedChange={(v) =>
                          void onUpdateAppPreferences({ notificationsEnabled: Boolean(v) })
                        }
                      />
                    </div>

                    {/* App-Level Webhook Push */}
                    <div className="space-y-3 px-4 py-4" data-testid="settings-webhook-section">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-start gap-2.5">
                          <Webhook aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                          <div>
                            <div className="text-sm font-medium text-foreground">Webhook 推送</div>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              配置一次自动同步至所有在线设备（支持飞书 / 钉钉 / 企业微信 / 通用 Webhook）。
                            </p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {webhookEnabledDraft && (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!webhookUrlDraft.trim() || testingWebhook}
                              loading={testingWebhook}
                              data-testid="settings-webhook-test-btn"
                              onClick={() => void handleTestWebhook()}
                            >
                              <Send aria-hidden="true" className="size-3" />
                              <span>测试推送</span>
                            </Button>
                          )}
                          <Switch
                            checked={webhookEnabledDraft}
                            aria-label="启用 Webhook 推送"
                            data-testid="settings-webhook-switch"
                            onCheckedChange={(v) => setWebhookEnabledDraft(Boolean(v))}
                          />
                        </div>
                      </div>

                      {webhookEnabledDraft && (
                        <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor="desktop-webhook-url" className="text-xs text-muted-foreground">
                              Webhook URL
                            </Label>
                            <Input
                              id="desktop-webhook-url"
                              data-testid="settings-webhook-url-input"
                              size="sm"
                              value={webhookUrlDraft}
                              onChange={(e) => setWebhookUrlDraft(e.target.value)}
                              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="desktop-public-base-url" className="text-xs text-muted-foreground">
                              外部访问地址（可选）
                            </Label>
                            <Input
                              id="desktop-public-base-url"
                              data-testid="settings-webhook-public-url-input"
                              size="sm"
                              value={publicBaseUrlDraft}
                              onChange={(e) => setPublicBaseUrlDraft(e.target.value)}
                              placeholder="mangosteen://open 或 http://192.168.1.10:4318"
                              className="font-mono text-xs"
                            />
                          </div>
                        </div>
                      )}

                      {webhookDirty && (
                        <div className="flex justify-end gap-2 pt-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={savingWebhook}
                            onClick={() => {
                              setWebhookEnabledDraft(appPreferences.webhookEnabled);
                              setWebhookUrlDraft(appPreferences.webhookUrl);
                              setPublicBaseUrlDraft(appPreferences.publicBaseUrl);
                            }}
                          >
                            放弃
                          </Button>
                          <Button
                            size="sm"
                            variant="default"
                            loading={savingWebhook}
                            data-testid="settings-webhook-save-btn"
                            onClick={() => void handleSaveWebhook()}
                          >
                            保存并同步
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Version & Update (unified inside 通用 to match Web GlobalSettingsModal) */}
                  <div
                    data-testid="settings-section-about"
                    className="rounded-xl border border-border bg-[var(--surface-paper)] p-5"
                  >
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex items-center gap-3.5">
                        <BrandMark className="size-10 shrink-0" />
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-base font-semibold tracking-tight text-foreground">
                              Mangosteen Desktop
                            </span>
                            <span
                              data-testid="about-version"
                              className="rounded-md bg-[var(--surface-sunken)] px-2 py-0.5 font-mono text-xs text-muted-foreground"
                            >
                              v{desktopInfo?.version || "1.1.1"}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {desktopInfo
                              ? `${desktopInfo.platform} · ${desktopInfo.arch} · 本地桥接端口 ${desktopInfo.bridgePort}`
                              : "跨设备异步编码智能体工作空间"}
                          </p>
                        </div>
                      </div>

                      <Button
                        size="sm"
                        variant="outline"
                        loading={checkingUpdate}
                        data-testid="about-check-update-btn"
                        onClick={onCheckUpdate}
                      >
                        <RefreshCw aria-hidden="true" className="size-3.5" />
                        <span>检查更新</span>
                      </Button>
                    </div>

                    {updateResult && (
                      <div className="mt-4 border-t border-border/70 pt-4">
                        {updateResult.error ? (
                          <Alert variant="warning">
                            <AlertTriangle aria-hidden="true" />
                            <AlertTitle className="text-xs">{updateResult.error}</AlertTitle>
                          </Alert>
                        ) : updateResult.updateAvailable ? (
                          <Alert variant="success">
                            <AlertTitle className="text-xs">
                              发现新版本 v{updateResult.latestVersion}（当前 v
                              {updateResult.currentVersion}）
                            </AlertTitle>
                            {(updateResult.downloadUrl || updateResult.releaseUrl) && (
                              <AlertAction>
                                <Button
                                  size="xs"
                                  variant="default"
                                  onClick={() =>
                                    onOpenExternalUrl(
                                      updateResult.downloadUrl || updateResult.releaseUrl!,
                                    )
                                  }
                                >
                                  <ExternalLink aria-hidden="true" className="size-3" />
                                  <span>前往下载</span>
                                </Button>
                              </AlertAction>
                            )}
                          </Alert>
                        ) : (
                          <Alert variant="info">
                            <AlertTitle className="text-xs">
                              当前桌面端 v{updateResult.currentVersion} 已是最新版本。
                            </AlertTitle>
                          </Alert>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* ================================================================
               * SECTION: 消息渠道 (Desktop-hosted Cross-Device Feishu)
               * ================================================================ */}
              {section === "channels" && (
                <DesktopFeishuSettingsSection
                  sources={sources}
                  onFeedback={onShowFeedback}
                />
              )}

              {/* ================================================================
               * SECTION: CLI 与模型 (Top-level, Device-scoped without workspace switch)
               * ================================================================ */}
              {section === "models" && (
                <DesktopModelsSettingsSection
                  sources={sources}
                  activeProfileId={activeProfileId}
                  onOpenDevices={() => onSelectSection("connections")}
                  onFeedback={onShowFeedback}
                />
              )}

              {/* ================================================================
               * SECTION: MCP (App-level Global MCP Registry + Auto Sync)
               * ================================================================ */}
              {section === "mcp" && (
                <DesktopMcpSettingsSection
                  profiles={profiles}
                  sources={sources}
                  onFeedback={onShowFeedback}
                />
              )}

              {/* ================================================================
               * SECTION: 项目 (Unified Projects Tab matching Web GlobalSettingsModal)
               * ================================================================ */}
              {section === "projects" && (() => {
                const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
                const targetProfileId =
                  (activeProfileId && onlineSources.some((s) => s.profileId === activeProfileId)
                    ? activeProfileId
                    : onlineSources[0]?.profileId) ?? null;
                const allProjects = onlineSources.flatMap((src) =>
                  (src.projects ?? [])
                    .filter((p) => !p.isGeneral && p.id !== "__general__")
                    .map((project) => ({ source: src, project })),
                );
                return (
                  <div data-testid="settings-section-projects" className="space-y-5">
                    <div className="flex items-start justify-between gap-4 border-b border-border/70 pb-3.5">
                      <div>
                        <h2 className="text-base font-semibold tracking-tight text-foreground">项目</h2>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          查看并管理已添加到工作空间的本地项目，快速打开项目级检查与配置。
                        </p>
                      </div>
                      {targetProfileId && onAddProjectForDevice && (
                        <Button
                          size="sm"
                          variant="default"
                          data-testid="settings-add-project-btn"
                          onClick={() => onAddProjectForDevice(targetProfileId)}
                        >
                          <FolderPlus aria-hidden="true" className="size-3.5" />
                          <span>添加本地项目</span>
                        </Button>
                      )}
                    </div>

                    {allProjects.length === 0 ? (
                      <Empty className="rounded-xl border border-dashed border-border bg-[var(--surface-sunken)]/35 py-10">
                        <EmptyHeader>
                          <EmptyMedia variant="icon">
                            <FolderGit2 aria-hidden="true" className="size-4" />
                          </EmptyMedia>
                          <EmptyTitle>尚未添加本地项目</EmptyTitle>
                          <EmptyDescription>
                            添加一个 Git 仓库后，即可为每个任务自动创建独立 Worktree 并开启异步编码。
                          </EmptyDescription>
                        </EmptyHeader>
                        {targetProfileId && onAddProjectForDevice && (
                          <EmptyContent>
                            <Button
                              size="sm"
                              onClick={() => onAddProjectForDevice(targetProfileId)}
                            >
                              <FolderPlus aria-hidden="true" className="size-3.5" />
                              <span>添加本地项目</span>
                            </Button>
                          </EmptyContent>
                        )}
                      </Empty>
                    ) : (
                      <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                        {allProjects.map(({ source, project }) => (
                          <div
                            key={`${source.profileId}:${project.id}`}
                            className="flex items-center justify-between gap-3 px-4 py-3"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <FolderGit2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                                <span className="truncate text-sm font-medium text-foreground">
                                  {project.name}
                                </span>
                                {onlineSources.length > 1 && (
                                  <span className="rounded bg-[var(--surface-sunken)] px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                    {source.name}
                                  </span>
                                )}
                              </div>
                              {project.root && (
                                <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                                  {project.root}
                                </p>
                              )}
                            </div>
                            {onOpenProjectSettings && (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => onOpenProjectSettings(source, project.id)}
                              >
                                项目设置
                              </Button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </ScrollArea>
        </div>
      </div>

      {/* coss AlertDialog: Confirm Rebind Identity */}
      <AlertDialog
        open={Boolean(rebindTarget)}
        onOpenChange={(next) => {
          if (!next && !confirmBusy) setRebindTarget(null);
        }}
      >
        <AlertDialogPopup data-testid="rebind-confirm-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>重新绑定「{rebindTarget?.name}」设备身份？</AlertDialogTitle>
            <AlertDialogDescription>
              已绑定 runtimeId（{shortId(rebindTarget?.runtimeId) || "无"}）与当前探测值（
              {shortId(rebindTarget?.observedRuntimeId) || "未知"}
              ）不一致。仅在确认目标主机已重装或更换服务后继续重新绑定。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" disabled={confirmBusy} />}>
              取消
            </AlertDialogClose>
            <Button
              variant="destructive"
              loading={confirmBusy}
              data-testid="rebind-confirm-submit-btn"
              onClick={() => void handleConfirmRebind()}
            >
              确认重新绑定
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Confirm Delete Profile */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next && !confirmBusy) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup data-testid="delete-profile-confirm-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>删除设备连接「{deleteTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              此操作仅移除桌面端本地保存的连接配置与钥匙串密钥，不会删除远端或 WSL 中的项目与任务数据。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" disabled={confirmBusy} />}>
              取消
            </AlertDialogClose>
            <Button
              variant="destructive"
              loading={confirmBusy}
              data-testid="delete-profile-confirm-btn"
              onClick={() => void handleConfirmDelete()}
            >
              删除连接
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
