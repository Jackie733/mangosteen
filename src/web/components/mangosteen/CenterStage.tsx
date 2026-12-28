import { Component, createRef, useEffect, useRef, useState, type ReactNode } from "react";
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
  ESCAPE_INTERRUPT_WINDOW_MS,
  useEscapeInterruptGuard,
} from "../../lib/escapeInterrupt.ts";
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
import { Composer } from "./Composer.tsx";
import { DesktopInboxView } from "./DesktopInboxView.tsx";
import { HubStateErrorState, TaskDetailErrorState, TaskDetailLoadingState } from "./LoadingStates.tsx";
import { MessageFeed } from "./MessageFeed.tsx";
import { HandoffTaskDialog } from "./HandoffTaskDialog.tsx";
import { PromoteTaskDialog } from "./PromoteTaskDialog.tsx";
import { QueryRefreshNotice, useQueryRefreshNoticeState } from "./QueryRefreshNotice.tsx";
import { RewindDialog } from "./RewindDialog.tsx";
import { DeliveryPushFailedBar, isLocalPushFailed } from "./TaskDeliveryBar.tsx";
import { TaskRecoveryBanner, shouldShowTaskRecoveryBanner } from "./TaskRecoveryBanner.tsx";
import { BlankTaskCanvasHeader, BlankTaskSkillCapsules } from "./stage/BlankTaskCanvas.tsx";
import { TaskHeader } from "./stage/TaskHeader.tsx";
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
  const dismissToast = useUiStore((s) => s.dismissToast);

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

  const [promoteOpen, setPromoteOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [rewindMessage, setRewindMessage] = useState<TaskMessage | null>(null);
  const retryingRef = useRef(false);
  const stoppingRunRef = useRef(false);
  const interruptToastIdRef = useRef<string | null>(null);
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

  const commitTitle = async (clean: string) => {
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

  const isTaskBusy = Boolean(liveRun || pipelinePhase || backgroundBusy);
  const canInterruptActiveRun = Boolean(
    !desktopInboxOpen && selectedTaskId && (liveRun || detail?.isRunning),
  );

  useEffect(() => {
    if (!canInterruptActiveRun && interruptToastIdRef.current) {
      dismissToast(interruptToastIdRef.current);
      interruptToastIdRef.current = null;
    }
  }, [canInterruptActiveRun, dismissToast]);

  useEffect(() => {
    if (interruptToastIdRef.current) {
      dismissToast(interruptToastIdRef.current);
      interruptToastIdRef.current = null;
    }
  }, [activeProjectId, selectedTaskId, dismissToast]);

  useEscapeInterruptGuard({
    active: canInterruptActiveRun,
    onFirstPress: () => {
      if (interruptToastIdRef.current) {
        dismissToast(interruptToastIdRef.current);
      }
      interruptToastIdRef.current = showToast("再按一次 Esc 停止当前任务", "info", {
        timeout: ESCAPE_INTERRUPT_WINDOW_MS,
      });
    },
    onInterrupt: () => {
      if (interruptToastIdRef.current) {
        dismissToast(interruptToastIdRef.current);
        interruptToastIdRef.current = null;
      }
      if (!selectedTaskId || stoppingRunRef.current) return;
      stoppingRunRef.current = true;
      const targetTaskId = selectedTaskId;
      const targetProjectId = activeProjectId;
      const targetRunId = liveRun?.id;
      void api
        .stopTask(targetTaskId, targetRunId, targetProjectId)
        .then(() => {
          invalidateProjectTasks(targetProjectId, targetTaskId);
        })
        .catch((err) => {
          showToast(err instanceof Error ? err.message : "停止失败", "error");
        })
        .finally(() => {
          stoppingRunRef.current = false;
        });
    },
  });

  const refreshNoticeState = useQueryRefreshNoticeState(activeProjectId, selectedTaskId);

  // Enforce strict "1 Quiet 48px Header + AT MOST 1 Mutually-Exclusive Conditional Bar" budget:
  // Priority 1: Exposed local merge push-failed receipt (delivered_local + pushedToRemote === false)
  // Priority 2: Severe offline (>= 3s) or active online query refresh failure notice (transient, retryable)
  // Priority 3: TaskRecoveryBanner (429/quota/hub_interrupted/context_overflow/model failover/queued idle)
  // Priority 4: Hub state fetch error when sidebar is collapsed
  const showPushFailedBar = Boolean(detail && !isGeneral && isLocalPushFailed(delivery.view));
  const showRefreshNoticeBar = Boolean(!showPushFailedBar && refreshNoticeState.visible);
  const showRecoveryBar = Boolean(
    !showPushFailedBar && !showRefreshNoticeBar && detail && shouldShowTaskRecoveryBanner(detail, isTaskBusy),
  );
  const showHubErrorBar = Boolean(
    !showPushFailedBar && !showRefreshNoticeBar && !showRecoveryBar && !hub && hubError && !sidebarOpen,
  );

  return (
    <main
      id="mgs-main-content"
      tabIndex={-1}
      data-testid="mgs-center-stage"
      className="flex min-w-0 flex-1 flex-col bg-[var(--surface-paper)] outline-none"
    >
      <TaskHeader
        projectId={activeProjectId}
        selectedTaskId={selectedTaskId}
        detail={detail}
        taskLoading={taskLoading}
        taskError={taskError}
        hub={hub}
        activeHubProject={activeHubProject}
        isGeneral={isGeneral}
        isBusy={isTaskBusy}
        scratchFileCount={scratchFileCount}
        sidebarOpen={sidebarOpen}
        desktopInboxOpen={desktopInboxOpen}
        rightPanelOpen={rightPanelOpen}
        expandButtonRef={expandButtonRef}
        quickTarget={quickTarget}
        quickNewTaskTooltip={quickNewTaskTooltip}
        delivery={delivery}
        onExpandSidebar={() => setSidebarOpen(true)}
        onQuickNewTask={handleQuickNewTask}
        onCommitTitle={commitTitle}
        onToggleRightPanel={() => setRightPanelOpen(!rightPanelOpen)}
        onOpenRightPanelTab={openRightPanelTab}
        onOpenPromote={() => setPromoteOpen(true)}
        onOpenHandoff={() => setHandoffOpen(true)}
        onSelectTask={(nextTaskId, nextProjectId) => selectTask(nextTaskId, nextProjectId ?? activeProjectId)}
      />

      {desktopInboxOpen ? (
        <DesktopInboxView onNewTask={handleQuickNewTask} />
      ) : (
        <>
          {/* Single Mutually-Exclusive Conditional Bar Slot (MAX 1 bar above MessageFeed) */}
          {showPushFailedBar ? (
            <DeliveryPushFailedBar
              view={delivery.view}
              busyAction={delivery.busyAction}
              onPushDelivery={delivery.pushDelivery}
              receiptRef={delivery.receiptRef}
            />
          ) : showRefreshNoticeBar ? (
            <QueryRefreshNotice
              projectId={activeProjectId}
              taskId={selectedTaskId}
              state={refreshNoticeState}
            />
          ) : showRecoveryBar && detail ? (
            <TaskRecoveryBanner
              projectId={activeProjectId}
              detail={detail}
              hub={hub}
              isBusy={isTaskBusy}
              onViewDiff={() => openRightPanelTab("diff")}
            />
          ) : showHubErrorBar ? (
            <HubStateErrorState
              className="shrink-0 px-3 py-2 sm:px-4"
              message={hubFetchError instanceof Error ? hubFetchError.message : undefined}
              onRetry={() => refetchHub()}
            />
          ) : null}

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
              <BlankTaskCanvasHeader
                title={canvasTitle}
                projectId={activeProjectId}
                taskId={selectedTaskId}
                isGeneral={isGeneral}
                hubReady={Boolean(hub)}
              />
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

            {/* Unified 3-Layer Minimal coss Composer — ComposerAnchor preserved in stable tree slot for FLIP */}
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

            {isNewCanvas && (
              <BlankTaskSkillCapsules
                projectId={activeProjectId}
                taskId={selectedTaskId}
                isGeneral={isGeneral}
                hubReady={Boolean(hub)}
              />
            )}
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
