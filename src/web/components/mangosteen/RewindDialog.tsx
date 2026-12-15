import { useEffect, useState } from "react";
import { AlertTriangle, FileDiff, History, MessageSquareOff, RotateCcw } from "lucide-react";
import type {
  TaskMessage,
  TaskRewindMode,
  TaskRewindPreview,
  TaskRewindResult,
} from "../../../core/types.ts";
import { api } from "../../api.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";

const MODE_OPTIONS: Array<{
  mode: TaskRewindMode;
  title: string;
  icon: typeof RotateCcw;
}> = [
  {
    mode: "conversation_and_code",
    title: "对话与代码",
    icon: RotateCcw,
  },
  {
    mode: "conversation_only",
    title: "仅回退对话",
    icon: MessageSquareOff,
  },
  {
    mode: "code_only",
    title: "仅恢复代码",
    icon: FileDiff,
  },
];

function snippetOf(text: string, maxLen = 140): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function RewindDialog({
  open,
  onOpenChange,
  projectId,
  taskId,
  message,
  isBusy,
  hasUnsentDraft = false,
  onRewound,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  taskId: string | null;
  message: TaskMessage | null;
  isBusy: boolean;
  hasUnsentDraft?: boolean;
  onRewound: (
    res: TaskRewindResult,
    mode: TaskRewindMode,
    opts: { refillComposer: boolean },
  ) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<TaskRewindPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<TaskRewindMode>("conversation_and_code");
  const [replaceDraft, setReplaceDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setReplaceDraft(false);
    if (!open || !taskId || !message) {
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .previewTaskRewind(taskId, message.id, projectId)
      .then((res) => {
        if (cancelled) return;
        setPreview(res.preview);
        const canRevert =
          (res.preview.canRestoreCode && res.preview.codeChangesDetected) ||
          res.preview.planChangesDetected;
        setMode(canRevert ? "conversation_and_code" : "conversation_only");
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "加载回退预览失败");
        setMode("conversation_only");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [message, open, projectId, taskId]);

  const canRestoreCodeOrPlan = Boolean(
    preview && (preview.canRestoreCode || preview.planChangesDetected),
  );

  const handleConfirm = async () => {
    if (!taskId || !message || isBusy) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.rewindTask(taskId, { messageId: message.id, mode }, projectId);
      const refillComposer = mode !== "code_only" && (!hasUnsentDraft || replaceDraft);
      onOpenChange(false);
      onRewound(res.result, mode, { refillComposer });
    } catch (err) {
      setError(err instanceof Error ? err.message : "执行回退失败");
    } finally {
      setSubmitting(false);
    }
  };

  const affectedPreviewFiles = preview?.affectedFiles.slice(0, 6) ?? [];
  const hiddenFileCount = Math.max(0, (preview?.affectedFiles.length ?? 0) - affectedPreviewFiles.length);
  const willRevertConversation = mode !== "code_only";
  const willRevertCodeOrPlan = mode !== "conversation_only" && canRestoreCodeOrPlan;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg" data-testid="rewind-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <History aria-hidden="true" className="size-4 text-brand" />
            <span>回退到此节点</span>
          </DialogTitle>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-3.5">
          {message && (
            <div className="rounded-lg border-s-2 border-s-brand/60 bg-muted/45 px-3 py-2 text-xs text-foreground/90">
              <div className="line-clamp-2 break-words">{snippetOf(message.text)}</div>
            </div>
          )}

          {loading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在分析影响范围…</span>
            </div>
          ) : (
            <>
              {canRestoreCodeOrPlan && (
                <SegmentedControl size="sm" className="w-full" role="radiogroup" aria-label="回退范围">
                  {MODE_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const selected = mode === opt.mode;
                    return (
                      <SegmentedControlItem
                        key={opt.mode}
                        role="radio"
                        aria-checked={selected}
                        disabled={submitting}
                        data-testid={`rewind-mode-${opt.mode}`}
                        data-checked={selected ? "" : undefined}
                        onClick={() => setMode(opt.mode)}
                        className="grow gap-1.5 text-xs"
                      >
                        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span>{opt.title}</span>
                      </SegmentedControlItem>
                    );
                  })}
                </SegmentedControl>
              )}

              {preview && (
                <div className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    {willRevertConversation ? (
                      <Badge size="sm" variant="secondary">
                        撤回 {preview.messagesToRemove} 条消息
                      </Badge>
                    ) : (
                      <Badge size="sm" variant="outline" className="text-muted-foreground">
                        保留对话
                      </Badge>
                    )}
                    {willRevertCodeOrPlan ? (
                      <>
                        {preview.canRestoreCode && preview.codeChangesDetected && (
                          <Badge size="sm" variant="warning" className="font-mono tabular-nums">
                            恢复 {preview.diffStats.filesChanged} 个文件 · +{preview.diffStats.additions} -{preview.diffStats.deletions}
                          </Badge>
                        )}
                        {preview.planChangesDetected && (
                          <Badge size="sm" variant="info">
                            恢复 plan.md
                          </Badge>
                        )}
                      </>
                    ) : preview.canRestoreCode && preview.codeChangesDetected ? (
                      <Badge size="sm" variant="outline" className="text-muted-foreground">
                        保留代码改动
                      </Badge>
                    ) : null}
                  </div>

                  {willRevertCodeOrPlan && affectedPreviewFiles.length > 0 && (
                    <div className="mt-0.5 flex flex-col gap-1 border-t border-border/50 pt-2 font-mono text-[11px]">
                      {affectedPreviewFiles.map((f) => (
                        <div key={f.path} className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-foreground/85" title={f.path}>
                            <span className="me-1.5 text-muted-foreground">{f.status}</span>
                            {f.path}
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {f.additions > 0 && <span className="text-success-foreground">+{f.additions}</span>}
                            {f.deletions > 0 && (
                              <span className="ms-1 text-destructive-foreground">-{f.deletions}</span>
                            )}
                          </span>
                        </div>
                      ))}
                      {hiddenFileCount > 0 && (
                        <div className="text-[11px] text-muted-foreground">
                          +{hiddenFileCount} 个文件
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {willRevertConversation && hasUnsentDraft && (
                <div
                  data-testid="rewind-preserve-draft-notice"
                  className="flex flex-col gap-2 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2.5 text-xs"
                >
                  <div className="text-foreground/90">
                    输入框中有未发送的草稿，默认将保留当前草稿不被覆盖。
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-foreground/90 select-none">
                    <Checkbox
                      checked={replaceDraft}
                      onCheckedChange={(checked) => setReplaceDraft(Boolean(checked))}
                      data-testid="rewind-replace-draft-checkbox"
                    />
                    <span>改为用撤回的消息覆盖当前草稿</span>
                  </label>
                </div>
              )}

              {(preview?.hasDelivery || preview?.hasOpenPr) && (
                <Alert variant="warning" className="text-xs">
                  <AlertTriangle aria-hidden="true" />
                  <AlertTitle>不影响已合入或远端 PR</AlertTitle>
                  <AlertDescription>
                    仅回退本地 Worktree 与会话状态。
                  </AlertDescription>
                </Alert>
              )}

              {isBusy && (
                <Alert variant="error" className="text-xs">
                  <AlertTriangle aria-hidden="true" />
                  <AlertTitle>任务正在运行</AlertTitle>
                  <AlertDescription>请先停止当前运行后再执行回退。</AlertDescription>
                </Alert>
              )}

              {error && (
                <Alert variant="error" className="text-xs">
                  <AlertTriangle aria-hidden="true" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </>
          )}
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" size="sm" disabled={submitting} />}>
            取消
          </DialogClose>
          <AsyncButton
            type="button"
            size="sm"
            variant={mode === "conversation_only" ? "default" : "destructive"}
            loading={submitting}
            disabled={loading || isBusy || !message}
            data-testid="rewind-confirm-btn"
            onAction={handleConfirm}
          >
            确认回退
          </AsyncButton>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
