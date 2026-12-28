import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type {
  ProjectBranchItem,
  ProjectBranchesResponse,
  TaskBranchMode,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { cn } from "../../lib/utils.ts";
import type { BranchSelection } from "../../stores/lastBranchStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";

const MODE_OPTIONS: Array<{
  id: TaskBranchMode;
  label: string;
  shortLabel: string;
  hint: string;
}> = [
  {
    id: "spawn",
    label: "新建 Worktree",
    shortLabel: "Worktree",
    hint: "基于所选分支切出独立 task/* 沙箱，支持多任务并行且不动主目录",
  },
  {
    id: "attach",
    label: "续写此分支",
    shortLabel: "续写",
    hint: "在独立 Worktree 直接检出已有分支继续提交，保留既有历史且不动主目录",
  },
  {
    id: "main_dir",
    label: "主目录直跑",
    shortLabel: "主目录",
    hint: "直接在项目主目录运行；选择其他分支将在启动前安全切换主目录 HEAD",
  },
];

function formatSelectionPillBranch(selection: BranchSelection | null, fallbackBranch: string | null): string {
  const name = selection?.branch || fallbackBranch || "主目录";
  if (selection?.branchSource === "remote") {
    return `origin/${name}`;
  }
  return name;
}

function branchMatchesQuery(item: ProjectBranchItem, q: string): boolean {
  if (!q) return true;
  const hay = `${item.name} ${item.remoteName ? `${item.remoteName}/${item.name}` : ""} ${item.subject}`.toLowerCase();
  return hay.includes(q);
}

export function BranchWorkspacePicker({
  projectId,
  branches,
  loading,
  selection,
  selectionError = null,
  fallbackBranch,
  disabled = false,
  onChange,
  onOpenTask,
  onBranchesUpdated,
}: {
  projectId: string | null;
  branches: ProjectBranchesResponse | undefined;
  loading: boolean;
  selection: BranchSelection | null;
  selectionError?: string | null;
  fallbackBranch: string | null;
  disabled?: boolean;
  onChange: (next: BranchSelection) => void;
  onOpenTask?: (taskId: string) => void;
  onBranchesUpdated?: (next: ProjectBranchesResponse) => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMode, setActiveMode] = useState<TaskBranchMode>(selection?.branchMode ?? "spawn");
  const [fetching, setFetching] = useState(false);
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const effectiveMode: TaskBranchMode = selection?.branchMode ?? "spawn";
  const effectiveBranch = formatSelectionPillBranch(selection, fallbackBranch);
  const defaultBranch = branches?.defaultBranch ?? fallbackBranch;
  const isNonDefault =
    Boolean(selection?.branch) &&
    (selection!.branch !== defaultBranch || selection!.branchSource === "remote");

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setActiveMode(selection?.branchMode ?? "spawn");
      setQuery("");
      setCreateError(null);
    } else {
      setCreatingOpen(false);
    }
  };

  const handleModeSwitch = (mode: TaskBranchMode) => {
    setActiveMode(mode);
    const curBranch = selection?.branch || branches?.currentBranch || defaultBranch;
    const curSource = selection?.branchSource ?? "local";
    if (!curBranch) return;

    if (mode === "spawn") {
      onChange({ branchMode: "spawn", branch: curBranch, branchSource: curSource });
      return;
    }

    if (mode === "main_dir") {
      // If current selection is a non-remoteOnly remote branch or occupied by worktree, fall back to currentBranch.
      const localItem = branches?.local.find((b) => b.name === curBranch);
      if (curSource === "local" && localItem && localItem.checkedOutIn !== "worktree") {
        onChange({ branchMode: "main_dir", branch: curBranch, branchSource: "local" });
      } else if (curSource === "remote") {
        const remoteItem = branches?.remote.find((b) => b.name === curBranch);
        if (remoteItem?.remoteOnly) {
          onChange({ branchMode: "main_dir", branch: curBranch, branchSource: "remote" });
          return;
        }
      }
      if (branches?.currentBranch) {
        onChange({ branchMode: "main_dir", branch: branches.currentBranch, branchSource: "local" });
      }
      return;
    }

    // mode === "attach": only auto-apply if current branch is free; otherwise let user pick a branch below.
    if (curSource === "local") {
      const localItem = branches?.local.find((b) => b.name === curBranch);
      if (localItem && localItem.checkedOutIn === null) {
        onChange({ branchMode: "attach", branch: curBranch, branchSource: "local" });
      }
    } else {
      const remoteItem = branches?.remote.find((b) => b.name === curBranch);
      if (remoteItem?.remoteOnly) {
        onChange({ branchMode: "attach", branch: curBranch, branchSource: "remote" });
      }
    }
  };

  const handleSelectBranch = (item: ProjectBranchItem) => {
    if (activeMode === "attach") {
      if (item.source === "local" && item.checkedOutIn === "main") {
        onChange({ branchMode: "main_dir", branch: item.name, branchSource: "local" });
        showToast(
          `主目录当前已检出 ${item.name}，已切换为「主目录直跑」模式（如需独立沙箱请改选「新建 Worktree」）`,
          "info",
        );
        setOpen(false);
        return;
      }
      if (item.source === "local" && item.checkedOutIn === "worktree") {
        showToast(
          item.checkedOutTaskTitle
            ? `分支 ${item.name} 已被任务「${item.checkedOutTaskTitle}」占用；可点击跳转或改用「新建 Worktree」`
            : `分支 ${item.name} 已被其他 Worktree 占用`,
          "warning",
        );
        return;
      }
      if (item.source === "remote" && !item.remoteOnly) {
        showToast(`本地已存在同名分支 ${item.name}，请选择本地分支续写或改用「新建 Worktree」`, "warning");
        return;
      }
    } else if (activeMode === "main_dir") {
      if (item.source === "local" && item.checkedOutIn === "worktree") {
        showToast(`分支 ${item.name} 已被其他 Worktree 占用，无法在主目录同时检出`, "warning");
        return;
      }
      if (item.source === "remote" && !item.remoteOnly) {
        showToast(`本地已存在同名分支 ${item.name}，请直接选择本地分支`, "warning");
        return;
      }
    }

    onChange({
      branchMode: activeMode,
      branch: item.name,
      branchSource: item.source,
    });
    setOpen(false);
  };

  const handleFetchRemote = async () => {
    if (fetching) return;
    setFetching(true);
    try {
      const updated = await api.fetchProjectBranches(projectId);
      onBranchesUpdated?.(updated);
      showToast("已刷新远端分支列表", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "刷新远端分支失败", "error");
    } finally {
      setFetching(false);
    }
  };

  const handleCreateBranch = async () => {
    const cleanName = newBranchName.trim();
    const fromBranch = selection?.branch || branches?.currentBranch || defaultBranch || "";
    const fromSource = selection?.branchSource ?? "local";
    if (!cleanName || !fromBranch || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const res = await api.createProjectBranch(
        { newBranch: cleanName, fromBranch, fromSource },
        projectId,
      );
      onBranchesUpdated?.(res.branches);
      const nextMode: TaskBranchMode = activeMode === "main_dir" ? "main_dir" : "attach";
      onChange({
        branchMode: nextMode,
        branch: res.branch.name,
        branchSource: "local",
      });
      setNewBranchName("");
      setCreatingOpen(false);
      setOpen(false);
      showToast(`已创建分支 ${res.branch.name}`, "success");
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "创建分支失败");
    } finally {
      setCreating(false);
    }
  };

  const trimmedQuery = query.trim().toLowerCase();
  const { pinnedLocal, otherLocal, remoteList } = useMemo(() => {
    const allLocal = branches?.local ?? [];
    const allRemote = branches?.remote ?? [];
    const filteredLocal = allLocal.filter((b) => branchMatchesQuery(b, trimmedQuery));
    const filteredRemote = allRemote.filter((b) => {
      if (!branchMatchesQuery(b, trimmedQuery)) return false;
      if (!b.sameAsLocal) return true;
      const isSelectedRemote = selection?.branchSource === "remote" && selection.branch === b.name;
      return isSelectedRemote || trimmedQuery.includes("origin/");
    });
    const pinned = filteredLocal.filter((b) => b.isCurrent || b.isDefault);
    const others = filteredLocal.filter((b) => !b.isCurrent && !b.isDefault);
    return { pinnedLocal: pinned, otherLocal: others, remoteList: filteredRemote };
  }, [branches, trimmedQuery, selection]);

  const ModeIcon = selectionError
    ? AlertTriangle
    : effectiveMode === "attach"
      ? GitCommitHorizontal
      : effectiveMode === "main_dir"
        ? FolderGit2
        : GitBranch;
  const modeShortLabel = MODE_OPTIONS.find((m) => m.id === effectiveMode)?.shortLabel ?? "Worktree";
  const activeModeMeta = MODE_OPTIONS.find((m) => m.id === activeMode) ?? MODE_OPTIONS[0]!;
  const triggerTitle = selectionError
    ? selectionError
    : effectiveMode === "spawn"
      ? `新建独立 Worktree（基于 ${effectiveBranch}）· 点击切换分支或执行模式`
      : effectiveMode === "attach"
        ? `独立 Worktree 续写已有分支 ${effectiveBranch} · 点击切换分支或执行模式`
        : `直接在项目主目录运行（分支 ${effectiveBranch}）· 点击切换分支或执行模式`;

  const renderBranchRow = (item: ProjectBranchItem) => {
    const isSelected =
      selection?.branch === item.name &&
      selection?.branchSource === item.source &&
      selection?.branchMode === activeMode;
    const isOccupiedWorktree = item.source === "local" && item.checkedOutIn === "worktree";
    const isMainCurrentInAttach = activeMode === "attach" && item.source === "local" && item.checkedOutIn === "main";
    const isBlockedRemote = activeMode !== "spawn" && item.source === "remote" && !item.remoteOnly;
    const isBlocked =
      (activeMode !== "spawn" && isOccupiedWorktree) || isBlockedRemote;

    const displayName = item.source === "remote" ? `${item.remoteName || "origin"}/${item.name}` : item.name;
    const testId = `branch-option-${item.source}-${item.name}`;

    return (
      <div key={item.refName} className="flex items-center gap-1">
        <button
          type="button"
          data-testid={testId}
          disabled={isBlocked}
          onClick={() => handleSelectBranch(item)}
          title={
            isOccupiedWorktree && item.checkedOutTaskTitle
              ? `已被任务「${item.checkedOutTaskTitle}」占用`
              : item.subject || displayName
          }
          className={cn(
            "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
            isBlocked
              ? "cursor-not-allowed opacity-50"
              : "cursor-pointer hover:bg-accent hover:text-accent-foreground",
            isSelected && "bg-brand-soft/70 font-medium text-brand",
          )}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-xs">{displayName}</span>
              {item.isCurrent && (
                <Badge size="sm" variant="secondary" className="shrink-0">
                  当前
                </Badge>
              )}
              {item.isDefault && !item.isCurrent && (
                <Badge size="sm" variant="outline" className="shrink-0">
                  默认
                </Badge>
              )}
              {item.source === "remote" && (
                <Badge size="sm" variant={item.remoteOnly ? "outline" : item.sameAsLocal ? "secondary" : "info"} className="shrink-0">
                  {item.remoteOnly ? "远端" : item.sameAsLocal ? "与本地同步" : "origin 最新"}
                </Badge>
              )}
              {isMainCurrentInAttach && (
                <Badge size="sm" variant="warning" className="shrink-0">
                  主目录已检出
                </Badge>
              )}
              {isOccupiedWorktree && (
                <Badge size="sm" variant="warning" className="shrink-0">
                  {activeMode === "spawn" ? "任务中" : "任务占用"}
                </Badge>
              )}
            </div>
            {item.subject && (
              <span className="truncate text-[11px] text-muted-foreground">{item.subject}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[11px] font-mono text-muted-foreground tabular-nums">
            {item.source === "local" && item.aheadRemote > 0 && (
              <span className="inline-flex items-center text-success-foreground" title={`领先远端 ${item.aheadRemote} 提交`}>
                <ArrowUp aria-hidden="true" className="size-3" />
                {item.aheadRemote}
              </span>
            )}
            {item.source === "local" && item.behindRemote > 0 && (
              <span className="inline-flex items-center text-warning-foreground" title={`落后远端 ${item.behindRemote} 提交`}>
                <ArrowDown aria-hidden="true" className="size-3" />
                {item.behindRemote}
              </span>
            )}
            {isSelected && <Check aria-hidden="true" className="size-3.5 text-brand" />}
          </div>
        </button>
        {isOccupiedWorktree && item.checkedOutTaskId && onOpenTask && activeMode !== "spawn" && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="shrink-0 px-1.5 text-[11px] text-muted-foreground"
            title={`跳转到占用该分支的任务「${item.checkedOutTaskTitle ?? item.checkedOutTaskId}」`}
            onClick={() => {
              setOpen(false);
              onOpenTask(item.checkedOutTaskId!);
            }}
          >
            查看
          </Button>
        )}
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            data-testid="composer-worktree-toggle"
            data-branch-mode={effectiveMode}
            data-branch-name={selection?.branch ?? fallbackBranch ?? ""}
            data-branch-source={selection?.branchSource ?? "local"}
            data-branch-invalid={selectionError ? "true" : undefined}
            title={triggerTitle}
            className={cn(
              "max-w-[230px] gap-1",
              selectionError
                ? "bg-destructive/12 text-destructive hover:bg-destructive/20"
                : effectiveMode === "attach"
                  ? "bg-brand-soft/60 text-brand hover:bg-brand-soft"
                  : effectiveMode === "main_dir"
                    ? isNonDefault
                      ? "bg-warning/12 text-warning-foreground hover:bg-warning/20"
                      : "text-muted-foreground"
                    : isNonDefault
                      ? "bg-brand-soft/60 text-brand hover:bg-brand-soft"
                      : "text-brand hover:bg-brand-soft",
            )}
          >
            <ModeIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="shrink-0">{modeShortLabel}</span>
            <span aria-hidden="true" className="opacity-50">·</span>
            <span className="truncate font-mono">{effectiveBranch}</span>
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
          </Button>
        }
      />
      <PopoverPopup
        align="start"
        side="top"
        sideOffset={6}
        data-testid="branch-workspace-popover"
        className="w-[min(390px,calc(100vw-2rem))] overflow-hidden rounded-xl p-0"
        viewportClassName="p-0"
      >
        <div className="flex flex-col">
          {/* Section A: 3-way Execution Mode Segmented Control */}
          <div className="border-b border-border p-2">
            <div
              role="radiogroup"
              aria-label="分支执行模式"
              className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-0.5"
            >
              {MODE_OPTIONS.map((opt) => {
                const selected = activeMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`branch-mode-${opt.id}`}
                    onClick={() => handleModeSwitch(opt.id)}
                    className={cn(
                      "rounded-md px-2 py-1 text-xs font-medium transition-colors",
                      selected
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 px-0.5 text-[11px] leading-4 text-muted-foreground">
              {activeModeMeta.hint}
            </p>
            {selectionError && (
              <div
                role="alert"
                data-testid="branch-picker-selection-error"
                className="mt-1.5 flex items-center gap-1.5 rounded-md bg-destructive/12 px-2 py-1 text-[11px] text-destructive"
              >
                <AlertTriangle aria-hidden="true" className="size-3 shrink-0" />
                <span>{selectionError}</span>
              </div>
            )}
            {activeMode === "main_dir" && branches?.mainDirty && (
              <div
                role="status"
                data-testid="branch-picker-main-dirty-hint"
                className="mt-1.5 flex items-center gap-1.5 rounded-md bg-warning/12 px-2 py-1 text-[11px] text-warning-foreground"
              >
                <AlertTriangle aria-hidden="true" className="size-3 shrink-0" />
                <span>
                  主目录有 {branches.mainDirtyFilesCount || ""} 个未提交改动，切换其他分支将被拦截
                </span>
              </div>
            )}
          </div>

          {/* Section B: Search + Fetch + Create Branch */}
          <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5">
            <div className="relative flex min-w-0 flex-1 items-center">
              <Search aria-hidden="true" className="pointer-events-none absolute start-2 size-3.5 text-muted-foreground" />
              <Input
                size="sm"
                aria-label="搜索本地或远端分支"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                data-testid="branch-picker-search"
                placeholder="搜索本地或远端分支…"
                className="h-7 ps-7 text-xs"
              />
            </div>
            {branches?.hasOriginRemote && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={fetching}
                data-testid="branch-picker-fetch-btn"
                title="拉取远端最新分支（git fetch --prune）"
                aria-label="刷新远端分支"
                onClick={() => void handleFetchRemote()}
              >
                {fetching ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden="true" className="size-3.5" />}
              </Button>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant={creatingOpen ? "secondary" : "ghost"}
              data-testid="branch-picker-new-btn"
              title="基于当前所选分支新建本地分支"
              aria-label="新建分支"
              aria-expanded={creatingOpen}
              onClick={() => {
                setCreatingOpen((prev) => !prev);
                setCreateError(null);
              }}
            >
              {creatingOpen ? <X aria-hidden="true" className="size-3.5" /> : <Plus aria-hidden="true" className="size-3.5" />}
            </Button>
          </div>

          {/* Inline Create Branch Form */}
          {creatingOpen && (
            <div className="flex flex-col gap-1.5 border-b border-border bg-muted/40 px-2.5 py-2">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>
                  基于 <span className="font-mono text-foreground">{effectiveBranch}</span> 新建分支
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  size="sm"
                  autoFocus
                  aria-label="新分支名称"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleCreateBranch();
                    }
                    if (e.key === "Escape") {
                      setCreatingOpen(false);
                    }
                  }}
                  data-testid="branch-create-input"
                  placeholder="例如 feat/new-module"
                  className="h-7 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="xs"
                  disabled={!newBranchName.trim() || creating}
                  loading={creating}
                  data-testid="branch-create-submit-btn"
                  onClick={() => void handleCreateBranch()}
                >
                  创建
                </Button>
              </div>
              {createError && <span role="alert" className="text-[11px] text-destructive">{createError}</span>}
            </div>
          )}

          {/* Section C: Grouped Branch List */}
          <ScrollArea className="h-auto" viewportProps={{ className: "max-h-[280px] p-1.5" }} overscrollContain>
            {loading && !branches ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>加载分支列表…</span>
              </div>
            ) : pinnedLocal.length === 0 && otherLocal.length === 0 && remoteList.length === 0 ? (
              <div data-testid="branch-picker-empty" className="py-6 text-center text-xs text-muted-foreground">
                未找到匹配的分支
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {pinnedLocal.length > 0 && (
                  <div data-testid="branch-group-pinned" className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
                      常用 / 当前
                    </div>
                    {pinnedLocal.map(renderBranchRow)}
                  </div>
                )}
                {otherLocal.length > 0 && (
                  <div data-testid="branch-group-local" className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
                      本地分支
                    </div>
                    {otherLocal.map(renderBranchRow)}
                  </div>
                )}
                {remoteList.length > 0 && (
                  <div data-testid="branch-group-remote" className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
                      远端分支 (origin)
                    </div>
                    {remoteList.map(renderBranchRow)}
                  </div>
                )}
              </div>
            )}
          </ScrollArea>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
