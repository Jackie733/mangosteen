import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bell,
  ChevronRight,
  LogOut,
  Monitor,
  RefreshCw,
  Settings,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { api } from "../api.ts";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { getBrowserNotificationPermission } from "../lib/desktopNotifications.ts";
import { gatewayAuthRequired, reloadForGatewayAuth } from "../lib/gatewayAuth.ts";
import { isPwaSecureContext } from "../lib/pwa.ts";
import { getThemeModeLabel } from "../lib/theme.ts";
import { qk, useAuthQuery } from "../queries.ts";
import { useUiStore, type ShellPreference, type ThemeMode } from "../stores/uiStore.ts";

const THEME_MODES: readonly ThemeMode[] = ["system", "light", "dark"];

const SHELL_OPTIONS: ReadonlyArray<{ value: ShellPreference; label: string }> = [
  { value: "auto", label: "自动" },
  { value: "mobile", label: "移动版" },
  { value: "desktop", label: "桌面版" },
];

export function MobileSettingsTab() {
  const client = useQueryClient();
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const shellPreference = useUiStore((s) => s.shellPreference);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUiStore((s) => s.setDesktopNotifications);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const showToast = useUiStore((s) => s.showToast);
  const { data: auth } = useAuthQuery();

  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(() =>
    getBrowserNotificationPermission(),
  );
  const [refreshing, setRefreshing] = useState(false);

  const secureContext = isPwaSecureContext();
  const badgeSupported =
    secureContext &&
    typeof navigator !== "undefined" &&
    "setAppBadge" in navigator &&
    typeof (navigator as Navigator & { setAppBadge?: unknown }).setAppBadge === "function";
  const swSupported =
    secureContext &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator;

  useEffect(() => {
    setPermission(getBrowserNotificationPermission());
  }, []);

  const handleToggleNotifications = async (checked: boolean) => {
    if (!checked) {
      setDesktopNotifications(false);
      return;
    }
    if (!secureContext) {
      showToast("当前为局域网 HTTP，浏览器通知需通过 HTTPS 或 Tailscale 访问后启用", "warning");
      return;
    }
    if (typeof Notification === "undefined") {
      showToast("当前浏览器不支持系统通知", "warning");
      return;
    }
    if (Notification.permission === "default") {
      try {
        const result = await Notification.requestPermission();
        setPermission(result);
        if (result !== "granted") {
          showToast("通知权限未授予，请在浏览器设置中开启", "warning");
          return;
        }
      } catch {
        showToast("请求通知权限失败", "error");
        return;
      }
    } else if (Notification.permission === "denied") {
      setPermission("denied");
      showToast("浏览器已拒绝通知权限，请在系统或浏览器设置中允许", "warning");
      return;
    }
    setDesktopNotifications(true);
    showToast("已开启浏览器通知", "success");
  };

  const handleRefreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.hub }),
        client.invalidateQueries({ queryKey: qk.hubAttention }),
        client.invalidateQueries(),
      ]);
      showToast("已刷新同步全部数据", "info");
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
      await client.invalidateQueries({ queryKey: qk.auth });
    } catch (err) {
      if (gatewayAuthRequired(err)) {
        reloadForGatewayAuth();
        return;
      }
      showToast("退出登录失败，请检查网络连接", "error");
    }
  };

  const notificationStatusLabel = !secureContext
    ? "需 HTTPS"
    : permission === "granted"
      ? desktopNotifications
        ? "已开启"
        : "已授权"
      : permission === "denied"
        ? "已禁用"
        : permission === "unsupported"
          ? "不支持"
          : "未授权";

  return (
    <section
      className="mobile-scroll pb-24"
      data-testid="mobile-settings-tab"
      aria-label="移动端设置"
    >
      {/* Single concise LAN HTTP notice when not on HTTPS */}
      {!secureContext && (
        <div
          role="note"
          data-testid="mobile-lan-http-banner"
          className="mb-4 flex items-start gap-2.5 rounded-xl border border-[var(--status-warning-raw)]/30 bg-[var(--status-warning-soft)] p-3 text-xs leading-relaxed text-foreground"
        >
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-[var(--status-warning-text)]"
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold text-[var(--status-warning-text)]">
              当前为局域网 HTTP 连接
            </div>
            <p className="text-foreground/90">
              对话与审批正常可用；如需浏览器通知与离线角标，请改用 HTTPS 或 Tailscale 访问。
            </p>
          </div>
        </div>
      )}

      {/* Theme Selection (Plum Light / Plum Dark / System) */}
      <h2 className="mobile-section mt-1">外观主题</h2>
      <div className="mobile-group p-3">
        <div className="mobile-segments" role="group" aria-label="外观">
          {THEME_MODES.map((mode) => (
            <Button
              key={mode}
              type="button"
              variant="ghost"
              aria-pressed={theme === mode}
              data-testid={`mobile-theme-${mode}`}
              onClick={() => setTheme(mode)}
            >
              {getThemeModeLabel(mode)}
            </Button>
          ))}
        </div>
      </div>

      {/* Shell Override */}
      <h2 className="mobile-section">界面视图</h2>
      <div className="mobile-group p-3">
        <div className="mobile-segments" role="group" aria-label="界面视图">
          {SHELL_OPTIONS.map((opt) => (
            <Button
              key={opt.value}
              type="button"
              variant="ghost"
              aria-pressed={shellPreference === opt.value}
              data-testid={`mobile-shell-pref-${opt.value}`}
              onClick={() => setShellPreference(opt.value)}
            >
              {opt.value === "desktop" ? (
                <Monitor className="size-3.5" aria-hidden="true" />
              ) : opt.value === "mobile" ? (
                <Smartphone className="size-3.5" aria-hidden="true" />
              ) : null}
              {opt.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Notifications */}
      <h2 className="mobile-section">通知</h2>
      <div className="mobile-group">
        <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="mobile-icon bg-brand-soft text-brand">
              <Bell aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">浏览器通知</div>
              <div className="text-xs text-muted-foreground">{notificationStatusLabel}</div>
            </div>
          </div>
          <Switch
            checked={desktopNotifications && secureContext && permission === "granted"}
            disabled={!secureContext || permission === "unsupported"}
            aria-label="开启浏览器通知"
            onCheckedChange={(checked) => void handleToggleNotifications(checked)}
          />
        </div>
      </div>

      {/* Global Settings & Account Actions */}
      <h2 className="mobile-section">工作台与账号</h2>
      <div className="mobile-group">
        <button
          type="button"
          className="mobile-row"
          data-testid="mobile-open-global-settings"
          onClick={() => setGlobalSettingsOpen(true, "general")}
        >
          <span className="mobile-icon bg-[var(--surface-sunken)] text-foreground">
            <Settings aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">完整全局设置</span>
            <span className="block text-xs text-muted-foreground">
              模型、设备节点、飞书与 MCP
            </span>
          </span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
        </button>

        <button
          type="button"
          className="mobile-row"
          data-testid="mobile-settings-refresh"
          disabled={refreshing}
          onClick={() => void handleRefreshAll()}
        >
          <span className="mobile-icon bg-[var(--surface-sunken)] text-foreground">
            <RefreshCw
              aria-hidden="true"
              className={refreshing ? "animate-spin" : undefined}
            />
          </span>
          <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
            刷新全部数据
          </span>
        </button>

        {auth?.required && (
          <button
            type="button"
            className="mobile-row text-destructive-foreground"
            aria-label="退出登录"
            data-testid="mobile-settings-logout"
            onClick={() => void handleLogout()}
          >
            <span className="mobile-icon bg-[var(--status-danger-soft)] text-destructive-foreground">
              <LogOut aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1 text-sm font-medium">退出登录</span>
          </button>
        )}
      </div>

      {/* Collapsible Diagnostics (keeps PWA plumbing out of primary settings) */}
      <details className="mt-6 rounded-xl border border-border/70 bg-[var(--surface-raised)] px-4 py-3 text-xs text-muted-foreground">
        <summary className="flex cursor-pointer list-none items-center justify-between font-medium text-foreground">
          <span className="inline-flex items-center gap-2">
            <ShieldCheck aria-hidden="true" className="size-4 text-muted-foreground" />
            <span>连接与 PWA 诊断</span>
          </span>
          <Badge
            size="sm"
            variant={secureContext ? "success" : "warning"}
            data-testid="mobile-pwa-context-badge"
          >
            {secureContext ? "HTTPS" : "HTTP"}
          </Badge>
        </summary>
        <div className="mt-2.5 flex items-center justify-between border-t border-border/60 pt-2.5">
          <span>SW：{swSupported ? "可用" : "需 HTTPS"} · 角标：{badgeSupported ? "支持" : "不可用"}</span>
          <Badge size="sm" variant={badgeSupported ? "success" : "secondary"}>
            {badgeSupported ? "已就绪" : "降级"}
          </Badge>
        </div>
      </details>
    </section>
  );
}
