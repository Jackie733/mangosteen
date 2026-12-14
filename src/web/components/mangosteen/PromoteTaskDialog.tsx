import { useEffect, useMemo, useState } from "react";
import {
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
import type { TaskDetail } from "../../../core/types.ts";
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Textarea } from "../ui/textarea.tsx";

export function PromoteTaskDialog({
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
  const [initialPrompt, setInitialPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Initialize editable fields only when opening the dialog or switching source task.
  useEffect(() => {
    if (!open) return;
    setTitle(detail.state.title);
    setInitialPrompt("");
    setSubmitting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detail.state.id]);

  // Keep selected project valid on Hub refreshes without resetting user form edits.
  useEffect(() => {
    if (!open) return;
    setTargetProjectId((prev) => {
      if (prev && projects.some((p) => p.id === prev)) return prev;
      return projects[0]?.id ?? "";
    });
  }, [open, projects]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === targetProjectId) ?? projects[0] ?? null,
    [projects, targetProjectId],
  );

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
      const res = await api.promoteTask(
        detail.state.id,
        {
          targetProjectId: selectedProject.id,
          title: title.trim() || detail.state.title,
          useWorktree: selectedProject.isGitRepo ? useWorktree : false,
          ...(trimmedPrompt ? { initialPrompt: trimmedPrompt } : {}),
        },
        projectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      invalidateProjectTasks(res.projectId, res.detail.state.id);
      if (res.dispatchError && trimmedPrompt) {
        patchDraft(res.detail.state.id, { text: trimmedPrompt });
      }
      onOpenChange(false);
      selectTask(res.detail.state.id, res.projectId);
      if (res.dispatchError) {
        showToast(`已转入项目「${res.projectName}」，但首条消息发送失败：${res.dispatchError}`, "warning");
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
          <DialogTitle className="flex items-center gap-2 text-base">
            <FolderInput aria-hidden="true" className="size-4 text-brand" />
            <span>转入项目任务</span>
          </DialogTitle>
          <DialogDescription>
            在目标本地项目中创建新任务，并继承本次通用会话的方案文档、附件与讨论交接摘要。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-4 pt-2">
          {projects.length === 0 ? (
            <Empty className="py-8" data-testid="promote-no-projects">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderGit2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle className="text-sm">尚未添加本地项目</EmptyTitle>
                <EmptyDescription className="text-xs">
                  先添加一个本地 Git 仓库，即可将当前讨论一键转入项目开始开发。
                </EmptyDescription>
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
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted-foreground">目标项目</Label>
                <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto pr-0.5">
                  {projects.map((proj) => {
                    const active = selectedProject?.id === proj.id;
                    const Icon = proj.isGitRepo ? FolderGit2 : Folder;
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        data-testid={`promote-project-option-${proj.id}`}
                        onClick={() => setTargetProjectId(proj.id)}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                          active
                            ? "border-brand bg-brand-soft/60 text-foreground"
                            : "border-border/70 bg-background hover:bg-accent/50",
                        )}
                      >
                        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">{proj.name}</div>
                          <div className="truncate font-mono text-[11px] text-muted-foreground" title={proj.root}>
                            {proj.root}
                          </div>
                        </div>
                        {active && <Check aria-hidden="true" className="size-4 shrink-0 text-brand" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="promote-task-title" className="text-xs text-muted-foreground">
                  任务标题
                </Label>
                <Input
                  id="promote-task-title"
                  data-testid="promote-task-title-input"
                  size="sm"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="输入项目任务标题"
                />
              </div>

              {selectedProject?.isGitRepo && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <GitBranch aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      <span>分配独立 Git Worktree 沙箱</span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      推荐开启，隔离分支开发并支持 Diff 与一键交付
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant={useWorktree ? "secondary" : "outline"}
                    data-testid="promote-worktree-toggle"
                    onClick={() => setUseWorktree((v) => !v)}
                  >
                    {useWorktree ? "已开启" : "主目录运行"}
                  </Button>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="promote-initial-prompt" className="text-xs text-muted-foreground">
                  首条执行指令（可选）
                </Label>
                <Textarea
                  id="promote-initial-prompt"
                  data-testid="promote-initial-prompt-input"
                  rows={2}
                  value={initialPrompt}
                  onChange={(e) => setInitialPrompt(e.target.value)}
                  placeholder="留空则仅导入上下文，稍后再发消息；填写则立即在项目中开始执行"
                  className="text-xs"
                />
              </div>

              {(hasPlan || uniqueAttachmentCount > 0 || hasDiscussion) && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span>将自动继承：</span>
                  {hasPlan && (
                    <Badge size="sm" variant="secondary" className="gap-1">
                      <FileText aria-hidden="true" className="size-3" />
                      <span>plan.md</span>
                    </Badge>
                  )}
                  {uniqueAttachmentCount > 0 && (
                    <Badge size="sm" variant="secondary" className="gap-1">
                      <Paperclip aria-hidden="true" className="size-3" />
                      <span>{uniqueAttachmentCount} 个附件</span>
                    </Badge>
                  )}
                  {hasDiscussion && (
                    <Badge size="sm" variant="secondary" className="gap-1">
                      <Sparkles aria-hidden="true" className="size-3" />
                      <span>讨论交接摘要</span>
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
              disabled={!selectedProject || submitting}
              loading={submitting}
              data-testid="promote-submit-btn"
              onClick={() => void handleSubmit()}
            >
              <FolderInput aria-hidden="true" className="size-3.5" />
              <span>{initialPrompt.trim() ? "转入并开始执行" : "转入项目"}</span>
            </Button>
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
