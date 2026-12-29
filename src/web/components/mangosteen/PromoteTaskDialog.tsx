import { useEffect, useMemo, useState } from "react";
import {
  Archive,
  Check,
  FileText,
  Folder,
  FolderGit2,
  FolderInput,
  FolderPlus,
  GitBranch,
  Paperclip,
  Sparkles,
} from "lucide-react";
import { GENERAL_WORKSPACE_ID, type TaskDetail } from "../../../core/types.ts";
import { api, type HubProjectSummary } from "../../api.ts";
import { cn } from "../../lib/utils.ts";
import { invalidateProjectTasks, queryClient, qk, useHubStateQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Switch } from "../ui/switch.tsx";
import { Textarea } from "../ui/textarea.tsx";

export function PromoteTaskDialog({
  open,
  onOpenChange,
  projectId,
  detail,
  sourceBusy = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  detail: TaskDetail;
  sourceBusy?: boolean;
}) {
  const selectTask = useUiStore((s) => s.selectTask);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const showToast = useUiStore((s) => s.showToast);
  const patchDraft = useDraftStore((s) => s.patchDraft);

  const { data: hub } = useHubStateQuery(open);
  const projects = useMemo<HubProjectSummary[]>(
    () => (hub?.hubMode ? (hub.projects ?? []) : []),
    [hub?.hubMode, hub?.projects],
  );

  const [targetProjectId, setTargetProjectId] = useState<string>("");
  const [title, setTitle] = useState("");
  const [useWorktree, setUseWorktree] = useState(true);
  const [closeSource, setCloseSource] = useState(true);
  const [initialPrompt, setInitialPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isSourceClosed = detail.state.status === "closed";
  const isSourceRunning = Boolean(detail.isRunning || sourceBusy);
  const hasSourceQueuedTurns = detail.state.queuedTurns.length > 0;
  const closeBlockedReason: "running" | "queued_turns" | null = isSourceRunning
    ? "running"
    : hasSourceQueuedTurns
      ? "queued_turns"
      : null;

  // Initialize editable fields only when opening the dialog or switching source task.
  useEffect(() => {
    if (!open) return;
    setTitle(detail.state.title);
    setCloseSource(!isSourceClosed && !closeBlockedReason);
    setInitialPrompt("");
    setSubmitting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detail.state.id]);

  // Preserve user's explicit selection even if its node disconnects; only initialize or recover when removed.
  useEffect(() => {
    if (!open) return;
    setTargetProjectId((prev) => {
      if (prev && projects.some((p) => p.id === prev)) return prev;
      return (projects.find((p) => p.nodeOnline !== false) ?? projects[0])?.id ?? "";
    });
  }, [open, projects]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === targetProjectId) ?? null,
    [projects, targetProjectId],
  );
  const selectedOffline = selectedProject?.nodeOnline === false;

  useEffect(() => {
    if (!selectedProject) return;
    setUseWorktree(selectedProject.isGitRepo);
  }, [selectedProject?.id, selectedProject?.isGitRepo]);

  const uniqueAttachmentCount = useMemo(() => {
    const ids = new Set<string>();
    for (const a of detail.state.attachments) ids.add(a.id);
    for (const m of detail.state.messages) {
      for (const a of m.attachments ?? []) ids.add(a.id);
    }
    return ids.size;
  }, [detail.state.attachments, detail.state.messages]);

  const hasPlan = Boolean(detail.planMarkdown?.trim());
  const hasDiscussion = detail.state.messages.length > 0 || Boolean(detail.state.compactedSummary?.trim());

  const handleSubmit = async () => {
    if (!selectedProject || submitting) return;
    setSubmitting(true);
    try {
      const trimmedPrompt = initialPrompt.trim();
      const effectiveCloseSource = !isSourceClosed && !closeBlockedReason && closeSource;
      const res = await api.promoteTask(
        detail.state.id,
        {
          targetProjectId: selectedProject.id,
          title: title.trim() || detail.state.title,
          useWorktree: selectedProject.isGitRepo ? useWorktree : false,
          closeSource: effectiveCloseSource,
          ...(trimmedPrompt ? { initialPrompt: trimmedPrompt } : {}),
        },
        projectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      invalidateProjectTasks(res.projectId, res.detail.state.id);
      invalidateProjectTasks(projectId ?? GENERAL_WORKSPACE_ID, detail.state.id);
      if (res.dispatchError && trimmedPrompt) {
        patchDraft(res.detail.state.id, { text: trimmedPrompt });
      }
      onOpenChange(false);
      selectTask(res.detail.state.id, res.projectId);
      if (res.sourceUpdateError) {
        const extra = res.dispatchError ? `；且首条消息发送失败：${res.dispatchError}` : "";
        showToast(
          `已转入项目「${res.projectName}」，但原会话未能自动更新/关闭（${res.sourceUpdateError}），可稍后手动关闭${extra}`,
          "warning",
        );
      } else if (res.dispatchError) {
        showToast(`已转入项目「${res.projectName}」，但首条消息发送失败：${res.dispatchError}`, "warning");
      } else if (res.sourceCloseSkippedReason === "running") {
        showToast(`已转入项目「${res.projectName}」（原会话仍在运行，已保持打开）`, "success");
      } else if (res.sourceCloseSkippedReason === "queued_turns") {
        showToast(`已转入项目「${res.projectName}」（原会话存在待执行指令，已保持打开）`, "success");
      } else if (res.sourceCloseSkippedReason === "size_limit") {
        showToast(`已转入项目「${res.projectName}」（原会话记录接近容量上限，已保留原样）`, "success");
      } else if (res.sourceClosed && !isSourceClosed) {
        showToast(`已转入项目「${res.projectName}」，原通用会话已关闭归档`, "success");
      } else {
        showToast(`已转入项目「${res.projectName}」`, "success");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "转入项目失败", "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg" data-testid="promote-task-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <FolderInput aria-hidden="true" className="size-4 text-brand" />
            <span>转入项目</span>
          </DialogTitle>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-4 pt-2">
          {projects.length === 0 ? (
            <Empty className="gap-3 py-8" data-testid="promote-no-projects">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">尚未添加本地项目</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onOpenChange(false);
                    setAddProjectOpen(true);
                  }}
                >
                  <FolderPlus aria-hidden="true" className="size-3.5" />
                  <span>添加本地项目</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <Label className="text-xs text-muted-foreground">项目</Label>
                <div
                  role="radiogroup"
                  aria-label="选择目标项目"
                  className="flex max-h-44 flex-col gap-2 overflow-y-auto pr-1"
                >
                  {projects.map((proj) => {
                    const active = selectedProject?.id === proj.id;
                    const offline = proj.nodeOnline === false;
                    const isRemote = Boolean(proj.nodeId && proj.nodeId !== "local");
                    const Icon = proj.isGitRepo ? FolderGit2 : Folder;
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={offline}
                        data-testid={`promote-project-option-${proj.id}`}
                        onClick={() => setTargetProjectId(proj.id)}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                          offline
                            ? "cursor-not-allowed border-border bg-[var(--surface-sunken)] opacity-55"
                            : active
                              ? "cursor-pointer border-brand bg-brand-soft text-foreground"
                              : "cursor-pointer border-border bg-[var(--surface-paper)] hover:bg-accent",
                        )}
                      >
                        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">{proj.name}</span>
                            {isRemote && (
                              <Badge size="sm" variant={offline ? "outline" : "secondary"} className="shrink-0">
                                {proj.nodeName || proj.nodeId}{offline ? " · 离线" : ""}
                              </Badge>
                            )}
                          </div>
                          <div className="truncate font-mono text-xs text-muted-foreground" title={proj.root}>
                            {proj.root}
                          </div>
                        </div>
                        {active && !offline && <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />}
                      </button>
                    );
                  })}
                </div>
                {selectedOffline && (
                  <p className="text-xs text-destructive-foreground" data-testid="promote-selected-offline-warning">
                    所选项目所在设备当前离线，已保留当前选择；请等待重新上线或手动切换至其他在线项目。
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="promote-task-title" className="text-xs text-muted-foreground">
                  标题
                </Label>
                <Input
                  id="promote-task-title"
                  data-testid="promote-task-title-input"
                  size="sm"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="任务标题"
                />
              </div>

              {selectedProject?.isGitRepo && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2">
                  <Label
                    htmlFor="promote-worktree-switch"
                    className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                  >
                    <GitBranch aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    <span>独立 Git Worktree</span>
                  </Label>
                  <Switch
                    id="promote-worktree-switch"
                    size="sm"
                    data-testid="promote-worktree-toggle"
                    checked={useWorktree}
                    onCheckedChange={(v) => setUseWorktree(Boolean(v))}
                  />
                </div>
              )}

              {!isSourceClosed && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2">
                  <div className="min-w-0">
                    <Label
                      htmlFor="promote-close-source-switch"
                      className={cn(
                        "flex items-center gap-2 text-xs font-medium text-foreground",
                        closeBlockedReason ? "cursor-not-allowed opacity-70" : "cursor-pointer",
                      )}
                    >
                      <Archive aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>转入后关闭原会话</span>
                    </Label>
                    {closeBlockedReason === "running" && (
                      <p className="mt-0.5 text-xs text-muted-foreground" data-testid="promote-close-source-running-hint">
                        运行中，转入后保持打开
                      </p>
                    )}
                    {closeBlockedReason === "queued_turns" && (
                      <p className="mt-0.5 text-xs text-muted-foreground" data-testid="promote-close-source-queued-hint">
                        存在待执行指令，转入后保持打开
                      </p>
                    )}
                  </div>
                  <Switch
                    id="promote-close-source-switch"
                    size="sm"
                    data-testid="promote-close-source-toggle"
                    disabled={Boolean(closeBlockedReason)}
                    checked={!closeBlockedReason && closeSource}
                    onCheckedChange={(v) => setCloseSource(Boolean(v))}
                  />
                </div>
              )}

              <div className="flex flex-col gap-2">
                <Label htmlFor="promote-initial-prompt" className="text-xs text-muted-foreground">
                  首条指令
                </Label>
                <Textarea
                  id="promote-initial-prompt"
                  data-testid="promote-initial-prompt-input"
                  rows={2}
                  value={initialPrompt}
                  onChange={(e) => setInitialPrompt(e.target.value)}
                  placeholder="可选"
                  className="text-sm"
                />
              </div>

              {(hasPlan || uniqueAttachmentCount > 0 || hasDiscussion) && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>继承</span>
                  {hasPlan && (
                    <Badge size="sm" variant="secondary" className="gap-1">
                      <FileText aria-hidden="true" className="size-3" />
                      <span>plan.md</span>
                    </Badge>
                  )}
                  {uniqueAttachmentCount > 0 && (
                    <Badge size="sm" variant="secondary" className="gap-1 tabular-nums">
                      <Paperclip aria-hidden="true" className="size-3" />
                      <span>{uniqueAttachmentCount} 个附件</span>
                    </Badge>
                  )}
                  {hasDiscussion && (
                    <Badge size="sm" variant="secondary" className="gap-1">
                      <Sparkles aria-hidden="true" className="size-3" />
                      <span>讨论摘要</span>
                    </Badge>
                  )}
                </div>
              )}
            </>
          )}
        </DialogPanel>

        {projects.length > 0 && (
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>取消</DialogClose>
            <Button
              type="button"
              size="sm"
              disabled={!selectedProject || selectedOffline || submitting}
              loading={submitting}
              data-testid="promote-submit-btn"
              onClick={() => void handleSubmit()}
            >
              <FolderInput aria-hidden="true" className="size-3.5" />
              <span>{initialPrompt.trim() ? "转入并发送" : "转入项目"}</span>
            </Button>
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
