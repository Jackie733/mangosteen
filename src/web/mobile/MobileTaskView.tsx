import { useMemo, useState } from "react";
import {
  Archive,
  CheckCircle2,
  ChevronLeft,
  Ellipsis,
  FileDiff,
  FileText,
  FolderOpen,
  GitMerge,
  Link2,
  Monitor,
  Play,
  RotateCcw,
  Settings2,
  XCircle,
} from "lucide-react";
import { formatCheckFixPrompt } from "../../core/check_fix_prompt.ts";
import { formatReviewFixPrompt } from "../../core/review_fix_prompt.ts";
import {
  GENERAL_WORKSPACE_ID,
  type ModelTarget,
  type ReviewFinding,
  type ReviewFindingDisposition,
  type TaskCheckResult,
} from "../../core/types.ts";
import { api } from "../api.ts";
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
import { ScratchFilesTab } from "../components/mangosteen/ScratchFilesTab.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { DIFF_MINUS_SIGN, resolveDiffScopeStats } from "../lib/diffLabels.ts";
import { resolveNodeHarnesses, resolveNodeModelVisibility } from "../lib/nodeScope.ts";
import { remoteTaskUrl } from "../lib/taskRoute.ts";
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
import { useDraftStore } from "../stores/draftStore.ts";
import {
  EMPTY_OPTIMISTIC_MESSAGES,
  optimisticTaskKey,
  useOptimisticStore,
} from "../stores/optimisticStore.ts";
import { pipelinePhaseKey, useStreamStore, type SettledRunSnapshot } from "../stores/streamStore.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { MobileDiffSheet } from "./MobileDiffSheet.tsx";
import { MobilePreferencesSheet } from "./MobilePreferencesSheet.tsx";

const EMPTY_SETTLED_RUNS: SettledRunSnapshot[] = [];

export type MobileArtifactTab = "diff" | "file" | "plan" | "checks" | "files";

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
  const setShellPreference = useUiStore((s) => s.setShellPreference);
  const showToast = useUiStore((s) => s.showToast);
  const addMention = useDraftStore((s) => s.addMention);
  const addPlanQuote = useDraftStore((s) => s.addPlanQuote);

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
  const settledRunsByTask = useStreamStore((s) => s.settledRunsByTask);

  const optKey = selectedTaskId ? optimisticTaskKey(activeProjectId, selectedTaskId) : null;
  const optimisticMessages = useOptimisticStore(
    (s) => (optKey ? (s.messagesByKey[optKey] ?? EMPTY_OPTIMISTIC_MESSAGES) : EMPTY_OPTIMISTIC_MESSAGES),
  );

  const phaseKey = selectedTaskId ? pipelinePhaseKey(activeProjectId, selectedTaskId) : null;
  const pipelinePhase = phaseKey ? (phasesByTask[phaseKey] ?? null) : null;
  const endedRuns = phaseKey ? (endedRunsByTask[phaseKey] ?? []) : [];
  const settledRuns = phaseKey ? (settledRunsByTask[phaseKey] ?? EMPTY_SETTLED_RUNS) : EMPTY_SETTLED_RUNS;

  const taskRuns = Object.values(activeRuns).filter(
    (r) =>
      r.taskId === selectedTaskId &&
      r.status === "running" &&
      (!r.projectId || !activeProjectId || r.projectId === activeProjectId),
  );
  const streamLeadRun = taskRuns.find((r) => r.action !== "ask") ?? null;
  const streamOracleRun = taskRuns.find((r) => r.action === "ask") ?? null;
  const detailActiveRun = taskQuery.data?.activeRun;
  const detailRun =
    detailActiveRun?.status === "running" && !endedRuns.some((e) => e.runId === detailActiveRun.id)
      ? detailActiveRun
      : null;
  const activeRun = streamLeadRun ?? (detailRun?.action !== "ask" ? detailRun : null);
  const activeOracleRun = streamOracleRun ?? (detailRun?.action === "ask" ? detailRun : null);
  const taskElicitations = selectedTaskId
    ? pendingElicitations.filter((e) => e.taskId === selectedTaskId)
    : [];

  const [moreOpen, setMoreOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [reviewerTarget, setReviewerTarget] = useState<ModelTarget | null>(null);

  const harnesses = useMemo(
    () => resolveNodeHarnesses(hubData, activeProjectId),
    [hubData, activeProjectId],
  );
  const modelVisibility = useMemo(
    () => resolveNodeModelVisibility(hubData, activeProjectId),
    [hubData, activeProjectId],
  );

  if (!selectedTaskId) return null;

  const isClosed = detail?.state.status === "closed";
  const isRunning = Boolean(activeRun || pipelinePhase || detail?.isRunning);
  const hasPlan = detail?.planMarkdown !== null && detail?.planMarkdown !== undefined;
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
      showToast(res.snapshot.allPassed ? "所有检查已通过" : "存在失败的检查", res.snapshot.allPassed ? "success" : "warning");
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

  const handleCopyLink = async () => {
    if (!activeProjectId || !selectedTaskId) return;
    const url = new URL(
      remoteTaskUrl({ projectId: activeProjectId, taskId: selectedTaskId }),
      window.location.origin,
    ).href;
    const ok = await copyTextToClipboard(url);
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
        ...(hasPlan ? [{ id: "plan" as const, label: "计划" }] : []),
      ]
    : [
        {
          id: "diff",
          label: diffStats && diffStats.filesChanged > 0 ? `变更 ${diffStats.filesChanged}` : "变更",
        },
        ...(repoFileTarget ? [{ id: "file" as const, label: "源码" }] : []),
        ...(hasPlan ? [{ id: "plan" as const, label: "计划" }] : []),
        { id: "checks", label: checksFailed ? "检查 !" : "检查" },
      ];

  const effectiveSheetTab: MobileArtifactTab =
    artifactSheetTab && availableTabs.some((t) => t.id === artifactSheetTab)
      ? artifactSheetTab
      : availableTabs[0]!.id;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="mobile-task-view">
      {/* Calm minimal conversation header */}
      <header className="mobile-nav flex shrink-0 items-center gap-1 border-b border-border/80 bg-background px-2 py-1.5">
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

        <div className="min-w-0 flex-1 pr-1">
          <h1 className="truncate text-base font-semibold leading-tight">
            {detail?.state.title ?? "加载中…"}
          </h1>
          <div className="mt-0.5 flex items-center gap-1.5 text-xs">
            <span className={statusTone}>{statusText}</span>
            {detail?.state.worktree.branch && !isGeneral && (
              <span className="truncate font-mono text-[11px] text-muted-foreground">
                · {detail.state.worktree.branch}
              </span>
            )}
          </div>
        </div>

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
              <FolderOpen className="size-4" aria-hidden />
              <span>{scratchCount > 0 ? `文件 ${scratchCount}` : "文件"}</span>
            </>
          ) : checksFailed ? (
            <>
              <XCircle className="size-4 text-destructive" aria-hidden />
              <span className="text-destructive">检查失败</span>
            </>
          ) : (
            <>
              <FileDiff className="size-4" aria-hidden />
              {diffScopeStats?.hasChanges ? (
                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <span className="text-success-foreground">{diffScopeStats.additionsLabel}</span>
                  <span className="text-destructive">{diffScopeStats.deletionsLabel}</span>
                </span>
              ) : (
                <span>{hasPlan ? "计划/变更" : "变更"}</span>
              )}
              {checksPassed && <CheckCircle2 className="size-3.5 text-success-foreground" aria-hidden />}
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

      {/* Main conversation stream */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-background">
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
            pipelinePhase={pipelinePhase}
            backgroundBusy={Boolean(detail.isRunning && !activeRun)}
            taskClosed={isClosed}
            onAskFixFindings={handleAskFixFindings}
            onAskFixChecks={handleAskFixChecks}
            onUpdateFindingDisposition={handleUpdateFindingDisposition}
          />
        )}
      </div>

      {/* Full-capability Composer */}
      {detail && (
        <div className="mobile-composer-dock relative z-20 max-h-none! overflow-visible! shrink-0 border-t border-border/80 bg-background">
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
            taskBusy={Boolean(isRunning)}
            queuedTurns={detail.state.queuedTurns}
            pendingElicitations={taskElicitations}
          />
        </div>
      )}

      {/* Artifact Bottom Sheet: Diff / Plan / Checks / Scratch Files */}
      <Dialog
        open={artifactSheetTab !== null}
        onOpenChange={(open) => {
          if (!open) onCloseArtifactSheet();
        }}
      >
        <DialogPopup
          className="mobile-sheet mobile-sheet-tall"
          data-testid="mobile-artifact-sheet"
          closeProps={{ "aria-label": "关闭面板" }}
        >
          <DialogHeader className="border-b border-border pb-2.5">
            <DialogTitle className="sr-only">任务详情面板</DialogTitle>
            <div className="mobile-segments mr-10" role="tablist" aria-label="详情切换">
              {availableTabs.map((tab) => (
                <Button
                  key={tab.id}
                  type="button"
                  variant="ghost"
                  role="tab"
                  aria-selected={effectiveSheetTab === tab.id}
                  aria-pressed={effectiveSheetTab === tab.id}
                  onClick={() => onOpenArtifactTab(tab.id)}
                >
                  {tab.label}
                </Button>
              ))}
            </div>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {effectiveSheetTab === "diff" && !isGeneral && (
              <MobileDiffSheet
                diffQuery={diffQuery}
                delivery={delivery}
                initialPath={artifactFilePath}
                onOpenDelivery={(mode) => {
                  onCloseArtifactSheet();
                  delivery.openForm(mode, null);
                }}
              />
            )}

            {effectiveSheetTab === "file" && repoFileTarget && !isGeneral && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="mobile-repo-file-view">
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
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-8" data-testid="mobile-plan-view">
                {detail.planMarkdown ? (
                  <PlanDocumentPreview
                    content={detail.planMarkdown}
                    identity={`${activeProjectId ?? "__local__"}/${selectedTaskId}/${detail.state.updatedAt}`}
                    disabled={isClosed}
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
                  <p className="py-8 text-center text-sm text-muted-foreground">当前任务还没有计划文档。</p>
                )}
              </div>
            )}

            {effectiveSheetTab === "checks" && detail && !isGeneral && (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-8" data-testid="mobile-checks-view">
                <ChecksTab
                  projectId={activeProjectId}
                  taskId={selectedTaskId}
                  detail={detail}
                  preview={preview}
                  checksConfigured={(projectData?.project?.checks?.commands?.length ?? 0) > 0}
                  previewCommand={undefined}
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
                  onStartPreview={async () => {
                    showToast("沙箱预览请在桌面版中使用", "info");
                  }}
                  onStopPreview={async () => {}}
                />
              </div>
            )}

            {effectiveSheetTab === "files" && detail && isGeneral && (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="mobile-files-view">
                <ScratchFilesTab
                  projectId={activeProjectId}
                  taskId={selectedTaskId}
                  isClosed={isClosed}
                />
              </div>
            )}
          </div>
        </DialogPopup>
      </Dialog>

      {/* Overflow Action Sheet */}
      <Dialog open={moreOpen} onOpenChange={setMoreOpen}>
        <DialogPopup className="mobile-sheet" closeProps={{ "aria-label": "关闭操作菜单" }}>
          <DialogHeader>
            <DialogTitle>任务操作</DialogTitle>
          </DialogHeader>
          <div className="grid gap-1.5 overflow-auto p-3 pb-6">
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
            {hasPlan && (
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
            )}
            <Button
              type="button"
              variant="ghost"
              className="h-12 justify-start gap-3 text-base"
              onClick={() => void handleCopyLink()}
            >
              <Link2 className="size-5 text-muted-foreground" />
              复制任务链接
            </Button>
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
        </DialogPopup>
      </Dialog>

      <MobilePreferencesSheet open={prefsOpen} onOpenChange={setPrefsOpen} hideTrigger />
    </div>
  );
}
