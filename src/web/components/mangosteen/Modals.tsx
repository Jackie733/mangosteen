import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Folder,
  GitBranch,
  Plus,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Zap,
} from "lucide-react";
import {
  DEFAULT_PROJECT_AUTOMATION,
  type OutputLanguage,
  type PrivacyMode,
  type ProjectCheckCommand,
} from "../../../core/types.ts";
import { api, type BrowseDirResponse } from "../../api.ts";
import { queryClient, qk, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Separator } from "../ui/separator.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Switch } from "../ui/switch.tsx";
import { ProjectDirectoryBrowser } from "./ProjectDirectoryBrowser.tsx";
import { SettingsDialogLayout, type SettingsNavGroup } from "./SettingsDialogLayout.tsx";

export function AddProjectModal() {
  const open = useUiStore((s) => s.addProjectOpen);
  const setOpen = useUiStore((s) => s.setAddProjectOpen);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const [dirData, setDirData] = useState<BrowseDirResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("local");
  const [loadingDir, setLoadingDir] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const browse = async (targetPath?: string) => {
    setLoadingDir(true);
    setBrowseError(null);
    try {
      const res = await api.browseFs(targetPath);
      setDirData(res);
      setPathInput(res.currentPath ?? "");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "浏览目录失败";
      setBrowseError(msg);
      showToast(msg, "error");
    } finally {
      setLoadingDir(false);
    }
  };

  useEffect(() => {
    if (open) {
      setNameInput("");
      setPrivacyMode("local");
      setBrowseError(null);
      void browse();
    }
  }, [open]);

  const handleAdd = async (targetPath: string) => {
    const cleanRoot = targetPath.trim();
    if (!cleanRoot || busy) return;
    setBusy(true);
    try {
      const res = await api.addHubProject({
        root: cleanRoot,
        name: nameInput.trim() || undefined,
        initPrivacy: privacyMode,
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      await queryClient.invalidateQueries({ queryKey: ["project"] });
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
      selectTask(null, res.project.id);
      setOpen(false);
      showToast(`已添加项目：${res.project.name}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "添加项目失败", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => setOpen(next)}>
      <DialogPopup className="max-w-xl" data-testid="add-project-modal">
        <DialogHeader>
          <DialogTitle>添加本地项目</DialogTitle>
          <DialogDescription>
            选择本机 Git 仓库目录并纳管到 Mangosteen Hub，添加后会自动初始化 v7 工作区配置。
          </DialogDescription>
        </DialogHeader>

        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            void handleAdd(pathInput);
          }}
        >
          <DialogPanel className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-project-path" className="text-xs text-muted-foreground">
                项目目录路径
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="add-project-path"
                  data-testid="add-project-path"
                  autoFocus
                  value={pathInput}
                  placeholder="/home/user/code/my-project"
                  className="font-mono text-xs"
                  onChange={(e) => setPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void browse(pathInput);
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  data-testid="browse-go-btn"
                  disabled={loadingDir}
                  onClick={() => void browse(pathInput)}
                >
                  前往
                </Button>
              </div>
            </div>

            {browseError && (
              <Alert variant="error" className="text-xs">
                <AlertTriangle aria-hidden="true" />
                <AlertDescription className="text-foreground">{browseError}</AlertDescription>
              </Alert>
            )}

            <ProjectDirectoryBrowser
              dirData={dirData}
              loading={loadingDir}
              busy={busy}
              onBrowse={(targetPath) => void browse(targetPath)}
              onSelectRepo={(repoPath) => void handleAdd(repoPath)}
            />

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-project-name" className="text-xs text-muted-foreground">
                  显示名称（可选）
                </Label>
                <Input
                  id="add-project-name"
                  value={nameInput}
                  placeholder="默认使用目录名"
                  onChange={(e) => setNameInput(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="add-project-privacy" className="text-xs text-muted-foreground">
                  .mangosteen 隐私模式
                </Label>
                <SimpleSelect
                  id="add-project-privacy"
                  value={privacyMode}
                  onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                  options={[
                    { value: "local", label: "本地私有（写入 .git/info/exclude）" },
                    { value: "tracked", label: "团队共享（随仓库 Git 跟踪）" },
                  ]}
                />
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" />}>
              取消
            </DialogClose>
            <Button
              type="submit"
              data-testid="add-project-submit-btn"
              disabled={busy || !pathInput.trim()}
              loading={busy}
            >
              添加当前目录
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

type ProjectSettingsSection = "automation" | "checks" | "worktree" | "general";

export function ProjectSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const settingsProjectId = useUiStore((s) => s.settingsProjectId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const showToast = useUiStore((s) => s.showToast);

  const targetProjectId = settingsProjectId ?? activeProjectId;
  const { data: hub } = useHubStateQuery(open);
  const { data: projectData, isLoading: projectLoading, refetch: refetchProject } = useProjectQuery(targetProjectId, open);
  const project = projectData?.project ?? null;

  const [section, setSection] = useState<ProjectSettingsSection>("automation");
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoHeal, setAutoHeal] = useState(true);
  const [checks, setChecks] = useState<ProjectCheckCommand[]>([]);
  const [matchPathsRaw, setMatchPathsRaw] = useState<Record<string, string>>({});
  const [setupScript, setSetupScript] = useState("");
  const [previewCommand, setPreviewCommand] = useState("");
  const [idleHours, setIdleHours] = useState(24);
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("local");
  const [outputLanguage, setOutputLanguage] = useState<string>("inherit");
  const [saving, setSaving] = useState(false);
  const [initializing, setInitializing] = useState(false);

  useEffect(() => {
    if (open) setSection("automation");
  }, [open, targetProjectId]);

  useEffect(() => {
    if (!project) return;
    const auto = project.automation ?? DEFAULT_PROJECT_AUTOMATION;
    setAutoCheck(auto.autoCheck);
    setAutoHeal(auto.autoHeal);
    const nextChecks = project.checks?.commands ?? [];
    setChecks(nextChecks);
    setMatchPathsRaw(
      Object.fromEntries(nextChecks.map((c) => [c.id, (c.matchPaths ?? []).join(", ")])),
    );
    setSetupScript(project.worktree?.setupScript ?? "");
    setPreviewCommand(project.worktree?.previewCommand ?? "");
    setIdleHours(project.worktree?.autoCleanupIdleHours ?? 24);
    setPrivacyMode(project.privacyMode ?? "local");
    setOutputLanguage(project.outputLanguage ?? "inherit");
  }, [project, open]);

  const hubProjectMeta = hub?.projects.find((p) => p.id === targetProjectId);
  const displayName = project?.name ?? hubProjectMeta?.name ?? "当前项目";

  const savedAuto = project?.automation ?? DEFAULT_PROJECT_AUTOMATION;
  const automationDirty = Boolean(project && (autoCheck !== savedAuto.autoCheck || autoHeal !== savedAuto.autoHeal));
  const checksDirty = Boolean(
    project && JSON.stringify(checks) !== JSON.stringify(project.checks?.commands ?? []),
  );
  const worktreeDirty = Boolean(
    project &&
      (setupScript !== (project.worktree?.setupScript ?? "") ||
        previewCommand !== (project.worktree?.previewCommand ?? "") ||
        idleHours !== (project.worktree?.autoCleanupIdleHours ?? 24)),
  );
  const generalDirty = Boolean(
    project &&
      (privacyMode !== (project.privacyMode ?? "local") ||
        outputLanguage !== (project.outputLanguage ?? "inherit")),
  );

  const handleInitProject = async () => {
    setInitializing(true);
    try {
      await api.initProject({ name: hubProjectMeta?.name, privacyMode: "local" }, targetProjectId);
      await queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      await refetchProject();
      showToast(`已初始化 v7 项目：${displayName}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "初始化失败", "error");
    } finally {
      setInitializing(false);
    }
  };

  const handleSave = async () => {
    if (!project) return;
    setSaving(true);
    try {
      await api.updateProject(
        {
          privacyMode,
          outputLanguage: outputLanguage === "inherit" ? null : (outputLanguage as OutputLanguage),
          automation: { autoCheck, autoHeal },
          checks: {
            commands: checks
              .filter((c) => c.name.trim() && c.command.trim())
              .map((c) => {
                const matchPaths = (c.matchPaths ?? []).map((p) => p.trim()).filter(Boolean);
                return {
                  id: c.id,
                  name: c.name.trim(),
                  command: c.command.trim(),
                  runOnAutoCheck: c.runOnAutoCheck !== false,
                  ...(matchPaths.length > 0 ? { matchPaths } : {}),
                };
              }),
          },
          worktree: {
            setupScript: setupScript.trim() || undefined,
            previewCommand: previewCommand.trim() || undefined,
            autoCleanupIdleHours: Number.isFinite(idleHours) ? Math.max(0, Math.floor(idleHours)) : 24,
          },
        },
        targetProjectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("项目配置已保存", "success");
      setSettingsOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const groups: SettingsNavGroup<ProjectSettingsSection>[] = [
    {
      items: [
        {
          id: "automation",
          label: "自动化闭环",
          description: "配置主程产码后的自动检查与失败自愈策略。",
          icon: Zap,
          dirty: automationDirty,
        },
        {
          id: "checks",
          label: "Checks 命令",
          description: "作为透明工程信号展示，永不硬性阻断你的合并与交付。",
          icon: ShieldCheck,
          dirty: checksDirty,
        },
        {
          id: "worktree",
          label: "Worktree 沙箱",
          description: "配置任务隔离工作树的初始化脚本、预览命令与空闲回收。",
          icon: GitBranch,
          dirty: worktreeDirty,
        },
        {
          id: "general",
          label: "通用与隐私",
          description: "配置项目级 .mangosteen 存储策略与 Agent 输出语言覆写。",
          icon: SlidersHorizontal,
          dirty: generalDirty,
        },
      ],
    },
  ];

  const sectionAction =
    section === "checks" ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="project-add-check-btn"
        onClick={() =>
          setChecks((prev) => [
            ...prev,
            { id: `chk-${Date.now().toString(36)}`, name: "Check", command: "", runOnAutoCheck: true },
          ])
        }
      >
        <Plus aria-hidden="true" className="size-3.5" />
        <span>添加命令</span>
      </Button>
    ) : section === "worktree" ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={async () => {
          try {
            const res = await api.recycleWorktrees(0, targetProjectId);
            showToast(`已回收 ${res.recycled.length} 个零改动空闲 Worktree`, "info");
          } catch (err) {
            showToast(err instanceof Error ? err.message : "清理失败", "error");
          }
        }}
      >
        立即清理空闲 Worktree
      </Button>
    ) : undefined;

  const bodyOverride = projectLoading ? (
    <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
      <Spinner className="size-4" />
      <span>加载项目配置…</span>
    </div>
  ) : !project ? (
    <div className="flex flex-col items-start gap-4 py-2">
      <Alert variant="warning">
        <AlertTriangle aria-hidden="true" />
        <AlertTitle>该项目尚未初始化为 Mangosteen v7</AlertTitle>
        <AlertDescription>
          目录 <code className="font-mono text-xs">{projectData?.root || hubProjectMeta?.root || "-"}</code>{" "}
          尚未创建 v7 项目配置（或仍是旧版数据）。初始化后会写入新的 <code>.mangosteen/project.json</code>。
        </AlertDescription>
      </Alert>
      <Button loading={initializing} onClick={() => void handleInitProject()}>
        立即初始化项目（v7）
      </Button>
    </div>
  ) : undefined;

  return (
    <SettingsDialogLayout
      open={open}
      onOpenChange={(next) => setSettingsOpen(next)}
      testId="project-settings-modal"
      title="项目设置"
      icon={Settings}
      headerBadge={
        <Badge variant="secondary" size="sm" className="max-w-[180px] shrink-0 truncate font-normal">
          <Folder aria-hidden="true" className="size-3" />
          <span className="truncate">{displayName}</span>
        </Badge>
      }
      groups={groups}
      activeSection={section}
      onSelectSection={setSection}
      sectionAction={sectionAction}
      bodyOverride={bodyOverride}
      footer={
        <>
          <DialogClose render={<Button type="button" variant="ghost" />}>
            取消
          </DialogClose>
          {project && (
            <Button
              type="button"
              data-testid="project-settings-save"
              disabled={saving}
              loading={saving}
              onClick={() => void handleSave()}
            >
              保存配置
            </Button>
          )}
        </>
      }
    >
      {section === "automation" && (
        <div className="flex flex-col gap-4 text-xs" data-testid="project-pane-automation">
          <div className="divide-y divide-border/60">
            <div className="flex items-start justify-between gap-4 pb-4">
              <div className="flex flex-col gap-0.5">
                <Label htmlFor="proj-auto-check" className="cursor-pointer font-semibold text-foreground text-xs sm:text-xs">
                  主程产码后自动运行项目 Checks
                </Label>
                <p className="text-muted-foreground">
                  每轮有代码改动的执行结束后，在后台自动运行已启用的 Checks 命令并回填透明信号。
                </p>
              </div>
              <Switch
                id="proj-auto-check"
                checked={autoCheck}
                onCheckedChange={(v) => setAutoCheck(Boolean(v))}
                className="mt-0.5 shrink-0"
              />
            </div>

            <div className="flex items-start justify-between gap-4 pt-4">
              <div className="flex flex-col gap-0.5">
                <Label htmlFor="proj-auto-heal" className="cursor-pointer font-semibold text-foreground text-xs sm:text-xs">
                  Checks 失败时自动修复
                </Label>
                <p className="text-muted-foreground">
                  最多尝试 2 轮自动修复，第 2 轮自动切换新会话破局；不会阻断你随时中断或手动接管。
                </p>
              </div>
              <Switch
                id="proj-auto-heal"
                checked={autoHeal}
                onCheckedChange={(v) => setAutoHeal(Boolean(v))}
                className="mt-0.5 shrink-0"
              />
            </div>
          </div>

          <Separator />

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            本机 CLI 探测与全局默认语言已归入左下角「全局设置」；对话、手动代码审查与交付总结均按执行时所选模型运行。
          </p>
        </div>
      )}

      {section === "checks" && (
        <div className="flex flex-col gap-3 text-xs" data-testid="project-pane-checks">
          {checks.length === 0 ? (
            <Empty className="gap-1.5 rounded-xl bg-muted/30 px-4 py-8">
              <EmptyHeader className="gap-1">
                <EmptyTitle className="text-xs font-medium">尚未配置检查命令</EmptyTitle>
                <EmptyDescription className="text-[11px]">
                  点击右上角「添加命令」配置如 <code className="rounded bg-muted px-1 py-0.5 font-mono">bun run typecheck</code> 或 <code className="rounded bg-muted px-1 py-0.5 font-mono">bun test</code>。
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="divide-y divide-border/60">
              {checks.map((c, idx) => (
                <div key={c.id} className="flex flex-col gap-2.5 py-3.5 first:pt-0 last:pb-0">
                  <div className="flex items-center gap-2">
                    <Input
                      size="sm"
                      aria-label={`检查名称 #${idx + 1}`}
                      value={c.name}
                      onChange={(e) =>
                        setChecks((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item)),
                        )
                      }
                      placeholder="名称（如 Typecheck）"
                      className="w-36 shrink-0"
                    />
                    <Input
                      size="sm"
                      aria-label={`检查命令 #${idx + 1}`}
                      value={c.command}
                      onChange={(e) =>
                        setChecks((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, command: e.target.value } : item)),
                        )
                      }
                      placeholder="命令（如 bun run typecheck）"
                      className="flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`删除检查 ${c.name || idx + 1}`}
                      title="删除"
                      className="text-muted-foreground hover:text-destructive-foreground"
                      onClick={() => setChecks((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <Label className="cursor-pointer gap-2 text-[11px] font-normal text-muted-foreground sm:text-[11px]">
                      <Switch
                        size="sm"
                        checked={c.runOnAutoCheck !== false}
                        onCheckedChange={(v) =>
                          setChecks((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, runOnAutoCheck: Boolean(v) } : item)),
                          )
                        }
                      />
                      <span>产码后自动运行</span>
                    </Label>
                    <Input
                      size="sm"
                      aria-label={`触发路径 #${idx + 1}`}
                      value={matchPathsRaw[c.id] ?? (c.matchPaths ?? []).join(", ")}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setMatchPathsRaw((prev) => ({ ...prev, [c.id]: raw }));
                        const parsed = raw
                          .split(/[,\n]/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        setChecks((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, matchPaths: parsed.length > 0 ? parsed : undefined } : item,
                          ),
                        );
                      }}
                      placeholder="触发路径（可选，逗号分隔，如 src/web/**, tests/web/**）"
                      className="min-w-[220px] flex-1 font-mono text-[11px]"
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {section === "worktree" && (
        <div className="flex flex-col gap-4 text-xs" data-testid="project-pane-worktree">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="wt-setup" className="text-xs font-medium text-foreground">
              初始化脚本（setupScript）
            </Label>
            <Input
              id="wt-setup"
              size="sm"
              value={setupScript}
              onChange={(e) => setSetupScript(e.target.value)}
              placeholder="cp -a --reflink=auto $MANGOSTEEN_PROJECT_ROOT/node_modules ."
              className="font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="wt-preview" className="text-xs font-medium text-foreground">
              沙箱预览命令（previewCommand）
            </Label>
            <Input
              id="wt-preview"
              size="sm"
              value={previewCommand}
              onChange={(e) => setPreviewCommand(e.target.value)}
              placeholder="bun run dev --port $PORT"
              className="font-mono text-xs"
            />
          </div>
          <div className="flex max-w-xs flex-col gap-1.5">
            <Label htmlFor="wt-idle" className="text-xs font-medium text-foreground">
              空闲零改动回收阈值（小时）
            </Label>
            <Input
              id="wt-idle"
              size="sm"
              type="number"
              min={0}
              value={String(idleHours)}
              onChange={(e) => setIdleHours(Number(e.target.value))}
            />
          </div>
        </div>
      )}

      {section === "general" && (
        <div className="flex flex-col gap-5 text-xs" data-testid="project-pane-general">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="proj-privacy" className="text-xs font-medium text-foreground">
                .mangosteen 隐私模式
              </Label>
              <SimpleSelect
                id="proj-privacy"
                size="sm"
                value={privacyMode}
                onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                options={[
                  { value: "local", label: "本地私有（local）" },
                  { value: "tracked", label: "仓库跟踪（tracked）" },
                ]}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="proj-lang" className="text-xs font-medium text-foreground">
                Agent 输出语言
              </Label>
              <SimpleSelect
                id="proj-lang"
                size="sm"
                value={outputLanguage}
                onValueChange={(v) => setOutputLanguage(v)}
                options={[
                  { value: "inherit", label: "跟随全局默认" },
                  { value: "zh-CN", label: "简体中文 (zh-CN)" },
                  { value: "en", label: "English (en)" },
                ]}
              />
            </div>
          </div>

          {projectData?.root && (
            <div className="flex flex-col gap-1 rounded-xl bg-muted/40 px-3 py-2.5">
              <span className="text-[11px] text-muted-foreground">项目目录</span>
              <span className="break-all font-mono text-[11px] text-foreground">{projectData.root}</span>
            </div>
          )}
        </div>
      )}
    </SettingsDialogLayout>
  );
}
