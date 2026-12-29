import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  Ellipsis,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOpen,
  GitMerge,
  GitPullRequest,
  Link2,
  Monitor,
  Pencil,
  Play,
  Quote,
  RefreshCw,
  RotateCcw,
  Settings2,
  TerminalSquare,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { formatCheckFixPrompt } from "../../core/check_fix_prompt.ts";
import { formatReviewFixPrompt } from "../../core/review_fix_prompt.ts";
import {
  GENERAL_WORKSPACE_ID,
  type AgentRunRecord,
  type AttachmentMeta,
  type ModelTarget,
  type ReviewFinding,
  type ReviewFindingDisposition,
  type TaskCheckResult,
  type TaskMessage,
  type TaskRewindMode,
  type TaskRewindResult,
} from "../../core/types.ts";
import { resolveConversationTarget } from "../../hub/routing.ts";
import { api, taskAttachmentUrl } from "../api.ts";
import { ChecksTab } from "../components/mangosteen/ChecksTab.tsx";
import { Composer } from "../components/mangosteen/Composer.tsx";
import type {
  RepoFileTarget,
  WorkspaceDeliveryController,
  WorkspaceDiffQueryState,
} from "../components/mangosteen/MangosteenWorkspace.tsx";
import { MessageFeed } from "../components/mangosteen/MessageFeed.tsx";
import { PlanDocumentPreview } from "../components/mangosteen/PlanDocumentPreview.tsx";
import { RepoFilePreview } from "../components/mangosteen/RepoFilePreview.tsx";
import { RewindDialog } from "../components/mangosteen/RewindDialog.tsx";
import { RunsTab } from "../components/mangosteen/RunsTab.tsx";
import { ScratchFilesTab } from "../components/mangosteen/ScratchFilesTab.tsx";
import { isLocalPushFailed } from "../components/mangosteen/TaskDeliveryBar.tsx";
import {
  shouldShowTaskRecoveryBanner,
  TaskRecoveryBanner,
} from "../components/mangosteen/TaskRecoveryBanner.tsx";
import { Button } from "../components/ui/button.tsx";
import { SnapSheet, SNAP_SHEET_FULL, SNAP_SHEET_PEEK } from "../components/ui/snap-sheet.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { Textarea } from "../components/ui/textarea.tsx";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { buildPasteBlockHint, splitMessageWithPasteBlocks } from "../lib/composerPaste.ts";
import { formatDiffCommentsPrompt } from "../lib/diffComments.ts";
import { resolveDiffScopeStats } from "../lib/diffLabels.ts";
import { resolveNodeHarnesses, resolveNodeModelVisibility } from "../lib/nodeScope.ts";
import { buildPublicTaskShareUrl } from "../lib/taskRoute.ts";
import { resolveTaskRuntimeState } from "../lib/taskRuntimeState.ts";
import { cn } from "../lib/utils.ts";
import {
  applyAuthoritativeTaskDetail,
  invalidateProjectTasks,
  qk,
  queryClient,
  useHubStateQuery,
  useProjectQuery,
  useScratchFilesQuery,
  useTaskDetailQuery,
} from "../queries.ts";
import {
  EMPTY_DRAFT,
  hasUnsentDraftContent,
  useDraftStore,
  type PasteBlockDraft,
} from "../stores/draftStore.ts";
import {
  EMPTY_OPTIMISTIC_MESSAGES,
  optimisticTaskKey,
  useOptimisticStore,
} from "../stores/optimisticStore.ts";
import { pipelinePhaseKey, useStreamStore, type SettledRunSnapshot } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { MobileApprovalHost } from "./MobileApprovalSheet.tsx";
import { MobileDiffSheet } from "./MobileDiffSheet.tsx";
import { MobilePreferencesSheet } from "./MobilePreferencesSheet.tsx";
import { MobileQuickSwitcher } from "./MobileQuickSwitcher.tsx";
import { MobileTerminalPane } from "./MobileTerminalPane.tsx";

const EMPTY_SETTLED_RUNS: SettledRunSnapshot[] = [];

export type MobileArtifactTab = "diff" | "file" | "plan" | "checks" | "files" | "runs" | "terminal";

interface PlanQuoteBlock {
  id: string;
  kind: "heading" | "paragraph" | "list" | "code" | "blockquote";
  text: string;
}

function parsePlanQuoteBlocks(markdown: string): PlanQuoteBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: PlanQuoteBlock[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const raw = lines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      idx += 1;
      continue;
    }

    // Fenced code block
    if (/^```/.test(trimmed)) {
      const buf: string[] = [raw];
      idx += 1;
      while (idx < lines.length) {
        const line = lines[idx]!;
        buf.push(line);
        idx += 1;
        if (/^```/.test(line.trim())) break;
      }
      blocks.push({ id: `code-${blocks.length}`, kind: "code", text: buf.join("\n").trim() });
      continue;
    }

    // Heading
    if (/^#{1,6}\s+/.test(trimmed)) {
      blocks.push({ id: `h-${blocks.length}`, kind: "heading", text: trimmed });
      idx += 1;
      continue;
    }

    // List item (each item is individually tappable)
    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      blocks.push({ id: `li-${blocks.length}`, kind: "list", text: trimmed });
      idx += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const buf: string[] = [];
      while (idx < lines.length && lines[idx]!.trim().startsWith(">")) {
        buf.push(lines[idx]!.trim());
        idx += 1;
      }
      blocks.push({ id: `bq-${blocks.length}`, kind: "blockquote", text: buf.join("\n") });
      continue;
    }

    // Paragraph
    const buf: string[] = [];
    while (idx < lines.length) {
      const t = lines[idx]!.trim();
      if (!t || /^#{1,6}\s+/.test(t) || /^(?:[-*+]|\d+\.)\s+/.test(t) || t.startsWith(">") || /^```/.test(t)) {
        break;
      }
      buf.push(lines[idx]!);
      idx += 1;
    }
    if (buf.length > 0) {
      blocks.push({ id: `p-${blocks.length}`, kind: "paragraph", text: buf.join("\n").trim() });
    }
  }

  return blocks;
}

export function MobileTaskView({
  delivery,
  diffQuery,
  artifactSheetTab,
  artifactFilePath,
  repoFileTarget,
  onCloseRepoFile,
  onOpenArtifactTab,
  onCloseArtifactSheet,
  onBack,
}: {
  delivery: WorkspaceDeliveryController;
  diffQuery: WorkspaceDiffQueryState;
  artifactSheetTab: MobileArtifactTab | null;
  artifactFilePath?: string | null;
  repoFileTarget?: RepoFileTarget | null;
  onCloseRepoFile?: () => void;
  onOpenArtifactTab: (tab: MobileArtifactTab) => void;
  onCloseArtifactSheet: () => void;
  onBack: () => void;
}) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const selectTask = useUiStore((s) => s.selectTask);
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const setActiveRewindToast = useUiStore((s) => s.setActiveRewindToast);
  const dismissRewindToast = useUiStore((s) => s.dismissRewindToast);
  const showToast = useUiStore((s) => s.showToast);

  const patchDraft = useDraftStore((s) => s.patchDraft);
  const addMention = useDraftStore((s) => s.addMention);
  const addPlanQuote = useDraftStore((s) => s.addPlanQuote);
  const addDiffComment = useDraftStore((s) => s.addDiffComment);
  const removeDiffComment = useDraftStore((s) => s.removeDiffComment);
  const clearDiffComments = useDraftStore((s) => s.clearDiffComments);
  const currentDraft = useDraftStore((s) =>
    selectedTaskId ? (s.draftsByKey[selectedTaskId] ?? EMPTY_DRAFT) : EMPTY_DRAFT,
  );
  const diffComments = currentDraft.diffComments ?? [];
  const hasUnsentDraft = hasUnsentDraftContent(currentDraft);

  const { data: hubData } = useHubStateQuery();
  const isGeneral = activeProjectId === GENERAL_WORKSPACE_ID;
  const { data: projectData } = useProjectQuery(activeProjectId, Boolean(activeProjectId) && !isGeneral);
  const taskQuery = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskQuery.data?.detail ?? null;
  const preview = taskQuery.data?.preview ?? { taskId: selectedTaskId ?? "", state: "idle" as const };
  const { data: scratchFilesData } = useScratchFilesQuery(
    activeProjectId,
    selectedTaskId,
    isGeneral && Boolean(selectedTaskId),
  );

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const endedPhasesByTask = useStreamStore((s) => s.endedPhasesByTask);
  const settledRunsByTask = useStreamStore((s) => s.settledRunsByTask);
  const clearEndedRuns = useStreamStore((s) => s.clearEndedRuns);
  const clearEndedPhases = useStreamStore((s) => s.clearEndedPhases);
  const clearSettledRuns = useStreamStore((s) => s.clearSettledRuns);

  const optKey = selectedTaskId ? optimisticTaskKey(activeProjectId, selectedTaskId) : null;
  const optimisticMessages = useOptimisticStore(
    (s) => (optKey ? (s.messagesByKey[optKey] ?? EMPTY_OPTIMISTIC_MESSAGES) : EMPTY_OPTIMISTIC_MESSAGES),
  );

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const streamPipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];
  const endedPhases = phaseKey ? (endedPhasesByTask[phaseKey] ?? []) : [];
  const settledRuns = phaseKey ? (settledRunsByTask[phaseKey] ?? EMPTY_SETTLED_RUNS) : EMPTY_SETTLED_RUNS;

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
  const activeRun = runtime.liveRun;
  const activeOracleRun = runtime.liveOracleRun;
  const { pipelinePhase, visiblePipelinePhase, detailRunning, isTaskBusy } = runtime;
  const nonRunTaskBusy = Boolean(pipelinePhase || detailRunning);

  useEffect(() => {
    if (!phaseKey || !taskQuery.data || endedRuns.length === 0) return;
    const confirmed = endedRuns
      .filter((e) => taskQuery.dataUpdatedAt >= e.at && taskQuery.data.activeRun?.id !== e.runId)
      .map((e) => e.runId);
    if (confirmed.length > 0) clearEndedRuns(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, taskQuery.dataUpdatedAt, taskQuery.data?.activeRun?.id]);

  useEffect(() => {
    if (!phaseKey || !taskQuery.data || endedPhases.length === 0) return;
    const confirmed = endedPhases
      .filter((e) => taskQuery.dataUpdatedAt >= e.at && taskQuery.data.pipelinePhase?.sourceRunId !== e.sourceRunId)
      .map((e) => e.sourceRunId);
    if (confirmed.length > 0) clearEndedPhases(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, taskQuery.dataUpdatedAt, taskQuery.data?.pipelinePhase?.sourceRunId]);

  const taskElicitations = selectedTaskId
    ? pendingElicitations.filter((e) => e.taskId === selectedTaskId)
    : [];

  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [reviewerTarget, setReviewerTarget] = useState<ModelTarget | null>(null);
  const [planQuoteMode, setPlanQuoteMode] = useState(false);
  const [quotedBlockIds, setQuotedBlockIds] = useState<ReadonlySet<string>>(new Set());
  const [editingPlan, setEditingPlan] = useState(false);
  const [planDraft, setPlanDraft] = useState("");
  const [rewindMessage, setRewindMessage] = useState<TaskMessage | null>(null);
  const retryingRef = useRef(false);

  const harnesses = useMemo(
    () => resolveNodeHarnesses(hubData, activeProjectId),
    [hubData, activeProjectId],
  );
  const modelVisibility = useMemo(
    () => resolveNodeModelVisibility(hubData, activeProjectId),
    [hubData, activeProjectId],
  );

  // Reset task-local transient state when task changes
  useEffect(() => {
    setRenamingTitle(false);
    setPlanQuoteMode(false);
    setQuotedBlockIds(new Set());
    setEditingPlan(false);
    setPlanDraft("");
    setRewindMessage(null);
  }, [activeProjectId, selectedTaskId]);

  const planBlocks = useMemo(
    () => (detail?.planMarkdown ? parsePlanQuoteBlocks(detail.planMarkdown) : []),
    [detail?.planMarkdown],
  );

  if (!selectedTaskId) return null;

  const isClosed = detail?.state.status === "closed";
  const isRunning = isTaskBusy;
  const hasPlan = detail?.planMarkdown !== null && detail?.planMarkdown !== undefined;
  const canShowPlan = hasPlan || editingPlan;
  const scratchCount = scratchFilesData?.files.length ?? 0;

  const diffStats = diffQuery.data?.diffStats ?? detail?.diffStats;
  const diffScopeStats = diffStats
    ? resolveDiffScopeStats({
        stats: diffStats,
        displayedFilesCount: diffQuery.data?.observation.files.length ?? diffStats.filesChanged,
      })
    : null;

  const checksState = detail?.state.latestChecks;
  const checksFailed = checksState?.allPassed === false;
  const checksPassed = checksState?.allPassed === true;

  const statusText = taskQuery.isError && !detail
    ? "同步失败"
    : taskElicitations.length > 0 || detail?.derivedStatus === "needs_attention"
      ? "等待回复"
      : isRunning
        ? "运行中"
        : checksFailed
          ? "检查失败"
          : detail?.derivedStatus === "ready_to_deliver"
            ? "待交付"
            : isClosed
              ? "已关闭"
              : "会话记录";

  const statusTone =
    taskElicitations.length > 0 || detail?.derivedStatus === "needs_attention"
      ? "text-warning-foreground"
      : isRunning
        ? "text-success-foreground"
        : checksFailed
          ? "text-destructive"
          : detail?.derivedStatus === "ready_to_deliver"
            ? "text-brand"
            : "text-muted-foreground";

  const canDeliver =
    !isGeneral &&
    !isClosed &&
    (delivery.view.canMergeToTarget ||
      delivery.view.canCreateOrUpdatePr ||
      delivery.view.canCommitBranch);
  const defaultDeliveryMode: "merge" | "pr" | "commit" = delivery.view.canMergeToTarget
    ? "merge"
    : delivery.view.canCreateOrUpdatePr
      ? "pr"
      : "commit";

  // Conditional Signal Strip priority logic (COMPLETELY HIDDEN when idle!)
  const showPushFailedStrip = Boolean(detail && !isGeneral && isLocalPushFailed(delivery.view));
  const showRecoveryStrip = Boolean(
    !showPushFailedStrip && detail && shouldShowTaskRecoveryBanner(detail, isRunning),
  );
  const showChecksRunningStrip = Boolean(
    !showPushFailedStrip && !showRecoveryStrip && delivery.checksRunning,
  );
  const openPr = !isGeneral && detail?.state.delivery?.pr && detail.state.delivery.pr.state !== "merged"
    ? detail.state.delivery.pr
    : null;
  const behindCommits = !isGeneral && !isClosed ? (detail?.behindCommits ?? 0) : 0;
  const showUnpushedLocalStrip = Boolean(
    !isGeneral &&
      !showPushFailedStrip &&
      delivery.view.barKind === "delivered_local" &&
      delivery.view.delivery?.pushedToRemote !== true &&
      delivery.view.hasOriginRemote,
  );
  const showCompactSignalStrip = Boolean(
    !showPushFailedStrip &&
      !showRecoveryStrip &&
      (showChecksRunningStrip || openPr || behindCommits > 0 || checksFailed || showUnpushedLocalStrip),
  );

  const commitTitle = async () => {
    const clean = titleDraft.trim();
    setRenamingTitle(false);
    if (!selectedTaskId || !clean || clean === detail?.state.title) return;
    try {
      await api.updateTask(selectedTaskId, { title: clean }, activeProjectId);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("任务标题已更新", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新标题失败", "error");
    }
  };

  const handleAskFixFindings = async (findings: ReviewFinding[]) => {
    const prompt = formatReviewFixPrompt(findings);
    if (!prompt.trim() || !selectedTaskId) return;
    try {
      await api.dispatchTurn(selectedTaskId, { text: prompt, mode: "auto" }, activeProjectId);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const handleAskFixChecks = async (failedResults: TaskCheckResult[]) => {
    const prompt = formatCheckFixPrompt(failedResults);
    if (!prompt.trim() || !selectedTaskId) return;
    try {
      await api.dispatchTurn(selectedTaskId, { text: prompt, mode: "auto" }, activeProjectId);
      onCloseArtifactSheet();
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const handleAdoptConsultation = async (promptText: string) => {
    if (!selectedTaskId || !promptText.trim()) return;
    try {
      const leadOverride = currentDraft.runnerOverride ?? undefined;
      const res = await api.dispatchTurn(
        selectedTaskId,
        { text: promptText, mode: "auto", runnerOverride: leadOverride, dispatch: "send" },
        activeProjectId,
      );
      dismissRewindToast(selectedTaskId);
      applyAuthoritativeTaskDetail(activeProjectId, res.detail, {
        preserveWorkspaceDerivedStats: true,
        upsertTaskList: true,
      });
      void queryClient.invalidateQueries({ queryKey: activeProjectId ? ["tasks", activeProjectId] : ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
      if (res.result.kind === "queued") {
        showToast("已采纳会诊建议并加入待发队列", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "采纳会诊建议失败", "error");
    }
  };

  const handleFillConsultation = (promptText: string) => {
    if (!selectedTaskId || !promptText.trim()) return;
    patchDraft(selectedTaskId, { text: promptText });
    window.setTimeout(() => document.getElementById("mgs-composer-input")?.focus(), 40);
  };

  const handleUpdateFindingDisposition = async (input: {
    messageId: string;
    reviewId?: string;
    findingId: string;
    findingIndex: number;
    disposition: ReviewFindingDisposition;
  }) => {
    if (!selectedTaskId) return;
    try {
      await api.updateReviewFindingDisposition(selectedTaskId, input, activeProjectId);
      await queryClient.invalidateQueries({ queryKey: qk.task(activeProjectId, selectedTaskId) });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新审查状态失败", "error");
    }
  };

  const refillComposerFromMessage = (
    taskId: string,
    msg: TaskMessage,
    projectId: string | null = activeProjectId,
  ) => {
    const segments = splitMessageWithPasteBlocks(msg.text, msg.pasteBlocks);
    const textParts: string[] = [];
    const pasteBlocks: PasteBlockDraft[] = [];
    for (const seg of segments) {
      if (seg.type === "paste") {
        pasteBlocks.push({
          id: `pb-${seg.block.start}-${seg.block.end}-${Date.now().toString(36)}`,
          text: seg.text,
          lineCount: seg.block.lineCount,
          kind: seg.block.kind ?? "text",
        });
      } else if (seg.text) {
        textParts.push(seg.text);
      }
    }
    const sourceAttachments = msg.attachments ?? [];
    const restagingToken =
      sourceAttachments.length > 0
        ? `restage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
        : null;
    patchDraft(taskId, {
      text: textParts.join("\n\n"),
      mentions: msg.mentions ? [...msg.mentions] : [],
      pasteBlocks,
      skillName: msg.skillName ?? null,
      attachments: [],
      planQuotes: [],
      diffComments: [],
      restagingAttachmentsToken: restagingToken,
    });
    if (restagingToken && sourceAttachments.length > 0) {
      void (async () => {
        const files: File[] = [];
        for (const meta of sourceAttachments) {
          try {
            const res = await fetch(taskAttachmentUrl(taskId, meta.id, projectId), {
              credentials: "same-origin",
            });
            if (!res.ok) continue;
            const blob = await res.blob();
            files.push(
              new File([blob], meta.name, {
                type: meta.mimeType || blob.type || "application/octet-stream",
              }),
            );
          } catch {
            // ignore individual failure
          }
        }
        let uploadedAttachments: AttachmentMeta[] = [];
        if (files.length > 0) {
          try {
            const uploaded = await api.uploadFiles(files, projectId);
            uploadedAttachments = uploaded.attachments;
          } catch {
            // ignore
          }
        }
        useDraftStore.getState().finishAttachmentRestaging(taskId, restagingToken, uploadedAttachments);
      })();
    }
    window.setTimeout(() => document.getElementById("mgs-composer-input")?.focus(), 40);
  };

  const handleUndoRewind = async (taskId: string, projectId: string | null, backupId: string) => {
    try {
      await api.undoTaskRewind(taskId, backupId, projectId);
      dismissRewindToast(taskId);
      await invalidateProjectTasks(projectId, taskId);
      showToast("已撤销回退，恢复到回退前状态", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "撤销回退失败", "error");
    }
  };

  const handleRewound = (
    result: TaskRewindResult,
    mode: TaskRewindMode,
    opts: { refillComposer: boolean },
  ) => {
    if (!selectedTaskId) return;
    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    clearSettledRuns(pipelinePhaseKey(targetProjectId, targetTaskId));
    void invalidateProjectTasks(targetProjectId, targetTaskId);
    if (opts.refillComposer && (mode === "conversation_and_code" || mode === "conversation_only")) {
      refillComposerFromMessage(targetTaskId, result.restoredMessage, targetProjectId);
    }
    const toastTitle =
      mode === "code_only"
        ? "已恢复 Worktree 代码到该消息前的检查点"
        : `已回退 ${result.removedMessages} 条消息`;
    const toastId = showToast(toastTitle, "success", {
      timeout: 10_000,
      action: {
        label: "撤销回退",
        onClick: () => void handleUndoRewind(targetTaskId, targetProjectId, result.backupId),
      },
    });
    setActiveRewindToast(targetTaskId, toastId);
  };

  const handleRetryAssistant = async (
    assistantMsg: TaskMessage,
    prevUserMsg: TaskMessage,
    run?: AgentRunRecord,
  ) => {
    if (!selectedTaskId || isRunning || retryingRef.current) return;
    const messages = detail?.state.messages ?? [];
    const runs = detail?.state.runs ?? [];
    const prevUserIdx = messages.findIndex((m) => m.id === prevUserMsg.id);
    const assistantIdx = messages.findIndex((m) => m.id === assistantMsg.id);
    const hasLaterMessages = assistantIdx < 0 || assistantIdx < messages.length - 1;
    const hasExtraBetween = prevUserIdx < 0 || assistantIdx > prevUserIdx + 1;
    const anyCodeChangedAtOrAfter =
      Boolean(run?.codeChanged) ||
      runs.some((r) => !r.rewound && r.startedAt >= prevUserMsg.at && Boolean(r.codeChanged));
    const hasQueuedTurns = (detail?.state.queuedTurns?.length ?? 0) > 0;

    if (hasLaterMessages || hasExtraBetween || anyCodeChangedAtOrAfter || hasQueuedTurns) {
      setRewindMessage(prevUserMsg);
      return;
    }

    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    retryingRef.current = true;
    try {
      const pasteBlockHints =
        prevUserMsg.pasteBlocks && prevUserMsg.pasteBlocks.length > 0
          ? splitMessageWithPasteBlocks(prevUserMsg.text, prevUserMsg.pasteBlocks)
              .filter((seg): seg is Extract<typeof seg, { type: "paste" }> => seg.type === "paste")
              .map((seg) => buildPasteBlockHint(seg.text, seg.block.kind ?? "text"))
          : undefined;
      const { result: rewindRes } = await api.rewindTask(
        targetTaskId,
        { messageId: prevUserMsg.id, mode: "conversation_only" },
        targetProjectId,
      );
      clearSettledRuns(pipelinePhaseKey(targetProjectId, targetTaskId));
      dismissRewindToast(targetTaskId);
      try {
        const res = await api.dispatchTurn(
          targetTaskId,
          {
            text: prevUserMsg.text,
            mode: prevUserMsg.mode ?? detail?.state.mode ?? "auto",
            mentions: prevUserMsg.mentions,
            pasteBlockHints,
            skillName: prevUserMsg.skillName,
            dispatch: "send",
          },
          targetProjectId,
        );
        applyAuthoritativeTaskDetail(targetProjectId, res.detail, {
          preserveWorkspaceDerivedStats: true,
          upsertTaskList: true,
        });
        void queryClient.invalidateQueries({ queryKey: targetProjectId ? ["tasks", targetProjectId] : ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: qk.hub });
      } catch (dispatchErr) {
        void invalidateProjectTasks(targetProjectId, targetTaskId);
        if (!hasUnsentDraftContent(useDraftStore.getState().getDraft(targetTaskId))) {
          refillComposerFromMessage(targetTaskId, rewindRes.restoredMessage, targetProjectId);
        }
        const toastId = showToast(
          `重新发送失败：${dispatchErr instanceof Error ? dispatchErr.message : "未知错误"}`,
          "error",
          {
            timeout: 12_000,
            action: {
              label: "撤销回退",
              onClick: () => void handleUndoRewind(targetTaskId, targetProjectId, rewindRes.backupId),
            },
          },
        );
        setActiveRewindToast(targetTaskId, toastId);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重试本轮失败", "error");
    } finally {
      retryingRef.current = false;
    }
  };

  const handleRunChecks = async (opts?: { forceFresh?: boolean }) => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("checks");
    try {
      const res = await api.runTaskChecks(
        selectedTaskId,
        { postSystemMessage: false, forceFresh: opts?.forceFresh === true },
        activeProjectId,
      );
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(
        res.snapshot.allPassed ? "所有检查已通过" : "存在失败的检查",
        res.snapshot.allPassed ? "success" : "warning",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "运行检查失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunReview = async () => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("review");
    try {
      await api.dispatchTurn(
        selectedTaskId,
        {
          text: "/review",
          ...(reviewerTarget ? { runnerOverride: reviewerTarget } : {}),
          dispatch: isRunning ? "queue" : "send",
        },
        activeProjectId,
      );
      onCloseArtifactSheet();
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已发起代码审查", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发起审查失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartPreview = async () => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("start-preview");
    try {
      await api.startPreview(selectedTaskId, activeProjectId);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("沙箱预览已启动", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "启动沙箱预览失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopPreview = async () => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("stop-preview");
    try {
      await api.stopPreview(selectedTaskId, activeProjectId);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已停止沙箱预览", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "停止沙箱预览失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSavePlan = async () => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("plan");
    try {
      await api.saveTaskPlan(selectedTaskId, planDraft, activeProjectId);
      setEditingPlan(false);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已保存 plan.md", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存计划失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncWorktree = async () => {
    if (!selectedTaskId || busyAction) return;
    setBusyAction("sync");
    try {
      const res = await api.syncWorktree(selectedTaskId, activeProjectId);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(res.message, res.conflict ? "warning" : "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "同步主干失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleInsertDiffComments = () => {
    const prompt = formatDiffCommentsPrompt(diffComments);
    if (!prompt || !selectedTaskId) return;
    const prevText = currentDraft.text.trim();
    patchDraft(selectedTaskId, { text: prevText ? `${prevText}\n\n${prompt}` : prompt });
    for (const filePath of new Set(diffComments.map((c) => c.path))) {
      addMention(selectedTaskId, { path: filePath });
    }
    clearDiffComments(selectedTaskId);
    onCloseArtifactSheet();
    showToast("已将 Diff 批注放入输入框", "success");
  };

  const handleSendDiffCommentsFix = async () => {
    const prompt = formatDiffCommentsPrompt(diffComments);
    if (!prompt || !selectedTaskId || !detail || busyAction) return;
    const mentions = Array.from(new Set(diffComments.map((c) => c.path))).map((p) => ({ path: p }));
    setBusyAction("diff-comments-fix");
    try {
      const target =
        currentDraft.runnerOverride ??
        resolveConversationTarget(harnesses, detail.state.runs, modelVisibility);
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
      onCloseArtifactSheet();
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast("已打包 Diff 批注发送给主程修复", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送批注失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleClosed = async () => {
    if (!selectedTaskId || !detail) return;
    setMoreOpen(false);
    try {
      const res = isClosed
        ? await api.reopenTask(selectedTaskId, activeProjectId)
        : await api.closeTask(selectedTaskId, {}, activeProjectId);
      if (res?.detail) applyAuthoritativeTaskDetail(activeProjectId, res.detail);
      await invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(isClosed ? "已重新打开任务" : "任务已关闭", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "操作失败", "error");
    }
  };

  const shareTaskUrl =
    activeProjectId && selectedTaskId
      ? buildPublicTaskShareUrl({ projectId: activeProjectId, taskId: selectedTaskId })
      : null;

  const handleCopyLink = async () => {
    if (!shareTaskUrl) return;
    const ok = await copyTextToClipboard(shareTaskUrl);
    setMoreOpen(false);
    showToast(ok ? "任务链接已复制" : "复制失败，请手动复制地址栏链接", ok ? "success" : "warning");
  };

  const defaultArtifactTab: MobileArtifactTab = isGeneral
    ? "files"
    : checksFailed
      ? "checks"
      : "diff";

  const availableTabs: Array<{ id: MobileArtifactTab; label: string }> = isGeneral
    ? [
        { id: "files", label: scratchCount > 0 ? `文件 ${scratchCount}` : "文件" },
        ...(canShowPlan ? [{ id: "plan" as const, label: "计划" }] : []),
        { id: "runs", label: "运行" },
      ]
    : [
        {
          id: "diff",
          label: diffStats && diffStats.filesChanged > 0 ? `变更 ${diffStats.filesChanged}` : "变更",
        },
        ...(repoFileTarget ? [{ id: "file" as const, label: "源码" }] : []),
        ...(canShowPlan ? [{ id: "plan" as const, label: "计划" }] : []),
        { id: "checks", label: checksFailed ? "检查 !" : "检查" },
        { id: "runs", label: "运行" },
        { id: "terminal", label: "终端" },
      ];

  const effectiveSheetTab: MobileArtifactTab =
    artifactSheetTab && availableTabs.some((t) => t.id === artifactSheetTab)
      ? artifactSheetTab
      : availableTabs[0]!.id;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="mobile-task-view">
      {/* Calm 48px Header with Tappable Title -> Quick Switcher */}
      <header className="mobile-nav flex shrink-0 items-center gap-1 border-b border-border/80 bg-[var(--surface-paper)] px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xl"
          className="size-11 shrink-0 text-brand"
          aria-label="返回"
          onClick={onBack}
        >
          <ChevronLeft className="size-6" />
        </Button>

        {renamingTitle ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1.5 pr-1"
            onSubmit={(e) => {
              e.preventDefault();
              void commitTitle();
            }}
          >
            <input
              type="text"
              autoFocus
              aria-label="编辑任务标题"
              data-testid="mobile-rename-input"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingTitle(false);
                }
              }}
              className="h-10 min-w-0 flex-1 rounded-lg border border-brand bg-[var(--surface-sunken)] px-2.5 text-[16px] font-medium text-foreground outline-none"
            />
            <Button
              type="submit"
              size="icon-xl"
              aria-label="保存标题"
              data-testid="mobile-rename-save"
              className="mobile-primary size-10 shrink-0 rounded-lg"
            >
              <Check className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xl"
              aria-label="取消重命名"
              className="size-10 shrink-0"
              onClick={() => setRenamingTitle(false)}
            >
              <X className="size-4" />
            </Button>
          </form>
        ) : (
          <button
            type="button"
            data-testid="mobile-task-title-btn"
            aria-label="切换任务"
            onClick={() => setQuickSwitcherOpen(true)}
            className="min-w-0 flex-1 rounded-lg px-1.5 py-1 text-left transition-colors active:bg-accent"
          >
            <div className="flex items-center gap-1">
              <h1 className="truncate text-base font-semibold leading-tight text-foreground">
                {detail?.state.title ?? "加载中…"}
              </h1>
              <ChevronDown
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-xs">
              <span className={statusTone}>{statusText}</span>
              {detail?.state.worktree.branch && !isGeneral && (
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  · {detail.state.worktree.branch}
                </span>
              )}
            </div>
          </button>
        )}

        {/* Single compact Artifact Sheet trigger */}
        <Button
          type="button"
          variant="ghost"
          aria-label={isGeneral ? "查看文件与计划" : "查看变更、计划与检查"}
          data-testid="mobile-artifact-trigger"
          className="h-11 shrink-0 gap-1.5 rounded-full bg-brand-soft px-3 text-xs font-medium text-brand"
          onClick={() => onOpenArtifactTab(defaultArtifactTab)}
        >
          {isGeneral ? (
            <>
              <FolderOpen className="size-4" aria-hidden="true" />
              <span>{scratchCount > 0 ? `文件 ${scratchCount}` : "文件"}</span>
            </>
          ) : checksFailed ? (
            <>
              <XCircle className="size-4 text-destructive" aria-hidden="true" />
              <span className="text-destructive">检查失败</span>
            </>
          ) : (
            <>
              <FileDiff className="size-4" aria-hidden="true" />
              {diffScopeStats?.hasChanges ? (
                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <span className="text-success-foreground">{diffScopeStats.additionsLabel}</span>
                  <span className="text-destructive">{diffScopeStats.deletionsLabel}</span>
                </span>
              ) : (
                <span>{hasPlan ? "计划/变更" : "变更"}</span>
              )}
              {checksPassed && <CheckCircle2 className="size-3.5 text-success-foreground" aria-hidden="true" />}
            </>
          )}
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon-xl"
          className="size-11 shrink-0"
          aria-label="更多操作"
          data-testid="mobile-task-more"
          onClick={() => setMoreOpen(true)}
        >
          <Ellipsis className="size-5" />
        </Button>
      </header>

      {/* 36px Conditional Signal Strip (COMPLETELY HIDDEN when idle!) */}
      {showPushFailedStrip ? (
        <div
          role="region"
          aria-label="推送失败提醒"
          data-testid="mobile-signal-strip"
          data-signal-kind="push-failed"
          className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-[var(--status-warning-soft)] px-3 py-1 text-xs"
        >
          <div className="flex min-w-0 items-center gap-1.5 text-[var(--status-warning-text)]">
            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate font-medium">本地已合入，但推送远端失败</span>
          </div>
          <Button
            type="button"
            size="xs"
            disabled={delivery.busyAction !== null}
            loading={delivery.busyAction === "push"}
            data-testid="mobile-signal-push-retry"
            className="h-7 shrink-0 gap-1 px-2.5 text-xs"
            onClick={delivery.pushDelivery}
          >
            <Upload aria-hidden="true" className="size-3" />
            <span>重试推送</span>
          </Button>
        </div>
      ) : showRecoveryStrip && detail ? (
        <div data-testid="mobile-signal-strip" data-signal-kind="recovery">
          <TaskRecoveryBanner
            projectId={activeProjectId}
            detail={detail}
            hub={hubData}
            isBusy={isRunning}
            onViewDiff={() => onOpenArtifactTab("diff")}
          />
        </div>
      ) : showCompactSignalStrip ? (
        <div
          role="region"
          aria-label="任务状态信号"
          data-testid="mobile-signal-strip"
          data-signal-kind={
            showChecksRunningStrip
              ? "checks-running"
              : openPr
                ? "pr"
                : behindCommits > 0
                  ? "behind-main"
                  : checksFailed
                    ? "checks-failed"
                    : "unpushed-local"
          }
          className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-[var(--surface-sunken)] px-3 py-1 text-xs"
        >
          {showChecksRunningStrip ? (
            <>
              <div className="flex min-w-0 items-center gap-2 text-foreground">
                <Spinner className="size-3.5 text-brand" />
                <span className="truncate font-medium">
                  {delivery.checksRunningDetail
                    ? `检查中：${delivery.checksRunningDetail}`
                    : "正在运行项目检查…"}
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => onOpenArtifactTab("checks")}
              >
                查看
              </Button>
            </>
          ) : openPr ? (
            <>
              <div className="flex min-w-0 items-center gap-1.5 text-foreground">
                <GitPullRequest aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
                <a
                  href={openPr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate font-medium underline-offset-2 hover:underline"
                >
                  PR #{openPr.number} · {openPr.state}
                </a>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={delivery.busyAction !== null}
                loading={delivery.busyAction === "sync-pr"}
                className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                onClick={(e) => delivery.syncPr(e.currentTarget)}
              >
                <RefreshCw aria-hidden="true" className="size-3" />
                <span>同步 PR</span>
              </Button>
            </>
          ) : behindCommits > 0 ? (
            <>
              <div className="flex min-w-0 items-center gap-1.5 text-[var(--status-warning-text)]">
                <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate font-medium">
                  落后主干 {behindCommits} 个提交
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                loading={busyAction === "sync"}
                className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                onClick={() => void handleSyncWorktree()}
              >
                <RefreshCw aria-hidden="true" className="size-3" />
                <span>同步</span>
              </Button>
            </>
          ) : checksFailed ? (
            <>
              <div className="flex min-w-0 items-center gap-1.5 text-[var(--status-danger-text)]">
                <XCircle aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate font-medium">项目检查存在失败项</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => onOpenArtifactTab("checks")}
              >
                查看检查
              </Button>
            </>
          ) : (
            <>
              <div className="flex min-w-0 items-center gap-1.5 text-foreground">
                <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-success-foreground" />
                <span className="truncate font-medium">已合入本地，尚未推送到远端</span>
              </div>
              <Button
                type="button"
                size="xs"
                disabled={delivery.busyAction !== null}
                loading={delivery.busyAction === "push"}
                className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                onClick={delivery.pushDelivery}
              >
                <Upload aria-hidden="true" className="size-3" />
                <span>推送</span>
              </Button>
            </>
          )}
        </div>
      ) : null}

      {/* Main conversation stream */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-[var(--surface-paper)]">
        {taskQuery.isError && !detail ? (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">无法加载任务详情，请检查网络连接。</p>
            <Button type="button" variant="outline" onClick={() => void taskQuery.refetch()}>
              重试
            </Button>
          </div>
        ) : !detail ? (
          <div role="status" className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            正在加载对话…
          </div>
        ) : (
          <MessageFeed
            projectId={activeProjectId}
            taskId={selectedTaskId}
            messages={detail.state.messages}
            planMarkdown={detail.planMarkdown}
            optimisticMessages={optimisticMessages}
            runs={detail.state.runs}
            activeRun={activeRun}
            activeOracleRun={activeOracleRun}
            settledRuns={settledRuns}
            pipelinePhase={visiblePipelinePhase}
            taskBusy={nonRunTaskBusy}
            taskClosed={isClosed}
            onAskFixFindings={handleAskFixFindings}
            onAskFixChecks={handleAskFixChecks}
            onAdoptConsultation={handleAdoptConsultation}
            onFillConsultation={handleFillConsultation}
            onUpdateFindingDisposition={handleUpdateFindingDisposition}
            onRequestRewind={(msg) => setRewindMessage(msg)}
            onRetryAssistant={handleRetryAssistant}
          />
        )}
      </div>

      {/* Compact Approval Banner + Dedicated vaul Snap Sheet */}
      {detail && taskElicitations.length > 0 && (
        <MobileApprovalHost
          projectId={activeProjectId}
          pendingElicitations={taskElicitations}
        />
      )}

      {/* Full-capability Composer */}
      {detail && (
        <div className="mobile-composer-dock relative z-20 max-h-none! overflow-visible! shrink-0 border-t border-border/80 bg-[var(--surface-paper)]">
          <Composer
            mobile
            projectId={activeProjectId}
            taskId={selectedTaskId}
            worktreePath={detail.state.worktree.path}
            taskRuns={detail.state.runs}
            taskMessages={detail.state.messages}
            taskClosed={isClosed}
            activeRun={activeRun}
            activeOracleRun={activeOracleRun}
            taskBusy={nonRunTaskBusy}
            queuedTurns={detail.state.queuedTurns}
            pendingElicitations={taskElicitations}
          />
        </div>
      )}

      {/* Task Quick Switcher vaul Snap Sheet */}
      <MobileQuickSwitcher
        open={quickSwitcherOpen}
        onOpenChange={setQuickSwitcherOpen}
        currentProjectId={activeProjectId}
        currentTaskId={selectedTaskId}
        onSelectTask={(nextProjectId, nextTaskId) => {
          selectTask(nextTaskId, nextProjectId, { history: "push" });
        }}
      />

      {/* Engineering vaul Snap Bottom Sheet (60dvh <-> 92dvh): Diff / RepoFile / Plan / Checks / Runs / Terminal */}
      <SnapSheet
        open={artifactSheetTab !== null}
        onOpenChange={(open) => {
          if (!open) onCloseArtifactSheet();
        }}
        initialSnap={SNAP_SHEET_FULL}
        title="任务详情面板"
        srOnlyTitle
        description="查看代码变更、计划文档、检查结果、运行记录和工作区终端"
        closeLabel="关闭面板"
        testId="mobile-artifact-sheet"
        headerContent={
          <div
            className="flex items-center gap-1 overflow-x-auto rounded-xl bg-[var(--surface-sunken)] p-1 [scrollbar-width:none]"
            role="tablist"
            aria-label="详情切换"
          >
            {availableTabs.map((tab) => {
              const active = effectiveSheetTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-pressed={active}
                  data-testid={`mobile-artifact-tab-${tab.id}`}
                  onClick={() => onOpenArtifactTab(tab.id)}
                  className={cn(
                    "h-9 shrink-0 rounded-lg px-3 text-xs font-medium whitespace-nowrap transition-colors",
                    active
                      ? "bg-[var(--surface-paper)] font-semibold text-foreground shadow-[var(--elev-1)]"
                      : "text-muted-foreground active:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        }
      >
        {effectiveSheetTab === "diff" && !isGeneral && (
          <MobileDiffSheet
            diffQuery={diffQuery}
            delivery={delivery}
            initialPath={artifactFilePath}
            canComment={!isClosed}
            diffComments={diffComments}
            sendingFix={busyAction === "diff-comments-fix"}
            onAddDiffComment={(item) => {
              addDiffComment(selectedTaskId, item);
              showToast("已添加行内批注", "info");
            }}
            onRemoveDiffComment={(id) => removeDiffComment(selectedTaskId, id)}
            onClearDiffComments={() => clearDiffComments(selectedTaskId)}
            onInsertDiffComments={handleInsertDiffComments}
            onSendDiffCommentsFix={() => void handleSendDiffCommentsFix()}
            onOpenDelivery={(mode) => {
              onCloseArtifactSheet();
              delivery.openForm(mode, null);
            }}
          />
        )}

        {effectiveSheetTab === "file" && repoFileTarget && !isGeneral && (
          <div
            data-vaul-no-drag=""
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            data-testid="mobile-repo-file-view"
          >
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
                onCloseArtifactSheet();
                showToast(`已引用 ${filePath}`, "info");
              }}
              onClose={() => {
                onCloseRepoFile?.();
                onCloseArtifactSheet();
              }}
            />
          </div>
        )}

        {effectiveSheetTab === "plan" && detail && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="mobile-plan-view">
            {/* Plan Toolbar: Quote Mode + Edit plan.md */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-[var(--surface-sunken)] px-4 py-2">
              <span className="font-mono text-xs font-semibold text-foreground">plan.md</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {!editingPlan && detail.planMarkdown && !isClosed && (
                  <Button
                    type="button"
                    size="xs"
                    variant={planQuoteMode ? "default" : "outline"}
                    aria-pressed={planQuoteMode}
                    data-testid="mobile-plan-quote-mode-btn"
                    className={cn(
                      "min-h-9 gap-1 rounded-lg px-2.5 text-xs",
                      planQuoteMode && "mobile-primary",
                    )}
                    onClick={() => setPlanQuoteMode((prev) => !prev)}
                  >
                    <Quote aria-hidden="true" className="size-3.5" />
                    <span>{planQuoteMode ? "退出引用模式" : "引用模式"}</span>
                  </Button>
                )}
                {editingPlan ? (
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="min-h-9 px-2.5"
                      onClick={() => setEditingPlan(false)}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      loading={busyAction === "plan"}
                      disabled={busyAction !== null}
                      data-testid="mobile-plan-save-btn"
                      className="mobile-primary min-h-9 px-3"
                      onClick={() => void handleSavePlan()}
                    >
                      保存
                    </Button>
                  </>
                ) : !isClosed ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="mobile-plan-edit-btn"
                    className="min-h-9 gap-1 rounded-lg px-2.5 text-xs"
                    onClick={() => {
                      setPlanQuoteMode(false);
                      setPlanDraft(detail.planMarkdown ?? `# ${detail.state.title}\n\n`);
                      setEditingPlan(true);
                    }}
                  >
                    <Pencil aria-hidden="true" className="size-3" />
                    <span>编辑</span>
                  </Button>
                ) : null}
              </div>
            </div>

            <div
              data-vaul-no-drag=""
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-8"
            >
              {editingPlan ? (
                <Textarea
                  aria-label="编辑 plan.md"
                  data-testid="mobile-plan-editor"
                  rows={18}
                  value={planDraft}
                  onChange={(e) => setPlanDraft(e.target.value)}
                  className="min-h-[45dvh] font-mono text-[16px] leading-relaxed"
                />
              ) : planQuoteMode && detail.planMarkdown ? (
                <div className="flex flex-col gap-2.5" data-testid="mobile-plan-quote-blocks">
                  <p className="rounded-lg bg-brand-soft/60 px-3 py-2 text-xs text-brand">
                    点按任意段落或标题即可直接引用到输入框，无需唤起系统选区菜单。
                  </p>
                  {planBlocks.map((block) => {
                    const isQuoted = quotedBlockIds.has(block.id);
                    return (
                      <button
                        key={block.id}
                        type="button"
                        data-testid="mobile-plan-quote-block"
                        data-quoted={isQuoted ? "true" : "false"}
                        onClick={() => {
                          const res = addPlanQuote(selectedTaskId, block.text);
                          if (res.ok) {
                            setQuotedBlockIds((prev) => {
                              const next = new Set(prev);
                              next.add(block.id);
                              return next;
                            });
                            showToast("已引用到输入框", "info");
                          } else {
                            showToast(res.message, "warning");
                          }
                        }}
                        className={cn(
                          "w-full rounded-xl border p-3 text-left transition-colors active:bg-brand-soft/70",
                          isQuoted
                            ? "border-brand bg-brand-soft"
                            : "border-dashed border-[var(--border-strong)] bg-[var(--surface-paper)]",
                        )}
                      >
                        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-semibold text-brand">
                          <span className="inline-flex items-center gap-1">
                            <Quote aria-hidden="true" className="size-3" />
                            <span>{isQuoted ? "已引用" : "点按引用"}</span>
                          </span>
                          {isQuoted && <Check aria-hidden="true" className="size-3.5" />}
                        </div>
                        <div
                          className={cn(
                            "whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground",
                            block.kind === "heading" && "font-semibold",
                            block.kind === "code" && "font-mono text-xs",
                          )}
                        >
                          {block.text}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : detail.planMarkdown ? (
                <PlanDocumentPreview
                  content={detail.planMarkdown}
                  identity={`${activeProjectId ?? "__local__"}/${selectedTaskId}/${detail.state.updatedAt}`}
                  disabled={isClosed}
                  onEdit={() => {
                    setPlanDraft(detail.planMarkdown ?? "");
                    setEditingPlan(true);
                  }}
                  onAddQuote={(text) => {
                    const res = addPlanQuote(selectedTaskId, text);
                    if (res.ok) {
                      onCloseArtifactSheet();
                      showToast("已引用到输入框", "info");
                    }
                    return res.ok;
                  }}
                />
              ) : (
                <div className="flex flex-col items-center gap-3 py-8 text-center">
                  <p className="text-sm text-muted-foreground">当前任务还没有计划文档。</p>
                  {!isClosed && (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      onClick={() => {
                        setPlanDraft(`# ${detail.state.title}\n\n`);
                        setEditingPlan(true);
                      }}
                    >
                      新建 plan.md
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {effectiveSheetTab === "checks" && detail && !isGeneral && (
          <div
            data-vaul-no-drag=""
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-8 [&_button]:min-h-11 [&_a]:min-h-11"
            data-testid="mobile-checks-view"
          >
            {preview.state === "running" && preview.url && (
              <a
                href={preview.url}
                target="_blank"
                rel="noreferrer"
                data-testid="mobile-sandbox-preview-card"
                className="mb-4 flex min-h-14 items-center justify-between gap-3 rounded-xl border border-brand/35 bg-brand-soft/60 px-4 py-3 text-left transition-colors active:bg-brand-soft"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-brand">在新标签打开预览</div>
                  <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                    {preview.url}
                  </div>
                </div>
                <ExternalLink aria-hidden="true" className="size-4.5 shrink-0 text-brand" />
              </a>
            )}
            <ChecksTab
              projectId={activeProjectId}
              taskId={selectedTaskId}
              detail={detail}
              preview={preview}
              checksConfigured={(projectData?.project?.checks?.commands?.length ?? 0) > 0}
              previewCommand={projectData?.project?.worktree?.previewCommand}
              harnesses={harnesses}
              modelVisibility={modelVisibility}
              reviewerTarget={reviewerTarget}
              isClosed={isClosed}
              isRunning={isRunning}
              busyAction={busyAction}
              onRunChecks={handleRunChecks}
              onAskFixChecks={handleAskFixChecks}
              onRunReview={handleRunReview}
              onChangeReviewer={setReviewerTarget}
              onStartPreview={handleStartPreview}
              onStopPreview={handleStopPreview}
            />
          </div>
        )}

        {effectiveSheetTab === "runs" && detail && (
          <div
            data-vaul-no-drag=""
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-8"
            data-testid="mobile-runs-view"
          >
            <RunsTab
              projectId={activeProjectId}
              taskId={selectedTaskId}
              runs={detail.state.runs}
            />
          </div>
        )}

        {effectiveSheetTab === "terminal" && !isGeneral && (
          <MobileTerminalPane
            projectId={activeProjectId}
            taskId={selectedTaskId}
            isClosed={isClosed}
          />
        )}

        {effectiveSheetTab === "files" && detail && isGeneral && (
          <div
            data-vaul-no-drag=""
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            data-testid="mobile-files-view"
          >
            <ScratchFilesTab
              projectId={activeProjectId}
              taskId={selectedTaskId}
              isClosed={isClosed}
            />
          </div>
        )}
      </SnapSheet>

      {/* Overflow Action Snap Sheet */}
      <SnapSheet
        open={moreOpen}
        onOpenChange={setMoreOpen}
        initialSnap={SNAP_SHEET_PEEK}
        title="任务操作"
        description="对当前任务执行交付、检查、重命名、打开终端或切换视图"
        closeLabel="关闭操作菜单"
        testId="mobile-task-more-sheet"
      >
        <div
          data-vaul-no-drag=""
          className="grid gap-1 overflow-y-auto overscroll-contain p-3 pb-6"
        >
          {canDeliver && (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base font-medium text-brand"
              onClick={() => {
                setMoreOpen(false);
                delivery.openForm(defaultDeliveryMode, null);
              }}
            >
              <GitMerge className="size-5" />
              交付 / 合并代码
            </Button>
          )}
          {detail && !isClosed && (
            <Button
              type="button"
              variant="ghost"
              data-testid="mobile-rename-task-btn"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => {
                setMoreOpen(false);
                setTitleDraft(detail.state.title);
                setRenamingTitle(true);
              }}
            >
              <Pencil className="size-5 text-muted-foreground" />
              重命名任务
            </Button>
          )}
          {!isGeneral && !isClosed && (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              disabled={busyAction === "checks"}
              onClick={() => {
                setMoreOpen(false);
                void handleRunChecks({ forceFresh: true });
              }}
            >
              <Play className="size-5 text-muted-foreground" />
              重跑项目检查
            </Button>
          )}
          {hasPlan ? (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => {
                setMoreOpen(false);
                onOpenArtifactTab("plan");
              }}
            >
              <FileText className="size-5 text-muted-foreground" />
              查看计划文档
            </Button>
          ) : detail && !isClosed ? (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => {
                setMoreOpen(false);
                setPlanDraft(`# ${detail.state.title}\n\n`);
                setEditingPlan(true);
                onOpenArtifactTab("plan");
              }}
            >
              <FileText className="size-5 text-muted-foreground" />
              新建计划文档
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            className="h-12 justify-start gap-3 text-base"
            onClick={() => {
              setMoreOpen(false);
              onOpenArtifactTab("runs");
            }}
          >
            <Activity className="size-5 text-muted-foreground" />
            查看运行记录
          </Button>
          {!isGeneral && (
            <Button
              type="button"
              variant="ghost"
              data-testid="mobile-open-terminal-btn"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => {
                setMoreOpen(false);
                onOpenArtifactTab("terminal");
              }}
            >
              <TerminalSquare className="size-5 text-muted-foreground" />
              打开工作区终端
            </Button>
          )}
          {shareTaskUrl && (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => void handleCopyLink()}
            >
              <Link2 className="size-5 text-muted-foreground" />
              复制任务链接
            </Button>
          )}
          {detail && (
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => void handleToggleClosed()}
            >
              {isClosed ? (
                <>
                  <RotateCcw className="size-5 text-muted-foreground" />
                  重新打开任务
                </>
              ) : (
                <>
                  <Archive className="size-5 text-muted-foreground" />
                  关闭任务
                </>
              )}
            </Button>
          )}
          <div className="my-1 border-t border-border" />
          <Button
            type="button"
            variant="ghost"
            className="h-12 justify-start gap-3 text-base"
            onClick={() => {
              setMoreOpen(false);
              setShellPreference("desktop");
            }}
          >
            <Monitor className="size-5 text-muted-foreground" />
            切换到桌面版视图
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-12 justify-start gap-3 text-base"
            onClick={() => {
              setMoreOpen(false);
              setPrefsOpen(true);
            }}
          >
            <Settings2 className="size-5 text-muted-foreground" />
            外观与工作台设置
          </Button>
        </div>
      </SnapSheet>

      <MobilePreferencesSheet open={prefsOpen} onOpenChange={setPrefsOpen} hideTrigger />

      {/* Rewind Dialog (full parity with desktop) */}
      <RewindDialog
        open={Boolean(rewindMessage)}
        onOpenChange={(next) => {
          if (!next) setRewindMessage(null);
        }}
        projectId={activeProjectId}
        taskId={selectedTaskId}
        message={rewindMessage}
        isBusy={isRunning}
        hasUnsentDraft={hasUnsentDraft}
        onRewound={handleRewound}
      />
    </div>
  );
}
