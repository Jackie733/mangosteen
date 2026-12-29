import { useEffect, useState, type MouseEvent } from "react";
import { Check, ChevronDown, Cpu, Minus, Server, Settings2, Square, X, Zap } from "lucide-react";
import {
  desktopWindowControl,
  formatDesktopShortcut,
  getDesktopInfo,
  isDesktopApp,
  isDesktopWindowFullscreen,
  listDesktopProfiles,
  openDesktopLauncher,
  openDesktopQuickBar,
  subscribeDesktopFullscreen,
  switchDesktopProfile,
  type DesktopHubProfile,
  type DesktopInfo,
} from "../../lib/desktopBridge.ts";
import { cn } from "../../lib/utils.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { BrandMark } from "../BrandMark.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";

let cachedDesktopInfo: DesktopInfo | null = null;
let desktopInfoPromise: Promise<DesktopInfo | null> | null = null;

function loadSharedDesktopInfo(): Promise<DesktopInfo | null> {
  if (cachedDesktopInfo) return Promise.resolve(cachedDesktopInfo);
  if (!desktopInfoPromise) {
    desktopInfoPromise = getDesktopInfo().then((next) => {
      cachedDesktopInfo = next;
      return next;
    });
  }
  return desktopInfoPromise;
}

export function useDesktopRuntimeInfo(): {
  isDesktop: boolean;
  isMac: boolean;
  isFullscreen: boolean;
  showMacTrafficLightInset: boolean;
  info: DesktopInfo | null;
} {
  const isDesktop = isDesktopApp();
  const [info, setInfo] = useState<DesktopInfo | null>(() => (isDesktop ? cachedDesktopInfo : null));
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    void loadSharedDesktopInfo().then((next) => {
      if (!active) return;
      setInfo(next);
      if (next?.platform && typeof document !== "undefined") {
        document.documentElement.dataset.desktopOs = next.platform;
      }
    });
    void isDesktopWindowFullscreen().then((fs) => {
      if (active) setIsFullscreen(fs);
    });
    const unsubFs = subscribeDesktopFullscreen((fs) => {
      if (active) setIsFullscreen(fs);
    });
    return () => {
      active = false;
      unsubFs();
    };
  }, [isDesktop]);

  const isMac = info?.platform === "macos";

  return {
    isDesktop,
    isMac,
    isFullscreen,
    showMacTrafficLightInset: isDesktop && isMac && !isFullscreen,
    info,
  };
}

export function handleDesktopHeaderDoubleClick(e: MouseEvent<HTMLElement>): void {
  if (!isDesktopApp()) return;
  // On macOS, native TitleBarStyle::Overlay already honors System Settings -> Desktop & Dock
  // double-click title bar action (Zoom / Minimize). Calling toggleMaximize() from JS conflicts with it.
  if (cachedDesktopInfo?.platform === "macos") return;
  if ((e.target as HTMLElement).closest("button, a, input, select, textarea, [role='menuitem'], [role='tab']")) {
    return;
  }
  void desktopWindowControl("toggleMaximize");
}

export function DesktopHubSwitcher({ compact = false }: { compact?: boolean }) {
  const { isDesktop, isMac, info } = useDesktopRuntimeInfo();
  const [profiles, setProfiles] = useState<DesktopHubProfile[]>([]);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    void listDesktopProfiles().then((next) => {
      if (active) setProfiles(next);
    });
    return () => {
      active = false;
    };
  }, [isDesktop]);

  if (!isDesktop) return null;

  const activeName = info?.activeProfileName || "主控 Hub";
  const hasMultipleHubs = profiles.length > 1;

  return (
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
            title={`主控服务器（Hub）：${activeName}${info?.activeHubUrl ? ` (${info.activeHubUrl})` : ""}`}
            className={cn(
              "inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              compact ? "max-w-40 text-xs font-medium" : "max-w-full text-sm font-semibold tracking-tight",
            )}
          />
        }
      >
        <BrandMark className={cn("shrink-0", compact ? "size-4" : "size-5")} />
        <span className="truncate">Mangosteen</span>
        {!compact && hasMultipleHubs && (
          <span className="hidden max-w-20 truncate rounded bg-surface px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground sm:inline">
            {activeName}
          </span>
        )}
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
        <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="start" sideOffset={6} className="w-72">
        <MenuGroup>
          <MenuGroupLabel>主控服务器（Hub）</MenuGroupLabel>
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
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onClick={() => setGlobalSettingsOpen(true, "nodes")}>
          <Cpu aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">设备节点管理…</div>
            <div className="text-[11px] text-muted-foreground">将 WSL / Mac 等执行机接入当前 Hub</div>
          </div>
        </MenuItem>
        <MenuItem onClick={() => void openDesktopLauncher()}>
          <Settings2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span>切换 / 管理主控服务器…</span>
        </MenuItem>
        {info?.quickBarShortcut && (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => void openDesktopQuickBar()}>
              <Zap aria-hidden="true" className="size-3.5 text-brand" />
              <span className="flex-1">快速派发任务</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {formatDesktopShortcut(info.quickBarShortcut, isMac)}
              </span>
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

export function DesktopQuickBarButton() {
  const { isDesktop, isMac, info } = useDesktopRuntimeInfo();
  if (!isDesktop || !info?.quickBarShortcut) return null;
  const shortcutLabel = formatDesktopShortcut(info.quickBarShortcut, isMac) || "CommandOrControl+Shift+M";

  return (
    <button
      type="button"
      data-testid="desktop-quickbar-btn"
      aria-label="全局快速派发任务"
      title={`全局快速派发任务（${shortcutLabel}）`}
      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      onClick={() => void openDesktopQuickBar()}
    >
      <Zap aria-hidden="true" className="size-3.5 text-brand" />
    </button>
  );
}

export function useShowFramelessTopBar(): boolean {
  const { isDesktop, isMac } = useDesktopRuntimeInfo();
  return isDesktop && !isMac;
}

export function DesktopWindowControls({ className }: { className?: string }) {
  const showFramelessTopBar = useShowFramelessTopBar();
  if (!showFramelessTopBar) return null;

  return (
    <div
      data-testid="desktop-window-controls"
      className={cn("flex shrink-0 items-center gap-1", className)}
    >
      <button
        type="button"
        aria-label="最小化"
        title="最小化"
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => void desktopWindowControl("minimize")}
      >
        <Minus aria-hidden="true" className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="最大化或还原"
        title="最大化或还原"
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => void desktopWindowControl("toggleMaximize")}
      >
        <Square aria-hidden="true" className="size-3" />
      </button>
      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭窗口"
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/90 hover:text-white focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => void desktopWindowControl("close")}
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * Top frameless window drag strip + winc-style window controls on Windows/Linux Tauri.
 * Renders directly above the Joined Paper Card so all four card corners & borders remain intact.
 */
export function DesktopFramelessBar() {
  const showFramelessTopBar = useShowFramelessTopBar();
  if (!showFramelessTopBar) return null;

  return (
    <div
      data-testid="desktop-frameless-bar"
      data-tauri-drag-region
      onDoubleClick={handleDesktopHeaderDoubleClick}
      className="flex h-9 shrink-0 select-none items-center justify-end bg-[var(--surface-navigator)] pr-2"
    >
      <DesktopWindowControls />
    </div>
  );
}

/**
 * Standalone frameless titlebar used only on the unauthenticated LoginGate screen.
 * Inside the main workspace, Windows/Linux window controls live in DesktopFramelessBar above the paper card.
 */
export function DesktopTitlebar() {
  const { isDesktop, isMac, showMacTrafficLightInset } = useDesktopRuntimeInfo();
  if (!isDesktop) return null;

  return (
    <header
      data-tauri-drag-region
      data-testid="desktop-titlebar"
      className={cn(
        "flex shrink-0 select-none items-center justify-between border-b border-border bg-surface text-xs",
        isMac ? "h-12 pr-3" : "h-10 pr-2",
        showMacTrafficLightInset ? "pl-[78px]" : "pl-3",
      )}
      onDoubleClick={handleDesktopHeaderDoubleClick}
    >
      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2">
        <DesktopHubSwitcher compact />
      </div>
      <DesktopWindowControls />
    </header>
  );
}
