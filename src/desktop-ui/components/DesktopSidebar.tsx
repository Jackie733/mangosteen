import { useState, type CSSProperties } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Cpu,
  Folder,
  FolderGit2,
  Inbox,
  MessageSquare,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  SquarePen,
  Sun,
} from "lucide-react";
import { getThemeModeLabel, type ThemeMode } from "../../web/lib/theme.ts";
import { cn } from "../../web/lib/utils.ts";
import { Button } from "../../web/components/ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../web/components/ui/collapsible.tsx";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../web/components/ui/menu.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import {
  connectionStatusMeta,
  type MainViewTab,
  type SettingsSection,
} from "../logic.ts";
import type {
  HubProfileView,
  WorkspaceProjectSummary,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { StatusDot } from "./StatusPill.tsx";

export interface DesktopSidebarProps {
  open: boolean;
  activeTab: MainViewTab;
  settingsOpen: boolean;
  sources: WorkspaceSourceSnapshot[];
  unjoinedProfiles: HubProfileView[];
  attentionCount: number;
  refreshing: boolean;
  themeMode: ThemeMode;
  onSetThemeMode: (mode: ThemeMode) => void;
  onOpenQuickbar: () => void;
  onSelectTab: (tab: MainViewTab) => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onOpenAddDevice: () => void;
  onRefreshAll: () => void;
  onOpenDeviceWorkbench: (source: WorkspaceSourceSnapshot) => void;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
}

function SidebarDeviceTreeGroup({
  source,
  onOpenDeviceWorkbench,
  onOpenProject,
}: {
  source: WorkspaceSourceSnapshot;
  onOpenDeviceWorkbench: (source: WorkspaceSourceSnapshot) => void;
  onOpenProject: (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => void;
}) {
  const isOnline = source.status === "online" && !source.stale;
  const [collapsed, setCollapsed] = useState(!isOnline && source.projects.length === 0);
  const stMeta = connectionStatusMeta(source.status);

  const sortedProjects = [...source.projects].sort((a, b) => {
    const aGen = Boolean(a.isGeneral || a.id === "__general__");
    const bGen = Boolean(b.isGeneral || b.id === "__general__");
    if (aGen !== bGen) return aGen ? -1 : 1;
    return (a.name || a.id).localeCompare(b.name || b.id, "zh-CN");
  });

  return (
    <Collapsible
      open={!collapsed}
      onOpenChange={(nextOpen) => setCollapsed(!nextOpen)}
      data-testid={`sidebar-device-group-${source.profileId}`}
      className="mb-1"
    >
      <div className="group flex items-center justify-between gap-1 px-4 py-1">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              title={`${source.name} · ${stMeta.label}${source.error ? `（${source.error}）` : ""}`}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            />
          }
        >
          {collapsed ? (
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground/75" />
          )}
          <StatusDot tone={stMeta.tone} />
          <span className="truncate">{source.name}</span>
        </CollapsibleTrigger>

        {isOnline && (
          <Button
            size="icon-xs"
            variant="ghost"
            title={`打开 ${source.name} 工作台`}
            aria-label={`打开 ${source.name} 工作台`}
            data-testid={`sidebar-device-open-${source.profileId}`}
            className="touch-visible size-6 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
            onClick={() => onOpenDeviceWorkbench(source)}
          >
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Button>
        )}
      </div>

      <CollapsiblePanel>
        {sortedProjects.length === 0 ? (
          <div className="py-1 pl-7 pr-3 text-xs text-muted-foreground/65">
            {isOnline ? "暂无项目" : `${stMeta.label}`}
          </div>
        ) : (
          <div className="ml-3 mr-2 space-y-0.5 border-l border-border/60 pl-1.5">
            {sortedProjects.map((proj) => {
              const isGeneral = Boolean(proj.isGeneral || proj.id === "__general__");
              const isStale = !isOnline || Boolean(proj.stale) || proj.online === false;
              const label = isGeneral ? "通用会话" : proj.name || proj.id;
              const tooltip = isStale
                ? `${source.name} / ${label}（已过期 · 设备离线不可写入）`
                : `${source.name} / ${label}${proj.root ? ` — ${proj.root}` : ""}`;

              return (
                <button
                  key={`${source.profileId}:${proj.id}`}
                  type="button"
                  disabled={isStale}
                  title={tooltip}
                  data-testid={`sidebar-project-row-${source.profileId}-${proj.id}`}
                  data-stale={isStale ? "true" : undefined}
                  onClick={() => {
                    if (!isStale) onOpenProject(source, proj);
                  }}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isStale
                      ? "cursor-not-allowed text-muted-foreground/55 opacity-65"
                      : "cursor-pointer text-foreground/85 hover:bg-accent hover:text-foreground",
                  )}
                >
                  {isGeneral ? (
                    <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : proj.isGitRepo ? (
                    <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{label}</span>

                  {isStale ? (
                    <span className="shrink-0 text-[10px] font-normal text-muted-foreground/75">
                      已过期
                    </span>
                  ) : proj.attentionCount > 0 ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive">
                      {proj.attentionCount}
                    </span>
                  ) : proj.runningCount > 0 ? (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-brand">
                      {proj.runningCount}
                    </span>
                  ) : proj.openCount > 0 ? (
                    <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground/70">
                      {proj.openCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function DesktopSidebar({
  open,
  activeTab,
  settingsOpen,
  sources,
  unjoinedProfiles,
  attentionCount,
  refreshing,
  themeMode,
  onSetThemeMode,
  onOpenQuickbar,
  onSelectTab,
  onOpenSettings,
  onOpenAddDevice,
  onRefreshAll,
  onOpenDeviceWorkbench,
  onOpenProject,
}: DesktopSidebarProps) {
  const onlineCount = sources.filter((s) => s.status === "online" && !s.stale).length;
  const hasUnreachable = sources.some(
    (s) => (s.status !== "online" || s.stale) && s.status !== "connecting",
  );

  return (
    <aside
      id="mgs-desktop-sidebar"
      aria-label="桌面工作空间导航"
      data-testid="desktop-sidebar"
      data-side="left"
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      className="mangosteen-panel h-full"
      style={{ "--mangosteen-panel-size": "260px" } as CSSProperties}
    >
      <div className="mangosteen-panel-inner">
        {/* Top Flat Actions on --surface-navigator (16px One Content Edge) */}
        <div className="shrink-0 space-y-0.5 px-2 pt-2 pb-2">
          <button
            type="button"
            data-testid="sidebar-new-task-btn"
            onClick={onOpenQuickbar}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium text-foreground/80 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SquarePen aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">新建任务</span>
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-inbox"
            aria-current={!settingsOpen && activeTab === "inbox" ? "page" : undefined}
            onClick={() => onSelectTab("inbox")}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !settingsOpen && activeTab === "inbox"
                ? "bg-accent text-foreground"
                : "text-foreground/80 hover:bg-accent hover:text-foreground",
            )}
          >
            <Inbox
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                !settingsOpen && activeTab === "inbox" ? "text-brand" : "text-muted-foreground",
              )}
            />
            <span className="min-w-0 flex-1 truncate text-left">收件箱</span>
            {attentionCount > 0 && (
              <span
                data-testid="sidebar-inbox-count"
                className="inline-flex shrink-0 items-center rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-destructive"
              >
                {attentionCount}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="sidebar-nav-devices"
            aria-current={!settingsOpen && activeTab === "devices" ? "page" : undefined}
            onClick={() => onSelectTab("devices")}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !settingsOpen && activeTab === "devices"
                ? "bg-accent text-foreground"
                : "text-foreground/80 hover:bg-accent hover:text-foreground",
            )}
          >
            <Cpu
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                !settingsOpen && activeTab === "devices" ? "text-brand" : "text-muted-foreground",
              )}
            />
            <span className="min-w-0 flex-1 truncate text-left">设备</span>
            {sources.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">
                {hasUnreachable && <StatusDot tone="warn" />}
                <span>
                  {onlineCount}/{sources.length}
                </span>
              </span>
            )}
          </button>
        </div>

        {/* Scrollable Middle: Device -> Project Tree */}
        <ScrollArea className="min-h-0 flex-1">
          <div className="pb-4 pt-1">
            {sources.length === 0 ? (
              <div className="px-4 py-6 text-center">
                <p className="text-xs text-muted-foreground">尚未加入工作空间设备</p>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="sidebar-empty-add-device-btn"
                  className="mt-3"
                  onClick={onOpenAddDevice}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  <span>添加设备</span>
                </Button>
              </div>
            ) : (
              sources.map((source) => (
                <SidebarDeviceTreeGroup
                  key={source.profileId}
                  source={source}
                  onOpenDeviceWorkbench={onOpenDeviceWorkbench}
                  onOpenProject={onOpenProject}
                />
              ))
            )}

            {unjoinedProfiles.length > 0 && (
              <div className="mt-2 px-2">
                <button
                  type="button"
                  data-testid="sidebar-unjoined-link"
                  onClick={() => onOpenSettings("connections")}
                  className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="truncate">{unjoinedProfiles.length} 台未加入设备 · 去设置</span>
                  <ChevronRight aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                </button>
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Bottom Footer Bar: exact mirror of src/web Sidebar.tsx */}
        <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-2">
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost"
              title="设置"
              aria-label="设置"
              aria-pressed={settingsOpen}
              data-testid="sidebar-settings-btn"
              className={cn(
                "text-muted-foreground hover:text-foreground",
                settingsOpen && "bg-brand-soft text-brand hover:bg-brand-soft hover:text-brand",
              )}
              onClick={() => onOpenSettings("connections")}
            >
              <Settings aria-hidden="true" className="size-4" />
            </Button>

            <Button
              size="icon-xs"
              variant="ghost"
              title="刷新全部设备"
              aria-label="刷新全部设备"
              disabled={refreshing}
              data-testid="sidebar-refresh-btn"
              className="text-muted-foreground hover:text-foreground"
              onClick={onRefreshAll}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
              />
            </Button>
          </div>

          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title={`界面主题：${getThemeModeLabel(themeMode)}`}
                  aria-label={`界面主题：${getThemeModeLabel(themeMode)}`}
                  data-testid="sidebar-theme-btn"
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              {themeMode === "system" ? (
                <Monitor aria-hidden="true" className="size-4" />
              ) : themeMode === "dark" ? (
                <Moon aria-hidden="true" className="size-4" />
              ) : (
                <Sun aria-hidden="true" className="size-4" />
              )}
            </MenuTrigger>
            <MenuPopup side="top" align="end">
              <MenuRadioGroup
                value={themeMode}
                onValueChange={(value) => {
                  if (value === "light" || value === "dark" || value === "system") {
                    onSetThemeMode(value);
                  }
                }}
              >
                <MenuRadioItem value="light" closeOnClick data-testid="sidebar-theme-light">
                  <span className="inline-flex items-center gap-2">
                    <Sun aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    <span>浅色</span>
                  </span>
                </MenuRadioItem>
                <MenuRadioItem value="dark" closeOnClick data-testid="sidebar-theme-dark">
                  <span className="inline-flex items-center gap-2">
                    <Moon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    <span>深色</span>
                  </span>
                </MenuRadioItem>
                <MenuRadioItem value="system" closeOnClick data-testid="sidebar-theme-system">
                  <span className="inline-flex items-center gap-2">
                    <Monitor aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    <span>跟随系统</span>
                  </span>
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </div>
      </div>
    </aside>
  );
}
