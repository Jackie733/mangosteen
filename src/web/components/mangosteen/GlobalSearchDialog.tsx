import { useQueries } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FolderPlus,
  Loader2,
  MessageSquare,
  Monitor,
  Moon,
  Search,
  Settings,
  SquarePen,
  Sun,
  X,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDerivedStatus, type TaskSummary } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { resolveSafeDialogFinalFocus } from "../../lib/focusTrap.ts";
import {
  focusComposerInput,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import {
  makeTaskUnreadKey,
  resolveTaskIndicator,
  taskIndicatorDotClass,
} from "../../lib/taskStatusIndicator.ts";
import { cn } from "../../lib/utils.ts";
import { qk, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

export function getGlobalSearchShortcutHint(): string {
  if (typeof navigator !== "undefined") {
    const platform = navigator.platform || navigator.userAgent || "";
    if (/Mac|iPhone|iPad|iPod/i.test(platform)) {
      return "⌘K";
    }
  }
  return "Ctrl+K";
}

export function isGlobalSearchShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === "k";
}

interface SearchTaskEntry {
  kind: "task";
  key: string;
  task: TaskSummary;
  projectId: string | null;
  projectName: string;
  isGeneral: boolean;
}

interface SearchActionEntry {
  kind: "action";
  key: string;
  id: string;
  label: string;
  keywords: string;
  icon: "new" | "add-project" | "settings" | "theme-light" | "theme-dark" | "theme-system";
  run: () => void;
}

type SearchResultEntry = SearchTaskEntry | SearchActionEntry;

function statusLabel(status: TaskDerivedStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "needs_attention":
      return "待处理";
    case "checks_failed":
      return "检查失败";
    case "review_concern":
      return "待审查";
    case "ready_to_deliver":
      return "可交付";
    case "closed":
      return "已关闭";
    default:
      return "空闲";
  }
}

export function GlobalSearchDialog() {
  const open = useUiStore((s) => s.searchDialogOpen);
  const setOpen = useUiStore((s) => s.setSearchDialogOpen);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const unreadTasks = useUiStore((s) => s.taskUnread.unread);
  const selectTask = useUiStore((s) => s.selectTask);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closedBySelectionRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  if (open && !prevOpenRef.current) {
    closedBySelectionRef.current = false;
    previousFocusRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  prevOpenRef.current = open;

  const { data: hub } = useHubStateQuery(open);
  const { data: localProject } = useProjectQuery(null, open && Boolean(hub && !hub.hubMode));

  const workspaces = useMemo(() => {
    if (!hub) return [];
    if (!hub.hubMode) {
      return [
        {
          id: null as string | null,
          name: localProject?.project?.name ?? "当前项目",
          isGeneral: false,
        },
      ];
    }
    const list: Array<{ id: string | null; name: string; isGeneral: boolean }> = [];
    if (hub.generalWorkspace) {
      list.push({
        id: GENERAL_WORKSPACE_ID,
        name: hub.generalWorkspace.name,
        isGeneral: true,
      });
    }
    for (const proj of hub.projects) {
      if (!proj.nodeOnline) continue;
      list.push({
        id: proj.id,
        name: proj.name,
        isGeneral: false,
      });
    }
    return list;
  }, [hub, localProject]);

  const taskQueries = useQueries({
    queries: workspaces.map((ws) => ({
      queryKey: qk.tasks(ws.id, "all", ""),
      enabled: open,
      queryFn: () => api.listTasks(ws.id, "all", ""),
      staleTime: 10_000,
    })),
  });

  const isLoadingTasks = open && taskQueries.some((q) => q.isLoading);

  const allTasks = useMemo<SearchTaskEntry[]>(() => {
    const entries: SearchTaskEntry[] = [];
    workspaces.forEach((ws, idx) => {
      const tasks = taskQueries[idx]?.data?.items ?? [];
      for (const task of tasks) {
        entries.push({
          kind: "task",
          key: `task:${ws.id ?? "__local__"}:${task.id}`,
          task,
          projectId: ws.id,
          projectName: ws.name,
          isGeneral: ws.isGeneral,
        });
      }
    });
    entries.sort((a, b) => {
      const aClosed = a.task.status === "closed" ? 1 : 0;
      const bClosed = b.task.status === "closed" ? 1 : 0;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return b.task.updatedAt - a.task.updatedAt;
    });
    return entries;
  }, [workspaces, taskQueries]);

  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const isQuickTargetGeneral = quickTarget.projectId === GENERAL_WORKSPACE_ID;

  const closeMobileSidebar = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 640) {
      setSidebarOpen(false, { restoreFocus: false });
    }
  }, [setSidebarOpen]);

  const actions = useMemo<SearchActionEntry[]>(() => {
    const list: SearchActionEntry[] = [];
    if (!quickTarget.disabled) {
      list.push({
        kind: "action",
        key: "action:new-task",
        id: "new-task",
        label: isQuickTargetGeneral ? "新建会话" : "新建任务",
        keywords: "new task session 新建 会话 任务",
        icon: "new",
        run: () => {
          setOpen(false);
          if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
            void api.activateHubProject(quickTarget.projectId).catch(() => {});
          }
          selectTask(null, quickTarget.projectId);
          closeMobileSidebar();
          focusComposerInput();
        },
      });
    }
    if (hub?.hubMode) {
      list.push({
        kind: "action",
        key: "action:add-project",
        id: "add-project",
        label: "添加本地项目",
        keywords: "add project repo repository 添加 本地 项目 仓库",
        icon: "add-project",
        run: () => {
          setOpen(false);
          closeMobileSidebar();
          setAddProjectOpen(true);
        },
      });
    }
    list.push({
      kind: "action",
      key: "action:global-settings",
      id: "global-settings",
      label: "打开全局设置",
      keywords: "settings config preferences 全局 设置",
      icon: "settings",
      run: () => {
        setOpen(false);
        closeMobileSidebar();
        setGlobalSettingsOpen(true);
      },
    });
    if (theme !== "light") {
      list.push({
        kind: "action",
        key: "action:theme-light",
        id: "theme-light",
        label: "切换到浅色主题",
        keywords: "theme light 主题 浅色 亮色 明暗",
        icon: "theme-light",
        run: () => {
          setOpen(false);
          setTheme("light");
        },
      });
    }
    if (theme !== "dark") {
      list.push({
        kind: "action",
        key: "action:theme-dark",
        id: "theme-dark",
        label: "切换到深色主题",
        keywords: "theme dark 主题 深色 暗色 明暗",
        icon: "theme-dark",
        run: () => {
          setOpen(false);
          setTheme("dark");
        },
      });
    }
    if (theme !== "system") {
      list.push({
        kind: "action",
        key: "action:theme-system",
        id: "theme-system",
        label: "主题跟随设备",
        keywords: "theme system auto device 主题 跟随设备 跟随系统 自动 明暗",
        icon: "theme-system",
        run: () => {
          setOpen(false);
          setTheme("system");
        },
      });
    }
    return list;
  }, [
    quickTarget.disabled,
    quickTarget.projectId,
    isQuickTargetGeneral,
    hub?.hubMode,
    hub?.activeProjectId,
    theme,
    setOpen,
    selectTask,
    closeMobileSidebar,
    setAddProjectOpen,
    setGlobalSettingsOpen,
    setTheme,
  ]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredTasks = useMemo(() => {
    if (!normalizedQuery) return allTasks.slice(0, 12);
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);
    return allTasks
      .filter((entry) => {
        const haystack = [
          entry.task.title,
          entry.task.id,
          entry.task.branch ?? "",
          entry.projectName,
          statusLabel(entry.task.derivedStatus),
        ]
          .join(" ")
          .toLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
      .slice(0, 30);
  }, [allTasks, normalizedQuery]);

  const filteredActions = useMemo(() => {
    if (!normalizedQuery) return actions;
    const terms = normalizedQuery.split(/\s+/).filter(Boolean);
    return actions.filter((action) => {
      const haystack = `${action.label} ${action.keywords}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [actions, normalizedQuery]);

  const flatEntries = useMemo<SearchResultEntry[]>(
    () => [...filteredTasks, ...filteredActions],
    [filteredTasks, filteredActions],
  );

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (flatEntries.length === 0) return 0;
      return Math.min(prev, flatEntries.length - 1);
    });
  }, [flatEntries.length]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-search-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const handleSelectEntry = useCallback(
    async (entry: SearchResultEntry) => {
      closedBySelectionRef.current = true;
      if (entry.kind === "action") {
        entry.run();
        return;
      }
      setOpen(false);
      if (hub?.hubMode && entry.projectId && entry.projectId !== activeProjectId) {
        await api.activateHubProject(entry.projectId).catch(() => {});
      }
      selectTask(entry.task.id, entry.projectId);
      closeMobileSidebar();
    },
    [hub?.hubMode, activeProjectId, selectTask, setOpen, closeMobileSidebar],
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatEntries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % flatEntries.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatEntries.length > 0) {
        setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
      }
    } else if (e.key === "Enter") {
      const selected = flatEntries[activeIndex];
      if (selected) {
        e.preventDefault();
        void handleSelectEntry(selected);
      }
    }
  };

  const renderActionIcon = (icon: SearchActionEntry["icon"]) => {
    switch (icon) {
      case "new":
        return <SquarePen aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
      case "add-project":
        return <FolderPlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
      case "settings":
        return <Settings aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
      case "theme-light":
        return <Sun aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
      case "theme-dark":
        return <Moon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
      case "theme-system":
        return <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup
        showCloseButton={false}
        data-testid="global-search-dialog"
        finalFocus={() =>
          closedBySelectionRef.current
            ? false
            : resolveSafeDialogFinalFocus(previousFocusRef.current)
        }
        className="max-w-xl gap-0 p-0"
      >
        <DialogTitle className="sr-only">全局搜索与快捷指令</DialogTitle>
        <DialogDescription className="sr-only">
          搜索所有项目的任务、分支或执行快捷操作
        </DialogDescription>

        <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="global-search-listbox"
            aria-activedescendant={flatEntries[activeIndex] ? `global-search-opt-${activeIndex}` : undefined}
            aria-label="搜索任务、分支或快捷操作"
            data-testid="global-search-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="搜索任务、分支、项目或快捷操作..."
            className="min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground sm:text-sm"
          />
          {query && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空搜索"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </div>

        <ScrollArea className="max-h-[min(60vh,420px)]">
          <div
            ref={listRef}
            id="global-search-listbox"
            role="listbox"
            className="p-2"
          >
            {isLoadingTasks && filteredTasks.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                正在加载任务...
              </div>
            ) : flatEntries.length === 0 ? (
              <div
                data-testid="global-search-empty"
                className="px-3 py-8 text-center text-xs text-muted-foreground"
              >
                未找到匹配「{query.trim()}」的任务或指令
              </div>
            ) : (
              <>
                {filteredTasks.length > 0 && (
                  <div className="mb-1">
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      {normalizedQuery ? "匹配的任务与会话" : "最近任务与会话"}
                    </div>
                    {filteredTasks.map((entry, idx) => {
                      const isActive = idx === activeIndex;
                      const indicator = resolveTaskIndicator(entry.task, {
                        isUnread: Boolean(unreadTasks[makeTaskUnreadKey(entry.projectId, entry.task.id)]),
                      });
                      const showInlineStatus =
                        entry.task.status !== "closed" &&
                        (indicator.tone === "running" ||
                          indicator.tone === "decision" ||
                          indicator.tone === "error" ||
                          indicator.tone === "ready");
                      return (
                        <button
                          key={entry.key}
                          id={`global-search-opt-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-search-index={idx}
                          data-testid={`global-search-task-${entry.task.id}`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => void handleSelectEntry(entry)}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-xs transition-colors",
                            isActive
                              ? "bg-accent text-accent-foreground"
                              : "text-foreground hover:bg-accent/60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {entry.isGeneral ? (
                              <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <span
                                className="flex size-3 shrink-0 items-center justify-center"
                              >
                                <span className="sr-only">{indicator.label}</span>
                                {indicator.tone === "running" ? (
                                  <Loader2 aria-hidden="true" className="size-3 animate-spin text-[var(--status-info-text)] motion-reduce:animate-none" />
                                ) : (
                                  <span aria-hidden="true" className={cn("size-2 rounded-full", taskIndicatorDotClass(indicator.tone))} />
                                )}
                              </span>
                            )}
                            <span className="min-w-0 truncate font-medium">
                              {entry.task.title}
                            </span>
                            {entry.task.branch && (
                              <span className="hidden max-w-[140px] truncate font-mono text-xs text-muted-foreground sm:inline">
                                {entry.task.branch}
                              </span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {showInlineStatus && (
                              <span className="text-xs text-[var(--text-tertiary)]">
                                {indicator.label}
                              </span>
                            )}
                            {entry.task.status === "closed" && (
                              <Badge size="sm" variant="outline" className="font-normal text-muted-foreground">
                                已关闭
                              </Badge>
                            )}
                            <span className="max-w-[110px] truncate text-xs text-muted-foreground">
                              {entry.projectName}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {filteredActions.length > 0 && (
                  <div className={cn(filteredTasks.length > 0 && "mt-2 border-t border-border pt-2")}>
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      快捷操作
                    </div>
                    {filteredActions.map((action, offset) => {
                      const idx = filteredTasks.length + offset;
                      const isActive = idx === activeIndex;
                      return (
                        <button
                          key={action.key}
                          id={`global-search-opt-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-search-index={idx}
                          data-testid={`global-search-action-${action.id}`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => void handleSelectEntry(action)}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-left text-xs transition-colors",
                            isActive
                              ? "bg-accent text-accent-foreground"
                              : "text-foreground hover:bg-accent/60",
                          )}
                        >
                          {renderActionIcon(action.icon)}
                          <span className="truncate font-medium">{action.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </ScrollArea>

        <div className="flex items-center justify-between border-t border-border bg-[var(--surface-sunken)] px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-3">
            <span>↑↓ 选择</span>
            <span>↵ 确认</span>
          </span>
          <span>Esc 关闭</span>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
