import { useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  Globe,
  Laptop,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Badge } from "../../web/components/ui/badge.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../web/components/ui/empty.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../web/components/ui/menu.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { Switch } from "../../web/components/ui/switch.tsx";
import { cn } from "../../web/lib/utils.ts";
import {
  directStatusMeta,
  getProfilePrimaryAction,
  keepaliveMeta,
  localServiceMeta,
  mobileExportMeta,
  profileKindLabel,
  profileStatusBadgeMeta,
  shortId,
  type ClassifiedMigrationError,
  type ProvisionSummaryView,
} from "../logic.ts";
import type { HubProfileView, WorkspaceSourceSnapshot } from "../types.ts";
import type { WorkspaceBannerState } from "./InboxView.tsx";
import { StatusBadge, StatusDot, toneToTextClass } from "./StatusPill.tsx";

export interface DeviceOpProgress {
  kind: "upgrade" | "mobile_export";
  status: "running" | "ok" | "err";
  title: string;
  logs: string[];
  summary?: ProvisionSummaryView | null;
  error?: ClassifiedMigrationError | null;
}

export interface DevicesViewProps {
  sources: WorkspaceSourceSnapshot[];
  unjoinedProfiles: HubProfileView[];
  banner: WorkspaceBannerState | null;
  onDismissBanner: () => void;
  refreshing: boolean;
  inFlightUpgrades: ReadonlySet<string>;
  inFlightKeepalive: ReadonlySet<string>;
  inFlightMobileExport: ReadonlySet<string>;
  deviceOps: ReadonlyMap<string, DeviceOpProgress>;
  onDismissDeviceOp: (profileId: string) => void;
  onRefreshAll: () => void;
  onRefreshDevice: (profileId: string) => void;
  onOpenAddDevice: () => void;
  onOpenWorkbench: (source: WorkspaceSourceSnapshot, mode: "local" | "aggregated") => void;
  onUpgradeDevice: (profileId: string) => void;
  onToggleMobileExport: (source: WorkspaceSourceSnapshot, nextEnabled: boolean) => void;
  onConfigureMobileExport: (source: WorkspaceSourceSnapshot) => void;
  onToggleWslKeepalive: (profileId: string, enabled: boolean) => void;
  onOpenSettingsConnections: () => void;
  onJoinUnjoined: (profileId: string) => void;
}

function DeviceKindIcon({ kind }: { kind: string }) {
  if (kind === "local_wsl") return <Terminal aria-hidden="true" className="size-4 text-muted-foreground" />;
  if (kind === "remote_ssh") return <Server aria-hidden="true" className="size-4 text-muted-foreground" />;
  if (kind === "local_mac") return <Laptop aria-hidden="true" className="size-4 text-muted-foreground" />;
  return <Globe aria-hidden="true" className="size-4 text-muted-foreground" />;
}

function DeviceInlineOpLog({
  op,
  onDismiss,
}: {
  op: DeviceOpProgress;
  onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(op.status !== "ok");

  return (
    <div className="space-y-2 border-t border-border bg-[var(--surface-sunken)]/45 px-4 py-3">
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

export function DevicesView({
  sources,
  unjoinedProfiles,
  banner,
  onDismissBanner,
  refreshing,
  inFlightUpgrades,
  inFlightKeepalive,
  inFlightMobileExport,
  deviceOps,
  onDismissDeviceOp,
  onRefreshAll,
  onRefreshDevice,
  onOpenAddDevice,
  onOpenWorkbench,
  onUpgradeDevice,
  onToggleMobileExport,
  onConfigureMobileExport,
  onToggleWslKeepalive,
  onOpenSettingsConnections,
  onJoinUnjoined,
}: DevicesViewProps) {
  const onlineCount = sources.filter((s) => s.status === "online" && !s.stale).length;

  return (
    <div data-testid="devices-view" className="flex h-full min-h-0 flex-col bg-[var(--surface-paper)]">
      {/* 48px Quiet Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="text-sm font-semibold tracking-tight text-foreground">设备</h1>
          {sources.length > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {onlineCount}/{sources.length} 台在线
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="icon-sm"
            variant="ghost"
            title="刷新全部设备"
            aria-label="刷新全部设备"
            disabled={refreshing}
            onClick={onRefreshAll}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid="devices-add-btn"
            onClick={onOpenAddDevice}
          >
            <Plus aria-hidden="true" className="size-3.5" />
            <span>添加设备</span>
          </Button>
        </div>
      </header>

      {/* MAX-1 Feedback Banner */}
      {banner && (
        <Alert
          variant={
            banner.tone === "err"
              ? "error"
              : banner.tone === "warn"
                ? "warning"
                : banner.tone === "ok"
                  ? "success"
                  : "info"
          }
          data-testid="devices-feedback-bar"
          className="rounded-none border-x-0 border-t-0"
        >
          <AlertTitle className="text-xs">{banner.text}</AlertTitle>
          <AlertAction>
            {banner.actionLabel && banner.onAction && (
              <Button size="xs" variant="outline" onClick={banner.onAction}>
                {banner.actionLabel}
              </Button>
            )}
            <Button size="icon-xs" variant="ghost" aria-label="关闭" onClick={onDismissBanner}>
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-4xl space-y-4 px-6 py-5">
          {sources.length === 0 ? (
            <Empty className="py-16" data-testid="devices-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Cpu aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>尚未加入设备</EmptyTitle>
                <EmptyDescription>
                  添加本机 WSL2、远程 SSH 或已有 Mangosteen 服务后，将在此展示每台设备的 4 项独立运行状态。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-row justify-center gap-2">
                <Button size="sm" variant="default" onClick={onOpenAddDevice}>
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加设备</span>
                </Button>
                {unjoinedProfiles.length > 0 && (
                  <Button size="sm" variant="outline" onClick={onOpenSettingsConnections}>
                    管理 {unjoinedProfiles.length} 个未加入配置
                  </Button>
                )}
              </EmptyContent>
            </Empty>
          ) : (
            sources.map((s) => {
              const localMeta = localServiceMeta(s.localServiceStatus, s);
              const directMeta = directStatusMeta(s.directStatus, s);
              const exportMeta = mobileExportMeta(s.mobileExportStatus);
              const kaMeta = keepaliveMeta(s.keepaliveStatus, s);
              const isUpgrading = inFlightUpgrades.has(s.profileId);
              const isExportBusy = inFlightMobileExport.has(s.profileId);
              const isKeepaliveBusy = inFlightKeepalive.has(s.profileId);
              const exportBlocked =
                s.status === "identity_mismatch" ||
                s.status === "upgrade_required" ||
                s.mobileExportStatus?.state === "unsupported";
              const routeText =
                s.kind === "remote_ssh" && s.useSshTunnel && s.sshTarget
                  ? `ssh://${s.sshTarget} → ${s.url.replace(/^https?:\/\//, "")}`
                  : s.url.replace(/^https?:\/\//, "");
              const op = deviceOps.get(s.profileId);

              return (
                <article
                  key={s.profileId}
                  data-testid={`device-card-${s.profileId}`}
                  className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)]"
                >
                  {/* Card Header with AT MOST ONE contextual button + overflow menu */}
                  <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-[var(--surface-sunken)]">
                        <DeviceKindIcon kind={s.kind} />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h2 className="truncate text-sm font-semibold text-foreground">
                            {s.name}
                          </h2>
                          <Badge size="sm" variant="secondary">
                            {profileKindLabel(s)}
                          </Badge>
                          {s.runtimeId && (
                            <span
                              className="hidden font-mono text-[11px] text-muted-foreground sm:inline"
                              title={`runtimeId: ${s.runtimeId}`}
                            >
                              {shortId(s.runtimeId)}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                          {routeText}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {s.status === "upgrade_required" ? (
                        <Button
                          size="sm"
                          variant="default"
                          loading={isUpgrading}
                          data-testid={`device-upgrade-btn-${s.profileId}`}
                          onClick={() => onUpgradeDevice(s.profileId)}
                        >
                          一键升级 Runtime
                        </Button>
                      ) : s.status === "identity_mismatch" ? (
                        <Button
                          size="sm"
                          variant="destructive-outline"
                          onClick={onOpenSettingsConnections}
                        >
                          去重新绑定
                        </Button>
                      ) : s.status === "online" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`device-open-btn-${s.profileId}`}
                          onClick={() => onOpenWorkbench(s, "local")}
                        >
                          <span>打开工作台</span>
                          <ArrowUpRight aria-hidden="true" className="size-3.5" />
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`device-reconnect-btn-${s.profileId}`}
                          onClick={() => onRefreshDevice(s.profileId)}
                        >
                          <RefreshCw aria-hidden="true" className="size-3.5" />
                          <span>重新连接</span>
                        </Button>
                      )}

                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              aria-label={`${s.name} 更多操作`}
                              data-testid={`device-more-btn-${s.profileId}`}
                            />
                          }
                        >
                          <MoreHorizontal aria-hidden="true" className="size-4" />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => onRefreshDevice(s.profileId)}>
                            <RefreshCw aria-hidden="true" className="size-3.5" />
                            <span>刷新状态</span>
                          </MenuItem>
                          <MenuItem
                            disabled={s.status === "identity_mismatch"}
                            onClick={() => onOpenWorkbench(s, "aggregated")}
                          >
                            <ExternalLink aria-hidden="true" className="size-3.5" />
                            <span>打开原聚合视图</span>
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem onClick={onOpenSettingsConnections}>
                            <Settings2 aria-hidden="true" className="size-3.5" />
                            <span>在设置中管理</span>
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    </div>
                  </div>

                  {/* Contextual Alert Strip ONLY for actionable error/upgrade states */}
                  {s.status === "identity_mismatch" && (
                    <div className="flex items-center justify-between gap-2 border-t border-border bg-[var(--status-danger-soft)] px-4 py-2 text-xs text-[var(--status-danger-text)]">
                      <span>
                        身份变更：已绑定 {shortId(s.runtimeId)}，当前探测到{" "}
                        {shortId(s.observedRuntimeId) || "未知"}，已阻断访问。
                      </span>
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        onClick={onOpenSettingsConnections}
                      >
                        前往重新绑定
                      </Button>
                    </div>
                  )}

                  {s.status === "upgrade_required" && (
                    <div className="flex items-center justify-between gap-2 border-t border-border bg-[var(--status-warning-soft)] px-4 py-2 text-xs text-[var(--status-warning-text)]">
                      <span>
                        当前服务未声明 scope-local 能力，请点击「一键升级 Runtime」或先使用原聚合视图。
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenWorkbench(s, "aggregated")}
                      >
                        打开原聚合视图
                      </Button>
                    </div>
                  )}

                  {s.status === "auth_required" && (
                    <div className="flex items-center justify-between gap-2 border-t border-border bg-[var(--status-warning-soft)] px-4 py-2 text-xs text-[var(--status-warning-text)]">
                      <span>{s.error || "该设备需要访问密码认证，请在设置中更新密码。"}</span>
                      <Button size="xs" variant="outline" onClick={onOpenSettingsConnections}>
                        前往设置
                      </Button>
                    </div>
                  )}

                  {/* Inline Live Operation Progress / Result */}
                  {op && (
                    <DeviceInlineOpLog op={op} onDismiss={() => onDismissDeviceOp(s.profileId)} />
                  )}

                  {/* 4 Independent Statuses in a tidy hairline 2x2 grid */}
                  <div
                    data-testid={`device-status-grid-${s.profileId}`}
                    className="grid grid-cols-1 border-t border-border bg-[var(--surface-sunken)]/35 sm:grid-cols-2"
                  >
                    {/* 1. 本机服务 */}
                    <div className="border-b border-border/70 px-4 py-3 sm:border-r">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">1. 本机服务</span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 text-xs font-medium",
                            toneToTextClass(localMeta.tone),
                          )}
                        >
                          <StatusDot tone={localMeta.tone} />
                          <span>{localMeta.label}</span>
                        </span>
                      </div>
                      <p className="mt-1 truncate text-xs text-muted-foreground" title={localMeta.detail}>
                        {localMeta.detail}
                      </p>
                    </div>

                    {/* 2. 桌面直连 */}
                    <div className="border-b border-border/70 px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">2. 桌面直连</span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 text-xs font-medium",
                            toneToTextClass(directMeta.tone),
                          )}
                        >
                          <StatusDot tone={directMeta.tone} />
                          <span>{directMeta.label}</span>
                        </span>
                      </div>
                      <p className="mt-1 truncate text-xs text-muted-foreground" title={directMeta.detail}>
                        {directMeta.detail}
                      </p>
                    </div>

                    {/* 3. 共享到手机入口 */}
                    <div className="border-b border-border/70 px-4 py-3 sm:border-b-0 sm:border-r">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">
                          3. 共享到手机入口
                        </span>
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 text-xs font-medium",
                              toneToTextClass(exportMeta.tone),
                            )}
                          >
                            <StatusDot tone={exportMeta.tone} />
                            <span>{exportMeta.label}</span>
                          </span>
                          <Switch
                            size="sm"
                            checked={exportMeta.enabled}
                            disabled={isExportBusy || exportBlocked}
                            aria-label={`切换 ${s.name} 共享到手机入口`}
                            data-testid={`device-export-switch-${s.profileId}`}
                            onCheckedChange={(checked) => onToggleMobileExport(s, checked)}
                          />
                        </div>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <p className="min-w-0 truncate text-xs text-muted-foreground" title={exportMeta.detail}>
                          {exportMeta.detail}
                        </p>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={isExportBusy || exportBlocked}
                          data-testid={`device-export-config-btn-${s.profileId}`}
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          onClick={() => onConfigureMobileExport(s)}
                        >
                          <SlidersHorizontal aria-hidden="true" className="size-3" />
                          <span>配置</span>
                        </Button>
                      </div>
                    </div>

                    {/* 4. 保活 */}
                    <div className="px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">4. 保活</span>
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 text-xs font-medium",
                              toneToTextClass(kaMeta.tone),
                            )}
                          >
                            <StatusDot tone={kaMeta.tone} />
                            <span>{kaMeta.label}</span>
                          </span>
                          {(s.kind === "local_wsl" || kaMeta.supported) && (
                            <Switch
                              size="sm"
                              checked={kaMeta.enabled}
                              disabled={!kaMeta.supported || isKeepaliveBusy}
                              aria-label={`为 ${s.name} 开启登录后保持此 WSL 在线`}
                              data-testid={`device-keepalive-switch-${s.profileId}`}
                              onCheckedChange={(checked) => onToggleWslKeepalive(s.profileId, checked)}
                            />
                          )}
                        </div>
                      </div>
                      <p className="mt-1.5 truncate text-xs text-muted-foreground" title={kaMeta.detail}>
                        {kaMeta.detail}
                      </p>
                    </div>
                  </div>
                </article>
              );
            })
          )}

          {/* Quiet Unjoined Profiles Footer Section */}
          {unjoinedProfiles.length > 0 && (
            <section className="pt-2">
              <div className="mb-2 flex items-center justify-between px-1">
                <h2 className="text-xs font-medium text-muted-foreground">
                  未加入工作空间的配置（{unjoinedProfiles.length}）
                </h2>
                <Button size="xs" variant="ghost" onClick={onOpenSettingsConnections}>
                  前往设置管理
                </Button>
              </div>
              <div className="overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)] divide-y divide-border/70">
                {unjoinedProfiles.map((p) => {
                  const badge = profileStatusBadgeMeta(p);
                  const action = getProfilePrimaryAction(p);
                  const op = deviceOps.get(p.id);
                  return (
                    <div key={p.id} data-testid={`unjoined-device-row-${p.id}`}>
                      <div className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">
                              {p.name}
                            </span>
                            <Badge size="sm" variant="secondary">
                              {profileKindLabel(p)}
                            </Badge>
                            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                          </div>
                          <p className="truncate font-mono text-xs text-muted-foreground">{p.url}</p>
                        </div>
                        {action === "upgrade" ? (
                          <Button
                            size="sm"
                            variant="default"
                            loading={inFlightUpgrades.has(p.id)}
                            onClick={() => onUpgradeDevice(p.id)}
                          >
                            一键升级
                          </Button>
                        ) : action === "rebind" ? (
                          <Button
                            size="sm"
                            variant="destructive-outline"
                            onClick={onOpenSettingsConnections}
                          >
                            去重新绑定
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => onJoinUnjoined(p.id)}
                          >
                            加入工作空间
                          </Button>
                        )}
                      </div>
                      {op && (
                        <DeviceInlineOpLog op={op} onDismiss={() => onDismissDeviceOp(p.id)} />
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
