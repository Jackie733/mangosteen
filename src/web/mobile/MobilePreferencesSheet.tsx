import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis, LogOut, Monitor, RefreshCw, Settings, Smartphone } from "lucide-react";
import { api } from "../api.ts";
import { Button } from "../components/ui/button.tsx";
import { SnapSheet, SNAP_SHEET_PEEK } from "../components/ui/snap-sheet.tsx";
import { gatewayAuthRequired, reloadForGatewayAuth } from "../lib/gatewayAuth.ts";
import { getThemeModeLabel } from "../lib/theme.ts";
import { qk, useAuthQuery } from "../queries.ts";
import { useUiStore, type ShellPreference } from "../stores/uiStore.ts";

const SHELL_OPTIONS: Array<{ value: ShellPreference; label: string }> = [
  { value: "auto", label: "自动" },
  { value: "mobile", label: "移动版" },
  { value: "desktop", label: "桌面版" },
];

export function MobilePreferencesSheet({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  hideTrigger = false,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}) {
  const client = useQueryClient();
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const shellPreference = useUiStore((s) => s.shellPreference);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const showToast = useUiStore((s) => s.showToast);
  const { data: auth } = useAuthQuery();
  const [internalOpen, setInternalOpen] = useState(false);

  const open = controlledOpen ?? internalOpen;
  const setOpen = controlledOnOpenChange ?? setInternalOpen;

  async function handleLogout() {
    try {
      await api.logout();
      setOpen(false);
      await client.invalidateQueries({ queryKey: qk.auth });
    } catch (err) {
      if (gatewayAuthRequired(err)) {
        reloadForGatewayAuth();
        return;
      }
      showToast("退出登录失败，请检查网络连接", "error");
    }
  }

  return (
    <>
      {!hideTrigger && (
        <Button
          type="button"
          aria-label="更多选项"
          variant="ghost"
          size="icon-xl"
          className="size-11"
          onClick={() => setOpen(true)}
        >
          <Ellipsis className="size-5" />
        </Button>
      )}

      <SnapSheet
        open={open}
        onOpenChange={setOpen}
        initialSnap={SNAP_SHEET_PEEK}
        title="工作台设置"
        description="切换外观主题、界面视图或打开完整全局设置"
        closeLabel="关闭选项"
        testId="mobile-preferences-sheet"
      >
        <div
          data-vaul-no-drag=""
          className="grid gap-5 overflow-y-auto overscroll-contain p-4 pb-6"
        >
          <div className="grid gap-2">
            <span className="text-xs font-medium text-muted-foreground">外观主题</span>
            <div className="mobile-segments" role="group" aria-label="外观">
              {(["system", "light", "dark"] as const).map((mode) => (
                <Button
                  key={mode}
                  variant="ghost"
                  aria-pressed={theme === mode}
                  onClick={() => setTheme(mode)}
                >
                  {getThemeModeLabel(mode)}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid gap-2">
            <span className="text-xs font-medium text-muted-foreground">界面视图</span>
            <div className="mobile-segments" role="group" aria-label="界面视图">
              {SHELL_OPTIONS.map((opt) => (
                <Button
                  key={opt.value}
                  variant="ghost"
                  aria-pressed={shellPreference === opt.value}
                  onClick={() => {
                    setShellPreference(opt.value);
                    setOpen(false);
                  }}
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

          <div className="grid gap-1.5 border-t border-border pt-3">
            <Button
              variant="ghost"
              className="h-11 justify-start gap-2.5"
              onClick={() => {
                setOpen(false);
                setGlobalSettingsOpen(true, "general");
              }}
            >
              <Settings className="size-4 text-muted-foreground" />
              打开完整全局设置
            </Button>
            <Button
              variant="ghost"
              className="h-11 justify-start gap-2.5"
              onClick={() => {
                void client.invalidateQueries();
                setOpen(false);
                showToast("已刷新同步", "info");
              }}
            >
              <RefreshCw className="size-4 text-muted-foreground" />
              刷新全部数据
            </Button>
            {auth?.required && (
              <Button
                variant="ghost"
                className="h-11 justify-start gap-2.5 text-destructive hover:text-destructive"
                aria-label="退出登录"
                onClick={() => void handleLogout()}
              >
                <LogOut className="size-4" />
                退出登录
              </Button>
            )}
          </div>
        </div>
      </SnapSheet>
    </>
  );
}
