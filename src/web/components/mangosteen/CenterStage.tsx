import { Component, createRef, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  FileDiff,
  FolderInput,
  FolderOpen,
  GitBranch,
  GitFork,
  MessageSquare,
  PanelLeft,
  PanelRight,
  SquarePen,
  XCircle,
} from "lucide-react";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  type AgentRunRecord,
  type AttachmentMeta,
  type ReviewFinding,
  type ReviewFindingDisposition,
  type TaskCheckResult,
  type TaskMessage,
  type TaskRewindMode,
  type TaskRewindResult,
} from "../../../core/types.ts";
import { api, taskAttachmentUrl, type TaskDetailResponse } from "../../api.ts";
import { buildPasteBlockHint, splitMessageWithPasteBlocks } from "../../lib/composerPaste.ts";
import {
  formatDiffPillTitle,
  resolveDiffComparison,
  resolveDiffScopeStats,
} from "../../lib/diffLabels.ts";
import {
  focusComposerInput,
  formatQuickNewTaskTooltip,
  getQuickNewTaskShortcutHint,
  resolveQuickNewTaskTarget,
} from "../../lib/quickNewTask.ts";
import { formatCheckFixPrompt } from "../../../core/check_fix_prompt.ts";
import { formatReviewFixPrompt } from "../../../core/review_fix_prompt.ts";
import {
  applyAuthoritativeTaskDetail,
  invalidateProjectTasks,
  qk,
  queryClient,
  useHubStateQuery,
  useProjectQuery,
  useScratchFilesQuery,
  useTaskDetailQuery,
} from "../../queries.ts";
import {
  EMPTY_DRAFT,
  hasUnsentDraftContent,
  useDraftStore,
  type PasteBlockDraft,
} from "../../stores/draftStore.ts";
import {
  EMPTY_OPTIMISTIC_MESSAGES,
  optimisticTaskKey,
  useOptimisticStore,
} from "../../stores/optimisticStore.ts";
import { pipelinePhaseKey, useStreamStore, type SettledRunSnapshot } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { BrandMark } from "../BrandMark.tsx";
import { DesktopOpenInMenu } from "./DesktopOpenInMenu.tsx";
import {
  DesktopHubSwitcher,
  DesktopQuickBarButton,
  DesktopWindowControls,
  handleDesktopHeaderDoubleClick,
  useDesktopRuntimeInfo,
} from "./DesktopTitlebar.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Composer } from "./Composer.tsx";
import { DesktopInboxView } from "./DesktopInboxView.tsx";
import { HubStateErrorState, TaskDetailErrorState, TaskDetailLoadingState } from "./LoadingStates.tsx";
import { MessageFeed } from "./MessageFeed.tsx";
import { HandoffTaskDialog } from "./HandoffTaskDialog.tsx";
import { PromoteTaskDialog } from "./PromoteTaskDialog.tsx";
import { QueryRefreshNotice } from "./QueryRefreshNotice.tsx";
import { RewindDialog } from "./RewindDialog.tsx";
import { TaskDeliveryBar } from "./TaskDeliveryBar.tsx";
import { TaskRecoveryBanner } from "./TaskRecoveryBanner.tsx";
import type { WorkspaceDeliveryController } from "./MangosteenWorkspace.tsx";

// Read the old visual position before React mutates the layout, including any in-flight transform.
class ComposerAnchor extends Component<{ centered: boolean; children: ReactNode }> {
  private anchorRef = createRef<HTMLDivElement>();
  private flipFrame: number | null = null;
  private cleanupTimer: number | null = null;

  getSnapshotBeforeUpdate(prevProps: Readonly<{ centered: boolean; children: ReactNode }>): number | null {
    return prevProps.centered !== this.props.centered
      ? this.anchorRef.current?.getBoundingClientRect().top ?? null
      : null;
  }

  componentDidUpdate(_prevProps: unknown, _prevState: unknown, visualTop: number | null) {
    const el = this.anchorRef.current;
    if (!el || visualTop === null) return;
    if (this.flipFrame !== null) {
      cancelAnimationFrame(this.flipFrame);
      this.flipFrame = null;
    }
    if (this.cleanupTimer !== null) {
      window.clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    el.style.transition = "none";
    el.style.transform = "";
    const dy = visualTop - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 4 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.style.willChange = "transform";
    el.style.transform = `translateY(${dy}px)`;
    void el.offsetHeight;
    this.flipFrame = window.requestAnimationFrame(() => {
      this.flipFrame = null;
      el.style.transition = "transform 320ms cubic-bezier(0.645, 0.045, 0.355, 1)";
      el.style.transform = "";
      this.cleanupTimer = window.setTimeout(() => {
        this.cleanupTimer = null;
        if (this.anchorRef.current) {
          this.anchorRef.current.style.willChange = "";
        }
      }, 340);
    });
  }

  componentWillUnmount() {
    if (this.flipFrame !== null) cancelAnimationFrame(this.flipFrame);
    if (this.cleanupTimer !== null) window.clearTimeout(this.cleanupTimer);
  }

  render() {
    return (
      <div ref={this.anchorRef} data-testid="composer-anchor" className="shrink-0">
        {this.props.children}
      </div>
    );
  }
}

const EMPTY_SETTLED_RUNS: SettledRunSnapshot[] = [];

export function CenterStage({ delivery }: { delivery: WorkspaceDeliveryController }) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const desktopInboxOpen = useUiStore((s) => s.desktopInboxOpen);
  const sidebarToggleFocus = useUiStore((s) => s.sidebarToggleFocus);
  const consumeSidebarToggleFocus = useUiStore((s) => s.consumeSidebarToggleFocus);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const openRightPanelTab = useUiStore((s) => s.openRightPanelTab);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const {
    data: hub,
    isError: hubError,
    error: hubFetchError,
    refetch: refetchHub,
  } = useHubStateQuery();
  const quickTarget = resolveQuickNewTaskTarget(hub, activeProjectId);
  const quickNewTaskTooltip = formatQuickNewTaskTooltip(quickTarget, getQuickNewTaskShortcutHint());

  const handleQuickNewTask = () => {
    if (quickTarget.disabled || !hub) return;
    if (hub?.hubMode && quickTarget.projectId && quickTarget.projectId !== hub.activeProjectId) {
      void api.activateHubProject(quickTarget.projectId).catch(() => {});
    }
    selectTask(null, quickTarget.projectId);
    focusComposerInput();
  };

  const {
    data: taskData,
    dataUpdatedAt,
    isLoading: taskLoading,
    isError: taskError,
    error: taskFetchError,
    refetch: refetchTask,
  } = useTaskDetailQuery(activeProjectId, selectedTaskId, Boolean(selectedTaskId));
  const detail = taskData?.detail ?? null;

  const activeRuns = useStreamStore((s) => s.activeRuns);
  const pendingElicitations = useStreamStore((s) => s.pendingElicitations);
  const phasesByTask = useStreamStore((s) => s.phasesByTask);
  const endedRunsByTask = useStreamStore((s) => s.endedRunsByTask);
  const settledRunsByTask = useStreamStore((s) => s.settledRunsByTask);
  const clearEndedRuns = useStreamStore((s) => s.clearEndedRuns);
  const clearSettledRuns = useStreamStore((s) => s.clearSettledRuns);

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const pipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];
  const settledRuns = phaseKey ? (settledRunsByTask[phaseKey] ?? EMPTY_SETTLED_RUNS) : EMPTY_SETTLED_RUNS;

  const streamRun = Object.values(activeRuns).find(
    (r) =>
      r.taskId === selectedTaskId &&
      r.status === "running" &&
      r.action !== "ask" &&
      (!r.projectId || !activeProjectId || r.projectId === activeProjectId),
  );
  const streamOracleRun = Object.values(activeRuns).find(
    (r) =>
      r.taskId === selectedTaskId &&
      r.status === "running" &&
      r.action === "ask" &&
      (!r.projectId || !activeProjectId || r.projectId === activeProjectId),
  );
  const detailActiveRun = taskData?.activeRun;
  const detailRun =
    detailActiveRun?.status === "running" &&
    detailActiveRun.action !== "ask" &&
    !endedRuns.some((e) => e.runId === detailActiveRun.id)
      ? detailActiveRun
      : null;
  const detailOracleActiveRun = taskData?.activeOracleRun;
  const detailOracleRun =
    detailOracleActiveRun?.status === "running" &&
    detailOracleActiveRun.action === "ask" &&
    !endedRuns.some((e) => e.runId === detailOracleActiveRun.id)
      ? detailOracleActiveRun
      : null;
  const liveRun = streamRun ?? detailRun;
  const liveOracleRun = streamOracleRun ?? detailOracleRun;
  const backgroundBusy = !liveRun && Boolean(pipelinePhase || detail?.isRunning);

  useEffect(() => {
    if (!phaseKey || !taskData || endedRuns.length === 0) return;
    const confirmed = endedRuns
      .filter((e) => dataUpdatedAt >= e.at && taskData.activeRun?.id !== e.runId)
      .map((e) => e.runId);
    if (confirmed.length > 0) clearEndedRuns(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, dataUpdatedAt, taskData?.activeRun?.id]);

  // Drop settled stream snapshots once the persisted message arrives (or a fresh fetch confirms
  // the run completed without emitting a message, e.g. handshake/session retries).
  useEffect(() => {
    if (!phaseKey || !taskData || settledRuns.length === 0) return;
    const persistedMsgRunIds = new Set(
      taskData.detail.state.messages.map((m) => m.runId).filter((id): id is string => Boolean(id)),
    );
    const finishedRunIds = new Set(
      taskData.detail.state.runs.filter((r) => r.status !== "running").map((r) => r.id),
    );
    const confirmed = settledRuns
      .filter(
        (snap) =>
          persistedMsgRunIds.has(snap.run.id) ||
          (dataUpdatedAt >= snap.settledLocalAt &&
            taskData.activeRun?.id !== snap.run.id &&
            finishedRunIds.has(snap.run.id)),
      )
      .map((snap) => snap.run.id);
    if (confirmed.length > 0) clearSettledRuns(phaseKey, confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseKey, dataUpdatedAt, taskData?.activeRun?.id, taskData?.detail.state.messages, taskData?.detail.state.runs, settledRuns]);

  // Clear settled snapshots when leaving a task so stale snapshots never linger across switches.
  // Global 30s TTL expiry across all tasks (including unselected background tasks) runs in streamStore.
  useEffect(() => {
    if (!phaseKey) return;
    return () => {
      useStreamStore.getState().clearSettledRuns(phaseKey);
    };
  }, [phaseKey]);

  const taskElicitations = selectedTaskId ? pendingElicitations.filter((e) => e.taskId === selectedTaskId) : [];

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [rewindMessage, setRewindMessage] = useState<TaskMessage | null>(null);
  const retryingRef = useRef(false);
  const expandButtonRef = useRef<HTMLButtonElement | null>(null);
  const patchDraft = useDraftStore((s) => s.patchDraft);
  const currentTaskDraft = useDraftStore((s) =>
    selectedTaskId ? (s.draftsByKey[selectedTaskId] ?? EMPTY_DRAFT) : EMPTY_DRAFT,
  );
  const hasUnsentDraft = hasUnsentDraftContent(currentTaskDraft);
  const setActiveRewindToast = useUiStore((s) => s.setActiveRewindToast);
  const dismissRewindToast = useUiStore((s) => s.dismissRewindToast);

  useEffect(() => {
    if (sidebarToggleFocus !== "expand") return;
    if (!document.querySelector('[data-slot="dialog-popup"], [data-slot="alert-dialog-popup"]')) {
      expandButtonRef.current?.focus();
    }
    consumeSidebarToggleFocus();
  }, [sidebarToggleFocus, consumeSidebarToggleFocus]);

  const commitTitle = async () => {
    setEditingTitle(false);
    const clean = titleDraft.trim();
    if (!selectedTaskId || !clean || clean === detail?.state.title) return;
    try {
      await api.updateTask(selectedTaskId, { title: clean }, activeProjectId);
      invalidateProjectTasks(activeProjectId, selectedTaskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新标题失败", "error");
    }
  };

  const handleAskFixFindings = async (findings: ReviewFinding[]) => {
    if (!selectedTaskId || findings.length === 0) return;
    const text = formatReviewFixPrompt(findings);
    if (!text) return;
    try {
      const res = await api.dispatchTurn(
        selectedTaskId,
        { text, mode: "auto", dispatch: "send" },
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
        showToast("修复指令已加入待发队列，本轮结束后自动执行", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const handleAskFixChecks = async (failedResults: TaskCheckResult[]) => {
    if (!selectedTaskId || failedResults.length === 0) return;
    const text = formatCheckFixPrompt(failedResults);
    if (!text) return;
    try {
      const res = await api.dispatchTurn(
        selectedTaskId,
        { text, mode: "auto", dispatch: "send" },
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
        showToast("修复指令已加入待发队列，本轮结束后自动执行", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "发送修复指令失败", "error");
    }
  };

  const handleAdoptConsultation = async (promptText: string) => {
    if (!selectedTaskId || !promptText.trim()) return;
    try {
      const leadOverride = currentTaskDraft.runnerOverride ?? undefined;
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
        showToast("已采纳会诊建议并加入待发队列，本轮结束后自动执行", "info");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "采纳会诊建议失败", "error");
    }
  };

  const handleFillConsultation = (promptText: string) => {
    if (!selectedTaskId || !promptText.trim()) return;
    patchDraft(selectedTaskId, { text: promptText });
    window.setTimeout(() => focusComposerInput(), 40);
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
      const { detail: updatedDetail } = await api.updateReviewFindingDisposition(
        selectedTaskId,
        input,
        activeProjectId,
      );
      queryClient.setQueryData<TaskDetailResponse>(qk.task(activeProjectId, selectedTaskId), (prev) =>
        prev ? { ...prev, detail: updatedDetail } : prev,
      );
      invalidateProjectTasks(activeProjectId, selectedTaskId);
      showToast(
        input.disposition === "waived"
          ? "已忽略该审查项，后续复审将不再重提"
          : "已恢复该审查项",
        "info",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新审查项状态失败", "error");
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
      const capturedProjectId = projectId;
      void (async () => {
        const files: File[] = [];
        let failedCount = 0;
        try {
          for (const meta of sourceAttachments) {
            try {
              const res = await fetch(taskAttachmentUrl(taskId, meta.id, capturedProjectId), {
                credentials: "same-origin",
              });
              if (!res.ok) {
                failedCount += 1;
                continue;
              }
              const blob = await res.blob();
              files.push(
                new File([blob], meta.name, {
                  type: meta.mimeType || blob.type || "application/octet-stream",
                }),
              );
            } catch {
              failedCount += 1;
            }
          }
          let uploadedAttachments: AttachmentMeta[] = [];
          if (files.length > 0) {
            try {
              const uploaded = await api.uploadFiles(files, projectId);
              uploadedAttachments = uploaded.attachments;
              if (uploadedAttachments.length < files.length) {
                failedCount += files.length - uploadedAttachments.length;
              }
            } catch {
              failedCount += files.length;
            }
          }
          const applied = useDraftStore
            .getState()
            .finishAttachmentRestaging(taskId, restagingToken, uploadedAttachments);
          if (applied && failedCount > 0) {
            showToast(
              uploadedAttachments.length > 0
                ? `已恢复 ${uploadedAttachments.length} 个附件，另有 ${failedCount} 个附件恢复失败`
                : "原消息附件恢复失败，请手动重新添加",
              "warning",
            );
          }
        } catch {
          const applied = useDraftStore.getState().finishAttachmentRestaging(taskId, restagingToken, []);
          if (applied) {
            showToast("原消息附件恢复失败，请手动重新添加", "warning");
          }
        }
      })();
    }
    window.setTimeout(() => focusComposerInput(), 40);
  };

  const handleUndoRewind = async (taskId: string, projectId: string | null, backupId: string) => {
    try {
      await api.undoTaskRewind(taskId, backupId, projectId);
      dismissRewindToast(taskId);
      invalidateProjectTasks(projectId, taskId);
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
    invalidateProjectTasks(targetProjectId, targetTaskId);
    if (opts.refillComposer && (mode === "conversation_and_code" || mode === "conversation_only")) {
      refillComposerFromMessage(targetTaskId, result.restoredMessage, targetProjectId);
    }
    const toastTitle =
      mode === "code_only"
        ? "已恢复 Worktree 代码到该消息前的检查点"
        : result.restoredCode
          ? opts.refillComposer
            ? `已回退 ${result.removedMessages} 条消息并恢复代码，原消息已回填输入框`
            : `已回退 ${result.removedMessages} 条消息并恢复代码（已保留输入框草稿）`
          : opts.refillComposer
            ? `已回退 ${result.removedMessages} 条消息，原消息已回填输入框`
            : `已回退 ${result.removedMessages} 条消息（已保留输入框草稿）`;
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
    if (!selectedTaskId || liveRun || pipelinePhase || backgroundBusy || retryingRef.current) return;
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

    // Whenever retrying would truncate subsequent messages, remove intervening messages/queued turns,
    // or involve code modifications, require explicit confirmation with full truncation/diff preview.
    if (hasLaterMessages || hasExtraBetween || anyCodeChangedAtOrAfter || hasQueuedTurns) {
      setRewindMessage(prevUserMsg);
      return;
    }

    const targetTaskId = selectedTaskId;
    const targetProjectId = activeProjectId;
    retryingRef.current = true;
    try {
      let stagedAttachmentIds: string[] | undefined;
      if (prevUserMsg.attachments && prevUserMsg.attachments.length > 0) {
        const files: File[] = [];
        for (const meta of prevUserMsg.attachments) {
          const res = await fetch(taskAttachmentUrl(targetTaskId, meta.id, targetProjectId), {
            credentials: "same-origin",
          });
          if (!res.ok) {
            throw new Error(`无法重新加载附件 ${meta.name}，已取消重试`);
          }
          const blob = await res.blob();
          files.push(
            new File([blob], meta.name, {
              type: meta.mimeType || blob.type || "application/octet-stream",
            }),
          );
        }
        if (files.length > 0) {
          const uploaded = await api.uploadFiles(files, targetProjectId);
          if (uploaded.attachments.length !== files.length) {
            throw new Error("附件重新上传不完整，已取消重试");
          }
          stagedAttachmentIds = uploaded.attachments.map((a) => a.id);
        }
      }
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
            stagedAttachmentIds,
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
        invalidateProjectTasks(targetProjectId, targetTaskId);
        // Preserve any unsent draft the user already has; only refill when empty.
        const existingDraft = useDraftStore.getState().getDraft(targetTaskId);
        if (!hasUnsentDraftContent(existingDraft)) {
          refillComposerFromMessage(targetTaskId, rewindRes.restoredMessage, targetProjectId);
        }
        const toastId = showToast(
          `重新发送失败：${dispatchErr instanceof Error ? dispatchErr.message : "未知错误"}`,
          "error",
          {
            description: "原消息已回退，可点击撤销回退以恢复该轮对话。",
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

  const taskMessages = detail?.state.messages ?? [];
  const optimisticKey = optimisticTaskKey(activeProjectId, selectedTaskId);
  const optimisticMessages = useOptimisticStore(
    (s) => s.messagesByKey[optimisticKey] ?? EMPTY_OPTIMISTIC_MESSAGES,
  );
  const hasOptimisticMessages = optimisticMessages.length > 0;
  const isGeneral = activeProjectId === GENERAL_WORKSPACE_ID;
  const { data: scratchFilesData } = useScratchFilesQuery(
    activeProjectId,
    selectedTaskId,
    isGeneral && Boolean(selectedTaskId),
  );
  const scratchFileCount = scratchFilesData?.files?.length ?? 0;
  const isNewCanvas = !selectedTaskId
    ? !hasOptimisticMessages
    : Boolean(
        detail &&
          taskMessages.length === 0 &&
          !hasOptimisticMessages &&
          !liveRun &&
          !liveOracleRun &&
          settledRuns.length === 0 &&
          !pipelinePhase &&
          !backgroundBusy,
      );
  const { data: localProjectData } = useProjectQuery(
    activeProjectId,
    isNewCanvas && !isGeneral && Boolean(hub && !hub.hubMode),
  );
  const activeHubProject = hub?.hubMode && !isGeneral
    ? (hub.projects.find((p) => p.id === activeProjectId) ??
      hub.projects.find((p) => p.id === hub.activeProjectId) ??
      null)
    : null;
  const canvasTitle = isGeneral
    ? (hub?.generalWorkspace?.name ?? GENERAL_WORKSPACE_NAME)
    : (activeHubProject?.name ||
      localProjectData?.project?.name ||
      localProjectData?.root?.split(/[\\/]/).filter(Boolean).pop() ||
      "Mangosteen");

  const diffStats = detail?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const diffComparison = resolveDiffComparison(
    detail
      ? {
          baseBranch: detail.state.worktree.baseBranch,
          baseHead: detail.state.worktree.baseHead,
          branch: detail.state.worktree.branch,
          branchMode: detail.state.worktree.branchMode ?? (detail.state.worktree.enabled ? "spawn" : "main_dir"),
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
  const { isDesktop, isMac, showMacTrafficLightInset } = useDesktopRuntimeInfo();
  const rightPanelShowing = rightPanelOpen && Boolean(selectedTaskId && detail);
  const showWindowControlsHere = isDesktop && !isMac && !rightPanelShowing;

  return (
    <main
      id="mgs-main-content"
      tabIndex={-1}
      data-testid="mgs-center-stage"
      className="flex min-w-0 flex-1 flex-col bg-background outline-none"
    >
      {/* Unified Top Header Bar (48px — merges frameless desktop chrome when running in Tauri) */}
      <header
        data-tauri-drag-region={isDesktop ? "" : undefined}
        onDoubleClick={handleDesktopHeaderDoubleClick}
        className={`flex h-12 shrink-0 select-none items-center justify-between gap-3 border-b border-border/70 ${
          showMacTrafficLightInset && !sidebarOpen ? "pl-[78px]" : "pl-3 sm:pl-4"
        } ${showWindowControlsHere ? "pr-0" : "pr-3 sm:pr-4"}`}
      >
        <div data-tauri-drag-region={isDesktop ? "" : undefined} className="flex min-w-0 flex-1 items-center gap-2">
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
                onClick={() => setSidebarOpen(true)}
              >
                <PanelLeft aria-hidden="true" className="size-4" />
              </Button>
              <Button
                size="icon-xs"
                variant={!desktopInboxOpen && selectedTaskId === null && !quickTarget.disabled && Boolean(hub) ? "secondary" : "ghost"}
                disabled={quickTarget.disabled || !hub}
                title={quickNewTaskTooltip}
                aria-label={quickTarget.projectName ? `新建任务（${quickTarget.projectName}）` : "新建任务"}
                data-testid="header-new-task-btn"
                onClick={handleQuickNewTask}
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
                  <span className="hidden max-w-36 shrink-0 truncate text-xs font-medium text-muted-foreground lg:inline">
                    {activeHubProject.name}
                  </span>
                  <span aria-hidden="true" className="hidden text-xs text-muted-foreground/50 lg:inline">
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
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitTitle();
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
                  className="min-w-0 truncate rounded-md px-1.5 py-1 -mx-1 text-base font-semibold text-foreground transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  title="点击重命名"
                >
                  {detail.state.title}
                </button>
              )}
            </div>
          ) : selectedTaskId && taskLoading ? (
            <Skeleton className="h-4 w-36 rounded-md" data-testid="task-title-skeleton" />
          ) : selectedTaskId && taskError ? (
            <span className="text-sm font-medium text-destructive">{isGeneral ? "会话加载失败" : "任务加载失败"}</span>
          ) : null}

          {!desktopInboxOpen && detail && isGeneral ? (
            <span
              data-testid="header-general-badge"
              className="hidden shrink-0 items-center gap-1 rounded-md bg-surface/80 px-1.5 py-0.5 text-xs text-muted-foreground sm:inline-flex"
            >
              <MessageSquare aria-hidden="true" className="size-3" />
              <span>{GENERAL_WORKSPACE_NAME}</span>
            </span>
          ) : !desktopInboxOpen && detail && (detail.state.worktree.branch || detail.state.worktree.branchMode === "main_dir") ? (() => {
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
                className="hidden shrink-0 items-center gap-1 rounded-md bg-surface/75 px-1.5 py-0.5 font-mono text-xs text-muted-foreground md:inline-flex"
              >
                <GitBranch aria-hidden="true" className="size-3" />
                <span>{headerBranchText}</span>
              </span>
            );
          })() : null}
        </div>

        {/* Right Header Controls: restrained desktop signal toggles + right panel button + desktop window controls */}
        <div className="flex h-full shrink-0 items-center gap-1.5">
          {!desktopInboxOpen && detail && !isGeneral && detail.state.worktree.path && (
            <DesktopOpenInMenu
              path={detail.state.worktree.path}
              nodeId={activeHubProject?.nodeId ?? null}
            />
          )}
          <DesktopQuickBarButton />
          {!desktopInboxOpen && detail && (
            <>
              {!rightPanelOpen && (hasDiff || Boolean(latestChecks) || (isGeneral && scratchFileCount > 0)) && (
                <div className="hidden items-center gap-0.5 rounded-lg border border-border/60 bg-surface/65 p-0.5 sm:inline-flex">
                  {hasDiff && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid="header-diff-pill"
                      title={diffPillTitle}
                      aria-label={diffPillTitle}
                      className="h-6 rounded-md px-2 hover:bg-background"
                      onClick={() => openRightPanelTab("diff")}
                    >
                      <FileDiff aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span className="font-mono text-xs tabular-nums">
                        {diffScopeStats.additions > 0 || diffScopeStats.deletions > 0 ? (
                          <>
                            <span className="text-success-foreground">{diffScopeStats.additionsLabel}</span>
                            {diffScopeStats.deletions > 0 && (
                              <span className="ms-1 text-destructive">{diffScopeStats.deletionsLabel}</span>
                            )}
                          </>
                        ) : (
                          <span className="text-muted-foreground">{diffScopeStats.shortFileCountLabel}</span>
                        )}
                      </span>
                    </Button>
                  )}

                  {latestChecks && (() => {
                    const isPartial = Boolean(latestChecks.allPassed && latestChecks.partial && !detail.checksStale);
                    const verifiedCount = latestChecks.results.filter(
                      (r) => r.passed && !r.skipped && !r.cancelled && r.outcome !== "cancelled",
                    ).length;
                    const totalApplicable =
                      isPartial && typeof latestChecks.applicableCount === "number"
                        ? latestChecks.applicableCount
                        : latestChecks.results.filter((r) => !r.skipped).length;
                    return (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid="header-checks-pill"
                        className="h-6 rounded-md px-2 hover:bg-background"
                        onClick={() => openRightPanelTab("checks")}
                      >
                        {latestChecks.allPassed ? (
                          <CheckCircle2
                            aria-hidden="true"
                            className={`size-3.5 opacity-100 ${
                              detail.checksStale
                                ? "text-warning"
                                : isPartial
                                  ? "text-muted-foreground"
                                  : "text-success"
                            }`}
                          />
                        ) : (
                          <XCircle aria-hidden="true" className="size-3.5 text-destructive opacity-100" />
                        )}
                        <span
                          className={
                            !latestChecks.allPassed
                              ? "text-destructive"
                              : detail.checksStale
                                ? "text-warning-foreground"
                                : "text-muted-foreground"
                          }
                        >
                          {isPartial
                            ? `检查 ${verifiedCount}/${totalApplicable}`
                            : `检查${detail.checksStale ? " · 已过期" : ""}`}
                        </span>
                      </Button>
                    );
                  })()}

                  {isGeneral && scratchFileCount > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid="header-files-pill"
                      className="h-6 rounded-md px-2 hover:bg-background"
                      onClick={() => openRightPanelTab("files")}
                    >
                      <FolderOpen aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>文件</span>
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        {scratchFileCount}
                      </span>
                    </Button>
                  )}
                </div>
              )}

              {isGeneral && hub?.hubMode && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="header-promote-btn"
                  aria-label="转入项目"
                  title="将当前通用会话转入项目任务"
                  onClick={() => setPromoteOpen(true)}
                >
                  <FolderInput aria-hidden="true" className="size-3.5" />
                  <span className="hidden sm:inline">转入项目</span>
                </Button>
              )}

              {detail.state.status === "open" && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="header-handoff-btn"
                  aria-label="交接新任务"
                  title="提炼交接简报并创建全新 0% 上下文新任务"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => setHandoffOpen(true)}
                >
                  <GitFork aria-hidden="true" className="size-3.5" />
                  <span className="hidden sm:inline">交接新任务</span>
                </Button>
              )}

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
                onClick={() => setRightPanelOpen(!rightPanelOpen)}
              >
                <PanelRight aria-hidden="true" className="size-4" />
              </Button>
            </>
          )}
          {showWindowControlsHere && <DesktopWindowControls />}
        </div>
      </header>

      {desktopInboxOpen ? (
        <DesktopInboxView onNewTask={handleQuickNewTask} />
      ) : (
      <>
      {detail && !isGeneral && (
        <TaskDeliveryBar
          view={delivery.view}
          busyAction={delivery.busyAction}
          checksRunning={delivery.checksRunning}
          checksRunningDetail={delivery.checksRunningDetail}
          diffFetching={delivery.diffFetching}
          onOpenForm={delivery.openForm}
          onRunChecks={delivery.runChecks}
          onSyncPr={delivery.syncPr}
          onPushDelivery={delivery.pushDelivery}
          onRetryDiff={delivery.retryDiff}
          receiptRef={delivery.receiptRef}
          prLinkRef={delivery.prLinkRef}
        />
      )}

      {!hub && hubError && !sidebarOpen && (
        <HubStateErrorState
          className="shrink-0 px-3 pt-2 pb-0 sm:px-4"
          message={hubFetchError instanceof Error ? hubFetchError.message : undefined}
          onRetry={() => refetchHub()}
        />
      )}

      <QueryRefreshNotice projectId={activeProjectId} taskId={selectedTaskId} />

      {detail && (detail.state.handedOffFrom || (detail.state.handedOffTo?.length ?? 0) > 0) && (
        <div
          data-testid="task-provenance-bar"
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-surface/40 px-3 py-1.5 text-xs sm:px-4"
        >
          {detail.state.handedOffFrom && (
            <button
              type="button"
              data-testid="provenance-handed-off-from"
              title={`跳转到源任务「${detail.state.handedOffFrom.taskTitle}」`}
              onClick={() => selectTask(detail.state.handedOffFrom!.taskId, activeProjectId)}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
            >
              <GitFork aria-hidden="true" className="size-3 shrink-0" />
              <span className="max-w-56 truncate">交接自 {detail.state.handedOffFrom.taskTitle}</span>
              <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
            </button>
          )}
          {detail.state.handedOffTo?.map((target) => (
            <button
              key={target.taskId}
              type="button"
              data-testid={`provenance-handed-off-to-${target.taskId}`}
              title={`跳转到交接后的任务「${target.taskTitle}」`}
              onClick={() => selectTask(target.taskId, activeProjectId)}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
            >
              <GitFork aria-hidden="true" className="size-3 shrink-0" />
              <span className="max-w-56 truncate">已交接至 {target.taskTitle}</span>
              <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
            </button>
          ))}
        </div>
      )}

      {detail && isGeneral && (detail.state.promotedTo?.length ?? 0) > 0 && (
        <div className="shrink-0 px-3 pt-2 sm:px-4">
          <Alert variant="info" data-testid="general-promoted-banner" className="text-xs">
            <FolderInput aria-hidden="true" />
            <AlertDescription className="flex flex-row flex-wrap items-center gap-2 text-foreground">
              <span className="text-muted-foreground">
                {detail.state.promotedTo!.length > 1
                  ? `已转入 ${detail.state.promotedTo!.length} 个项目任务`
                  : "已转入项目任务"}
              </span>
              {detail.state.promotedTo!.map((record) => {
                const targetProj = hub?.projects?.find((p) => p.id === record.projectId) ?? null;
                const targetOffline = targetProj?.nodeOnline === false;
                const targetMissing = Boolean(hub?.hubMode && !targetProj);
                const disabled = targetMissing || targetOffline;
                const tooltip = targetMissing
                  ? `项目「${record.projectName}」已从工作台移除`
                  : targetOffline
                    ? `项目「${record.projectName}」所在设备当前离线`
                    : `跳转到「${record.projectName}」的任务「${record.taskTitle}」`;
                return (
                  <Button
                    key={`${record.projectId}:${record.taskId}`}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    title={tooltip}
                    data-testid={`promoted-target-${record.taskId}`}
                    className="max-w-full"
                    onClick={() => selectTask(record.taskId, record.projectId)}
                  >
                    <span className="max-w-60 truncate">
                      {record.projectName} · {record.taskTitle}
                    </span>
                    <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                  </Button>
                );
              })}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {detail && (
        <TaskRecoveryBanner
          projectId={activeProjectId}
          detail={detail}
          hub={hub}
          isBusy={Boolean(liveRun || pipelinePhase || backgroundBusy)}
          onViewDiff={() => openRightPanelTab("diff")}
        />
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {selectedTaskId && !detail && taskLoading ? (
          <TaskDetailLoadingState />
        ) : selectedTaskId && !detail && taskError ? (
          <TaskDetailErrorState
            message={taskFetchError instanceof Error ? taskFetchError.message : undefined}
            onRetry={() => refetchTask()}
            onReset={() => selectTask(null, activeProjectId, { history: "replace" })}
          />
        ) : isNewCanvas ? (
          <div className="flex flex-1 basis-0 flex-col justify-end">
            <div data-testid="new-task-canvas" className="new-task-heading mb-6 flex flex-col items-center gap-3 px-4 text-center">
              <BrandMark className="size-8" />
              <h2 className="text-xl font-semibold tracking-tight text-foreground">
                {canvasTitle}
              </h2>
            </div>
          </div>
        ) : (
          <MessageFeed
            projectId={activeProjectId}
            taskId={selectedTaskId}
            messages={taskMessages}
            planMarkdown={detail?.planMarkdown}
            optimisticMessages={optimisticMessages}
            runs={detail?.state.runs ?? []}
            activeRun={liveRun}
            activeOracleRun={liveOracleRun}
            settledRuns={settledRuns}
            pipelinePhase={liveRun ? null : pipelinePhase}
            backgroundBusy={backgroundBusy}
            taskClosed={detail?.state.status === "closed"}
            onAskFixFindings={handleAskFixFindings}
            onAskFixChecks={handleAskFixChecks}
            onAdoptConsultation={handleAdoptConsultation}
            onFillConsultation={handleFillConsultation}
            onUpdateFindingDisposition={handleUpdateFindingDisposition}
            onRequestRewind={(msg) => setRewindMessage(msg)}
            onRetryAssistant={handleRetryAssistant}
          />
        )}

        {/* Unified 3-Layer Minimal coss Composer */}
        <ComposerAnchor centered={isNewCanvas}>
          <Composer
            projectId={activeProjectId}
            taskId={selectedTaskId}
            worktreePath={detail?.state.worktree.path ?? null}
            taskRuns={detail?.state.runs ?? []}
            taskMessages={detail?.state.messages ?? []}
            taskClosed={detail?.state.status === "closed"}
            activeRun={liveRun}
            activeOracleRun={liveOracleRun}
            taskBusy={Boolean(pipelinePhase || detail?.isRunning)}
            queuedTurns={detail?.state.queuedTurns ?? []}
            pendingElicitations={taskElicitations}
          />
        </ComposerAnchor>

        {isNewCanvas && <div aria-hidden="true" className="flex-1 basis-0" />}
      </div>
      </>
      )}

      {detail && isGeneral && (
        <PromoteTaskDialog
          open={promoteOpen}
          onOpenChange={setPromoteOpen}
          projectId={activeProjectId}
          detail={detail}
          sourceBusy={Boolean(liveRun || pipelinePhase || backgroundBusy)}
        />
      )}

      {detail && (
        <HandoffTaskDialog
          open={handoffOpen}
          onOpenChange={setHandoffOpen}
          projectId={activeProjectId}
          detail={detail}
        />
      )}

      <RewindDialog
        open={Boolean(rewindMessage)}
        onOpenChange={(next) => {
          if (!next) setRewindMessage(null);
        }}
        projectId={activeProjectId}
        taskId={selectedTaskId}
        message={rewindMessage}
        isBusy={Boolean(liveRun || pipelinePhase || backgroundBusy)}
        hasUnsentDraft={hasUnsentDraft}
        onRewound={handleRewound}
      />
    </main>
  );
}
