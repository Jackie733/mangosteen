import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { GENERAL_WORKSPACE_ID, type ModelTarget } from "../../../core/types.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import { api, type ProjectStatusResponse, type ScratchFileEntry, type TaskDetailResponse, type TaskDiffResponse } from "../../api.ts";
import { ApiError } from "../../api_error.ts";
import type { ShellTier } from "../../hooks/useActiveShell.ts";
import { hasOpenFloatingPopup, hasOpenModalDialog } from "../../lib/focusTrap.ts";
import { extractRepoRelativeCandidate, resolveFileLinkTarget, type ParsedFileLink } from "../../lib/markdownLinks.ts";
import { resolveRememberedModelTarget } from "../../lib/models.ts";
import { resolveNodeHarnesses, resolveNodeModelVisibility } from "../../lib/nodeScope.ts";
import {
  buildDeterministicDeliveryDraft,
  deriveTaskDeliveryView,
  hasDiffChanges,
  mergeVerificationSectionIntoPrBody,
  type TaskDeliveryViewModel,
} from "../../lib/taskDelivery.ts";
import {
  invalidateProjectTasks,
  qk,
  queryClient,
  useHubStateQuery,
  useProjectBranchesQuery,
  useProjectQuery,
  useTaskDetailQuery,
  useTaskDiffQuery,
} from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useLastModelStore } from "../../stores/lastModelStore.ts";
import { resolveTaskRuntimeState } from "../../lib/taskRuntimeState.ts";
import { pipelinePhaseKey, useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { AttentionQueueDialog } from "./AttentionQueueDialog.tsx";
import { CenterStage } from "./CenterStage.tsx";
import { FileLinkProvider } from "./FileLinkContext.tsx";
import { RightPanel } from "./RightPanel.tsx";
import {
  dispatchRequestCloseSettings,
  WORKSPACE_CANVAS_HOST_ID,
} from "./SettingsDialogLayout.tsx";
import type { DeliveryBusyAction } from "./TaskDeliveryBar.tsx";
import { TaskDeliveryDialog } from "./TaskDeliveryDialog.tsx";
import { WidgetActionProvider, type WidgetActionHandlers } from "./WidgetActionContext.tsx";
import { MobileComposeView } from "../../mobile/MobileComposeView.tsx";
import { MobileTaskView, type MobileArtifactTab } from "../../mobile/MobileTaskView.tsx";
import { isDesktopApp } from "../../lib/desktopBridge.ts";

export interface DiffFileTarget {
  id: number;
  path: string;
  line?: number;
  endLine?: number;
}

export interface RepoFileTarget {
  id: number;
  path: string;
  line?: number;
  endLine?: number;
}

export interface ScratchFileTarget {
  id: number;
  path: string;
}

export function matchScratchFile(link: ParsedFileLink, files: readonly ScratchFileEntry[]): string | null {
  if (files.length === 0) return null;
  const normalized = link.path.replace(/^\/+/, "");
  const exact = files.find((f) => f.path === link.path || f.path === normalized);
  if (exact) return exact.path;
  if (link.isAbsolute) {
    const suffixMatches = files.filter((f) => link.path === f.path || link.path.endsWith(`/${f.path}`));
    if (suffixMatches.length === 1) return suffixMatches[0]!.path;
    if (suffixMatches.length > 1) {
      const sorted = [...suffixMatches].sort((a, b) => b.path.length - a.path.length);
      if (sorted[0]!.path.length > sorted[1]!.path.length) return sorted[0]!.path;
    }
    return null;
  }
  if (normalized.includes("/")) {
    const suffixMatches = files.filter((f) => f.path.endsWith(`/${normalized}`));
    return suffixMatches.length === 1 ? suffixMatches[0]!.path : null;
  }
  const baseMatches = files.filter((f) => f.name === normalized);
  return baseMatches.length === 1 ? baseMatches[0]!.path : null;
}

export interface WorkspaceDiffQueryState {
  data: TaskDiffResponse | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  refetch: () => void;
}

export interface WorkspaceDeliveryController {
  view: TaskDeliveryViewModel;
  busyAction: DeliveryBusyAction;
  checksRunning: boolean;
  checksRunningDetail: string | null;
  isSubmitting: boolean;
  diffFetching: boolean;
  openForm: (mode: "merge" | "pr" | "commit", triggerEl: HTMLElement | null) => void;
  runChecks: () => void;
  syncPr: (triggerEl: HTMLElement | null) => void;
  pushDelivery: () => void;
  retryDiff: () => void;
  receiptRef: RefObject<HTMLDivElement | null>;
  prLinkRef: RefObject<HTMLAnchorElement | null>;
}

function makeTaskKey(projectId: string | null, taskId: string | null): string | null {
  if (!taskId) return null;
  return `${projectId ?? "__local__"}/${taskId}`;
}

export function MangosteenWorkspace({
  mobileMode = false,
  mobileCompose = false,
  onMobileBack,
  shellTier = "expanded",
}: {
  mobileMode?: boolean;
  mobileCompose?: boolean;
  onMobileBack?: () => void;
  shellTier?: ShellTier;
} = {}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskSelectionVersion = useUiStore((s) => s.taskSelectionVersion);
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
  const settingsAnyOpen = useUiStore((s) => s.globalSettingsOpen || s.settingsOpen);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const showRightPanelTab = useUiStore((s) => s.showRightPanelTab);
  const markTaskRead = useUiStore((s) => s.markTaskRead);
  const showToast = useUiStore((s) => s.showToast);

  // When Settings is rendered in-canvas on Desktop/Tablet, navigating to a task, new task,
  // or Inbox in the Left Navigator requests closing Settings (which either closes cleanly or
  // triggers the dirty-state leave confirmation AlertDialog).
  const prevNavCloseRef = useRef({ taskSelectionVersion, desktopInboxOpen });
  useEffect(() => {
    const prev = prevNavCloseRef.current;
    prevNavCloseRef.current = { taskSelectionVersion, desktopInboxOpen };
    if (mobileMode) return;
    if (
      prev.taskSelectionVersion === taskSelectionVersion &&
      prev.desktopInboxOpen === desktopInboxOpen
    ) {
      return;
    }
    const ui = useUiStore.getState();
    if (ui.globalSettingsOpen || ui.settingsOpen) {
      dispatchRequestCloseSettings({ restoreFocus: false });
    }
  }, [mobileMode, taskSelectionVersion, desktopInboxOpen]);

  // Also close in-canvas Settings if the user re-clicks the already-selected task or New Task
  // button in the Left Navigator (which does not increment taskSelectionVersion).
  useEffect(() => {
    if (mobileMode || !settingsAnyOpen) return;
    const onDocumentClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const navTrigger = target.closest(
        '#mgs-sidebar [data-testid^="task-select-btn-"], #mgs-sidebar [data-testid="sidebar-new-task-btn"], #mgs-sidebar [data-testid^="new-task-btn-"], [data-testid="tablet-icon-rail"] [data-testid="tablet-rail-new-task-btn"]',
      );
      if (navTrigger) {
        dispatchRequestCloseSettings({ restoreFocus: false });
      }
    };
    document.addEventListener("click", onDocumentClick);
    return () => document.removeEventListener("click", onDocumentClick);
  }, [mobileMode, settingsAnyOpen]);

  const isMediumOverlayInspector = !mobileMode && shellTier === "medium" && rightPanelOpen && Boolean(selectedTaskId);

  useEffect(() => {
    if (!isMediumOverlayInspector) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (hasOpenModalDialog() || hasOpenFloatingPopup()) return;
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
      event.preventDefault();
      setRightPanelOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMediumOverlayInspector, setRightPanelOpen]);

  const [mobileArtifactTab, setMobileArtifactTab] = useState<MobileArtifactTab | null>(null);
  const openSurfaceTab = useCallback(
    (tab: "diff" | "file" | "checks" | "plan" | "files" | "context" | "terminal" | "runs") => {
      if (mobileMode) {
        if (tab === "plan" || tab === "checks" || tab === "files" || tab === "file") {
          setMobileArtifactTab(tab);
        } else {
          setMobileArtifactTab("diff");
        }
        return;
      }
      showRightPanelTab(tab);
    },
    [mobileMode, showRightPanelTab],
  );

  useEffect(() => {
    setMobileArtifactTab(null);
  }, [activeProjectId, selectedTaskId]);

  const taskKey = makeTaskKey(activeProjectId, selectedTaskId);
  const projectKey = activeProjectId ?? "__local__";
  const rememberedSummarizer = useLastModelStore((s) => s.summarizerTargetsByProject[projectKey] ?? null);
  const rememberSummarizerModel = useLastModelStore((s) => s.rememberSummarizerModel);
  const currentTaskKeyRef = useRef<string | null>(taskKey);
  currentTaskKeyRef.current = taskKey;

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const endedPhasesByTask = useStreamStore((s) => s.endedPhasesByTask);

  const taskQuery = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskQuery.data?.detail ?? null;
  const detailMessageCount = detail?.state.messages.length;
  const detailUpdatedAt = detail?.state.updatedAt;

  useEffect(() => {
    if (!selectedTaskId) return;
    const clearIfVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        markTaskRead(activeProjectId, selectedTaskId, detailMessageCount, detailUpdatedAt);
      }
    };
    clearIfVisible();
    if (typeof document === "undefined") return;
    document.addEventListener("visibilitychange", clearIfVisible);
    return () => document.removeEventListener("visibilitychange", clearIfVisible);
  }, [activeProjectId, selectedTaskId, detailMessageCount, detailUpdatedAt, markTaskRead]);

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const streamPipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];
  const endedPhases = phaseKey ? (endedPhasesByTask[phaseKey] ?? []) : [];

  const runtime = resolveTaskRuntimeState({
    projectId: activeProjectId,
    taskId: selectedTaskId,
    taskData: taskQuery.data,
    dataUpdatedAt: taskQuery.dataUpdatedAt,
    activeRuns,
    streamPipelinePhase,
    endedRuns,
    endedPhases,
  });
  const { liveRun, pipelinePhase } = runtime;
  const taskElicitations = selectedTaskId
    ? pendingElicitations.filter((e) => e.taskId === selectedTaskId)
    : [];

  const isRunning = runtime.isTaskBusy || (!runtime.detailRunningStale && detail?.derivedStatus === "running");
  const waitingForUser = Boolean(
    taskElicitations.length > 0 ||
      (detail?.waitingElicitationCount ?? 0) > 0 ||
      detail?.state.attentionReason ||
      detail?.derivedStatus === "needs_attention",
  );

  const [dialogMode, setDialogMode] = useState<"merge" | "pr" | "commit" | null>(null);
  const [prBaseBranchOverride, setPrBaseBranchOverride] = useState("");
  const [releaseAfterCommit, setReleaseAfterCommit] = useState(true);
  const [attentionQueueOpen, setAttentionQueueOpen] = useState(false);
  const attentionTriggerRef = useRef<HTMLElement | null>(null);

  // Global shortcut Mod+Shift+J (via e.code === "KeyJ", avoiding macOS Option+R '®')
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === "KeyJ") {
        e.preventDefault();
        setAttentionQueueOpen((prev) => {
          if (!prev) {
            attentionTriggerRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }
          return !prev;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const [deliverySubject, setDeliverySubject] = useState("");
  const [deliveryBody, setDeliveryBody] = useState("");
  const [deliveryPrBody, setDeliveryPrBody] = useState("");
  const [pushAfterMerge, setPushAfterMerge] = useState(false);
  const [releaseAfterPr, setReleaseAfterPr] = useState(false);
  const [summarizerTarget, setSummarizerTarget] = useState<ModelTarget | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestDone, setSuggestDone] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busyByTask, setBusyByTask] = useState<Record<string, "merge" | "pr" | "commit" | "sync-pr" | "push" | "checks">>({});
  const [postSyncFocusToken, setPostSyncFocusToken] = useState(0);
  const [diffTarget, setDiffTarget] = useState<DiffFileTarget | null>(null);
  const [repoFileTarget, setRepoFileTarget] = useState<RepoFileTarget | null>(null);
  const [scratchTarget, setScratchTarget] = useState<ScratchFileTarget | null>(null);
  const fileNavSeqRef = useRef(0);

  const inFlightTasksRef = useRef<Set<string>>(new Set());
  const userEditedFieldsRef = useRef<Set<"subject" | "body" | "prBody">>(new Set());
  const suggestEditedFieldsRef = useRef<Set<"subject" | "body" | "prBody">>(new Set());
  const userChangedSummarizerRef = useRef(false);
  const diffAppliedRef = useRef(false);
  const suggestAbortRef = useRef<AbortController | null>(null);

  const receiptRef = useRef<HTMLDivElement | null>(null);
  const prLinkRef = useRef<HTMLAnchorElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const closeReasonRef = useRef<"cancel" | "success" | "switch">("cancel");
  const lastSuccessActionRef = useRef<"merge" | "pr_create" | "pr_update" | null>(null);

  // Enable diff query when right panel is open, when delivery dialog is open,
  // or (while panel is closed) only for the selected idle task with a delivery candidate.
  const isGeneralWorkspace = activeProjectId === GENERAL_WORKSPACE_ID;
  const hasWorktree = Boolean(
    !isGeneralWorkspace &&
      detail?.state.worktree.enabled &&
      detail.state.worktree.path &&
      detail.state.worktree.branch,
  );
  const hasDetailDeliveryCandidate = Boolean(
    !isGeneralWorkspace &&
      detail &&
      detail.state.status !== "closed" &&
      hasWorktree &&
      (hasDiffChanges(detail.diffStats) ||
        Boolean(detail.state.delivery?.pr && detail.state.delivery.pr.state !== "merged")),
  );
  const needsLocalPushCheck = Boolean(
    !isGeneralWorkspace &&
      detail?.state.delivery?.mode === "local_merge" &&
      detail.state.delivery.pushedToRemote !== true,
  );
  const diffQueryEnabled =
    !isGeneralWorkspace &&
    Boolean(selectedTaskId) &&
    (rightPanelOpen || mobileArtifactTab === "diff" || dialogMode !== null || needsLocalPushCheck || (!isRunning && !waitingForUser && hasDetailDeliveryCandidate));

  const diffQuery = useTaskDiffQuery(activeProjectId, selectedTaskId, diffQueryEnabled);
  const projectQuery = useProjectQuery(activeProjectId, !isGeneralWorkspace && Boolean(selectedTaskId));
  const configuredCheckCommands = projectQuery.data?.project?.checks?.commands;
  const checksConfigured = Boolean(configuredCheckCommands?.length);
  const metadataEnabled = Boolean(selectedTaskId) && (rightPanelOpen || mobileArtifactTab !== null || dialogMode !== null);
  const { data: hubData } = useHubStateQuery(metadataEnabled);
  const isManualChecksRunning = Boolean(
    (taskKey && busyByTask[taskKey] === "checks") || (!liveRun && pipelinePhase?.phase === "checks"),
  );
  const checksRunningDetail = pipelinePhase?.phase === "checks" ? (pipelinePhase.checkName ?? null) : null;

  // Opening the right panel must always re-read live git even if diff was already prefetched while closed.
  const prevDiffOpenStateRef = useRef({ rightPanelOpen, diffQueryEnabled, taskKey });
  useEffect(() => {
    const prev = prevDiffOpenStateRef.current;
    prevDiffOpenStateRef.current = { rightPanelOpen, diffQueryEnabled, taskKey };
    if (
      rightPanelOpen &&
      !prev.rightPanelOpen &&
      prev.diffQueryEnabled &&
      prev.taskKey === taskKey &&
      selectedTaskId
    ) {
      void diffQuery.refetch({ cancelRefetch: false });
    }
  }, [rightPanelOpen, diffQueryEnabled, taskKey, selectedTaskId, diffQuery.refetch]);

  const deliveryView = useMemo(
    () =>
      deriveTaskDeliveryView({
        detail,
        detailUpdatedAt: taskQuery.dataUpdatedAt,
        diffData: diffQuery.data,
        diffUpdatedAt: diffQuery.dataUpdatedAt,
        diffFailed: diffQuery.isError,
        isRunning,
        waitingForUser,
        checksConfigured,
        configuredCheckCommands,
        checksRunning: isManualChecksRunning,
      }),
    [
      detail,
      taskQuery.dataUpdatedAt,
      diffQuery.data,
      diffQuery.dataUpdatedAt,
      diffQuery.isError,
      isRunning,
      waitingForUser,
      checksConfigured,
      configuredCheckCommands,
      isManualChecksRunning,
    ],
  );

  // Clean up uncommitted delivery dialog state and cancel text generation on task/project switch.
  const prevTaskKeyRef = useRef<string | null>(taskKey);
  useEffect(() => {
    if (prevTaskKeyRef.current === taskKey) return;
    prevTaskKeyRef.current = taskKey;
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    closeReasonRef.current = "switch";
    lastSuccessActionRef.current = null;
    lastTriggerRef.current = null;
    userEditedFieldsRef.current = new Set();
    suggestEditedFieldsRef.current = new Set();
    userChangedSummarizerRef.current = false;
    diffAppliedRef.current = false;
    setDialogMode(null);
    setDeliverySubject("");
    setDeliveryBody("");
    setDeliveryPrBody("");
    setReleaseAfterPr(false);
    setSummarizerTarget(null);
    setSuggesting(false);
    setSuggestDone(false);
    setSubmitError(null);
    fileNavSeqRef.current += 1;
    setDiffTarget(null);
    setRepoFileTarget(null);
    setScratchTarget(null);
  }, [taskKey]);

  // Abort any pending suggest request on unmount.
  useEffect(() => {
    return () => {
      suggestAbortRef.current?.abort();
      suggestAbortRef.current = null;
    };
  }, []);

  // Fill summarizer target once hub metadata finishes loading while the dialog is open.
  useEffect(() => {
    if (dialogMode === null || !detail || userChangedSummarizerRef.current) return;
    if (hubData === undefined && detail.state.runs.length === 0 && !rememberedSummarizer) return;
    const harnesses = resolveNodeHarnesses(hubData, activeProjectId);
    const modelVisibility = resolveNodeModelVisibility(hubData, activeProjectId);
    const resolved =
      resolveRememberedModelTarget(harnesses, rememberedSummarizer, modelVisibility) ??
      resolveConversationTarget(harnesses, detail.state.runs, modelVisibility);
    if (resolved) setSummarizerTarget(resolved);
  }, [dialogMode, detail, hubData, activeProjectId, rememberedSummarizer]);

  // If diff data arrives after opening the dialog (e.g. after retry), backfill unedited deterministic fields.
  useEffect(() => {
    if (dialogMode === null || !detail || !diffQuery.data || diffAppliedRef.current || suggestDone || suggesting) {
      return;
    }
    const draft = buildDeterministicDeliveryDraft({
      title: detail.state.title,
      suggestedCommitMessage: diffQuery.data.suggestedCommitMessage,
      files: diffQuery.data.observation.files,
      fingerprint: diffQuery.data.observation.fingerprint ?? deliveryView.currentCodeTreeHash,
      latestChecks: detail.state.latestChecks,
      latestReview: detail.state.latestReview,
      checksBaseDrifted: deliveryView.checksBaseDrifted,
      reviewBaseDrifted: deliveryView.reviewBaseDrifted,
    });
    const edited = userEditedFieldsRef.current;
    if (!edited.has("subject")) setDeliverySubject(draft.subject);
    if (!edited.has("body")) setDeliveryBody(draft.body);
    if (!edited.has("prBody")) setDeliveryPrBody(draft.prBody);
    diffAppliedRef.current = true;
  }, [
    dialogMode,
    detail,
    diffQuery.data,
    deliveryView.currentCodeTreeHash,
    deliveryView.checksBaseDrifted,
    deliveryView.reviewBaseDrifted,
    suggestDone,
    suggesting,
  ]);

  // Move focus to PR link / receipt after sync-pr transitions a PR to merged (replacing the sync button).
  useEffect(() => {
    if (postSyncFocusToken === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const target = prLinkRef.current ?? receiptRef.current;
      target?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [postSyncFocusToken]);

  const currentBusyAction: DeliveryBusyAction = taskKey ? (busyByTask[taskKey] ?? null) : null;
  const isSubmitting = currentBusyAction !== null;

  const branchesForPrQuery = useProjectBranchesQuery(
    activeProjectId,
    dialogMode === "pr" && activeProjectId !== GENERAL_WORKSPACE_ID,
  );
  const availablePrBranches = useMemo(() => {
    const names = new Set<string>();
    for (const b of branchesForPrQuery.data?.local ?? []) {
      if (b.name !== deliveryView.sourceBranch) names.add(b.name);
    }
    for (const b of branchesForPrQuery.data?.remote ?? []) {
      if (b.name !== deliveryView.sourceBranch) names.add(b.name);
    }
    return Array.from(names);
  }, [branchesForPrQuery.data, deliveryView.sourceBranch]);

  const resetDeliveryForm = () => {
    setDeliverySubject("");
    setDeliveryBody("");
    setDeliveryPrBody("");
    setPrBaseBranchOverride("");
    setPushAfterMerge(false);
    setReleaseAfterPr(false);
    setReleaseAfterCommit(true);
    setSuggestDone(false);
    setSubmitError(null);
    userEditedFieldsRef.current = new Set();
    suggestEditedFieldsRef.current = new Set();
    userChangedSummarizerRef.current = false;
    diffAppliedRef.current = false;
  };

  const closeDeliveryFormCancel = () => {
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    closeReasonRef.current = "cancel";
    setSuggesting(false);
    setSubmitError(null);
    setDialogMode(null);
  };

  const openDeliveryForm = (mode: "merge" | "pr" | "commit", triggerEl: HTMLElement | null) => {
    if (!detail || !selectedTaskId || isSubmitting) return;
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    lastTriggerRef.current = triggerEl;
    closeReasonRef.current = "cancel";
    lastSuccessActionRef.current = null;

    const draft = buildDeterministicDeliveryDraft({
      title: detail.state.title,
      suggestedCommitMessage: diffQuery.data?.suggestedCommitMessage,
      files: diffQuery.data?.observation.files,
      fingerprint: diffQuery.data?.observation.fingerprint ?? deliveryView.currentCodeTreeHash,
      latestChecks: detail.state.latestChecks,
      latestReview: detail.state.latestReview,
      checksBaseDrifted: deliveryView.checksBaseDrifted,
      reviewBaseDrifted: deliveryView.reviewBaseDrifted,
    });

    setDeliverySubject(draft.subject);
    setDeliveryBody(draft.body);
    setDeliveryPrBody(draft.prBody);
    setPrBaseBranchOverride(deliveryView.targetBranch ?? "");
    setReleaseAfterPr(false);
    setReleaseAfterCommit(true);
    setSuggesting(false);
    setSuggestDone(false);
    setSubmitError(null);
    userEditedFieldsRef.current = new Set();
    suggestEditedFieldsRef.current = new Set();
    userChangedSummarizerRef.current = false;
    diffAppliedRef.current = Boolean(diffQuery.data);

    const harnesses = resolveNodeHarnesses(hubData, activeProjectId);
    const modelVisibility = resolveNodeModelVisibility(hubData, activeProjectId);
    setSummarizerTarget(
      resolveRememberedModelTarget(harnesses, rememberedSummarizer, modelVisibility) ??
        resolveConversationTarget(harnesses, detail.state.runs, modelVisibility),
    );
    setDialogMode(mode);

    if (mode === "merge" || mode === "commit" || diffQuery.isError || !diffQuery.data) {
      void diffQuery.refetch();
    }
  };

  const markFieldEdited = (field: "subject" | "body" | "prBody") => {
    userEditedFieldsRef.current.add(field);
    if (suggesting) suggestEditedFieldsRef.current.add(field);
  };

  const handleSummarizerChange = (next: ModelTarget) => {
    userChangedSummarizerRef.current = true;
    setSummarizerTarget(next);
    rememberSummarizerModel(projectKey, next);
  };

  const handleGenerateDeliveryText = async (force: boolean) => {
    if (!selectedTaskId || !summarizerTarget || suggesting || isSubmitting) return;
    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;
    suggestAbortRef.current?.abort();
    const controller = new AbortController();
    suggestAbortRef.current = controller;
    suggestEditedFieldsRef.current = new Set();
    setSuggesting(true);
    try {
      const res = await api.suggestDeliveryText(
        originTaskId,
        { target: summarizerTarget, force },
        originProjectId,
        controller.signal,
      );
      if (controller.signal.aborted || currentTaskKeyRef.current !== originTaskKey) return;
      const edited = suggestEditedFieldsRef.current;
      if (!edited.has("subject")) setDeliverySubject(res.subject);
      if (!edited.has("body")) setDeliveryBody(res.body);
      if (!edited.has("prBody")) setDeliveryPrBody(res.prBody);
      if (res.resolvedTarget) setSummarizerTarget(res.resolvedTarget);
      setSuggestDone(true);
      showToast(
        res.source === "model" ? "已基于最终 Diff 生成提交文本" : "模型不可用，已回填确定性模板",
        res.source === "model" ? "success" : "info",
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        currentTaskKeyRef.current !== originTaskKey ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      showToast(err instanceof Error ? `生成提交文本失败：${err.message}` : "生成提交文本失败", "error");
    } finally {
      if (suggestAbortRef.current === controller) {
        suggestAbortRef.current = null;
        setSuggesting(false);
      }
    }
  };

  const composedCommitMessage = () => {
    const subject = deliverySubject.trim() || diffQuery.data?.suggestedCommitMessage || detail?.state.title || "";
    const body = deliveryBody.trim();
    return body ? `${subject}\n\n${body}` : subject;
  };

  const updateTaskDetailCache = (
    originProjectId: string | null,
    originTaskId: string,
    nextDetail: TaskDetailResponse["detail"],
  ) => {
    queryClient.setQueryData<TaskDetailResponse>(qk.task(originProjectId, originTaskId), (prev) =>
      prev
        ? { ...prev, detail: nextDetail }
        : {
            detail: nextDetail,
            activeRun: null,
            preview: { taskId: originTaskId, state: "idle" },
          },
    );
    invalidateProjectTasks(originProjectId, originTaskId);
  };

  const handleSubmitDialog = async () => {
    if (!detail || !selectedTaskId || !taskKey || !dialogMode) return;
    if (inFlightTasksRef.current.has(taskKey) || suggesting || syncingMain) return;

    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;
    const action = dialogMode;
    const wasPrUpdate = action === "pr" && deliveryView.isPrUpdate;
    const commitMessage = composedCommitMessage();
    const prTitle = deliverySubject.trim() || diffQuery.data?.suggestedCommitMessage || detail.state.title;
    const prBody = deliveryPrBody.trim() || undefined;
    const releaseLocalWorktree = releaseAfterPr;

    inFlightTasksRef.current.add(originTaskKey);
    setBusyByTask((prev) => ({ ...prev, [originTaskKey]: action }));
    setSubmitError(null);

    const targetLabel = deliveryView.targetBranch || "主干";
    try {
      if (action === "commit") {
        const shouldPush = pushAfterMerge && deliveryView.hasOriginRemote;
        const res = await api.commitAttachedBranch(
          originTaskId,
          {
            commitMessage,
            push: shouldPush,
            releaseLocalWorktree: releaseAfterCommit,
          },
          originProjectId,
        );
        updateTaskDetailCache(originProjectId, originTaskId, res.detail);
        if (currentTaskKeyRef.current === originTaskKey) {
          closeReasonRef.current = "success";
          lastSuccessActionRef.current = "merge";
          setDialogMode(null);
          resetDeliveryForm();
        }
        const branchName = res.delivery.targetBranch || deliveryView.sourceBranch || "当前分支";
        if (shouldPush && res.delivery.pushedToRemote === false) {
          showToast(
            `已整理提交到 ${branchName}，但推送远端失败：${res.delivery.pushError || "请稍后在交付栏重试推送"}`,
            "warning",
          );
        } else if (shouldPush && res.delivery.pushedToRemote === true) {
          showToast(
            `已提交到 ${branchName} 并推送至 ${res.delivery.pushRemote || "origin"}`,
            "success",
          );
        } else {
          showToast(
            releaseAfterCommit
              ? `已整理提交到 ${branchName} 并释放 Worktree（分支已保留）`
              : `已整理提交到 ${branchName}`,
            "success",
          );
        }
      } else if (action === "merge") {
        const shouldPush = pushAfterMerge && deliveryView.hasOriginRemote;
        const res = await api.mergeTask(originTaskId, commitMessage, originProjectId, {
          push: shouldPush,
        });
        updateTaskDetailCache(originProjectId, originTaskId, res.detail);
        if (currentTaskKeyRef.current === originTaskKey) {
          closeReasonRef.current = "success";
          lastSuccessActionRef.current = "merge";
          setDialogMode(null);
          resetDeliveryForm();
        }
        const landedBranch = res.delivery.targetBranch || targetLabel;
        const syncedCount = res.cascadeResults.filter((item) => item.status === "synced").length;
        const driftedCount = res.cascadeResults.filter((item) => item.status === "drifted").length;
        const cascadeParts: string[] = [];
        if (syncedCount > 0) cascadeParts.push(`已自动同步 ${syncedCount} 个空闲任务`);
        if (driftedCount > 0) cascadeParts.push(`${driftedCount} 个同分支有改动任务落后 ${landedBranch}`);
        const cascadeSuffix = cascadeParts.length > 0 ? `（${cascadeParts.join("，")}）` : "";
        if (shouldPush && res.delivery.pushedToRemote === false) {
          showToast(
            `已合入本地 ${landedBranch}，但推送远端失败：${res.delivery.pushError || "请稍后在交付栏重试推送"}`,
            "warning",
          );
        } else if (shouldPush && res.delivery.pushedToRemote === true) {
          showToast(
            `已合入 ${landedBranch} 并推送至 ${res.delivery.pushRemote || "origin"}${cascadeSuffix}`,
            "success",
          );
        } else {
          showToast(`已合入本地 ${landedBranch} 并清理 Worktree${cascadeSuffix}`, "success");
        }
      } else {
        const res = await api.createTaskPr(
          originTaskId,
          {
            commitMessage,
            prTitle,
            prBody,
            ...(prBaseBranchOverride.trim() ? { baseBranch: prBaseBranchOverride.trim() } : {}),
            releaseLocalWorktree,
          },
          originProjectId,
        );
        updateTaskDetailCache(originProjectId, originTaskId, res.detail);
        if (currentTaskKeyRef.current === originTaskKey) {
          closeReasonRef.current = "success";
          lastSuccessActionRef.current = wasPrUpdate ? "pr_update" : "pr_create";
          setDialogMode(null);
          resetDeliveryForm();
        }
        showToast(wasPrUpdate ? `已更新 PR #${res.pr.number}` : `已创建 PR #${res.pr.number}`, "success");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "交付失败";
      if (currentTaskKeyRef.current === originTaskKey) {
        setSubmitError(message);
        if (action === "merge" && /主仓库工作区存在未提交改动|主仓库.*未提交/.test(message)) {
          void diffQuery.refetch();
        }
      } else {
        showToast(message, "error");
      }
    } finally {
      inFlightTasksRef.current.delete(originTaskKey);
      setBusyByTask((prev) => {
        if (!(originTaskKey in prev)) return prev;
        const next = { ...prev };
        delete next[originTaskKey];
        return next;
      });
    }
  };

  const [syncingMain, setSyncingMain] = useState(false);

  const handleSyncMainFromDialog = async () => {
    if (!selectedTaskId || !taskKey || syncingMain || isSubmitting) return;
    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    setSuggesting(false);
    setSyncingMain(true);
    setSubmitError(null);
    try {
      const res = await api.syncWorktree(originTaskId, originProjectId);
      invalidateProjectTasks(originProjectId, originTaskId);
      const [refreshedTask, refreshedDiff] = await Promise.all([
        taskQuery.refetch({ cancelRefetch: false }),
        diffQuery.refetch({ cancelRefetch: false }),
      ]);
      if (currentTaskKeyRef.current === originTaskKey && res.synced && !res.conflict) {
        setSuggestDone(false);
        suggestEditedFieldsRef.current = new Set();
        const nextDetail = refreshedTask.data?.detail ?? detail;
        const nextDiff = refreshedDiff.data;
        if (nextDetail && nextDiff) {
          const nextFingerprint = nextDiff.observation.fingerprint ?? nextDetail.currentCodeTreeHash ?? null;
          const nextChecksBaseDrifted = Boolean(
            nextDetail.checksBaseDrifted ||
              (nextDetail.currentBaseBranchHead &&
                nextDetail.state.latestChecks?.baseBranchHead &&
                nextDetail.state.latestChecks.baseBranchHead !== nextDetail.currentBaseBranchHead),
          );
          const nextReviewBaseDrifted = Boolean(
            nextDetail.reviewBaseDrifted ||
              (nextDetail.currentBaseBranchHead &&
                nextDetail.state.latestReview?.reviewedBaseBranchHead &&
                nextDetail.state.latestReview.reviewedBaseBranchHead !== nextDetail.currentBaseBranchHead),
          );
          const draft = buildDeterministicDeliveryDraft({
            title: nextDetail.state.title,
            suggestedCommitMessage: nextDiff.suggestedCommitMessage,
            files: nextDiff.observation.files,
            fingerprint: nextFingerprint,
            latestChecks: nextDetail.state.latestChecks,
            latestReview: nextDetail.state.latestReview,
            checksBaseDrifted: nextChecksBaseDrifted,
            reviewBaseDrifted: nextReviewBaseDrifted,
          });
          const edited = userEditedFieldsRef.current;
          if (!edited.has("subject")) setDeliverySubject(draft.subject);
          if (!edited.has("body")) setDeliveryBody(draft.body);
          if (!edited.has("prBody")) setDeliveryPrBody(draft.prBody);
          diffAppliedRef.current = true;
        } else {
          diffAppliedRef.current = false;
        }
      }
      showToast(res.message, res.conflict ? "warning" : "success");
    } catch (err) {
      const message = err instanceof Error ? err.message : "同步主干失败";
      if (currentTaskKeyRef.current === originTaskKey) {
        setSubmitError(message);
      } else {
        showToast(message, "error");
      }
    } finally {
      setSyncingMain(false);
    }
  };

  const handleRunChecksFromDelivery = async () => {
    if (!selectedTaskId || !taskKey || isManualChecksRunning || isSubmitting) return;
    if (inFlightTasksRef.current.has(taskKey)) return;

    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;

    inFlightTasksRef.current.add(originTaskKey);
    setBusyByTask((prev) => ({ ...prev, [originTaskKey]: "checks" }));
    setSubmitError(null);

    try {
      const res = await api.runTaskChecks(originTaskId, { postSystemMessage: false }, originProjectId);
      updateTaskDetailCache(originProjectId, originTaskId, res.detail);
      invalidateProjectTasks(originProjectId, originTaskId);

      if (currentTaskKeyRef.current === originTaskKey && dialogMode !== null) {
        const nextDetail = res.detail;
        const nextFingerprint = diffQuery.data?.observation.fingerprint ?? nextDetail.currentCodeTreeHash ?? null;
        const nextChecksBaseDrifted = Boolean(
          nextDetail.checksBaseDrifted ||
            (nextDetail.currentBaseBranchHead &&
              nextDetail.state.latestChecks?.baseBranchHead &&
              nextDetail.state.latestChecks.baseBranchHead !== nextDetail.currentBaseBranchHead),
        );
        const nextReviewBaseDrifted = Boolean(
          nextDetail.reviewBaseDrifted ||
            (nextDetail.currentBaseBranchHead &&
              nextDetail.state.latestReview?.reviewedBaseBranchHead &&
              nextDetail.state.latestReview.reviewedBaseBranchHead !== nextDetail.currentBaseBranchHead),
        );
        const draft = buildDeterministicDeliveryDraft({
          title: nextDetail.state.title,
          suggestedCommitMessage: diffQuery.data?.suggestedCommitMessage,
          files: diffQuery.data?.observation.files,
          fingerprint: nextFingerprint,
          latestChecks: nextDetail.state.latestChecks,
          latestReview: nextDetail.state.latestReview,
          checksBaseDrifted: nextChecksBaseDrifted,
          reviewBaseDrifted: nextReviewBaseDrifted,
        });
        if (!userEditedFieldsRef.current.has("prBody")) {
          if (suggestDone || suggestEditedFieldsRef.current.has("prBody")) {
            setDeliveryPrBody((prev) => mergeVerificationSectionIntoPrBody(prev, draft.prBody));
          } else {
            setDeliveryPrBody(draft.prBody);
          }
        }
      }
      showToast(
        res.snapshot.allPassed ? "所有 Checks 已通过" : "存在失败的 Check，可在右侧 Checks 查看或让主程修复",
        res.snapshot.allPassed ? "success" : "error",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "运行 Checks 失败";
      if (currentTaskKeyRef.current === originTaskKey && dialogMode !== null) {
        setSubmitError(message);
      } else {
        showToast(message, "error");
      }
    } finally {
      inFlightTasksRef.current.delete(originTaskKey);
      setBusyByTask((prev) => {
        if (prev[originTaskKey] !== "checks") return prev;
        const next = { ...prev };
        delete next[originTaskKey];
        return next;
      });
    }
  };

  const handleAskAgentResolveConflict = async () => {
    if (!selectedTaskId || !submitError) return;
    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const targetLabel =
      (dialogMode === "pr" ? prBaseBranchOverride.trim() : "") || deliveryView.targetBranch || "main";
    const errDetail = submitError;
    const prompt = [
      `交付到 \`${targetLabel}\` 时遇到以下错误，请在当前任务 Worktree 中协助同步并解决：`,
      "",
      `> ${errDetail}`,
      "",
      `请将最新 \`${targetLabel}\` 合并到当前任务分支、妥善解决所有冲突或提交/推送前置问题，运行必要验证后向我汇报结果，以便重新交付。`,
    ].join("\n");
    try {
      const res = await api.dispatchTurn(
        originTaskId,
        { text: prompt, mode: "auto", dispatch: "send" },
        originProjectId,
      );
      closeDeliveryFormCancel();
      invalidateProjectTasks(originProjectId, originTaskId);
      showToast(
        res.result.kind === "queued"
          ? "冲突解决指令已加入待发队列"
          : "已交给 Agent 在 Worktree 中同步并解决冲突",
        "info",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "派发冲突解决指令失败", "error");
    }
  };

  const handlePushDelivery = async () => {
    if (!selectedTaskId || !taskKey) return;
    if (inFlightTasksRef.current.has(taskKey)) return;

    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;

    inFlightTasksRef.current.add(originTaskKey);
    setBusyByTask((prev) => ({ ...prev, [originTaskKey]: "push" }));

    try {
      const expectedCommitHash = detail?.state.delivery?.commitHash;
      const res = await api.pushTaskDelivery(
        originTaskId,
        originProjectId,
        expectedCommitHash ? { expectedCommitHash } : undefined,
      );
      updateTaskDetailCache(originProjectId, originTaskId, res.detail);
      showToast(
        `已推送 ${res.delivery.targetBranch || "主干"} 至 ${res.delivery.pushRemote || "origin"}`,
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "推送远端失败", "error");
      invalidateProjectTasks(originProjectId, originTaskId);
    } finally {
      inFlightTasksRef.current.delete(originTaskKey);
      setBusyByTask((prev) => {
        if (!(originTaskKey in prev)) return prev;
        const next = { ...prev };
        delete next[originTaskKey];
        return next;
      });
    }
  };

  const handleSyncPr = async (triggerEl: HTMLElement | null) => {
    if (!selectedTaskId || !taskKey) return;
    if (inFlightTasksRef.current.has(taskKey)) return;

    const originProjectId = activeProjectId;
    const originTaskId = selectedTaskId;
    const originTaskKey = taskKey;
    const hadFocus = Boolean(triggerEl && document.activeElement === triggerEl);

    inFlightTasksRef.current.add(originTaskKey);
    setBusyByTask((prev) => ({ ...prev, [originTaskKey]: "sync-pr" }));

    try {
      const res = await api.syncTaskPr(originTaskId, originProjectId);
      updateTaskDetailCache(originProjectId, originTaskId, res.detail);
      if (currentTaskKeyRef.current === originTaskKey && res.merged && hadFocus) {
        setPostSyncFocusToken((n) => n + 1);
      }
      showToast(
        res.merged
          ? res.retainedWorktree
            ? "PR 已合并，但本地 Worktree 仍有未提交改动或新提交，已保留工作区供确认"
            : res.cleanedWorktree
              ? "PR 已合并，Worktree 已自动清理"
              : "PR 已合并"
          : `PR 状态：${res.pr.state}`,
        res.merged && res.retainedWorktree ? "info" : "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "同步 PR 状态失败", "error");
    } finally {
      inFlightTasksRef.current.delete(originTaskKey);
      setBusyByTask((prev) => {
        if (!(originTaskKey in prev)) return prev;
        const next = { ...prev };
        delete next[originTaskKey];
        return next;
      });
    }
  };

  const resolveFinalFocus = (): boolean | HTMLElement | null => {
    const reason = closeReasonRef.current;
    if (reason === "switch") return false;
    if (reason === "success") {
      const trigger = lastTriggerRef.current;
      const replacementTarget = prLinkRef.current ?? receiptRef.current;
      if (
        replacementTarget &&
        (!trigger ||
          !trigger.isConnected ||
          lastSuccessActionRef.current === "merge" ||
          lastSuccessActionRef.current === "pr_create")
      ) {
        return replacementTarget;
      }
      if (trigger && trigger.isConnected) return trigger;
      return replacementTarget ?? false;
    }
    const trigger = lastTriggerRef.current;
    return trigger && trigger.isConnected ? trigger : true;
  };

  const retryDiff = () => {
    void diffQuery.refetch();
  };

  const latestLinkContextRef = useRef({
    activeProjectId,
    selectedTaskId,
    taskKey,
    detail,
    rightPanelOpen,
    diffQuery,
    showRightPanelTab,
    showToast,
  });
  latestLinkContextRef.current = {
    activeProjectId,
    selectedTaskId,
    taskKey,
    detail,
    rightPanelOpen,
    diffQuery,
    showRightPanelTab: openSurfaceTab,
    showToast,
  };

  const handleConsumeDiffTarget = useCallback((id: number) => {
    setDiffTarget((prev) => (prev?.id === id ? null : prev));
  }, []);

  const handleCloseRepoFile = useCallback(() => {
    setRepoFileTarget(null);
  }, []);

  const handleConsumeScratchTarget = useCallback((id: number) => {
    setScratchTarget((prev) => (prev?.id === id ? null : prev));
  }, []);

  const handleOpenFileLink = useCallback((link: ParsedFileLink) => {
    const ctx = latestLinkContextRef.current;
    if (!ctx.selectedTaskId || !ctx.taskKey) return;

    const reqId = ++fileNavSeqRef.current;
    const originProjectId = ctx.activeProjectId;
    const originTaskId = ctx.selectedTaskId;
    const originTaskKey = ctx.taskKey;
    const projectRoot = queryClient.getQueryData<ProjectStatusResponse>(qk.project(originProjectId))?.root ?? null;
    const collectRoots = (codeRoot?: string | null) =>
      [codeRoot, latestLinkContextRef.current.detail?.state.worktree.path, projectRoot].filter(
        (v): v is string => Boolean(v),
      );

    const hasPlan = Boolean(ctx.detail && ctx.detail.planMarkdown !== null);

    // General workspace has no Git diff: resolve plan.md or scratch files instead of hitting diffQuery.
    if (originProjectId === GENERAL_WORKSPACE_ID) {
      const planCheck = resolveFileLinkTarget(link, {
        taskId: originTaskId,
        hasPlan,
        roots: collectRoots(null),
        diffFiles: [],
      });
      if (planCheck.kind === "plan") {
        ctx.showRightPanelTab("plan");
        return;
      }
      if (planCheck.kind === "plan-missing") {
        ctx.showToast("当前对话暂无 plan.md", "info");
        return;
      }

      const cachedScratch = queryClient.getQueryData<{ files: ScratchFileEntry[] }>(
        qk.scratchFiles(originProjectId, originTaskId),
      )?.files;
      const immediateMatch = cachedScratch ? matchScratchFile(link, cachedScratch) : null;
      if (immediateMatch) {
        setScratchTarget({ id: reqId, path: immediateMatch });
        ctx.showRightPanelTab("files");
        return;
      }

      void api
        .listScratchFiles(originTaskId, originProjectId)
        .then((res) => {
          if (fileNavSeqRef.current !== reqId || currentTaskKeyRef.current !== originTaskKey) return;
          queryClient.setQueryData(qk.scratchFiles(originProjectId, originTaskId), res);
          const matched = matchScratchFile(link, res.files);
          if (matched) {
            setScratchTarget({ id: reqId, path: matched });
            latestLinkContextRef.current.showRightPanelTab("files");
          } else {
            const display = link.isAbsolute ? (link.path.split("/").pop() ?? link.path) : link.path;
            latestLinkContextRef.current.showToast(`沙箱临时文件中未找到：${display}`, "info");
          }
        })
        .catch(() => {
          if (fileNavSeqRef.current !== reqId || currentTaskKeyRef.current !== originTaskKey) return;
          latestLinkContextRef.current.showToast("无法读取沙箱临时文件，请刷新重试", "error");
        });
      return;
    }

    const tryOpenRepoFilePreview = (
      displayPath: string,
      roots: readonly string[],
    ) => {
      const candidate = extractRepoRelativeCandidate(link, roots);
      if (!candidate) {
        latestLinkContextRef.current.showToast(`当前 Diff 中无此文件变更：${displayPath}`, "info");
        return;
      }
      void api
        .getTaskRepoFile(originTaskId, candidate, originProjectId)
        .then((res) => {
          if (fileNavSeqRef.current !== reqId || currentTaskKeyRef.current !== originTaskKey) return;
          queryClient.setQueryData(qk.repoFile(originProjectId, originTaskId, res.path), res);
          setRepoFileTarget({
            id: reqId,
            path: res.path,
            ...(link.line !== undefined ? { line: link.line } : {}),
            ...(link.endLine !== undefined ? { endLine: link.endLine } : {}),
          });
          latestLinkContextRef.current.showRightPanelTab("file");
        })
        .catch((err) => {
          if (fileNavSeqRef.current !== reqId || currentTaskKeyRef.current !== originTaskKey) return;
          if (err instanceof ApiError && err.code === "conflict") {
            latestLinkContextRef.current.showToast(err.message, "info");
          } else {
            latestLinkContextRef.current.showToast(`当前 Diff 与仓库中均未找到此文件：${displayPath}`, "info");
          }
        });
    };

    const initialRoots = collectRoots(ctx.diffQuery.data?.codeRoot);
    const initial = resolveFileLinkTarget(link, {
      taskId: originTaskId,
      hasPlan,
      roots: initialRoots,
      diffFiles: ctx.diffQuery.data ? ctx.diffQuery.data.observation.files : null,
    });

    if (initial.kind === "plan") {
      ctx.showRightPanelTab("plan");
      return;
    }
    if (initial.kind === "plan-missing") {
      ctx.showToast("当前任务暂无 plan.md", "info");
      return;
    }
    if (initial.kind === "diff") {
      setDiffTarget({
        id: reqId,
        path: initial.path,
        ...(initial.line !== undefined ? { line: initial.line } : {}),
        ...(initial.endLine !== undefined ? { endLine: initial.endLine } : {}),
      });
      ctx.showRightPanelTab("diff");
      return;
    }

    if (ctx.rightPanelOpen && ctx.diffQuery.data && !ctx.diffQuery.isFetching) {
      if (initial.kind === "diff-ambiguous") {
        ctx.showRightPanelTab("diff");
        ctx.showToast(`找到多个同名变更文件，请在右侧 Diff 列表搜索：${initial.displayPath}`, "info");
      } else {
        tryOpenRepoFilePreview(initial.displayPath, initialRoots);
      }
      return;
    }

    void ctx.diffQuery.refetch({ cancelRefetch: false }).then((res) => {
      if (fileNavSeqRef.current !== reqId || currentTaskKeyRef.current !== originTaskKey) return;
      const latest = latestLinkContextRef.current;
      if (!res.data) {
        tryOpenRepoFilePreview(link.isAbsolute ? (link.path.split("/").pop() ?? link.path) : link.path, collectRoots(null));
        return;
      }
      const nextRoots = collectRoots(res.data.codeRoot);
      const resolved = resolveFileLinkTarget(link, {
        taskId: originTaskId,
        hasPlan: Boolean(latest.detail && latest.detail.planMarkdown !== null),
        roots: nextRoots,
        diffFiles: res.data.observation.files,
      });
      if (resolved.kind === "plan") {
        latest.showRightPanelTab("plan");
      } else if (resolved.kind === "plan-missing") {
        latest.showToast("当前任务暂无 plan.md", "info");
      } else if (resolved.kind === "diff") {
        setDiffTarget({
          id: reqId,
          path: resolved.path,
          ...(resolved.line !== undefined ? { line: resolved.line } : {}),
          ...(resolved.endLine !== undefined ? { endLine: resolved.endLine } : {}),
        });
        latest.showRightPanelTab("diff");
      } else if (resolved.kind === "diff-ambiguous") {
        latest.showRightPanelTab("diff");
        latest.showToast(`找到多个同名变更文件，请在右侧 Diff 列表搜索：${resolved.displayPath}`, "info");
      } else {
        tryOpenRepoFilePreview(resolved.displayPath, nextRoots);
      }
    });
  }, []);

  const deliveryController: WorkspaceDeliveryController = {
    view: deliveryView,
    busyAction: currentBusyAction,
    checksRunning: isManualChecksRunning,
    checksRunningDetail,
    isSubmitting,
    diffFetching: diffQuery.isFetching,
    openForm: openDeliveryForm,
    runChecks: () => {
      void handleRunChecksFromDelivery();
    },
    syncPr: (triggerEl) => {
      void handleSyncPr(triggerEl);
    },
    pushDelivery: () => {
      void handlePushDelivery();
    },
    retryDiff,
    receiptRef,
    prLinkRef,
  };

  const diffQueryState: WorkspaceDiffQueryState = {
    data: diffQuery.data,
    isLoading: diffQuery.isLoading,
    isFetching: diffQuery.isFetching,
    isError: diffQuery.isError,
    refetch: retryDiff,
  };

  const widgetActions = useMemo<WidgetActionHandlers>(
    () => ({
      fillComposer(text, opts) {
        const clean = text.trim();
        if (!clean) return;
        const ctx = latestLinkContextRef.current;
        const draftKey = ctx.selectedTaskId ?? `__new__:${ctx.activeProjectId ?? "__local__"}`;
        const store = useDraftStore.getState();
        const prevText = store.getDraft(draftKey).text;
        const nextText =
          opts?.mode === "replace" || !prevText.trim()
            ? clean
            : `${prevText.trimEnd()}\n\n${clean}`;
        store.patchDraft(draftKey, { text: nextText });
        const inputEl = document.getElementById("mgs-composer-input");
        if (inputEl && typeof (inputEl as HTMLElement).focus === "function") {
          (inputEl as HTMLElement).focus();
        }
        if (opts?.toast) {
          ctx.showToast(opts.toast, "info");
        }
      },
      openScratchFile(relPath) {
        const clean = relPath.trim();
        if (!clean) return;
        handleOpenFileLink({ rawHref: clean, path: clean, isAbsolute: false });
      },
      openFile(filePath, line) {
        const clean = filePath.trim();
        if (!clean) return;
        handleOpenFileLink({
          rawHref: clean,
          path: clean,
          isAbsolute: clean.startsWith("/") || /^[a-zA-Z]:[/\\]/.test(clean),
          ...(line !== undefined ? { line } : {}),
        });
      },
    }),
    [handleOpenFileLink],
  );

  return (
    <FileLinkProvider value={handleOpenFileLink}>
      <WidgetActionProvider value={widgetActions}>
      <div
        data-sidebar-open={sidebarOpen ? "true" : "false"}
        data-inspector-overlay={isMediumOverlayInspector ? "true" : undefined}
        data-tauri={isDesktopApp() ? "true" : "false"}
        className={
          mobileMode
            ? "mangosteen-workspace flex min-h-0 min-w-0 flex-1 flex-col"
            : "mangosteen-workspace mangosteen-workspace-desktop relative flex min-w-0 flex-1"
        }
      >
        {mobileMode ? (
          mobileCompose || !selectedTaskId ? (
            <MobileComposeView onBack={onMobileBack ?? (() => {})} />
          ) : (
            <MobileTaskView
              delivery={deliveryController}
              diffQuery={diffQueryState}
              artifactSheetTab={mobileArtifactTab}
              artifactFilePath={diffTarget?.path ?? null}
              repoFileTarget={repoFileTarget}
              onCloseRepoFile={handleCloseRepoFile}
              onOpenArtifactTab={setMobileArtifactTab}
              onCloseArtifactSheet={() => setMobileArtifactTab(null)}
              onBack={onMobileBack ?? (() => {})}
            />
          )
        ) : (
          <>
            <CenterStage delivery={deliveryController} />
            {isMediumOverlayInspector && (
              <div
                aria-hidden="true"
                data-testid="tablet-inspector-backdrop"
                className="tablet-inspector-backdrop"
                onClick={() => setRightPanelOpen(false)}
              />
            )}
            <RightPanel
              delivery={deliveryController}
              diffQuery={diffQueryState}
              diffTarget={diffTarget}
              onConsumeDiffTarget={handleConsumeDiffTarget}
              repoFileTarget={repoFileTarget}
              onCloseRepoFile={handleCloseRepoFile}
              scratchTarget={scratchTarget}
              onConsumeScratchTarget={handleConsumeScratchTarget}
              shellTier={shellTier}
            />
            <div
              id={WORKSPACE_CANVAS_HOST_ID}
              className="pointer-events-none absolute inset-0 z-[var(--z-dialog)] overflow-hidden"
            />
          </>
        )}
        <TaskDeliveryDialog
        mode={dialogMode}
        view={deliveryView}
        subject={deliverySubject}
        body={deliveryBody}
        prBody={deliveryPrBody}
        prBaseBranch={prBaseBranchOverride || deliveryView.targetBranch || ""}
        availableBranches={availablePrBranches}
        pushAfterMerge={pushAfterMerge}
        releaseAfterPr={releaseAfterPr}
        releaseAfterCommit={releaseAfterCommit}
        summarizerTarget={summarizerTarget}
        harnesses={resolveNodeHarnesses(hubData, activeProjectId)}
        modelVisibility={resolveNodeModelVisibility(hubData, activeProjectId)}
        suggesting={suggesting}
        suggestDone={suggestDone}
        submitting={currentBusyAction === "merge" || currentBusyAction === "pr" || currentBusyAction === "commit"}
        submitError={submitError}
        diffFailed={diffQuery.isError}
        diffFetching={diffQuery.isFetching}
        hasDiffData={Boolean(diffQuery.data)}
        syncingMain={syncingMain}
        runningChecks={isManualChecksRunning}
        checksRunningDetail={checksRunningDetail}
        onSyncMain={() => void handleSyncMainFromDialog()}
        onRunChecks={() => void handleRunChecksFromDelivery()}
        onAskAgentResolveConflict={() => void handleAskAgentResolveConflict()}
        onSwitchToPr={() => {
          setSubmitError(null);
          setDialogMode("pr");
        }}
        onSubjectChange={(value) => {
          markFieldEdited("subject");
          setDeliverySubject(value);
        }}
        onBodyChange={(value) => {
          markFieldEdited("body");
          setDeliveryBody(value);
        }}
        onPrBodyChange={(value) => {
          markFieldEdited("prBody");
          setDeliveryPrBody(value);
        }}
        onPrBaseBranchChange={setPrBaseBranchOverride}
        onPushAfterMergeChange={setPushAfterMerge}
        onReleaseAfterPrChange={setReleaseAfterPr}
        onReleaseAfterCommitChange={setReleaseAfterCommit}
        onSummarizerChange={handleSummarizerChange}
        onGenerateText={(force) => void handleGenerateDeliveryText(force)}
        onRetryDiff={retryDiff}
        onSubmit={() => void handleSubmitDialog()}
        onCancel={closeDeliveryFormCancel}
          resolveFinalFocus={resolveFinalFocus}
        />
        <AttentionQueueDialog
          open={attentionQueueOpen}
          onOpenChange={setAttentionQueueOpen}
          returnFocusTo={attentionTriggerRef.current}
        />
      </div>
      </WidgetActionProvider>
    </FileLinkProvider>
  );
}
