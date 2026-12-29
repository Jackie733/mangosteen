import { lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  History,
  PanelBottom,
  RefreshCw,
  RotateCcw,
  TerminalSquare,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskCheckResult } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import { applyAuthoritativeTaskDetail, invalidateProjectTasks, qk, queryClient, useHubStateQuery, useProjectQuery, useScratchFilesQuery, useTaskDetailQuery, useWorktreeOverlapsQuery } from "../../queries.ts";
import { formatCheckFixPrompt } from "../../../core/check_fix_prompt.ts";
import { resolveRememberedModelTarget } from "../../lib/models.ts";
import { resolveNodeHarnesses, resolveNodeModelVisibility } from "../../lib/nodeScope.ts";
import { formatDiffCommentsPrompt } from "../../lib/diffComments.ts";
import type { ShellTier } from "../../hooks/useActiveShell.ts";
import { hasOpenFloatingPopup, hasOpenModalDialog, trapTabKey } from "../../lib/focusTrap.ts";
import {
  formatDiffTabTitle,
  resolveDiffComparison,
  resolveDiffScopeStats,
  type DiffComparisonInput,
} from "../../lib/diffLabels.ts";
import { resolveTaskRuntimeState } from "../../lib/taskRuntimeState.ts";
import { EMPTY_DRAFT, useDraftStore } from "../../stores/draftStore.ts";
import { pipelinePhaseKey, useStreamStore } from "../../stores/streamStore.ts";
import { useLastModelStore } from "../../stores/lastModelStore.ts";
import { RIGHT_PANEL_MIN_WIDTH, useUiStore, type RightPanelTab } from "../../stores/uiStore.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuSub, MenuSubPopup, MenuSubTrigger, MenuTrigger } from "../ui/menu.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Tabs, TabsList, TabsTab } from "../ui/tabs.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { ChecksTab } from "./ChecksTab.tsx";
import { ContextTab } from "./ContextTab.tsx";
import {
  handleDesktopHeaderDoubleClick,
  useDesktopRuntimeInfo,
} from "./DesktopTitlebar.tsx";
import { AuditSubTabs, type AuditSubTab } from "./inspector/AuditSubTabs.tsx";
import { FullscreenArtifactOverlay } from "./inspector/FullscreenArtifactOverlay.tsx";
import { PlanDocumentPreview } from "./PlanDocumentPreview.tsx";
import { RepoFilePreview } from "./RepoFilePreview.tsx";
import { RunsTab } from "./RunsTab.tsx";
import { ScratchFilesTab } from "./ScratchFilesTab.tsx";
import { TaskDiffView } from "./TaskDiffView.tsx";
import { MangosteenPanel } from "./MangosteenPanel.tsx";
import type { DiffFileTarget, RepoFileTarget, ScratchFileTarget, WorkspaceDeliveryController, WorkspaceDiffQueryState } from "./MangosteenWorkspace.tsx";

const LazyTerminalTab = lazy(() => import("./TerminalTab.tsx"));

const DUAL_TERMINAL_DEFAULT_HEIGHT = 260;
const DUAL_TERMINAL_MIN_HEIGHT = 160;

function resizeLimit(panel: HTMLElement): number {
  const computed = Number.parseFloat(getComputedStyle(panel).maxWidth);
  if (Number.isFinite(computed) && computed > 0) return computed;
  const workspace = panel.closest(".mangosteen-workspace");
  if (workspace) {
    const w = workspace.clientWidth || workspace.getBoundingClientRect().width;
    return Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(w * 0.68, w - 420));
  }
  return RIGHT_PANEL_MIN_WIDTH;
}

function useIsLargeViewport(): boolean {
  const [isLarge, setIsLarge] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1440px)").matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1440px)");
    const sync = () => setIsLarge(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return isLarge;
}

function findActiveRightPanelScroller(panel: HTMLElement | null): HTMLElement | null {
  if (!panel) return null;
  return (
    panel.querySelector<HTMLElement>('[data-testid="task-diff-patch"]') ??
    panel.querySelector<HTMLElement>('[data-testid="repo-file-preview"] .overflow-auto') ??
    panel.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
  );
}

function useIsRightPanelOverlay(): boolean {
  const [isOverlay, setIsOverlay] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 959px)").matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 959px)");
    const sync = () => setIsOverlay(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return isOverlay;
}

function RightPanelFrame({
  open,
  modal = false,
  panelRef,
  children,
}: {
  open: boolean;
  modal?: boolean;
  panelRef?: React.Ref<HTMLDivElement>;
  children?: ReactNode;
}) {
  const width = useUiStore((s) => s.rightPanelWidth);
  const setWidth = useUiStore((s) => s.setRightPanelWidth);
  const handleRef = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState<number>();
  const [workspaceWidth, setWorkspaceWidth] = useState<number>();
  const drag = useRef<{ id: number; x: number; width: number; max: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const handle = handleRef.current!;
    const panel = handle.parentElement!;
    const workspace = handle.closest(".mangosteen-workspace")!;
    const updateLimit = () => {
      setLimit(resizeLimit(panel));
      setWorkspaceWidth(workspace.clientWidth || workspace.getBoundingClientRect().width);
    };
    updateLimit();
    const observer = new ResizeObserver(updateLimit);
    observer.observe(workspace);
    observer.observe(workspace.parentElement!);
    return () => observer.disconnect();
  }, [open]);

  function resizeTo(nextWidth: number, max: number) {
    const maxPx = Math.max(RIGHT_PANEL_MIN_WIDTH, Math.floor(max));
    const clamped = Math.min(maxPx, Math.max(RIGHT_PANEL_MIN_WIDTH, Math.round(nextWidth)));
    setWidth(clamped);
  }

  function resetToDefaultRatio() {
    const handle = handleRef.current;
    if (!handle) {
      setWidth(null);
      return;
    }
    const panel = handle.parentElement!;
    const workspace = handle.closest(".mangosteen-workspace");
    const max = resizeLimit(panel);
    const w = workspace ? (workspace.clientWidth || workspace.getBoundingClientRect().width) : workspaceWidth;
    if (!w || !Number.isFinite(w)) {
      setWidth(null);
      return;
    }
    const target48 = Math.round(w * 0.48);
    resizeTo(target48, max);
  }

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    const handle = event.currentTarget;
    const panel = handle.parentElement!;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      width: panel.getBoundingClientRect().width,
      max: resizeLimit(panel),
    };
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = "true";
    handle.focus({ preventScroll: true });
    event.preventDefault();
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    resizeTo(start.width + start.x - event.clientX, limit ?? start.max);
  }

  function stopResize(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    const panel = event.currentTarget.parentElement!;
    const currentWidth = panel.getBoundingClientRect().width;
    const max = resizeLimit(panel);
    switch (event.key) {
      case "ArrowLeft": resizeTo(currentWidth + 16, max); break;
      case "ArrowRight": resizeTo(currentWidth - 16, max); break;
      case "Home": resizeTo(RIGHT_PANEL_MIN_WIDTH, max); break;
      case "End": resizeTo(max, max); break;
      default: return;
    }
    event.preventDefault();
  }

  const defaultValueNow =
    workspaceWidth !== undefined && limit !== undefined
      ? Math.min(workspaceWidth * 0.5, limit)
      : limit;
  const valueNow =
    limit === undefined
      ? undefined
      : width === null
        ? defaultValueNow
        : Math.min(width, limit);

  return (
    <MangosteenPanel
      side="right"
      open={open}
      width={width}
      modal={modal}
      drawerKind="overlay-right-panel"
      panelRef={panelRef}
    >
      <div
        ref={handleRef}
        className="right-panel-resizer"
        role="separator"
        tabIndex={0}
        title="拖动调整右侧工程面板宽度（双击重置为 48%）"
        aria-label="调整右侧工程面板宽度"
        aria-controls="mgs-right-panel"
        aria-orientation="vertical"
        aria-valuemin={Math.min(RIGHT_PANEL_MIN_WIDTH, limit ?? RIGHT_PANEL_MIN_WIDTH)}
        aria-valuemax={limit}
        aria-valuenow={valueNow}
        onDoubleClick={resetToDefaultRatio}
        onPointerDown={startResize}
        onPointerMove={resize}
        onPointerUp={(event) => {
          resize(event);
          stopResize(event);
        }}
        onPointerCancel={stopResize}
        onLostPointerCapture={stopResize}
        onKeyDown={resizeWithKeyboard}
      />
      {children}
    </MangosteenPanel>
  );
}

export function RightPanel({
  delivery,
  diffQuery,
  diffTarget,
  onConsumeDiffTarget,
  repoFileTarget,
  onCloseRepoFile,
  scratchTarget,
  onConsumeScratchTarget,
  shellTier = "expanded",
}: {
  delivery: WorkspaceDeliveryController;
  diffQuery: WorkspaceDiffQueryState;
  diffTarget?: DiffFileTarget | null;
  onConsumeDiffTarget?: (id: number) => void;
  repoFileTarget?: RepoFileTarget | null;
  onCloseRepoFile?: () => void;
  scratchTarget?: ScratchFileTarget | null;
  onConsumeScratchTarget?: (id: number) => void;
  shellTier?: ShellTier;
}) {
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const rightTab = useUiStore((s) => s.rightTab);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const setRightTab = useUiStore((s) => s.setRightTab);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setHasUnsavedPlanEdit = useUiStore((s) => s.setHasUnsavedPlanEdit);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const addMention = useDraftStore((s) => s.addMention);
  const addPlanQuote = useDraftStore((s) => s.addPlanQuote);
  const patchDraft = useDraftStore((s) => s.patchDraft);
  const addDiffComment = useDraftStore((s) => s.addDiffComment);
  const removeDiffComment = useDraftStore((s) => s.removeDiffComment);
  const clearDiffComments = useDraftStore((s) => s.clearDiffComments);
  const currentDraft = useDraftStore((s) => (selectedTaskId ? (s.draftsByKey[selectedTaskId] ?? EMPTY_DRAFT) : EMPTY_DRAFT));
  const diffComments = currentDraft.diffComments ?? [];

  const enabled = rightPanelOpen && Boolean(selectedTaskId);
  const projectKey = activeProjectId ?? "__local__";
  const rememberedReviewer = useLastModelStore((s) => s.reviewerTargetsByProject[projectKey] ?? null);
  const rememberReviewerModel = useLastModelStore((s) => s.rememberReviewerModel);
  const { data: projectData } = useProjectQuery(activeProjectId, enabled);
  const isGeneral = activeProjectId === GENERAL_WORKSPACE_ID || projectData?.workspaceKind === "general";
  const { data: taskData, dataUpdatedAt: taskDataUpdatedAt } = useTaskDetailQuery(activeProjectId, selectedTaskId, enabled);
  const activeRuns = useStreamStore((s) => s.activeRuns);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const endedPhasesByTask = useStreamStore((s) => s.endedPhasesByTask);
  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const runtime = resolveTaskRuntimeState({
    projectId: activeProjectId,
    taskId: selectedTaskId,
    taskData,
    dataUpdatedAt: taskDataUpdatedAt,
    activeRuns,
    streamPipelinePhase: phaseKey ? (phasesByTask[phaseKey] ?? null) : null,
    endedRuns: phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [],
    endedPhases: phaseKey ? (endedPhasesByTask[phaseKey] ?? []) : [],
  });
  const { data: hubData } = useHubStateQuery(enabled);
  const { data: overlapData } = useWorktreeOverlapsQuery(activeProjectId, enabled && !isGeneral);
  const { data: scratchFilesData } = useScratchFilesQuery(activeProjectId, selectedTaskId, enabled && isGeneral);
  const scratchFileCount = scratchFilesData?.files?.length ?? 0;
  const taskOverlaps = selectedTaskId ? (overlapData?.overlaps?.[selectedTaskId] ?? []) : [];
  const { data: diffData, isLoading: diffLoading, isFetching: diffFetching, isError: diffFailed, refetch: refetchDiff } =
    diffQuery;

  const busyInvocationRef = useRef(0);
  const [busyState, setBusyState] = useState<{ key: string; token: number } | null>(null);
  const busyAction = busyState?.key ?? null;
  const [editingPlan, setEditingPlan] = useState(false);
  const [planDraft, setPlanDraft] = useState("");
  useEffect(() => {
    const dirty = editingPlan && planDraft !== (taskData?.detail.planMarkdown ?? "");
    setHasUnsavedPlanEdit(dirty);
    return () => setHasUnsavedPlanEdit(false);
  }, [editingPlan, planDraft, taskData?.detail.planMarkdown, setHasUnsavedPlanEdit]);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [dualTerminalOpen, setDualTerminalOpen] = useState(false);
  const [dualTerminalHeight, setDualTerminalHeight] = useState(DUAL_TERMINAL_DEFAULT_HEIGHT);
  const dualDragRef = useRef<{ id: number; y: number; height: number; containerHeight: number } | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const lastAuditSubTabRef = useRef<AuditSubTab>("context");
  const [rollbackTarget, setRollbackTarget] = useState<{
    hash: string;
    shortHash: string;
    taskId: string;
    projectId: string | null;
  } | null>(null);
  const [forceCleanupConfirm, setForceCleanupConfirm] = useState<{
    taskId: string;
    projectId: string | null;
  } | null>(null);
  const deliveryTrigger = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(rightPanelOpen);
  const isOverlayViewport = useIsRightPanelOverlay();
  const isLargeViewport = useIsLargeViewport();
  const isOverlayRightPanel = isOverlayViewport && rightPanelOpen && Boolean(selectedTaskId && taskData);
  const { isDesktop } = useDesktopRuntimeInfo();

  const openFullscreen = useCallback(() => {
    const scroller = findActiveRightPanelScroller(panelRef.current);
    savedScrollTopRef.current = scroller ? scroller.scrollTop : null;
    setFullscreenOpen(true);
  }, []);

  const closeFullscreen = useCallback(() => {
    setFullscreenOpen(false);
    const savedScroll = savedScrollTopRef.current;
    savedScrollTopRef.current = null;
    window.requestAnimationFrame(() => {
      if (savedScroll !== null) {
        const scroller = findActiveRightPanelScroller(panelRef.current);
        if (scroller) scroller.scrollTop = savedScroll;
      }
      document.querySelector<HTMLElement>('[data-testid="right-panel-fullscreen-btn"]')?.focus({ preventScroll: true });
    });
  }, []);

  // Restore focus to right-panel toggle if panel closes while focus was inside it (preventing inert drop to body).
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = rightPanelOpen;
    if (wasOpen && !rightPanelOpen) {
      const active = document.activeElement;
      const panel = panelRef.current;
      if (
        !hasOpenModalDialog() &&
        (!active || active === document.body || (panel && panel.contains(active)))
      ) {
        document.getElementById("mgs-right-panel-toggle")?.focus();
      }
    }
  }, [rightPanelOpen]);

  // Keyboard Escape dismissal (and Tab focus trap in narrow overlay mode) with focus return to #mgs-right-panel-toggle.
  useEffect(() => {
    if (!rightPanelOpen || !selectedTaskId || !taskData) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (hasOpenModalDialog()) return;
      const panel = panelRef.current;
      if (event.key === "Escape") {
        if (event.defaultPrevented || hasOpenFloatingPopup() || editingPlan || fullscreenOpen) return;
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable ||
            Boolean(target.closest(".xterm")))
        ) {
          return;
        }
        const focusInsidePanel = Boolean(panel && document.activeElement && panel.contains(document.activeElement));
        if (isOverlayViewport || focusInsidePanel) {
          event.preventDefault();
          setRightPanelOpen(false);
          document.getElementById("mgs-right-panel-toggle")?.focus();
        }
        return;
      }
      if (event.key === "Tab" && isOverlayViewport && !hasOpenFloatingPopup()) {
        trapTabKey(event, panel);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rightPanelOpen, selectedTaskId, taskData, isOverlayViewport, editingPlan, fullscreenOpen, setRightPanelOpen]);

  // Reset task-local editing and destructive confirmation state whenever the selected task or project changes
  // so drafts or dialogs from Task A can never leak into or execute against Task B.
  useEffect(() => {
    busyInvocationRef.current += 1;
    setBusyState(null);
    setEditingPlan(false);
    setPlanDraft("");
    setFullscreenOpen(false);
    setDualTerminalOpen(false);
    savedScrollTopRef.current = null;
    setRollbackTarget(null);
    setForceCleanupConfirm(null);
  }, [activeProjectId, selectedTaskId]);

  useEffect(() => {
    if (!rightPanelOpen && fullscreenOpen) {
      setFullscreenOpen(false);
    }
  }, [rightPanelOpen, fullscreenOpen]);

  if (!selectedTaskId || !taskData) return <RightPanelFrame open={false} />;

  const { detail, preview } = taskData;
  const state = detail.state;
  const harnesses = resolveNodeHarnesses(hubData, activeProjectId);
  const modelVisibility = resolveNodeModelVisibility(hubData, activeProjectId);
  const reviewerTarget = hubData
    ? resolveRememberedModelTarget(harnesses, rememberedReviewer, modelVisibility) ??
      resolveConversationTarget(harnesses, state.runs, modelVisibility)
    : null;
  const hasPlan = detail.planMarkdown !== null;
  const canShowPlan = hasPlan || editingPlan;
  const effectiveTab: RightPanelTab = isGeneral
    ? rightTab === "runs" || rightTab === "context" || (rightTab === "plan" && canShowPlan)
      ? rightTab
      : "files"
    : rightTab === "files" ||
        (rightTab === "file" && !repoFileTarget) ||
        (rightTab === "plan" && !canShowPlan)
      ? "diff"
      : rightTab;
  const diffStats = diffData?.diffStats ?? detail.diffStats;
  const branchMode = state.worktree.branchMode ?? (state.worktree.enabled ? "spawn" : "main_dir");
  const diffComparisonInput: DiffComparisonInput = {
    baseBranch: diffData?.baseBranch ?? state.worktree.baseBranch,
    baseHead: diffData?.baseHead ?? null,
    branch: diffData?.branch ?? state.worktree.branch,
    branchMode: diffData?.branchMode ?? branchMode,
    isWorktree: diffData?.isWorktree ?? Boolean(state.worktree.enabled && state.worktree.path),
    taskStatus: state.status,
    deliveryCommitShortHash: state.delivery?.shortHash ?? state.delivery?.commitHash?.slice(0, 8) ?? null,
    deliveryMode: state.delivery?.mode ?? null,
    filesScope: diffData?.observation.filesScope ?? null,
    baselineAvailable: diffData?.observation.baselineAvailable ?? true,
  };
  const diffComparison = resolveDiffComparison(diffComparisonInput);
  const diffScopeStats = resolveDiffScopeStats({
    stats: diffStats,
    displayedFilesCount: diffData?.observation ? diffData.observation.files.length : null,
    diffTruncated: diffData?.observation.diffTruncated,
  });
  const hasChanges = diffScopeStats.totalFiles > 0;
  const hasDiff = diffScopeStats.hasChanges;
  const latestChecks = state.latestChecks ?? null;
  const checksPartial = Boolean(latestChecks?.allPassed && latestChecks?.partial && !detail.checksStale);
  const checksVerifiedCount = latestChecks
    ? latestChecks.results.filter((r) => r.passed && !r.skipped && !r.cancelled && r.outcome !== "cancelled").length
    : 0;
  const checksApplicableCount = latestChecks
    ? latestChecks.partial && typeof latestChecks.applicableCount === "number"
      ? latestChecks.applicableCount
      : latestChecks.results.filter((r) => !r.skipped).length
    : 0;
  const checksTabStatus = !latestChecks
    ? "none"
    : !latestChecks.allPassed
      ? "failed"
      : detail.checksStale
        ? "stale"
        : checksPartial
          ? "partial"
          : "passed";
  const checksTabTitle = !latestChecks
    ? "检查"
    : !latestChecks.allPassed
      ? detail.checksStale
        ? "检查 · 存在失败项（已过期）"
        : "检查 · 存在失败项"
      : detail.checksStale
        ? "检查 · 已过期"
        : checksPartial
          ? `检查 · 已验证 ${checksVerifiedCount}/${checksApplicableCount}`
          : "检查 · 已通过";
  const diffTabTitle = formatDiffTabTitle(diffScopeStats, diffComparison);
  const isClosed = state.status === "closed";
  const canDeliver = !isClosed && Boolean(state.worktree.path);
  const pr = state.delivery?.pr;
  const checkpoints = !isClosed ? diffData?.wipCheckpoints : undefined;
  const targetBaseLabel = diffData?.baseBranch || state.worktree.baseBranch || "主干";
  const branchLabel =
    branchMode === "attach" && state.worktree.branch
      ? `${state.worktree.branch}（续写${diffData?.baseBranch ? ` · 目标 ${diffData.baseBranch}` : ""}）`
      : branchMode === "main_dir"
        ? `主目录${state.worktree.branch ? ` · ${state.worktree.branch}` : ""}`
        : `${state.worktree.branch || "主工作区"}${diffData?.baseBranch ? ` → ${diffData.baseBranch}` : ""}`;
  const failedChecks = state.latestChecks && !state.latestChecks.allPassed;
  const reviewWarning = state.latestReview?.verdict === "block" && !detail.reviewStale;
  const deliveryBusy = busyAction !== null || delivery.isSubmitting;

  const runAction = async (key: string, fn: () => Promise<void>) => {
    const token = ++busyInvocationRef.current;
    setBusyState({ key, token });
    try {
      await fn();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    } finally {
      setBusyState((curr) => (curr?.token === token ? null : curr));
    }
  };

  const handleRunReview = () => {
    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    const targetReviewer = reviewerTarget;
    const dispatch = runtime.isTaskBusy ? "queue" : "send";
    return runAction("review", async () => {
      if (!targetReviewer) return;
      const res = await api.dispatchTurn(
        targetTaskId,
        {
          text: "/review",
          runnerOverride: targetReviewer,
          dispatch,
        },
        targetProjectId,
      );
      invalidateProjectTasks(targetProjectId, targetTaskId);
      showToast(
        res.result.kind === "queued" ? "已加入队列，当前运行结束后执行代码审查" : "已开始代码审查",
        "info",
      );
    });
  };
  const handleRunChecks = (opts?: { forceFresh?: boolean }) => {
    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    return runAction("checks", async () => {
      const res = await api.runTaskChecks(
        targetTaskId,
        { postSystemMessage: false, forceFresh: opts?.forceFresh === true },
        targetProjectId,
      );
      invalidateProjectTasks(targetProjectId, targetTaskId);
      showToast(
        res.snapshot.allPassed ? "所有 Checks 已通过" : "存在失败的 Check",
        res.snapshot.allPassed ? "success" : "error",
      );
    });
  };

  const handleAskFixChecks = (failedResults: TaskCheckResult[]) => {
    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    return runAction("fix-checks", async () => {
      const text = formatCheckFixPrompt(failedResults);
      if (!text) return;
      const res = await api.dispatchTurn(
        targetTaskId,
        { text, mode: "auto", dispatch: "send" },
        targetProjectId,
      );
      applyAuthoritativeTaskDetail(targetProjectId, res.detail, {
        preserveWorkspaceDerivedStats: true,
        upsertTaskList: true,
      });
      void queryClient.invalidateQueries({ queryKey: targetProjectId ? ["tasks", targetProjectId] : ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(
        res.result.kind === "queued"
          ? "修复指令已加入待发队列，本轮结束后自动执行"
          : "已发送给主程修复失败的 Checks",
        "info",
      );
    });
  };

  const handleSavePlan = () => {
    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    const draftContent = planDraft;
    return runAction("plan", async () => {
      await api.saveTaskPlan(targetTaskId, draftContent, targetProjectId);
      const liveUi = useUiStore.getState();
      if (liveUi.selectedTaskId === targetTaskId && liveUi.activeProjectId === targetProjectId) {
        setEditingPlan(false);
      }
      invalidateProjectTasks(targetProjectId, targetTaskId);
      showToast("已保存 plan.md", "success");
    });
  };

  const isAuditTab = effectiveTab === "context" || effectiveTab === "runs";
  if (effectiveTab === "context" || effectiveTab === "runs") {
    lastAuditSubTabRef.current = effectiveTab;
  }
  const topTabValue = isAuditTab ? "audit" : effectiveTab;
  const canShowDualTerminal = isLargeViewport && effectiveTab === "diff" && !isGeneral && !isClosed;
  const showDualTerminal = canShowDualTerminal && dualTerminalOpen;
  const canFullscreen =
    effectiveTab === "diff" ||
    (effectiveTab === "plan" && !editingPlan) ||
    (effectiveTab === "file" && Boolean(repoFileTarget)) ||
    (effectiveTab === "terminal" && !isClosed);

  const overlapFileCount = Array.from(new Set(taskOverlaps.flatMap((o) => o.files))).length;

  const startDualTerminalResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dualDragRef.current) return;
    const handle = event.currentTarget;
    const container = handle.parentElement;
    const containerHeight = container ? container.getBoundingClientRect().height : 700;
    dualDragRef.current = {
      id: event.pointerId,
      y: event.clientY,
      height: dualTerminalHeight,
      containerHeight,
    };
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = "true";
    event.preventDefault();
  };

  const moveDualTerminalResize = (event: PointerEvent<HTMLDivElement>) => {
    const start = dualDragRef.current;
    if (start?.id !== event.pointerId) return;
    const maxH = Math.max(DUAL_TERMINAL_MIN_HEIGHT, Math.round(start.containerHeight * 0.65));
    const nextH = Math.min(maxH, Math.max(DUAL_TERMINAL_MIN_HEIGHT, Math.round(start.height + (start.y - event.clientY))));
    setDualTerminalHeight(nextH);
  };

  const stopDualTerminalResize = (event: PointerEvent<HTMLDivElement>) => {
    if (dualDragRef.current?.id !== event.pointerId) return;
    dualDragRef.current = null;
    delete event.currentTarget.dataset.dragging;
  };

  const handlePlanAskQuote = (quoteText: string, question: string): boolean => {
    const res = addPlanQuote(selectedTaskId, quoteText);
    if (!res.ok) {
      showToast(res.message, "error");
      return false;
    }
    const followUp = question.trim() || "请进一步解释这段方案：";
    const prevText = useDraftStore.getState().getDraft(selectedTaskId).text.trim();
    patchDraft(selectedTaskId, { text: prevText ? `${prevText}\n\n${followUp}` : followUp });
    return true;
  };

  const renderTerminalBody = () =>
    isClosed ? (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
        <span>任务已关闭，重新打开后可使用工作区终端。</span>
      </div>
    ) : (
      <Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>加载中…</span>
          </div>
        }
      >
        <LazyTerminalTab
          key={`${activeProjectId ?? "__local__"}:${selectedTaskId}`}
          projectId={activeProjectId}
          taskId={selectedTaskId}
        />
      </Suspense>
    );

  const renderPlanBody = (inFullscreen = false) => (
    <div className={inFullscreen ? "mx-auto flex w-full max-w-[820px] flex-col gap-3" : "flex flex-col gap-3"}>
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
        <span className="font-mono text-xs font-semibold text-foreground">plan.md</span>
        <div className="flex shrink-0 gap-2">
          {editingPlan ? (
            <>
              <Button
                size="xs"
                disabled={busyAction !== null}
                loading={busyAction === "plan"}
                onClick={() => void handleSavePlan()}
              >
                保存
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setEditingPlan(false)}>
                取消
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setPlanDraft(detail.planMarkdown ?? "");
                setEditingPlan(true);
                if (inFullscreen) setFullscreenOpen(false);
              }}
            >
              编辑
            </Button>
          )}
        </div>
      </div>

      {editingPlan ? (
        <Textarea
          aria-label="编辑 plan.md"
          rows={18}
          value={planDraft}
          onChange={(e) => setPlanDraft(e.target.value)}
          className="font-mono text-xs leading-relaxed"
        />
      ) : (
        <PlanDocumentPreview
          content={detail.planMarkdown ?? ""}
          identity={`${activeProjectId}/${selectedTaskId}/${detail.planMarkdown ?? ""}`}
          disabled={isClosed}
          onEdit={() => {
            setPlanDraft(detail.planMarkdown ?? "");
            setEditingPlan(true);
            if (inFullscreen) setFullscreenOpen(false);
          }}
          onAddQuote={(text) => {
            const res = addPlanQuote(selectedTaskId, text);
            if (!res.ok) {
              showToast(res.message, "error");
              return false;
            }
            return true;
          }}
          onAskQuote={handlePlanAskQuote}
        />
      )}
    </div>
  );

  const diffViewElement = effectiveTab === "diff" ? (
        <TaskDiffView
          key={`${activeProjectId}/${selectedTaskId}`}
          projectId={activeProjectId}
          taskId={selectedTaskId}
          worktreePath={detail.state.worktree.path ?? null}
          nodeId={hubData?.projects.find((p) => p.id === activeProjectId)?.nodeId ?? null}
          comparison={diffComparisonInput}
          observation={diffData?.observation}
          stats={diffData?.diffStats ?? detail.diffStats}
          request={{ loading: diffLoading, fetching: diffFetching, failed: diffFailed, refresh: () => void refetchDiff() }}
          panelOpen={rightPanelOpen}
          targetFile={diffTarget}
          onTargetConsumed={onConsumeDiffTarget}
          onMention={(path) => {
            addMention(selectedTaskId, { path });
            document.getElementById("mgs-composer-input")?.focus();
          }}
          diffComments={diffComments}
          canComment={!isClosed}
          sendingFix={busyAction === "diff-comments-fix"}
          onAddDiffComment={(item) => {
            addDiffComment(selectedTaskId, item);
          }}
          onRemoveDiffComment={(id) => {
            removeDiffComment(selectedTaskId, id);
          }}
          onClearDiffComments={() => {
            clearDiffComments(selectedTaskId);
          }}
          onInsertDiffComments={() => {
            const prompt = formatDiffCommentsPrompt(diffComments);
            if (!prompt) return;
            const prevText = currentDraft.text.trim();
            patchDraft(selectedTaskId, { text: prevText ? `${prevText}\n\n${prompt}` : prompt });
            for (const filePath of new Set(diffComments.map((c) => c.path))) {
              addMention(selectedTaskId, { path: filePath });
            }
            clearDiffComments(selectedTaskId);
            showToast("已将 Diff 批注放入输入框", "success");
            document.getElementById("mgs-composer-input")?.focus();
          }}
          onSendDiffCommentsFix={() => {
            const prompt = formatDiffCommentsPrompt(diffComments);
            if (!prompt) return;
            const mentions = Array.from(new Set(diffComments.map((c) => c.path))).map((path) => ({ path }));
            void runAction("diff-comments-fix", async () => {
              const target =
                currentDraft.runnerOverride ??
                resolveConversationTarget(harnesses, state.runs, modelVisibility);
              await api.dispatchTurn(
                selectedTaskId,
                {
                  text: prompt,
                  mentions,
                  mode: "auto",
                  runnerOverride: target ?? undefined,
                },
                activeProjectId,
              );
              clearDiffComments(selectedTaskId);
              invalidateProjectTasks(activeProjectId, selectedTaskId);
              showToast("已打包 Diff 批注发送给主程修复", "success");
            });
          }}
          signals={(failedChecks || detail.checksStale || reviewWarning || (detail.behindCommits ?? 0) > 0 || taskOverlaps.length > 0) && (
            <>
              {failedChecks && (
                <span className="font-medium text-destructive" title="Checks 有失败项">
                  Checks 失败
                </span>
              )}
              {detail.checksStale && (
                <>
                  {failedChecks && <span aria-hidden="true" className="text-muted-foreground/60">·</span>}
                  <span
                    className="font-medium text-warning-foreground"
                    title={detail.checksBaseDrifted ? "主干已推进，Checks 基于旧基线" : "代码有新改动，Checks 已过期"}
                  >
                    {detail.checksBaseDrifted ? "Checks 基线过期" : "Checks 已过期"}
                  </span>
                </>
              )}
              {reviewWarning && (
                <>
                  {(failedChecks || detail.checksStale) && (
                    <span aria-hidden="true" className="text-muted-foreground/60">·</span>
                  )}
                  <span className="font-medium text-warning-foreground" title="代码审查存在阻塞建议">
                    审查有阻塞
                  </span>
                </>
              )}
              {(detail.behindCommits ?? 0) > 0 && (
                <>
                  {(failedChecks || detail.checksStale || reviewWarning) && (
                    <span aria-hidden="true" className="text-muted-foreground/60">·</span>
                  )}
                  <button
                    type="button"
                    data-testid="diff-behind-main-warning"
                    title={`${targetBaseLabel} 已新增 ${detail.behindCommits} 个提交，点击将最新 ${targetBaseLabel} 同步到当前沙箱`}
                    disabled={busyAction !== null}
                    className="inline-flex cursor-pointer items-center gap-1 font-medium text-warning-foreground underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() =>
                      void runAction("sync", async () => {
                        const res = await api.syncWorktree(selectedTaskId, activeProjectId);
                        invalidateProjectTasks(activeProjectId, selectedTaskId);
                        showToast(res.message, res.conflict ? "warning" : "success");
                      })
                    }
                  >
                    <RefreshCw aria-hidden="true" className="size-3" />
                    <span>落后 {targetBaseLabel} {detail.behindCommits} 提交</span>
                  </button>
                </>
              )}
              {taskOverlaps.length > 0 && (
                <>
                  {(failedChecks || detail.checksStale || reviewWarning || (detail.behindCommits ?? 0) > 0) && (
                    <span aria-hidden="true" className="text-muted-foreground/60">·</span>
                  )}
                  <button
                    type="button"
                    data-testid="diff-overlap-warning"
                    title={taskOverlaps
                      .map((o) => `与「${o.taskTitle}」共享：${o.files.join(", ")}`)
                      .join("\n")}
                    className="inline-flex cursor-pointer items-center gap-1 font-medium text-warning-foreground underline-offset-2 hover:underline"
                    onClick={() => {
                      if (taskOverlaps.length === 1) {
                        selectTask(taskOverlaps[0]!.taskId, activeProjectId);
                      } else {
                        showToast(
                          taskOverlaps
                            .map((o) => `「${o.taskTitle}」(${o.files.slice(0, 2).join(", ")}${o.files.length > 2 ? "…" : ""})`)
                            .join("；"),
                          "warning",
                        );
                      }
                    }}
                  >
                    <GitCompareArrows aria-hidden="true" className="size-3" />
                    <span>并行冲突 · {overlapFileCount} 文件</span>
                  </button>
                </>
              )}
            </>
          )}
          delivery={(canDeliver || pr || state.worktree.branch || Boolean(checkpoints?.length)) && (
            <Menu>
              <MenuTrigger render={<Button ref={deliveryTrigger} size="xs" variant="ghost" data-testid="task-diff-delivery" />}>
                交付 <ChevronDown aria-hidden="true" className="size-3" />
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-48 max-w-72">
                <MenuGroup>
                  <MenuGroupLabel className="flex items-center gap-2 font-mono">
                    <GitBranch aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="truncate" title={branchLabel}>{branchLabel}</span>
                  </MenuGroupLabel>
                  {canDeliver && (
                    <>
                      {branchMode === "attach" && (
                        <MenuItem
                          data-testid="deliver-commit-open-btn"
                          disabled={!hasChanges || deliveryBusy}
                          onClick={() => delivery.openForm("commit", deliveryTrigger.current)}
                        >
                          <GitCommitHorizontal aria-hidden="true" className="size-3.5" /> 整理提交 / 推送
                        </MenuItem>
                      )}
                      {(branchMode !== "attach" || (Boolean(diffData?.baseBranch || state.worktree.baseBranch) && (diffData?.baseBranch || state.worktree.baseBranch) !== state.worktree.branch)) && (
                        <MenuItem
                          data-testid="deliver-merge-open-btn"
                          disabled={!hasChanges || deliveryBusy}
                          onClick={() => delivery.openForm("merge", deliveryTrigger.current)}
                        >
                          <GitMerge aria-hidden="true" className="size-3.5" />{" "}
                          {targetBaseLabel !== "主干" && targetBaseLabel !== "main" && targetBaseLabel !== "master"
                            ? `合入 ${targetBaseLabel}`
                            : branchMode === "attach"
                              ? `合入 ${targetBaseLabel}`
                              : "合入主干"}
                        </MenuItem>
                      )}
                      {diffData?.remoteProvider && (
                        <MenuItem data-testid="deliver-pr-open-btn" disabled={!hasChanges || deliveryBusy}
                          onClick={() => delivery.openForm("pr", deliveryTrigger.current)}>
                          <GitPullRequest aria-hidden="true" className="size-3.5" /> {delivery.view.isPrUpdate ? "更新 PR" : "创建 PR"}
                        </MenuItem>
                      )}
                    </>
                  )}
                  {pr && (
                    <>
                      <MenuItem render={<a href={pr.url} target="_blank" rel="noreferrer" />}>
                        <ExternalLink aria-hidden="true" className="size-3.5" /> PR #{pr.number} · {pr.state}
                      </MenuItem>
                      <MenuItem disabled={deliveryBusy} onClick={() => delivery.syncPr(deliveryTrigger.current)}>
                        <RefreshCw aria-hidden="true" className="size-3.5" /> 同步 PR 状态
                      </MenuItem>
                    </>
                  )}
                </MenuGroup>
                {canDeliver && (
                  <>
                    <MenuSeparator />
                    <MenuItem disabled={deliveryBusy} onClick={() =>
                      void runAction("sync-main", async () => {
                        const res = await api.syncWorktree(selectedTaskId, activeProjectId);
                        invalidateProjectTasks(activeProjectId, selectedTaskId);
                        showToast(res.message, res.conflict ? "error" : "success");
                      })
                    }>
                      <RefreshCw aria-hidden="true" className="size-3.5" /> 同步最新 {targetBaseLabel}
                    </MenuItem>
                    {!hasPlan && (
                      <MenuItem onClick={() => {
                        setPlanDraft(`# ${state.title}\n\n`);
                        setEditingPlan(true);
                        setRightTab("plan");
                      }}>
                        <FileText aria-hidden="true" className="size-3.5" /> 新建 plan.md
                      </MenuItem>
                    )}
                  </>
                )}
                {checkpoints && checkpoints.length > 0 && (
                  <MenuSub>
                    <MenuSubTrigger><History aria-hidden="true" className="size-3.5" /> WIP 检查点 ({checkpoints.length})</MenuSubTrigger>
                    <MenuSubPopup className="min-w-52 max-w-72">
                      {checkpoints.map((cp) => (
                        <MenuItem key={cp.hash} disabled={deliveryBusy} title={cp.subject}
                          onClick={() =>
                            setRollbackTarget({
                              hash: cp.hash,
                              shortHash: cp.shortHash,
                              taskId: selectedTaskId,
                              projectId: activeProjectId,
                            })
                          }>
                          <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">{cp.shortHash}</span>
                          <span className="truncate">{cp.subject}</span>
                        </MenuItem>
                      ))}
                    </MenuSubPopup>
                  </MenuSub>
                )}
                {canDeliver && (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" disabled={deliveryBusy} onClick={() => {
                      const targetTaskId = selectedTaskId;
                      const targetProjectId = activeProjectId;
                      void runAction("cleanup-wt", async () => {
                        const res = await api.cleanupWorktree(targetTaskId, false, targetProjectId);
                        if (!res.cleaned && res.hadUnsavedWork) {
                          const liveUi = useUiStore.getState();
                          if (liveUi.selectedTaskId === targetTaskId && liveUi.activeProjectId === targetProjectId) {
                            setForceCleanupConfirm({ taskId: targetTaskId, projectId: targetProjectId });
                          }
                          return;
                        }
                        invalidateProjectTasks(targetProjectId, targetTaskId);
                        showToast("已清理 Worktree", "success");
                      });
                    }}>
                      <Trash2 aria-hidden="true" className="size-3.5" /> 清理 Worktree
                    </MenuItem>
                  </>
                )}
              </MenuPopup>
            </Menu>
          )}
        />
      ) : null;

  const diffWithOptionalTerminal = effectiveTab === "diff" ? (
    showDualTerminal ? (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="inspector-dual-view">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{diffViewElement}</div>
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="调整底部终端高度"
          title="拖动调整底部终端高度（双击重置）"
          data-testid="dual-terminal-resizer"
          className="dual-terminal-resizer"
          onDoubleClick={() => setDualTerminalHeight(DUAL_TERMINAL_DEFAULT_HEIGHT)}
          onPointerDown={startDualTerminalResize}
          onPointerMove={moveDualTerminalResize}
          onPointerUp={(ev) => {
            moveDualTerminalResize(ev);
            stopDualTerminalResize(ev);
          }}
          onPointerCancel={stopDualTerminalResize}
          onLostPointerCapture={stopDualTerminalResize}
          onKeyDown={(ev) => {
            if (ev.key === "ArrowUp") {
              ev.preventDefault();
              setDualTerminalHeight((h) => Math.min(540, h + 24));
            } else if (ev.key === "ArrowDown") {
              ev.preventDefault();
              setDualTerminalHeight((h) => Math.max(DUAL_TERMINAL_MIN_HEIGHT, h - 24));
            }
          }}
        />
        <div
          data-testid="dual-terminal-pane"
          className="flex shrink-0 flex-col overflow-hidden"
          style={{ height: dualTerminalHeight }}
        >
          {renderTerminalBody()}
        </div>
      </div>
    ) : (
      diffViewElement
    )
  ) : null;

  const repoFileViewElement =
    effectiveTab === "file" && repoFileTarget ? (
      <RepoFilePreview
        key={`${activeProjectId ?? "__local__"}/${selectedTaskId}/${repoFileTarget.path}`}
        projectId={activeProjectId}
        taskId={selectedTaskId}
        target={repoFileTarget}
        isClosed={isClosed}
        onMention={(filePath, startLine, endLine) => {
          addMention(selectedTaskId, {
            path: filePath,
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined && endLine !== startLine ? { endLine } : {}),
          });
          document.getElementById("mgs-composer-input")?.focus();
          showToast(`已引用 ${filePath}`, "info");
        }}
        onClose={() => {
          onCloseRepoFile?.();
          if (fullscreenOpen) setFullscreenOpen(false);
          setRightTab("diff");
        }}
      />
    ) : null;

  const fullscreenMeta: {
    title: string;
    subtitle?: string;
    icon: ReactNode;
    scrollFade: boolean;
    body: ReactNode;
  } | null =
    fullscreenOpen && canFullscreen
      ? effectiveTab === "diff"
        ? {
            title: "变更审查",
            subtitle: branchLabel,
            icon: <FileDiff aria-hidden="true" className="size-4 text-brand" />,
            scrollFade: true,
            body: diffWithOptionalTerminal,
          }
        : effectiveTab === "plan"
          ? {
              title: "方案文档",
              subtitle: "plan.md",
              icon: <FileText aria-hidden="true" className="size-4 text-brand" />,
              scrollFade: true,
              body: (
                <ScrollArea className="min-h-0 flex-1" contentProps={{ className: "p-6" }}>
                  {renderPlanBody(true)}
                </ScrollArea>
              ),
            }
          : effectiveTab === "file" && repoFileTarget
            ? {
                title: repoFileTarget.path.split("/").pop() ?? repoFileTarget.path,
                subtitle: repoFileTarget.path,
                icon: <FileCode2 aria-hidden="true" className="size-4 text-brand" />,
                scrollFade: true,
                body: repoFileViewElement,
              }
            : effectiveTab === "terminal"
              ? {
                  title: "工作区终端",
                  subtitle: branchLabel,
                  icon: <TerminalSquare aria-hidden="true" className="size-4 text-brand" />,
                  scrollFade: false,
                  body: renderTerminalBody(),
                }
              : null
      : null;

  const isFullscreenActive = Boolean(fullscreenMeta);

  return (
    <RightPanelFrame open={rightPanelOpen} modal={isOverlayRightPanel} panelRef={panelRef}>
      {/* Flat Underline Tabs Header aligned to panel seam */}
      <div
        data-tauri-drag-region={isDesktop ? "" : undefined}
        onDoubleClick={handleDesktopHeaderDoubleClick}
        className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-2"
      >
        <div
          data-tauri-drag-region={isDesktop ? "" : undefined}
          className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
        >
          <Tabs
            value={topTabValue}
            onValueChange={(v) => {
              if (v === "audit") {
                setRightTab(lastAuditSubTabRef.current);
              } else {
                setRightTab(v as RightPanelTab);
              }
            }}
          >
            <TabsList
              size="sm"
              variant="underline"
              className="h-12 gap-0 py-0 **:data-[slot=tab-indicator]:bg-brand"
            >
              {!isGeneral && (
                <>
                  <TabsTab
                    value="diff"
                    data-testid="right-tab-diff"
                    title={diffTabTitle}
                    className="h-9 px-2 text-xs data-active:text-foreground"
                  >
                    <FileDiff aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                    <span>变更</span>
                    {hasChanges && (
                      <span
                        data-testid="right-tab-diff-count"
                        className="rounded bg-surface px-1 font-mono text-xs tabular-nums text-muted-foreground"
                      >
                        {diffScopeStats.totalFiles}
                      </span>
                    )}
                  </TabsTab>
                  {repoFileTarget && (
                    <TabsTab
                      value="file"
                      data-testid="right-tab-file"
                      title={repoFileTarget.path}
                      className="h-9 px-2 text-xs data-active:text-foreground"
                    >
                      <FileCode2 aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                      <span>源码</span>
                    </TabsTab>
                  )}
                  <TabsTab
                    value="checks"
                    data-testid="right-tab-checks"
                    data-checks-status={checksTabStatus}
                    title={checksTabTitle}
                    className="h-9 px-2 text-xs data-active:text-foreground"
                  >
                    {checksTabStatus === "failed" ? (
                      <XCircle aria-hidden="true" className="size-3.5 text-destructive opacity-100" />
                    ) : checksTabStatus === "stale" ? (
                      <CheckCircle2 aria-hidden="true" className="hidden size-3.5 text-warning opacity-100 sm:inline-block" />
                    ) : checksTabStatus === "passed" ? (
                      <CheckCircle2 aria-hidden="true" className="hidden size-3.5 text-success opacity-100 sm:inline-block" />
                    ) : (
                      <CheckCircle2 aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                    )}
                    <span>检查</span>
                  </TabsTab>
                </>
              )}
              {canShowPlan && (
                <TabsTab
                  value="plan"
                  data-testid="right-tab-plan"
                  className="h-9 px-2 text-xs data-active:text-foreground"
                >
                  <FileText aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                  <span>方案</span>
                </TabsTab>
              )}
              {isGeneral && (
                <TabsTab
                  value="files"
                  data-testid="right-tab-files"
                  className="h-9 px-2 text-xs data-active:text-foreground"
                >
                  <FolderOpen aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                  <span>文件</span>
                  {scratchFileCount > 0 && (
                    <span
                      data-testid="right-tab-files-count"
                      className="rounded bg-surface px-1 font-mono text-xs tabular-nums text-muted-foreground"
                    >
                      {scratchFileCount}
                    </span>
                  )}
                </TabsTab>
              )}
              {!isGeneral && (
                <TabsTab
                  value="terminal"
                  data-testid="right-tab-terminal"
                  className="h-9 px-2 text-xs data-active:text-foreground"
                >
                  <TerminalSquare aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                  <span>终端</span>
                </TabsTab>
              )}
              <TabsTab
                value="audit"
                data-testid="right-tab-audit"
                title="审计（上下文 / 运行记录）"
                className="h-9 px-2 text-xs data-active:text-foreground"
              >
                <ClipboardList aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                <span>审计</span>
              </TabsTab>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex h-full shrink-0 items-center gap-1">
          {canShowDualTerminal && (
            <Button
              size="icon-xs"
              variant={dualTerminalOpen ? "secondary" : "ghost"}
              aria-label="分屏显示底部终端"
              aria-pressed={dualTerminalOpen}
              title={dualTerminalOpen ? "关闭底部终端分屏" : "大屏分屏：Diff + 底部终端"}
              data-testid="right-panel-dual-terminal-btn"
              className={dualTerminalOpen ? "shrink-0 bg-brand-soft text-brand" : "shrink-0 text-muted-foreground hover:text-foreground"}
              onClick={() => setDualTerminalOpen((prev) => !prev)}
            >
              <PanelBottom aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          {canFullscreen && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="全屏查看"
              title="全屏查看 (↗)"
              data-testid="right-panel-fullscreen-btn"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={openFullscreen}
            >
              <ArrowUpRight aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="收起面板"
            title="收起面板"
            data-testid="close-right-panel-btn"
            className={
              shellTier === "medium"
                ? "shrink-0 text-muted-foreground hover:text-foreground"
                : "shrink-0 text-muted-foreground hover:text-foreground min-[960px]:hidden"
            }
            onClick={() => {
              setRightPanelOpen(false);
              document.getElementById("mgs-right-panel-toggle")?.focus();
            }}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>

      {isFullscreenActive ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
          <span>当前内容正在全屏模式中展示</span>
          <Button type="button" size="xs" variant="outline" onClick={closeFullscreen}>
            返回分栏面板 (Esc)
          </Button>
        </div>
      ) : (
        <>
          {effectiveTab === "diff" && diffWithOptionalTerminal}

          {effectiveTab === "file" && repoFileViewElement}

          {effectiveTab === "terminal" && renderTerminalBody()}

          {isAuditTab && (
            <AuditSubTabs
              activeSubTab={effectiveTab === "context" ? "context" : "runs"}
              onSubTabChange={(sub) => setRightTab(sub)}
              runsCount={state.runs.length}
              contextContent={
                rightPanelOpen && effectiveTab === "context" ? (
                  <ContextTab
                    key={`${activeProjectId ?? "__local__"}:${selectedTaskId}`}
                    projectId={activeProjectId}
                    taskId={selectedTaskId}
                    state={state}
                    isRunning={runtime.isTaskBusy}
                    harnesses={harnesses}
                    modelVisibility={modelVisibility}
                    draftTarget={currentDraft.runnerOverride}
                  />
                ) : null
              }
              runsContent={
                effectiveTab === "runs" ? (
                  <RunsTab
                    key={`${activeProjectId ?? "__local__"}:${selectedTaskId}`}
                    projectId={activeProjectId}
                    taskId={selectedTaskId}
                    runs={state.runs}
                  />
                ) : null
              }
            />
          )}

          {effectiveTab !== "diff" && effectiveTab !== "file" && effectiveTab !== "terminal" && !isAuditTab && (
            <ScrollArea className="min-h-0 flex-1" contentProps={{ className: "p-4" }}>
              {effectiveTab === "checks" && (
                <ChecksTab
                  key={`${activeProjectId ?? "__local__"}:${selectedTaskId}`}
                  projectId={activeProjectId}
                  taskId={selectedTaskId}
                  detail={detail}
                  preview={preview}
                  checksConfigured={Boolean(projectData?.project?.checks?.commands?.length)}
                  previewCommand={projectData?.project?.worktree?.previewCommand}
                  harnesses={harnesses}
                  modelVisibility={modelVisibility}
                  reviewerTarget={reviewerTarget}
                  isClosed={isClosed}
                  isRunning={runtime.isTaskBusy}
                  busyAction={busyAction}
                  onRunChecks={handleRunChecks}
                  onAskFixChecks={handleAskFixChecks}
                  onRunReview={handleRunReview}
                  onChangeReviewer={(next) => rememberReviewerModel(projectKey, next)}
                  onConfigureChecks={() => setSettingsOpen(true, activeProjectId, "checks")}
                  onConfigurePreview={() => setSettingsOpen(true, activeProjectId, "worktree")}
                  onStartPreview={() =>
                    runAction("start-preview", async () => {
                      await api.startPreview(selectedTaskId, activeProjectId);
                      invalidateProjectTasks(activeProjectId, selectedTaskId);
                    })
                  }
                  onStopPreview={() =>
                    runAction("stop-preview", async () => {
                      await api.stopPreview(selectedTaskId, activeProjectId);
                      invalidateProjectTasks(activeProjectId, selectedTaskId);
                    })
                  }
                />
              )}

              {effectiveTab === "plan" && renderPlanBody(false)}

              {effectiveTab === "files" && (
                <ScratchFilesTab
                  key={`${activeProjectId ?? "__local__"}:${selectedTaskId}`}
                  projectId={activeProjectId}
                  taskId={selectedTaskId}
                  isClosed={isClosed}
                  targetFile={scratchTarget}
                  onTargetConsumed={onConsumeScratchTarget}
                />
              )}
            </ScrollArea>
          )}
        </>
      )}

      {fullscreenMeta && (
        <FullscreenArtifactOverlay
          open={fullscreenOpen}
          onClose={closeFullscreen}
          title={fullscreenMeta.title}
          subtitle={fullscreenMeta.subtitle}
          icon={fullscreenMeta.icon}
          scrollFade={fullscreenMeta.scrollFade}
          actions={
            canShowDualTerminal ? (
              <Button
                type="button"
                size="xs"
                variant={dualTerminalOpen ? "secondary" : "ghost"}
                aria-pressed={dualTerminalOpen}
                onClick={() => setDualTerminalOpen((prev) => !prev)}
                className={dualTerminalOpen ? "h-7 bg-brand-soft px-2 text-xs text-brand" : "h-7 px-2 text-xs text-muted-foreground"}
              >
                <PanelBottom aria-hidden="true" className="size-3.5" />
                <span>底部终端</span>
              </Button>
            ) : undefined
          }
        >
          {fullscreenMeta.body}
        </FullscreenArtifactOverlay>
      )}

      {/* coss AlertDialog: WIP Checkpoint Rollback */}
      <AlertDialog open={Boolean(rollbackTarget)} onOpenChange={(next) => !next && setRollbackTarget(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>回滚到 {rollbackTarget?.shortHash}？</AlertDialogTitle>
            <AlertDialogDescription>
              该检查点之后的代码改动将被丢弃，对话历史保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!rollbackTarget) return;
                const target = rollbackTarget;
                setRollbackTarget(null);
                void runAction(`rb-${target.hash}`, async () => {
                  await api.rollbackWorktree(target.taskId, target.hash, target.projectId);
                  invalidateProjectTasks(target.projectId, target.taskId);
                  showToast(`已回滚到 ${target.shortHash}`, "success");
                });
              }}
            >
              确认回滚
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* coss AlertDialog: Force Worktree Cleanup */}
      <AlertDialog
        open={Boolean(forceCleanupConfirm)}
        onOpenChange={(next) => !next && setForceCleanupConfirm(null)}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>强制清理 Worktree？</AlertDialogTitle>
            <AlertDialogDescription>
              未合入主干的代码改动将被永久删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>取消</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (!forceCleanupConfirm) return;
                const target = forceCleanupConfirm;
                setForceCleanupConfirm(null);
                void runAction("cleanup-wt-force", async () => {
                  await api.cleanupWorktree(target.taskId, true, target.projectId);
                  invalidateProjectTasks(target.projectId, target.taskId);
                  showToast("已清理 Worktree", "success");
                });
              }}
            >
              确认强制清理
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </RightPanelFrame>
  );
}
