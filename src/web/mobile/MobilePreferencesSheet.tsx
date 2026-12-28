import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis, LogOut, Monitor, RefreshCw, Smartphone } from "lucide-react";
import { api } from "../api.ts";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogPrimitive,
  DialogTitle,
} from "../components/ui/dialog.tsx";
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
    <Dialog open={open} onOpenChange={setOpen}>
      {!hideTrigger && (
        <DialogPrimitive.Trigger
          render={
            <Button aria-label="更多选项" variant="ghost" size="icon-xl" className="size-11" />
          }
        >
          <Ellipsis className="size-5" />
        </DialogPrimitive.Trigger>
      )}
      <DialogPopup className="mobile-sheet" closeProps={{ "aria-label": "关闭选项" }}>
        <DialogHeader>
          <DialogTitle>工作台设置</DialogTitle>
        </DialogHeader>
        <div className="grid gap-5 overflow-auto p-4 pb-6">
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
                    <Monitor className="size-3.5" aria-hidden />
                  ) : opt.value === "mobile" ? (
                    <Smartphone className="size-3.5" aria-hidden />
                  ) : null}
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid gap-2 border-t border-border pt-3">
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
      </DialogPopup>
    </Dialog>
  );
}
