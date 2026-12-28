import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileDiff,
  FileText,
  GitBranch,
  GitFork,
  Play,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { TaskDetail, TaskHandoffOriginMode } from "../../../core/types.ts";
import { api, type TaskHandoffPreview } from "../../api.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, qk, queryClient } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { Switch } from "../ui/switch.tsx";
import { Textarea } from "../ui/textarea.tsx";

const DEFAULT_IMMEDIATE_PROMPT = "请先阅读交接简报与当前工作区状态，然后开始推进后续目标。";

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function HandoffTaskDialog({
  open,
  onOpenChange,
  projectId,
  detail,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  detail: TaskDetail;
}) {
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);
  const patchDraft = useDraftStore((s) => s.patchDraft);

  const [preview, setPreview] = useState<TaskHandoffPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [titleDirty, setTitleDirty] = useState(false);
  const [goal, setGoal] = useState("");
  const [originMode, setOriginMode] = useState<TaskHandoffOriginMode>("base");
  const [briefMarkdown, setBriefMarkdown] = useState("");
  const [briefDirty, setBriefDirty] = useState(false);
  const [copyPlan, setCopyPlan] = useState(true);
  const [runImmediately, setRunImmediately] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const requestSeqRef = useRef(0);
  const titleDirtyRef = useRef(false);
  const briefDirtyRef = useRef(false);
  titleDirtyRef.current = titleDirty;
  briefDirtyRef.current = briefDirty;

  const fetchPreview = useCallback(
    async (goalText?: string, opts: { forceResetFields?: boolean } = {}) => {
      const seq = ++requestSeqRef.current;
      setLoadingPreview(true);
      setPreviewError(null);
      try {
        const res = await api.previewTaskHandoff(detail.state.id, goalText, projectId);
        if (seq !== requestSeqRef.current) return;
        const p = res.preview;
        setPreview(p);
        if (opts.forceResetFields || !titleDirtyRef.current) {
          setTitle(p.suggestedTitle);
        }
        if (opts.forceResetFields || !briefDirtyRef.current) {
          setBriefMarkdown(p.briefMarkdown);
        }
        if (opts.forceResetFields) {
          setCopyPlan(p.hasPlan);
          setOriginMode("base");
        } else {
          setOriginMode((prev) => {
            if (prev === "current_state" && !p.canCarryCurrentState) return "base";
            if (prev === "current_branch" && !p.canCarryCurrentBranch) return "base";
            return prev;
          });
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setPreviewError(err instanceof Error ? err.message : "加载交接预览失败");
      } finally {
        if (seq === requestSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [detail.state.id, projectId],
  );

  // Reset form and fetch fresh deterministic preview whenever dialog opens or source task changes.
  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setPreviewError(null);
    setTitle(`${detail.state.title}（续）`);
    setTitleDirty(false);
    setGoal("");
    setOriginMode("base");
    setBriefMarkdown("");
    setBriefDirty(false);
    setCopyPlan(Boolean(detail.planMarkdown?.trim()));
    setRunImmediately(false);
    setSubmitting(false);
    void fetchPreview(undefined, { forceResetFields: true });
  }, [open, detail.state.id, detail.state.title, detail.planMarkdown, fetchPreview]);

  // Debounced preview refresh when goal changes and user hasn't manually overridden the brief.
  useEffect(() => {
    if (!open || !preview) return;
    if (briefDirty && titleDirty) return;
    const timer = window.setTimeout(() => {
      void fetchPreview(goal);
    }, 240);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goal]);

  const briefBytes = useMemo(() => utf8ByteLength(briefMarkdown), [briefMarkdown]);

  const originOptions = useMemo(() => {
    const baseBranchLabel = preview?.baseBranch || detail.state.worktree.baseBranch || "主干";
    const sourceBranchLabel = preview?.sourceBranch || detail.state.worktree.branch || "当前分支";
    const dirtyStats = preview?.diffStats;
    const dirtySummary =
      dirtyStats && (dirtyStats.filesChanged > 0 || dirtyStats.additions > 0 || dirtyStats.deletions > 0)
        ? `当前有 ${dirtyStats.filesChanged} 个文件改动（+${dirtyStats.additions} -${dirtyStats.deletions}），复制到新 Worktree，源工作区保持不变`
        : "将未提交改动与未跟踪文件复制到新 Worktree，源工作区保持不变";
    return [
      {
        value: "base" as const,
        label: "基于基线分支",
        description: `从 ${baseBranchLabel} 创建干净 Worktree`,
        disabled: false,
      },
      {
        value: "current_branch" as const,
        label: "基于当前任务分支",
        description: preview?.canCarryCurrentBranch
          ? `从 ${sourceBranchLabel} 派生增量分支，仅对比后续改动`
          : "当前任务无本地独立分支，不可基于任务分支派生",
        disabled: !preview?.canCarryCurrentBranch,
      },
      {
        value: "current_state" as const,
        label: "包含未提交改动",
        description: preview?.canCarryCurrentState ? dirtySummary : "当前工作区干净，无未提交改动可携带",
        disabled: !preview?.canCarryCurrentState,
      },
    ];
  }, [preview, detail.state.worktree.baseBranch, detail.state.worktree.branch]);

  const handleSubmit = async () => {
    if (submitting || loadingPreview) return;
    setSubmitting(true);
    try {
      const trimmedGoal = goal.trim();
      const immediatePrompt = runImmediately ? trimmedGoal || DEFAULT_IMMEDIATE_PROMPT : undefined;
      const res = await api.handoffTask(
        detail.state.id,
        {
          title: title.trim() || preview?.suggestedTitle || `${detail.state.title}（续）`,
          ...(trimmedGoal ? { goal: trimmedGoal } : {}),
          briefMarkdown: briefMarkdown.trim() || preview?.briefMarkdown,
          originMode: preview?.isGitRepo ? originMode : "base",
          copyPlan: Boolean(preview?.hasPlan && copyPlan),
          ...(immediatePrompt ? { initialPrompt: immediatePrompt } : {}),
        },
        projectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      invalidateProjectTasks(projectId, res.detail.state.id);
      invalidateProjectTasks(projectId, detail.state.id);
      if (res.dispatchError && immediatePrompt) {
        patchDraft(res.detail.state.id, { text: immediatePrompt });
      }
      onOpenChange(false);
      selectTask(res.detail.state.id, projectId);
      if (res.dispatchError) {
        showToast(`已交接创建新任务「${res.detail.state.title}」，但自动执行失败：${res.dispatchError}`, "warning");
      } else if (res.sourceUpdateError) {
        showToast(`已交接创建新任务「${res.detail.state.title}」（源任务反向链接更新失败，不影响新任务）`, "warning");
      } else {
        showToast(
          immediatePrompt
            ? `已交接创建「${res.detail.state.title}」并开始执行`
            : `已交接创建全新 0% 上下文任务「${res.detail.state.title}」`,
          "success",
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "交接创建新任务失败", "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="handoff-task-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <GitFork aria-hidden="true" className="size-4 text-brand" />
            <span>交接新任务</span>
          </DialogTitle>
          <DialogDescription>
            从「{detail.state.title}」提炼 1 页交接简报，创建全新 0% 上下文的独立任务并保留溯源链接。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-4 pt-3">
          {previewError && (
            <Alert variant="error" data-testid="handoff-preview-error">
              <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                <span>{previewError}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void fetchPreview(goal, { forceResetFields: true })}
                >
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {loadingPreview && !preview ? (
            <div className="flex flex-col gap-3" data-testid="handoff-preview-loading">
              <Skeleton className="h-9 w-full rounded-md" />
              <Skeleton className="h-16 w-full rounded-md" />
              <Skeleton className="h-24 w-full rounded-md" />
              <Skeleton className="h-40 w-full rounded-md" />
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="handoff-task-title" className="text-xs text-muted-foreground">
                  新任务标题
                </Label>
                <Input
                  id="handoff-task-title"
                  data-testid="handoff-title-input"
                  size="sm"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    setTitleDirty(true);
                  }}
                  placeholder="新任务标题"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="handoff-task-goal" className="text-xs text-muted-foreground">
                  下一步目标（可选）
                </Label>
                <Textarea
                  id="handoff-task-goal"
                  data-testid="handoff-goal-input"
                  rows={2}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="例：基于当前接口继续补齐前端交互与回归测试"
                  className="text-sm"
                />
              </div>

              {preview?.isGitRepo && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <Label className="text-xs text-muted-foreground">代码起点</Label>
                    {preview.isDirty && (
                      <Badge size="sm" variant="secondary" className="gap-1 font-mono text-[11px] tabular-nums">
                        <FileDiff aria-hidden="true" className="size-3" />
                        <span>
                          +{preview.diffStats.additions} -{preview.diffStats.deletions}
                        </span>
                      </Badge>
                    )}
                  </div>
                  <div role="radiogroup" aria-label="代码起点" className="flex flex-col gap-1.5">
                    {originOptions.map((opt) => {
                      const active = originMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={opt.disabled}
                          data-testid={`handoff-origin-${opt.value}`}
                          onClick={() => setOriginMode(opt.value)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                            opt.disabled
                              ? "cursor-not-allowed border-border bg-muted/40 opacity-55"
                              : active
                                ? "cursor-pointer border-brand bg-brand-soft text-foreground"
                                : "cursor-pointer border-border bg-background hover:bg-accent",
                          )}
                        >
                          <GitBranch aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium text-foreground">{opt.label}</div>
                            <div className="truncate text-[11px] text-muted-foreground" title={opt.description}>
                              {opt.description}
                            </div>
                          </div>
                          {active && !opt.disabled && (
                            <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="handoff-brief-textarea" className="text-xs text-muted-foreground">
                    交接简报（可编辑，将注入新任务初始上下文）
                  </Label>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {(briefBytes / 1024).toFixed(1)} KB
                    </span>
                    {briefDirty && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={loadingPreview}
                        data-testid="handoff-reset-brief-btn"
                        onClick={() => {
                          setBriefDirty(false);
                          briefDirtyRef.current = false;
                          void fetchPreview(goal);
                        }}
                      >
                        <RefreshCw aria-hidden="true" className="size-3" />
                        <span>重新生成</span>
                      </Button>
                    )}
                  </div>
                </div>
                <Textarea
                  id="handoff-brief-textarea"
                  data-testid="handoff-brief-textarea"
                  rows={8}
                  value={briefMarkdown}
                  onChange={(e) => {
                    setBriefMarkdown(e.target.value);
                    setBriefDirty(true);
                  }}
                  placeholder="交接简报内容"
                  className="font-mono text-xs leading-relaxed"
                />
              </div>

              <div className="flex flex-col gap-2">
                {preview?.hasPlan && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2">
                    <Label
                      htmlFor="handoff-copy-plan-switch"
                      className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    >
                      <FileText aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>携带 plan.md</span>
                    </Label>
                    <Switch
                      id="handoff-copy-plan-switch"
                      size="sm"
                      data-testid="handoff-copy-plan-toggle"
                      checked={copyPlan}
                      onCheckedChange={(v) => setCopyPlan(Boolean(v))}
                    />
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2">
                  <div className="min-w-0">
                    <Label
                      htmlFor="handoff-run-immediately-switch"
                      className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    >
                      <Play aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>创建后立即执行目标</span>
                    </Label>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {goal.trim()
                        ? "将以「下一步目标」作为首条指令自动发起首轮执行"
                        : "未填写目标时将发送默认续作指令启动首轮执行"}
                    </p>
                  </div>
                  <Switch
                    id="handoff-run-immediately-switch"
                    size="sm"
                    data-testid="handoff-run-immediately-toggle"
                    checked={runImmediately}
                    onCheckedChange={(v) => setRunImmediately(Boolean(v))}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge size="sm" variant="secondary" className="gap-1">
                  <Sparkles aria-hidden="true" className="size-3" />
                  <span>0% 全新上下文</span>
                </Badge>
                <span>源任务与历史会话保持不变</span>
              </div>
            </>
          )}
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>取消</DialogClose>
          <Button
            type="button"
            size="sm"
            disabled={submitting || (loadingPreview && !preview)}
            loading={submitting}
            data-testid="handoff-submit-btn"
            onClick={() => void handleSubmit()}
          >
            <GitFork aria-hidden="true" className="size-3.5" />
            <span>{runImmediately ? "创建并执行" : "创建交接任务"}</span>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
