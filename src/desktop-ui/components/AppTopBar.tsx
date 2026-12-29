import type { MouseEvent } from "react";
import { Minus, PanelLeft, PanelLeftClose, Plus, Square, X, Zap } from "lucide-react";
import { BrandMark } from "../../web/components/BrandMark.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { cn } from "../../web/lib/utils.ts";
import { windowControl } from "../ipc.ts";

export interface AppTopBarProps {
  platform: string;
  isFullscreen: boolean;
  sidebarOpen: boolean;
  quickBarShortcut?: string;
  onToggleSidebar: () => void;
  onOpenQuickbar: () => void;
  onBrandClick: () => void;
}

export function AppTopBar({
  platform,
  isFullscreen,
  sidebarOpen,
  quickBarShortcut,
  onToggleSidebar,
  onOpenQuickbar,
  onBrandClick,
}: AppTopBarProps) {
  const isMac = platform === "macos";
  const showMacTrafficLightInset = isMac && !isFullscreen;

  const handleDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (isMac) return;
    if ((e.target as HTMLElement).closest("button, a, input, select, textarea, [role='menuitem'], [role='tab']")) {
      return;
    }
    void windowControl("toggleMaximize");
  };

  return (
    <header
      role="banner"
      data-testid="app-topbar"
      data-tauri-drag-region
      onDoubleClick={handleDoubleClick}
      className={cn(
        "flex h-10 shrink-0 select-none items-center bg-[var(--surface-navigator)] pr-2",
        showMacTrafficLightInset ? "pl-[78px]" : "pl-3",
      )}
    >
      {/* Left cluster ONLY: BrandMark + Mangosteen + Sidebar toggle (+ Plus when collapsed) */}
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="topbar-brand-btn"
          title="Mangosteen"
          onClick={onBrandClick}
          className="-ml-1.5 inline-flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-sm font-semibold tracking-tight text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <BrandMark className="size-5 shrink-0" />
          <span>Mangosteen</span>
        </button>

        <Button
          size="icon-xs"
          variant="ghost"
          title={sidebarOpen ? "折叠侧边栏" : "展开侧边栏"}
          aria-label={sidebarOpen ? "折叠侧边栏" : "展开侧边栏"}
          aria-controls="mgs-desktop-sidebar"
          aria-expanded={sidebarOpen}
          data-testid={sidebarOpen ? "sidebar-collapse-btn" : "sidebar-expand-btn"}
          className="text-muted-foreground hover:text-foreground"
          onClick={onToggleSidebar}
        >
          {sidebarOpen ? (
            <PanelLeftClose aria-hidden="true" className="size-4" />
          ) : (
            <PanelLeft aria-hidden="true" className="size-4" />
          )}
        </Button>

        {!sidebarOpen && (
          <Button
            size="icon-xs"
            variant="ghost"
            title="新建任务（快速派发）"
            aria-label="新建任务"
            data-testid="topbar-quick-new-task-btn"
            className="text-muted-foreground hover:text-foreground"
            onClick={onOpenQuickbar}
          >
            <Plus aria-hidden="true" className="size-4" />
          </Button>
        )}
      </div>

      {/* Middle: Completely empty frameless window drag region */}
      <div data-tauri-drag-region className="h-full min-w-0 flex-1" />

      {/* Right cluster ONLY: subtle QuickBar Zap icon + native-style window controls (non-macOS) */}
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="topbar-quickbar-btn"
          aria-label="全局快速派发任务"
          title={quickBarShortcut ? `快速派发任务（${quickBarShortcut}）` : "快速派发任务"}
          onClick={onOpenQuickbar}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Zap aria-hidden="true" className="size-3.5 text-brand" />
        </button>

        {!isMac && (
          <div data-testid="desktop-window-controls" className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="最小化"
              title="最小化"
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={() => void windowControl("minimize")}
            >
              <Minus aria-hidden="true" className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="最大化或还原"
              title="最大化或还原"
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={() => void windowControl("toggleMaximize")}
            >
              <Square aria-hidden="true" className="size-3" />
            </button>
            <button
              type="button"
              aria-label="关闭窗口"
              title="关闭窗口"
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/90 hover:text-white focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={() => void windowControl("close")}
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
