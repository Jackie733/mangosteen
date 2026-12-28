import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileDiff,
  FolderInput,
  FolderOpen,
  GitBranch,
  GitFork,
  Info,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  SlidersHorizontal,
  SquarePen,
  XCircle,
} from "lucide-react";
import {
  GENERAL_WORKSPACE_NAME,
  type TaskDetail,
} from "../../../../core/types.ts";
import type { HubProjectSummary, HubStateResponse } from "../../../api.ts";
import {
  formatDiffPillTitle,
  resolveDiffComparison,
  resolveDiffScopeStats,
} from "../../../lib/diffLabels.ts";
import type { QuickNewTaskTarget } from "../../../lib/quickNewTask.ts";
import { cn } from "../../../lib/utils.ts";
import { Button } from "../../ui/button.tsx";
import { Input } from "../../ui/input.tsx";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu.tsx";
import { Skeleton } from "../../ui/skeleton.tsx";
import { DesktopOpenInMenu } from "../DesktopOpenInMenu.tsx";
import {
  DesktopHubSwitcher,
  DesktopQuickBarButton,
  DesktopWindowControls,
  handleDesktopHeaderDoubleClick,
  useDesktopRuntimeInfo,
} from "../DesktopTitlebar.tsx";
import type { WorkspaceDeliveryController } from "../MangosteenWorkspace.tsx";
import { deriveLocalDeliveryReceipt, isLocalPushFailed } from "../TaskDeliveryBar.tsx";
import { TaskControlPopover } from "./TaskControlPopover.tsx";

export interface TaskHeaderProps {
  projectId: string | null;
  selectedTaskId: string | null;
  detail: TaskDetail | null;
  taskLoading: boolean;
  taskError: boolean;
  hub?: HubStateResponse;
  activeHubProject: HubProjectSummary | null;
  isGeneral: boolean;
  isBusy: boolean;
  scratchFileCount: number;
  sidebarOpen: boolean;
  desktopInboxOpen: boolean;
  rightPanelOpen: boolean;
  expandButtonRef: RefObject<HTMLButtonElement | null>;
  quickTarget: QuickNewTaskTarget;
  quickNewTaskTooltip: string;
  delivery: WorkspaceDeliveryController;
  onExpandSidebar: () => void;
  onQuickNewTask: () => void;
  onCommitTitle: (nextTitle: string) => Promise<void> | void;
  onToggleRightPanel: () => void;
  onOpenRightPanelTab: (tab: "diff" | "checks" | "files" | "plan" | "context") => void;
  onOpenPromote: () => void;
  onOpenHandoff: () => void;
  onSelectTask: (taskId: string, projectId?: string | null) => void;
}

type DeliveryDotTone = "brand" | "success" | "warning" | "danger" | "info" | "neutral";

const DOT_TONE_CLASS: Record<DeliveryDotTone, string> = {
  brand: "bg-[var(--brand)]",
  success: "bg-[var(--status-success-solid)]",
  warning: "bg-[var(--status-warning-solid)]",
  danger: "bg-[var(--status-danger-solid)]",
  info: "bg-[var(--status-info-solid)]",
  neutral: "bg-[var(--text-tertiary)]",
};

function resolveDeliveryPillSummary(delivery: WorkspaceDeliveryController): {
  label: string;
  shortHash?: string | null;
  tone: DeliveryDotTone;
  highlightBrand: boolean;
  title: string;
} {
  const view = delivery.view;
  const pr = view.pr;
  const localReceipt = deriveLocalDeliveryReceipt(view, Boolean(delivery.pushDelivery));

  if (view.barKind === "delivered_local" && localReceipt) {
    if (localReceipt.pushFailed) {
      return {
        label: "推送失败",
        tone: "warning",
        highlightBrand: false,
        title: `${localReceipt.headline}（推送失败：${localReceipt.pushError ?? "点击查看详情"}）`,
      };
    }
    return {
      label: localReceipt.shortLabel,
      shortHash: localReceipt.shortHash,
      tone: "success",
      highlightBrand: false,
      title: `${localReceipt.headline}${localReceipt.targetBranch ? ` (${localReceipt.targetBranch})` : ""}${localReceipt.shortHash ? ` · ${localReceipt.shortHash}` : ""}`,
    };
  }

  if (view.barKind === "delivered_pr" && pr) {
    return {
      label: `PR #${pr.number} 已合并`,
      tone: "success",
      highlightBrand: false,
      title: `PR #${pr.number} 已合并`,
    };
  }

  if (view.barKind === "pr_open" && pr) {
    const ci = pr.ciStatus;
    const ciSuffix =
      ci === "success"
        ? " · CI✓"
        : ci === "failure"
          ? " · CI✗"
          : ci === "pending"
            ? " · CI…"
            : "";
    const tone: DeliveryDotTone =
      ci === "failure"
        ? "danger"
        : ci === "pending"
          ? "warning"
          : ci === "success"
            ? "success"
            : "info";
    return {
      label: `PR #${pr.number}${ciSuffix}`,
      tone,
      highlightBrand: false,
      title: `PR #${pr.number} 开放中${ciSuffix}`,
    };
  }

  if (view.barKind === "pr_closed" && pr) {
    return {
      label: `PR #${pr.number} 已关闭`,
      tone: "neutral",
      highlightBrand: false,
      title: `PR #${pr.number} 已关闭`,
    };
  }

  if (view.barKind === "paused" && pr) {
    return {
      label: `PR #${pr.number}`,
      tone: "info",
      highlightBrand: false,
      title: `PR #${pr.number}（${view.busyReason === "waiting" ? "等待处理" : "执行中"}）`,
    };
  }

  if (view.barKind === "ready") {
    const tone: DeliveryDotTone =
      view.checksFailed || view.reviewStatus === "block"
        ? "danger"
        : view.checksStale || view.behindCommits > 0 || view.reviewStatus === "concern" || view.reviewStatus === "stale"
          ? "warning"
          : view.reviewStatus === "passed" && view.checksStatus === "passed"
            ? "success"
            : "brand";
    return {
      label: view.branchMode === "attach" ? "提交" : "交付",
      tone,
      highlightBrand: true,
      title: "打开任务交付与工程控制面板",
    };
  }

  return {
    label: "交付",
    tone: view.behindCommits > 0 ? "warning" : "neutral",
    highlightBrand: false,
    title: "打开工作区与交付控制面板",
  };
}

export function TaskHeader({
  projectId,
  selectedTaskId,
  detail,
  taskLoading,
  taskError,
  hub,
  activeHubProject,
  isGeneral,
  isBusy,
  scratchFileCount,
  sidebarOpen,
  desktopInboxOpen,
  rightPanelOpen,
  expandButtonRef,
  quickTarget,
  quickNewTaskTooltip,
  delivery,
  onExpandSidebar,
  onQuickNewTask,
  onCommitTitle,
  onToggleRightPanel,
  onOpenRightPanelTab,
  onOpenPromote,
  onOpenHandoff,
  onSelectTask,
}: TaskHeaderProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [controlPopoverOpen, setControlPopoverOpen] = useState(false);
  const deliveryTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setControlPopoverOpen(false);
    setEditingTitle(false);
  }, [projectId, selectedTaskId]);

  const { isDesktop, isMac, showMacTrafficLightInset } = useDesktopRuntimeInfo();
  const rightPanelShowing = rightPanelOpen && Boolean(selectedTaskId && detail);
  const showWindowControlsHere = isDesktop && !isMac && !rightPanelShowing;

  const commitTitle = () => {
    setEditingTitle(false);
    const clean = titleDraft.trim();
    if (!clean || clean === detail?.state.title) return;
    void onCommitTitle(clean);
  };

  const diffStats = detail?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const diffComparison = resolveDiffComparison(
    detail
      ? {
          baseBranch: detail.state.worktree.baseBranch,
          baseHead: detail.state.worktree.baseHead,
          branch: detail.state.worktree.branch,
          branchMode:
            detail.state.worktree.branchMode ?? (detail.state.worktree.enabled ? "spawn" : "main_dir"),
          isWorktree: Boolean(detail.state.worktree.enabled && detail.state.worktree.path),
          taskStatus: detail.state.status,
          deliveryCommitShortHash:
            detail.state.delivery?.shortHash ?? detail.state.delivery?.commitHash?.slice(0, 8) ?? null,
          deliveryMode: detail.state.delivery?.mode ?? null,
        }
      : null,
  );
  const diffScopeStats = resolveDiffScopeStats({ stats: diffStats });
  const hasDiff = !isGeneral && diffScopeStats.hasChanges;
  const diffPillTitle = formatDiffPillTitle(diffScopeStats, diffComparison);
  const latestChecks = isGeneral ? null : (detail?.state.latestChecks ?? null);

  const hasProvenance = Boolean(
    detail &&
      (detail.state.handedOffFrom ||
        (detail.state.handedOffTo?.length ?? 0) > 0 ||
        (detail.state.promotedTo?.length ?? 0) > 0),
  );

  const deliveryPillSummary = resolveDeliveryPillSummary(delivery);
  const localReceipt = deriveLocalDeliveryReceipt(delivery.view, Boolean(delivery.pushDelivery));
  const pushFailedExposed = isLocalPushFailed(delivery.view);
  const showHeaderReceiptAnchor = Boolean(
    !isGeneral &&
      detail &&
      delivery.view.barKind === "delivered_local" &&
      !pushFailedExposed &&
      localReceipt,
  );
  const pr = delivery.view.pr;
  const showHeaderPrLinkAnchor = Boolean(
    !isGeneral &&
      detail &&
      pr &&
      (delivery.view.barKind === "delivered_pr" ||
        delivery.view.barKind === "pr_open" ||
        delivery.view.barKind === "pr_closed" ||
        delivery.view.barKind === "paused"),
  );

  const showControlPill = Boolean(
    !desktopInboxOpen &&
      detail &&
      (!isGeneral || hasProvenance),
  );

  const hasSignalSegments = Boolean(
    (!rightPanelOpen && (hasDiff || Boolean(latestChecks) || (isGeneral && scratchFileCount > 0))) ||
      showControlPill,
  );

  return (
    <header
      data-testid="stage-header"
      data-tauri-drag-region={isDesktop ? "" : undefined}
      onDoubleClick={handleDesktopHeaderDoubleClick}
      className={cn(
        "flex h-12 shrink-0 select-none items-center justify-between gap-2.5 border-b border-border/70 bg-[var(--surface-paper)]",
        showMacTrafficLightInset && !sidebarOpen ? "pl-[78px]" : "pl-3 sm:pl-4",
        showWindowControlsHere ? "pr-0" : "pr-3 sm:pr-4",
      )}
    >
      {/* Left: Sidebar toggle (when collapsed) + Project / Inline-renameable Title + High-shrink branch pill */}
      <div
        data-tauri-drag-region={isDesktop ? "" : undefined}
        className="flex min-w-0 flex-1 items-center gap-2"
      >
        {!sidebarOpen && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              ref={expandButtonRef}
              size="icon-xs"
              variant="ghost"
              title="展开侧边栏"
              aria-label="展开侧边栏"
              aria-controls="mgs-sidebar"
              aria-expanded={sidebarOpen}
              data-testid="sidebar-expand-btn"
              onClick={onExpandSidebar}
            >
              <PanelLeft aria-hidden="true" className="size-4" />
            </Button>
            <Button
              size="icon-xs"
              variant={
                !desktopInboxOpen && selectedTaskId === null && !quickTarget.disabled && Boolean(hub)
                  ? "secondary"
                  : "ghost"
              }
              disabled={quickTarget.disabled || !hub}
              title={quickNewTaskTooltip}
              aria-label={quickTarget.projectName ? `新建任务（${quickTarget.projectName}）` : "新建任务"}
              data-testid="header-new-task-btn"
              onClick={onQuickNewTask}
            >
              <SquarePen aria-hidden="true" className="size-4" />
            </Button>
            {isDesktop && <DesktopHubSwitcher compact />}
          </div>
        )}

        {desktopInboxOpen ? (
          <span className="truncate text-sm font-semibold text-foreground">收件箱</span>
        ) : detail ? (
          <div className="flex min-w-0 items-center gap-1.5">
            {hub?.hubMode && !isGeneral && activeHubProject?.name && (
              <>
                <span className="hidden max-w-32 shrink-0 truncate text-xs font-medium text-[var(--text-tertiary)] lg:inline">
                  {activeHubProject.name}
                </span>
                <span aria-hidden="true" className="hidden text-xs text-[var(--text-tertiary)]/55 lg:inline">
                  /
                </span>
              </>
            )}
            {editingTitle ? (
              <Input
                size="sm"
                autoFocus
                aria-label="编辑任务标题"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitTitle}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="w-64 text-sm font-semibold"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTitleDraft(detail.state.title);
                  setEditingTitle(true);
                }}
                className="-mx-1 min-w-0 shrink truncate rounded-md px-1.5 py-1 text-sm font-semibold text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                title="点击重命名"
              >
                {detail.state.title}
              </button>
            )}
          </div>
        ) : selectedTaskId && taskLoading ? (
          <Skeleton className="h-4 w-36 rounded-md" data-testid="task-title-skeleton" />
        ) : selectedTaskId && taskError ? (
          <span className="text-sm font-medium text-destructive">
            {isGeneral ? "会话加载失败" : "任务加载失败"}
          </span>
        ) : null}

        {/* High-shrink-priority worktree branch pill: shrinks/truncates first before task title */}
        {!desktopInboxOpen && detail && isGeneral ? (
          <span
            data-testid="header-general-badge"
            className="hidden min-w-0 shrink-[100] items-center gap-1 overflow-hidden rounded-md border border-border/60 bg-[var(--surface-sunken)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex"
          >
            <MessageSquare aria-hidden="true" className="size-3 shrink-0 opacity-75" />
            <span className="truncate">{GENERAL_WORKSPACE_NAME}</span>
          </span>
        ) : !desktopInboxOpen &&
          detail &&
          (detail.state.worktree.branch || detail.state.worktree.branchMode === "main_dir") ? (() => {
          const wt = detail.state.worktree;
          const mode = wt.branchMode ?? (wt.enabled ? "spawn" : "main_dir");
          const headerBranchText =
            mode === "attach"
              ? `${wt.branch}（续写）`
              : mode === "main_dir"
                ? `主目录${wt.branch ? ` · ${wt.branch}` : ""}`
                : wt.baseBranch
                  ? `${wt.branch} → ${wt.baseBranch}`
                  : wt.branch;
          return (
            <span
              data-testid="header-branch-badge"
              title={
                mode === "attach"
                  ? `独立 Worktree 续写分支 ${wt.branch}${wt.baseBranch ? `（目标基线 ${wt.baseBranch}）` : ""}`
                  : mode === "main_dir"
                    ? `主目录直跑${wt.branch ? `（分支 ${wt.branch}）` : ""}`
                    : `独立 Worktree ${wt.branch}${wt.baseBranch ? ` → ${wt.baseBranch}` : ""}`
              }
              className="hidden max-w-[190px] min-w-0 shrink-[100] items-center gap-1 overflow-hidden rounded-md border border-border/60 bg-[var(--surface-sunken)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] md:inline-flex"
            >
              <GitBranch aria-hidden="true" className="size-3 shrink-0 opacity-75" />
              <span className="truncate">{headerBranchText}</span>
            </span>
          );
        })() : null}
      </div>

      {/* Right: Compact Signals & Delivery aggregate pill + Promote (General) + OpenIn/QuickBar + Overflow + RightPanel + WindowControls */}
      <div className="flex h-full shrink-0 items-center gap-1.5">
        {!desktopInboxOpen && detail && hasSignalSegments && (
          <div
            data-testid="header-signals-pill"
            className="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/70 bg-[var(--surface-sunken)] p-0.5"
          >
            {!rightPanelOpen && hasDiff && (
              <button
                type="button"
                data-testid="header-diff-pill"
                title={diffPillTitle}
                aria-label={diffPillTitle}
                onClick={() => onOpenRightPanelTab("diff")}
                className="inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-paper)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <FileDiff aria-hidden="true" className="size-3 text-[var(--text-tertiary)]" />
                <span className="font-mono text-[11.5px] tabular-nums">
                  {diffScopeStats.additions > 0 || diffScopeStats.deletions > 0 ? (
                    <>
                      <span className="text-[var(--status-success-text)]">{diffScopeStats.additionsLabel}</span>
                      {diffScopeStats.deletions > 0 && (
                        <span className="ms-1 text-[var(--status-danger-text)]">{diffScopeStats.deletionsLabel}</span>
                      )}
                    </>
                  ) : (
                    <span className="text-[var(--text-tertiary)]">{diffScopeStats.shortFileCountLabel}</span>
                  )}
                </span>
              </button>
            )}

            {!rightPanelOpen && latestChecks && (() => {
              const isPartial = Boolean(latestChecks.allPassed && latestChecks.partial && !detail.checksStale);
              const verifiedCount = latestChecks.results.filter(
                (r) => r.passed && !r.skipped && !r.cancelled && r.outcome !== "cancelled",
              ).length;
              const totalApplicable =
                isPartial && typeof latestChecks.applicableCount === "number"
                  ? latestChecks.applicableCount
                  : latestChecks.results.filter((r) => !r.skipped).length;
              return (
                <button
                  type="button"
                  data-testid="header-checks-pill"
                  onClick={() => onOpenRightPanelTab("checks")}
                  className="hidden h-[22px] items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--surface-paper)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:inline-flex"
                >
                  {latestChecks.allPassed ? (
                    <CheckCircle2
                      aria-hidden="true"
                      className={cn(
                        "size-3",
                        detail.checksStale
                          ? "text-[var(--status-warning-text)]"
                          : isPartial
                            ? "text-[var(--text-tertiary)]"
                            : "text-[var(--status-success-text)]",
                      )}
                    />
                  ) : (
                    <XCircle aria-hidden="true" className="size-3 text-[var(--status-danger-text)]" />
                  )}
                  <span
                    className={
                      !latestChecks.allPassed
                        ? "text-[var(--status-danger-text)]"
                        : detail.checksStale
                          ? "text-[var(--status-warning-text)]"
                          : "text-[var(--text-secondary)]"
                    }
                  >
                    {isPartial
                      ? `Checks ${verifiedCount}/${totalApplicable}`
                      : `Checks${detail.checksStale ? "·过期" : ""}`}
                  </span>
                </button>
              );
            })()}

            {!rightPanelOpen && isGeneral && scratchFileCount > 0 && (
              <button
                type="button"
                data-testid="header-files-pill"
                onClick={() => onOpenRightPanelTab("files")}
                className="inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-paper)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <FolderOpen aria-hidden="true" className="size-3 text-[var(--text-tertiary)]" />
                <span>文件</span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--text-tertiary)]">
                  {scratchFileCount}
                </span>
              </button>
            )}

            {showControlPill && selectedTaskId && (() => {
              const triggerEl = (
                <button
                  ref={deliveryTriggerRef}
                  type="button"
                  data-testid="header-delivery-trigger"
                  data-delivery-kind={delivery.view.barKind}
                  aria-label={
                    isGeneral
                      ? "查看任务溯源与关联"
                      : showHeaderReceiptAnchor
                        ? "查看交付详情与推送选项"
                        : undefined
                  }
                  title={isGeneral ? "查看任务溯源与关联" : deliveryPillSummary.title}
                  className={cn(
                    "inline-flex h-[22px] items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    !isGeneral && deliveryPillSummary.highlightBrand
                      ? "bg-[var(--brand-soft)] font-semibold text-[var(--brand-text)] hover:brightness-95 dark:hover:brightness-110"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-paper)] hover:text-foreground",
                  )}
                >
                  {!showHeaderReceiptAnchor && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        isGeneral ? DOT_TONE_CLASS.info : DOT_TONE_CLASS[deliveryPillSummary.tone],
                      )}
                    />
                  )}
                  {showHeaderReceiptAnchor ? (
                    <span>详情</span>
                  ) : (
                    <span>{isGeneral ? "关联任务" : deliveryPillSummary.label}</span>
                  )}
                  <ChevronDown aria-hidden="true" className="size-3 opacity-70" />
                </button>
              );

              const popoverNode = (
                <TaskControlPopover
                  open={controlPopoverOpen}
                  onOpenChange={setControlPopoverOpen}
                  trigger={triggerEl}
                  triggerRef={deliveryTriggerRef}
                  projectId={projectId}
                  taskId={selectedTaskId}
                  detail={detail}
                  hub={hub}
                  isGeneral={isGeneral}
                  isBusy={isBusy}
                  delivery={delivery}
                  onOpenRightPanelTab={onOpenRightPanelTab}
                  onSelectTask={onSelectTask}
                />
              );

              return (
                <>
                  {!isGeneral && !pushFailedExposed && (
                    <div
                      ref={delivery.receiptRef}
                      role={showHeaderReceiptAnchor ? "status" : undefined}
                      tabIndex={-1}
                      data-testid={showHeaderReceiptAnchor ? "delivery-bar-receipt" : undefined}
                      data-delivery-kind={showHeaderReceiptAnchor ? "delivered_local" : undefined}
                      className={
                        showHeaderReceiptAnchor
                          ? "inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-[11.5px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : "sr-only"
                      }
                    >
                      {showHeaderReceiptAnchor && localReceipt && (
                        <>
                          <CheckCircle2
                            aria-hidden="true"
                            className="size-3 shrink-0 text-[var(--status-success-text)]"
                          />
                          <span className="sr-only">{localReceipt.headline}</span>
                          <span aria-hidden="true" className="font-medium">
                            {localReceipt.shortLabel}
                          </span>
                          {localReceipt.targetBranch && (
                            <span
                              data-testid="delivery-receipt-branch"
                              className="hidden font-mono text-[11px] text-[var(--text-secondary)] lg:inline"
                            >
                              {localReceipt.targetBranch}
                            </span>
                          )}
                          {localReceipt.shortHash && (
                            <span
                              data-testid="delivery-receipt-hash"
                              className="hidden font-mono text-[11px] text-[var(--text-tertiary)] xl:inline"
                            >
                              {localReceipt.shortHash}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  {popoverNode}
                </>
              );
            })()}

            {showHeaderPrLinkAnchor && pr && (
              <a
                ref={delivery.prLinkRef}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                data-testid="header-pr-link"
                aria-label={`查看 PR #${pr.number}`}
                title={`在浏览器中打开 PR #${pr.number}`}
                className="inline-flex size-[22px] items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-paper)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            )}
          </div>
        )}

        {/* General Workspace direct "转入项目" CTA (NEVER buried inside overflow menu) */}
        {!desktopInboxOpen && detail && isGeneral && hub?.hubMode && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="header-promote-btn"
            aria-label="转入项目"
            title="将当前通用会话转入项目任务"
            onClick={onOpenPromote}
          >
            <FolderInput aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">转入项目</span>
          </Button>
        )}

        {!desktopInboxOpen && detail && !isGeneral && detail.state.worktree.path && (
          <DesktopOpenInMenu
            path={detail.state.worktree.path}
            nodeId={activeHubProject?.nodeId ?? null}
          />
        )}
        <DesktopQuickBarButton />

        {/* Overflow ⋯ menu (Handoff/Fork, Task Provenance/Info, Control shortcut) */}
        {!desktopInboxOpen && detail && (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  data-testid="header-overflow-menu-btn"
                  aria-label="更多任务操作"
                  title="更多任务操作"
                />
              }
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-48 max-w-72">
              <MenuGroup>
                {detail.state.status === "open" && (
                  <MenuItem data-testid="header-handoff-btn" onClick={onOpenHandoff}>
                    <GitFork aria-hidden="true" className="size-3.5" />
                    <span>交接新任务</span>
                  </MenuItem>
                )}
                {!isGeneral && (
                  <MenuItem
                    data-testid="overflow-open-control-btn"
                    onClick={() => setControlPopoverOpen(true)}
                  >
                    <SlidersHorizontal aria-hidden="true" className="size-3.5" />
                    <span>交付与工作区控制</span>
                  </MenuItem>
                )}
                <MenuItem
                  data-testid="overflow-open-context-btn"
                  onClick={() => onOpenRightPanelTab("context")}
                >
                  <Info aria-hidden="true" className="size-3.5" />
                  <span>任务信息与上下文</span>
                </MenuItem>
              </MenuGroup>

              {hasProvenance && (
                <>
                  <MenuSeparator />
                  <MenuGroup>
                    <MenuGroupLabel>任务溯源</MenuGroupLabel>
                    {detail.state.handedOffFrom && (
                      <MenuItem
                        onClick={() => onSelectTask(detail.state.handedOffFrom!.taskId, projectId)}
                      >
                        <GitFork aria-hidden="true" className="size-3.5" />
                        <span className="truncate">交接自 {detail.state.handedOffFrom.taskTitle}</span>
                        <ArrowUpRight aria-hidden="true" className="ms-auto size-3 opacity-60" />
                      </MenuItem>
                    )}
                    {detail.state.handedOffTo?.map((target) => (
                      <MenuItem
                        key={target.taskId}
                        onClick={() => onSelectTask(target.taskId, projectId)}
                      >
                        <GitFork aria-hidden="true" className="size-3.5" />
                        <span className="truncate">已交接至 {target.taskTitle}</span>
                        <ArrowUpRight aria-hidden="true" className="ms-auto size-3 opacity-60" />
                      </MenuItem>
                    ))}
                    {detail.state.promotedTo?.map((record) => {
                      const targetProj = hub?.projects?.find((p) => p.id === record.projectId) ?? null;
                      const disabled = Boolean(
                        (hub?.hubMode && !targetProj) || targetProj?.nodeOnline === false,
                      );
                      return (
                        <MenuItem
                          key={`${record.projectId}:${record.taskId}`}
                          disabled={disabled}
                          onClick={() => onSelectTask(record.taskId, record.projectId)}
                        >
                          <FolderInput aria-hidden="true" className="size-3.5" />
                          <span className="truncate">
                            {record.projectName} · {record.taskTitle}
                          </span>
                          <ArrowUpRight aria-hidden="true" className="ms-auto size-3 opacity-60" />
                        </MenuItem>
                      );
                    })}
                  </MenuGroup>
                </>
              )}
            </MenuPopup>
          </Menu>
        )}

        {!desktopInboxOpen && detail && (
          <Button
            size="icon-xs"
            variant={rightPanelOpen ? "secondary" : "ghost"}
            id="mgs-right-panel-toggle"
            data-testid="toggle-right-panel-btn"
            aria-label={
              isGeneral
                ? rightPanelOpen
                  ? "收起右侧会话详情面板"
                  : "展开右侧会话详情面板"
                : rightPanelOpen
                  ? "收起右侧工程面板"
                  : "展开右侧工程面板"
            }
            title={
              isGeneral
                ? rightPanelOpen
                  ? "收起右侧会话详情面板"
                  : "展开右侧会话详情面板"
                : rightPanelOpen
                  ? "收起右侧工程面板"
                  : "展开右侧工程面板"
            }
            aria-controls="mgs-right-panel"
            aria-expanded={rightPanelOpen}
            onClick={onToggleRightPanel}
          >
            <PanelRight aria-hidden="true" className="size-4" />
          </Button>
        )}

        {showWindowControlsHere && <DesktopWindowControls />}
      </div>
    </header>
  );
}
