import { useEffect, useState } from "react";
import { Check, ChevronDown, Minus, Server, Settings2, Square, X } from "lucide-react";
import {
  desktopWindowControl,
  getDesktopInfo,
  isDesktopApp,
  listDesktopProfiles,
  openDesktopLauncher,
  switchDesktopProfile,
  type DesktopHubProfile,
  type DesktopInfo,
} from "../../lib/desktopBridge.ts";
import { cn } from "../../lib/utils.ts";
import { BrandMark } from "../BrandMark.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";

/**
 * Frameless native desktop titlebar rendered only inside Mangosteen Desktop (Tauri 2).
 * Integrates macOS overlay traffic lights on the left and custom minimal window controls on Windows/Linux.
 */
export function DesktopTitlebar() {
  const desktop = isDesktopApp();
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [profiles, setProfiles] = useState<DesktopHubProfile[]>([]);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void Promise.all([getDesktopInfo(), listDesktopProfiles()]).then(([nextInfo, nextProfiles]) => {
      if (!active) return;
      setInfo(nextInfo);
      setProfiles(nextProfiles);
    });
    return () => {
      active = false;
    };
  }, [desktop]);

  if (!desktop) return null;

  const isMac = info?.platform === "macos";
  const activeName = info?.activeProfileName || "Mangosteen Hub";

  return (
    <header
      data-tauri-drag-region
      data-testid="desktop-titlebar"
      className={cn(
        "flex h-9 shrink-0 select-none items-center justify-between border-b border-border bg-surface text-xs",
        isMac ? "pl-[78px] pr-3" : "pl-3 pr-0",
      )}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("button, [role='menuitem']")) return;
        void desktopWindowControl("toggleMaximize");
      }}
    >
      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2">
        <BrandMark className="size-4 shrink-0" />
        <Menu
          onOpenChange={(open) => {
            if (open) {
              void listDesktopProfiles().then(setProfiles);
            }
          }}
        >
          <MenuTrigger
            render={
              <button
                type="button"
                data-testid="desktop-hub-switcher"
                className="inline-flex h-6 max-w-64 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              />
            }
          >
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
            <span className="truncate">{activeName}</span>
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          </MenuTrigger>
          <MenuPopup align="start" sideOffset={6} className="w-64">
            {profiles.map((profile) => (
              <MenuItem
                key={profile.id}
                onClick={() => {
                  if (!profile.isActive) {
                    void switchDesktopProfile(profile.id);
                  }
                }}
              >
                <Server aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium">{profile.name}</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">{profile.url}</div>
                </div>
                {profile.isActive && <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem onClick={() => void openDesktopLauncher()}>
              <Settings2 aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span>管理 Hub 连接…</span>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {!isMac && (
        <div className="flex h-full shrink-0 items-stretch">
          <button
            type="button"
            aria-label="最小化"
            title="最小化"
            className="inline-flex w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={() => void desktopWindowControl("minimize")}
          >
            <Minus aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="最大化或还原"
            title="最大化或还原"
            className="inline-flex w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={() => void desktopWindowControl("toggleMaximize")}
          >
            <Square aria-hidden="true" className="size-3" />
          </button>
          <button
            type="button"
            aria-label="关闭窗口"
            title="关闭窗口"
            className="inline-flex w-11 items-center justify-center text-muted-foreground transition-colors hover:bg-destructive hover:text-white"
            onClick={() => void desktopWindowControl("close")}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}
    </header>
  );
}
