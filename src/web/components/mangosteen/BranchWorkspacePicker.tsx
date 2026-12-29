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
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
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
    label: "独立工作区",
    shortLabel: "工作区",
    hint: "隔离副本运行，不影响主目录",
  },
  {
    id: "attach",
    label: "续写此分支",
    shortLabel: "续写",
    hint: "直接续写该分支历史，不影响主目录",
  },
  {
    id: "main_dir",
    label: "主目录直跑",
    shortLabel: "主目录",
    hint: "直接在项目主目录修改并运行",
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
  mobile = false,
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
  mobile?: boolean;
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
  const modeShortLabel = MODE_OPTIONS.find((m) => m.id === effectiveMode)?.shortLabel ?? "工作区";
  const activeModeMeta = MODE_OPTIONS.find((m) => m.id === activeMode) ?? MODE_OPTIONS[0]!;
  const triggerTitle = selectionError
    ? selectionError
    : `${modeShortLabel} · ${effectiveBranch}`;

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
              <span className="truncate text-xs text-muted-foreground">{item.subject}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-mono text-muted-foreground tabular-nums">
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
            className="shrink-0 px-1.5 text-xs text-muted-foreground"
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

  if (mobile) {
    const renderMobileBranchRow = (item: ProjectBranchItem) => {
      const isSelected =
        selection?.branch === item.name &&
        selection?.branchSource === item.source &&
        selection?.branchMode === activeMode;
      const isOccupiedWorktree = item.source === "local" && item.checkedOutIn === "worktree";
      const isMainCurrentInAttach = activeMode === "attach" && item.source === "local" && item.checkedOutIn === "main";
      const isBlockedRemote = activeMode !== "spawn" && item.source === "remote" && !item.remoteOnly;
      const isBlocked = (activeMode !== "spawn" && isOccupiedWorktree) || isBlockedRemote;
      const displayName = item.source === "remote" ? `${item.remoteName || "origin"}/${item.name}` : item.name;
      const testId = `branch-option-${item.source}-${item.name}`;

      return (
        <div
          key={item.refName}
          className="flex items-center border-t border-border/60 first:border-t-0"
        >
          <button
            type="button"
            data-testid={testId}
            disabled={isBlocked}
            onClick={() => handleSelectBranch(item)}
            className={cn(
              "flex min-h-[54px] min-w-0 flex-1 items-center justify-between gap-2.5 px-4 py-2.5 text-left transition-colors",
              isBlocked ? "opacity-50" : "active:bg-brand-soft",
              isSelected && "bg-brand-soft/60",
            )}
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    "truncate font-mono text-sm",
                    isSelected ? "font-semibold text-brand" : "text-foreground",
                  )}
                >
                  {displayName}
                </span>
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
                  <Badge
                    size="sm"
                    variant={item.remoteOnly ? "outline" : item.sameAsLocal ? "secondary" : "info"}
                    className="shrink-0"
                  >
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
                <p className="mt-0.5 truncate text-xs text-muted-foreground">{item.subject}</p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5 font-mono text-xs text-muted-foreground tabular-nums">
              {item.source === "local" && item.aheadRemote > 0 && (
                <span className="inline-flex items-center text-success-foreground">
                  <ArrowUp aria-hidden="true" className="size-3.5" />
                  {item.aheadRemote}
                </span>
              )}
              {item.source === "local" && item.behindRemote > 0 && (
                <span className="inline-flex items-center text-warning-foreground">
                  <ArrowDown aria-hidden="true" className="size-3.5" />
                  {item.behindRemote}
                </span>
              )}
              {isSelected && <Check aria-hidden="true" className="size-4.5 text-brand" />}
            </div>
          </button>

          {isOccupiedWorktree && item.checkedOutTaskId && onOpenTask && activeMode !== "spawn" && (
            <Button
              type="button"
              variant="ghost"
              className="mr-2 h-11 shrink-0 px-3 text-xs font-medium text-brand"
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
      <>
        <button
          type="button"
          disabled={disabled}
          aria-label={`分支与工作区模式：${modeShortLabel} ${effectiveBranch}`}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="composer-worktree-toggle"
          data-branch-mode={effectiveMode}
          data-branch-name={selection?.branch ?? fallbackBranch ?? ""}
          data-branch-source={selection?.branchSource ?? "local"}
          data-branch-invalid={selectionError ? "true" : undefined}
          onClick={() => !disabled && handleOpenChange(true)}
          className={cn(
            "inline-flex h-11 min-w-0 max-w-full shrink items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors active:bg-accent disabled:opacity-50",
            selectionError
              ? "border-destructive/40 bg-[var(--status-danger-soft)] text-[var(--status-danger-text)]"
              : effectiveMode === "attach"
                ? "border-brand/30 bg-brand-soft text-brand"
                : effectiveMode === "main_dir"
                  ? isNonDefault
                    ? "border-warning/40 bg-[var(--status-warning-soft)] text-[var(--status-warning-text)]"
                    : "border-border/80 bg-[var(--surface-sunken)] text-muted-foreground"
                  : "border-brand/30 bg-brand-soft text-brand",
          )}
        >
          <ModeIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="shrink-0">{modeShortLabel}</span>
          <span aria-hidden="true" className="opacity-45">·</span>
          <span className="min-w-0 truncate font-mono">{effectiveBranch}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-70" />
        </button>

        <Dialog open={disabled ? false : open} onOpenChange={handleOpenChange}>
          <DialogPopup
            className="mobile-sheet mobile-sheet-tall"
            data-testid="mobile-branch-sheet"
            closeProps={{ "aria-label": "关闭分支与工作区选择" }}
          >
            <DialogHeader>
              <DialogTitle>分支与工作区模式</DialogTitle>
            </DialogHeader>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Section A: Execution Mode Segmented Control */}
              <div className="shrink-0 border-b border-border bg-[var(--surface-sunken)] px-4 py-3">
                <div
                  role="radiogroup"
                  aria-label="分支执行模式"
                  className="mobile-segments"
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
                        className="text-xs font-medium"
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 px-0.5 text-xs leading-relaxed text-muted-foreground">
                  {activeModeMeta.hint}
                </p>
                {selectionError && (
                  <div
                    role="alert"
                    data-testid="branch-picker-selection-error"
                    className="mt-2 flex items-center gap-2 rounded-xl bg-[var(--status-danger-soft)] px-3 py-2 text-xs text-[var(--status-danger-text)]"
                  >
                    <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
                    <span>{selectionError}</span>
                  </div>
                )}
                {activeMode === "main_dir" && branches?.mainDirty && (
                  <div
                    role="status"
                    data-testid="branch-picker-main-dirty-hint"
                    className="mt-2 flex items-center gap-2 rounded-xl bg-[var(--status-warning-soft)] px-3 py-2 text-xs text-[var(--status-warning-text)] tabular-nums"
                  >
                    <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
                    <span>
                      主目录有 {branches.mainDirtyFilesCount || ""} 个未提交改动，切换其他分支将被拦截
                    </span>
                  </div>
                )}
              </div>

              {/* Section B: Search + Fetch + Create Branch (16px inputs to prevent iOS Safari zoom) */}
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-border/80 bg-[var(--surface-sunken)] px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
                  <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <input
                    type="search"
                    aria-label="搜索本地或远端分支"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    data-testid="branch-picker-search"
                    placeholder="搜索本地或远端分支…"
                    className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setQuery("")}
                      className="-mr-2 grid size-11 place-items-center text-muted-foreground"
                    >
                      <X aria-hidden="true" className="size-4" />
                    </button>
                  )}
                </div>
                {branches?.hasOriginRemote && (
                  <Button
                    type="button"
                    size="icon-xl"
                    variant="outline"
                    disabled={fetching}
                    data-testid="branch-picker-fetch-btn"
                    aria-label="刷新远端分支"
                    className="size-11 shrink-0 rounded-xl"
                    onClick={() => void handleFetchRemote()}
                  >
                    {fetching ? <Spinner className="size-4" /> : <RefreshCw aria-hidden="true" className="size-4" />}
                  </Button>
                )}
                <Button
                  type="button"
                  size="icon-xl"
                  variant={creatingOpen ? "secondary" : "outline"}
                  data-testid="branch-picker-new-btn"
                  aria-label="新建分支"
                  aria-expanded={creatingOpen}
                  className="size-11 shrink-0 rounded-xl"
                  onClick={() => {
                    setCreatingOpen((prev) => !prev);
                    setCreateError(null);
                  }}
                >
                  {creatingOpen ? <X aria-hidden="true" className="size-4" /> : <Plus aria-hidden="true" className="size-4" />}
                </Button>
              </div>

              {/* Inline Create Branch Form */}
              {creatingOpen && (
                <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface/60 px-4 py-3">
                  <div className="text-xs text-muted-foreground">
                    基于 <span className="font-mono font-medium text-foreground">{effectiveBranch}</span> 新建分支
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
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
                      className="h-11 min-w-0 flex-1 rounded-xl border border-border/80 bg-background px-3 font-mono text-[16px] text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand-soft"
                    />
                    <Button
                      type="button"
                      disabled={!newBranchName.trim() || creating}
                      loading={creating}
                      data-testid="branch-create-submit-btn"
                      className="mobile-primary h-11 shrink-0 px-4 font-medium"
                      onClick={() => void handleCreateBranch()}
                    >
                      创建
                    </Button>
                  </div>
                  {createError && <span role="alert" className="text-xs text-destructive-foreground">{createError}</span>}
                </div>
              )}

              {/* Section C: Grouped Branch List */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-6">
                {loading && !branches ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
                    <Spinner className="size-4" />
                    <span>加载分支列表…</span>
                  </div>
                ) : pinnedLocal.length === 0 && otherLocal.length === 0 && remoteList.length === 0 ? (
                  <div data-testid="branch-picker-empty" className="py-10 text-center text-sm text-muted-foreground">
                    未找到匹配的分支
                  </div>
                ) : (
                  <div className="flex flex-col gap-4">
                    {pinnedLocal.length > 0 && (
                      <div data-testid="branch-group-pinned">
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          常用 / 当前
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {pinnedLocal.map(renderMobileBranchRow)}
                        </div>
                      </div>
                    )}
                    {otherLocal.length > 0 && (
                      <div data-testid="branch-group-local">
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          本地分支
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {otherLocal.map(renderMobileBranchRow)}
                        </div>
                      </div>
                    )}
                    {remoteList.length > 0 && (
                      <div data-testid="branch-group-remote">
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          远端分支 (origin)
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {remoteList.map(renderMobileBranchRow)}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Sticky Done Footer */}
              <div className="shrink-0 border-t border-border bg-[var(--surface-floating)] px-4 py-3">
                <Button
                  type="button"
                  data-testid="mobile-branch-done-btn"
                  className="mobile-primary h-11 w-full font-medium"
                  onClick={() => handleOpenChange(false)}
                >
                  完成
                </Button>
              </div>
            </div>
          </DialogPopup>
        </Dialog>
      </>
    );
  }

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
                ? "bg-[var(--status-danger-soft)] text-[var(--status-danger-text)] hover:opacity-90"
                : effectiveMode === "attach"
                  ? "bg-brand-soft text-brand hover:bg-accent"
                  : effectiveMode === "main_dir"
                    ? isNonDefault
                      ? "bg-[var(--status-warning-soft)] text-[var(--status-warning-text)] hover:opacity-90"
                      : "text-muted-foreground"
                    : isNonDefault
                      ? "bg-brand-soft text-brand hover:bg-accent"
                      : "text-brand hover:bg-accent",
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
              className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--surface-sunken)] p-0.5"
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
                        ? "bg-[var(--surface-floating)] text-foreground shadow-elev-1"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 px-0.5 text-xs leading-4 text-muted-foreground">
              {activeModeMeta.hint}
            </p>
            {selectionError && (
              <div
                role="alert"
                data-testid="branch-picker-selection-error"
                className="mt-1.5 flex items-center gap-1.5 rounded-md bg-[var(--status-danger-soft)] px-2 py-1 text-xs text-[var(--status-danger-text)]"
              >
                <AlertTriangle aria-hidden="true" className="size-3 shrink-0" />
                <span>{selectionError}</span>
              </div>
            )}
            {activeMode === "main_dir" && branches?.mainDirty && (
              <div
                role="status"
                data-testid="branch-picker-main-dirty-hint"
                className="mt-1.5 flex items-center gap-1.5 rounded-md bg-[var(--status-warning-soft)] px-2 py-1 text-xs text-[var(--status-warning-text)] tabular-nums"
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
                title="刷新远端分支"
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
              title="新建本地分支"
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
            <div className="flex flex-col gap-1.5 border-b border-border bg-[var(--surface-sunken)] px-2.5 py-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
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
              {createError && <span role="alert" className="text-xs text-destructive-foreground">{createError}</span>}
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
                    <div className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                      常用 / 当前
                    </div>
                    {pinnedLocal.map(renderBranchRow)}
                  </div>
                )}
                {otherLocal.length > 0 && (
                  <div data-testid="branch-group-local" className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                      本地分支
                    </div>
                    {otherLocal.map(renderBranchRow)}
                  </div>
                )}
                {remoteList.length > 0 && (
                  <div data-testid="branch-group-remote" className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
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
